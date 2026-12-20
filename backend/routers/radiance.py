from __future__ import annotations

import json
from collections.abc import AsyncIterator, Mapping

import httpx
from fastapi import APIRouter, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import StreamingResponse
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

    model_config = ConfigDict(populate_by_name=True)


class RadianceGenerateInput(BaseModel):
    model: str
    prompt: str = ""
    operation: str = "image"
    parameters: dict[str, object] = Field(default_factory=dict)
    references: list[RadianceReferenceInput] = Field(default_factory=list)
    project_id: str = Field(alias="projectId", min_length=1)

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
                reference.asset_id, reference.kind, reference.position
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


@router.get("/jobs")
async def list_radiance_jobs():
    instance_id = get_backend_instance_id()
    return {
        "instance_id": instance_id,
        "instanceId": instance_id,
        "jobs": get_radiance_provider().list_jobs(),
    }


__all__ = ["router"]
