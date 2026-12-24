from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator, Mapping

import httpx
from fastapi import APIRouter, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field

from services.generation_delivery.service import (
    get_backend_instance_id,
    provider_neutral_delivery_service,
)
from services.radiance.media import store_asset_upload
from services.radiance.provider import (
    RadianceDeliveryEvent,
    get_radiance_provider,
    serialize_capability_manifest,
)
from services.radiance.requests import (
    RadianceAssetReference,
    RadianceGenerationRequest,
)

router = APIRouter(prefix="/radiance", tags=["radiance"])


class RadianceReferenceInput(BaseModel):
    asset_id: str = Field(alias="assetId")
    kind: str = Field(default="reference", alias="mediaKind")
    position: str | None = None
    options: dict[str, bool] = Field(default_factory=dict)

    model_config = ConfigDict(populate_by_name=True)


class RadianceGenerateInput(BaseModel):
    model: str
    prompt: str = ""
    operation: str = "image"
    parameters: dict[str, object] = Field(default_factory=dict)
    references: list[RadianceReferenceInput] = Field(default_factory=list)
    project_id: str = Field(alias="projectId", min_length=1)
    generation_id: str | None = Field(default=None, alias="generationId")
    client_submission_id: str | None = Field(default=None, alias="clientSubmissionId")
    overridden_parameters: dict[str, object] = Field(
        default_factory=dict, alias="overriddenParameters"
    )
    capability_manifest_version: int | str | None = Field(
        default=None, alias="capabilityManifestVersion"
    )

    model_config = ConfigDict(populate_by_name=True)


class RadianceRefreshInput(BaseModel):
    model: str
    load_model: bool = Field(default=False, alias="loadModel")
    initialize_model: bool | None = Field(default=None, alias="initializeModel")

    model_config = ConfigDict(populate_by_name=True)


class RadianceCancelInput(BaseModel):
    generation_id: str | None = Field(default=None, alias="generationId")
    job_id: str | None = Field(default=None, alias="jobId")

    model_config = ConfigDict(populate_by_name=True)


def _error_response(exc: Exception) -> HTTPException:
    from services.radiance.jobs import QueueFullError

    if isinstance(exc, QueueFullError):
        return HTTPException(status_code=409, detail=str(exc))
    if isinstance(exc, KeyError):
        return HTTPException(status_code=404, detail="Generation not found")
    if isinstance(exc, FileNotFoundError):
        return HTTPException(status_code=404, detail=str(exc))
    if isinstance(exc, (httpx.HTTPError,)):
        return HTTPException(status_code=502, detail=f"Radiance request failed: {exc}")
    if isinstance(exc, (TypeError, ValueError)):
        return HTTPException(status_code=400, detail=str(exc))
    return HTTPException(status_code=500, detail=str(exc))


def _manifest_payload(manifest, provider) -> dict[str, object]:
    payload = serialize_capability_manifest(manifest)
    statuses = getattr(provider, "last_model_load", {})
    if isinstance(statuses, Mapping):
        load_status = statuses.get(manifest.model)
        if isinstance(load_status, Mapping):
            status_payload = dict(load_status)
            status_payload["model"] = manifest.model
            payload["model_load"] = status_payload
    return payload


async def _event_stream(events: list[RadianceDeliveryEvent]) -> AsyncIterator[str]:
    for event in events:
        yield f"event: {event.event}\ndata: {json.dumps(event.to_dict(), separators=(',', ':'))}\n\n"


def _queue_status(provider) -> dict[str, object] | None:
    queue_snapshot = getattr(provider, "queue_snapshot", None)
    if queue_snapshot is None:
        return None
    snapshot = queue_snapshot()
    return snapshot.to_dict() if hasattr(snapshot, "to_dict") else dict(snapshot)


async def _queue_event_stream(provider, generation_id: str, events: asyncio.Queue) -> AsyncIterator[str]:
    from services.radiance.jobs import TERMINAL_GENERATION_STATES, normalize_generation_status

    finished = False
    try:
        while True:
            event = await events.get()
            status = normalize_generation_status(event.status)
            finished = status in TERMINAL_GENERATION_STATES
            event_name = event.event if status == event.status else status
            payload = event.to_dict()
            payload["status"] = status
            payload["event"] = event_name
            payload["type"] = event_name
            yield f"event: {event_name}\ndata: {json.dumps(payload, separators=(',', ':'))}\n\n"
            if finished:
                return
    finally:
        # StreamingResponse cancels this generator when the browser disconnects.
        # Closing the provider stream then lets Radiance cancel its connection.
        if not finished:
            try:
                await provider.cancel(generation_id)
            except (KeyError, RuntimeError):
                pass


def _queued_event(generation_id: str, job: Mapping[str, object] | None) -> dict[str, object]:
    status = str(job.get("status", "queued")) if job is not None else "queued"
    return {
        "generation_id": generation_id,
        "status": status,
        "event": status,
        "type": status,
        "data": {},
        "job_id": job.get("job_id") if job is not None else None,
    }


@router.post("/assets/upload")
async def upload_radiance_asset(
    projectId: str = Form(...),
    assetId: str = Form(...),
    file: UploadFile = File(...),
):
    try:
        store_asset_upload(
            projectId,
            assetId,
            await file.read(),
            file.filename or "asset",
            file.content_type,
        )
        return {"project_id": projectId, "asset_id": assetId, "uploaded": True}
    except Exception as exc:
        raise _error_response(exc) from exc


@router.get("/models")
async def list_radiance_models():
    try:
        return {"models": await get_radiance_provider().list_models()}
    except Exception as exc:
        raise _error_response(exc) from exc


@router.get("/capabilities")
async def get_radiance_capabilities(model: str = Query(...)):
    provider = get_radiance_provider()
    try:
        manifest = await provider.get_capabilities(model)
        return _manifest_payload(manifest, provider)
    except Exception as exc:
        raise _error_response(exc) from exc


@router.post("/capabilities/refresh")
async def refresh_radiance_capabilities(request: RadianceRefreshInput):
    provider = get_radiance_provider()
    load_model = request.load_model or bool(request.initialize_model)
    try:
        manifest = await provider.refresh_capabilities(
            request.model, load_model=load_model
        )
        return _manifest_payload(manifest, provider)
    except Exception as exc:
        raise _error_response(exc) from exc


@router.post("/generate")
async def generate_radiance(request: RadianceGenerateInput, stream: bool = False):
    provider = get_radiance_provider()
    try:
        references = tuple(
            RadianceAssetReference(
                reference.asset_id, reference.kind, reference.position, reference.options
            )
            for reference in request.references
        )
        generation_request = RadianceGenerationRequest(
            model=request.model,
            prompt=request.prompt,
            operation=request.operation,
            parameters=request.parameters,
            references=references,
        )
        enqueue = getattr(provider, "enqueue", None)
        if enqueue is not None:
            event_queue: asyncio.Queue | None = asyncio.Queue() if stream else None

            async def on_event(event: RadianceDeliveryEvent) -> None:
                if event_queue is not None:
                    event_queue.put_nowait(event)
                await provider_neutral_delivery_service.publish_provider_event(
                    event, request.project_id
                )

            generation_id = enqueue(
                generation_request,
                project_id=request.project_id,
                generation_id=request.generation_id,
                client_submission_id=request.client_submission_id,
                overridden_parameters=request.overridden_parameters,
                capability_manifest_version=request.capability_manifest_version,
                on_event=on_event,
            )
            if stream:
                return StreamingResponse(
                    _queue_event_stream(provider, generation_id, event_queue),
                    media_type="text/event-stream",
                    headers={"X-Generation-Id": generation_id},
                )
            get_job = getattr(provider, "get_job", None)
            job = get_job(generation_id) if get_job is not None else None
            return {
                "generation_id": generation_id,
                "status": job.get("status", "queued") if job is not None else "queued",
                "job_id": job.get("job_id") if job is not None else None,
                "events": [_queued_event(generation_id, job)],
                "queue": _queue_status(provider) or {},
                "instance_id": get_backend_instance_id(),
            }

        events = await provider.generate(
            generation_request, project_id=request.project_id
        )
    except Exception as exc:
        raise _error_response(exc) from exc

    for event in events:
        await provider_neutral_delivery_service.publish_provider_event(
            event, request.project_id
        )
    if stream:
        return StreamingResponse(_event_stream(events), media_type="text/event-stream")

    first = events[0] if events else None
    last = events[-1] if events else None
    return {
        "generation_id": first.generation_id if first else None,
        "status": last.status if last else "failed",
        "job_id": last.job_id if last else None,
        "events": [event.to_dict() for event in events],
        "instance_id": get_backend_instance_id(),
    }


@router.post("/cancel")
async def cancel_radiance_generation(request: RadianceCancelInput):
    generation_id = request.generation_id or request.job_id
    if not generation_id:
        raise HTTPException(status_code=400, detail="generation_id or job_id is required")
    try:
        return await get_radiance_provider().cancel(generation_id)
    except Exception as exc:
        raise _error_response(exc) from exc


@router.get("/outputs/{generation_id}/{filename}")
async def get_radiance_output(generation_id: str, filename: str):
    provider = get_radiance_provider()
    queue = getattr(provider, "generation_queue", None)
    get_output_path = getattr(queue, "get_output_path", None)
    path = get_output_path(generation_id, filename) if callable(get_output_path) else None
    if path is None:
        raise HTTPException(status_code=404, detail="Output not found")
    return FileResponse(path)


@router.get("/jobs")
async def list_radiance_jobs():
    provider = get_radiance_provider()
    instance_id = get_backend_instance_id()
    queue = _queue_status(provider)
    return {
        "instance_id": instance_id,
        "instanceId": instance_id,
        "jobs": provider.list_jobs(),
        "queue": queue or {},
        "active": (queue or {}).get("active", []),
        "pending": (queue or {}).get("pending", []),
    }


__all__ = ["router"]
