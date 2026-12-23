"""Provider-facing Radiance operations and normalized delivery events."""

from __future__ import annotations

import asyncio
import time
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from math import isfinite
from types import MappingProxyType
from typing import Any

import httpx

import config
from services.runtime_settings import get_radiance_endpoint

from .capabilities import invalidate_capability_manifest
from .client import RadianceClient
from .media import resolve_media_inputs
from .requests import (
    RadianceGenerationRequest,
    RadianceImageEvent,
    RadianceVideoJob,
)
from .types import UNSET, RadianceCapabilityManifest


@dataclass(frozen=True)
class RadianceDeliveryEvent:
    """A provider-neutral generation event suitable for HTTP or WebSocket JSON."""

    generation_id: str
    status: str
    event: str = "status"
    data: Mapping[str, object] = field(default_factory=dict)
    job_id: str | None = None
    progress: float | None = None
    error: str | None = None

    def __post_init__(self) -> None:
        if not isinstance(self.generation_id, str) or not self.generation_id.strip():
            raise ValueError("delivery generation ID must be a non-empty string")
        if not isinstance(self.status, str) or not self.status.strip():
            raise ValueError("delivery status must be a non-empty string")
        if not isinstance(self.event, str) or not self.event.strip():
            raise ValueError("delivery event must be a non-empty string")
        if not isinstance(self.data, Mapping):
            raise TypeError("delivery event data must be a mapping")
        object.__setattr__(self, "data", MappingProxyType(dict(self.data)))
        if self.job_id is not None and (
            not isinstance(self.job_id, str) or not self.job_id.strip()
        ):
            raise ValueError("delivery job ID must be a non-empty string")
        if self.progress is not None:
            if isinstance(self.progress, bool) or not isinstance(
                self.progress, (int, float)
            ):
                raise TypeError("delivery progress must be numeric")
            if not isfinite(self.progress):
                raise ValueError("delivery progress must be finite")
            object.__setattr__(self, "progress", float(self.progress))
        if self.error is not None and not isinstance(self.error, str):
            raise TypeError("delivery error must be a string")

    @property
    def type(self) -> str:
        return self.event

    @property
    def payload(self) -> Mapping[str, object]:
        return self.data

    @property
    def id(self) -> str:
        return self.generation_id

    def to_dict(self) -> dict[str, object]:
        payload: dict[str, object] = {
            "generation_id": self.generation_id,
            "status": self.status,
            "event": self.event,
            "type": self.event,
            "data": dict(self.data),
        }
        if self.job_id is not None:
            payload["job_id"] = self.job_id
        if self.progress is not None:
            payload["progress"] = self.progress
        if self.error is not None:
            payload["error"] = self.error
        return payload

    def to_payload(self) -> dict[str, object]:
        return self.to_dict()


def _image_status(event: RadianceImageEvent) -> str:
    name = event.event.lower()
    data_status = event.data.get("status")
    if isinstance(data_status, str):
        name = data_status.lower()
    if "partial" in name or event.data.get("partial") is True:
        return "partial"
    if "error" in name or event.data.get("error") is not None:
        return "failed"
    if any(token in name for token in ("completed", "complete", "success", "done")):
        return "completed"
    if "cancel" in name:
        return "cancelled"
    if "interrupt" in name:
        return "interrupted"
    if any(token in name for token in ("running", "streaming")):
        return "streaming" if "stream" in name else "running"
    return "streaming"


def normalize_image_event(
    generation_id: str, event: RadianceImageEvent
) -> RadianceDeliveryEvent:
    """Retain the Radiance payload while exposing a stable delivery status."""

    status = _image_status(event)
    error = event.data.get("error") if status == "failed" else None
    return RadianceDeliveryEvent(
        generation_id=generation_id,
        status=status,
        event=event.event,
        data=event.data,
        error=error if isinstance(error, str) else None,
    )


def _video_status(status: str) -> str:
    normalized = status.strip().lower().replace("-", "_")
    return {
        "canceled": "cancelled",
        "done": "completed",
        "success": "completed",
        "succeeded": "completed",
    }.get(normalized, normalized)


def normalize_video_event(
    generation_id: str, job: RadianceVideoJob
) -> RadianceDeliveryEvent:
    status = _video_status(job.status)
    error = job.raw.get("error") if status in {"failed", "expired", "output_unavailable"} else None
    return RadianceDeliveryEvent(
        generation_id=generation_id,
        status=status,
        event=status,
        data=job.raw,
        job_id=job.id,
        progress=job.progress,
        error=error if isinstance(error, str) else None,
    )


def serialize_capability_manifest(
    manifest: RadianceCapabilityManifest,
) -> dict[str, object]:
    """Convert the immutable manifest to its explicit HTTP representation."""

    parameters: list[dict[str, object]] = []
    for parameter in manifest.parameters:
        item: dict[str, object] = {
            "name": parameter.name,
            "data_type": parameter.data_type,
            "type": parameter.data_type,
            "api_field": parameter.api_field,
            "required": parameter.required,
            "advanced": parameter.advanced,
            "depends_on": list(parameter.depends_on),
            "nullable": parameter.nullable,
            "minimum": parameter.minimum,
            "maximum": parameter.maximum,
            "choices": list(parameter.choices),
        }
        if parameter.default is not UNSET:
            item["default"] = parameter.default
        parameters.append(item)
    payload = {
        "model": manifest.model,
        "schema_version": manifest.schema_version,
        "capabilities": dict(manifest.capabilities),
        "parameters": parameters,
    }
    if manifest.model_revision is not None:
        payload["model_revision"] = manifest.model_revision
    if manifest.server_version is not None:
        payload["server_version"] = manifest.server_version
    return payload


EventCallback = Callable[[RadianceDeliveryEvent], Awaitable[None]]


class RadianceProvider:
    """Own Radiance transport and its optional non-durable generation queue."""

    def __init__(
        self,
        client: RadianceClient | None = None,
        *,
        base_url: str | None = None,
        api_key: str | None = None,
        queue: Any | None = None,  # Injected queue avoids a module import cycle.
    ) -> None:
        if client is None:
            if base_url is None or api_key is None:
                effective_url, effective_key = get_radiance_endpoint()
            else:
                effective_url, effective_key = base_url, api_key
            client = RadianceClient(
                base_url if base_url is not None else effective_url,
                api_key=api_key if api_key is not None else effective_key,
            )
        self.client = client
        self._owns_client = client is None
        self._generation_queue: Any = queue
        self._jobs: dict[str, dict[str, Any]] = {}
        self._cancelled_generation_ids: set[str] = set()
        self.last_model_load: dict[str, dict[str, object]] = {}

    async def aclose(self) -> None:
        try:
            if self._generation_queue is not None:
                await self._generation_queue.aclose()
        finally:
            if self._owns_client:
                await self.client.aclose()

    @property
    def generation_queue(self) -> Any:
        return self._get_generation_queue()

    def _get_generation_queue(self) -> Any:
        if self._generation_queue is None:
            from config import RUNTIME_ROOT

            from .jobs import GenerationQueue

            root = RUNTIME_ROOT / "radiance"
            self._generation_queue = GenerationQueue(
                self,
                output_dir=root / "outputs",
                manifest_dir=root / "manifests",
                state_path=root / "queue.json",
                max_active=config.RADIANCE_MAX_ACTIVE,
                max_pending=config.RADIANCE_MAX_PENDING,
            )
        return self._generation_queue

    def enqueue(
        self,
        request: RadianceGenerationRequest,
        *,
        project_id: str | None = None,
        generation_id: str | None = None,
        client_submission_id: str | None = None,
        overridden_parameters: Mapping[str, object] | None = None,
        capability_manifest_version: int | str | None = None,
        on_event: EventCallback | None = None,
    ) -> str:
        """Submit through the bounded lifecycle queue and return its public ID."""

        return self._get_generation_queue().enqueue(
            request,
            project_id=project_id,
            generation_id=generation_id,
            client_submission_id=client_submission_id,
            overridden_parameters=overridden_parameters,
            capability_manifest_version=capability_manifest_version,
            on_event=on_event,
        )

    def queue_snapshot(self) -> Any:
        return self._get_generation_queue().snapshot()

    def interrupt_unfinished(self) -> None:
        if self._generation_queue is not None:
            self._generation_queue.interrupt_unfinished()

    async def list_models(self) -> list[dict[str, object]]:
        return await self.client.list_models()

    async def get_capabilities(
        self, model: str, *, refresh: bool = False
    ) -> RadianceCapabilityManifest:
        if refresh:
            invalidate_capability_manifest(model)
        return await self.client.get_capabilities(model)

    def _record_model_load(
        self, model: str, status: dict[str, object]
    ) -> dict[str, object]:
        payload = {"model": model, **status}
        self.last_model_load[model] = payload
        return payload

    async def load_model(self, model: str) -> dict[str, object]:
        """Use Radiance's optional admin load operation without hiding auth errors."""

        load = getattr(self.client, "load_model", None)
        if load is None:
            return self._record_model_load(
                model,
                {"available": False, "authorized": False, "status": "unavailable"},
            )
        try:
            response = await load(model)
        except httpx.HTTPStatusError as exc:
            status_code = exc.response.status_code
            if status_code in {401, 403}:
                return self._record_model_load(
                    model,
                    {
                        "available": True,
                        "authorized": False,
                        "status": "unauthorized",
                        "status_code": status_code,
                    },
                )
            if status_code in {404, 405, 501}:
                return self._record_model_load(
                    model,
                    {
                        "available": False,
                        "authorized": True,
                        "status": "unavailable",
                        "status_code": status_code,
                    },
                )
            raise
        return self._record_model_load(
            model,
            {
                "available": True,
                "authorized": True,
                "status": "loaded",
                "response": response,
            },
        )

    async def refresh_capabilities(
        self, model: str, *, load_model: bool = False
    ) -> RadianceCapabilityManifest:
        # Cache refresh and model initialization are deliberately independent:
        # a refresh never implicitly loads a cold model, and a load never
        # reuses a stale manifest.
        invalidate_capability_manifest(model)
        self.last_model_load.pop(model, None)
        if load_model:
            await self.load_model(model)
        invalidate_capability_manifest(model)
        return await self.client.get_capabilities(model)

    def _new_job(self, generation_id: str, request: RadianceGenerationRequest) -> None:
        self._jobs[generation_id] = {
            "generation_id": generation_id,
            "job_id": None,
            "status": "submitting",
            "progress": 0.0,
            "operation": request.operation,
            "model": request.model,
            "created_at": time.time(),
            "updated_at": time.time(),
        }

    def _update_job(
        self, generation_id: str, event: RadianceDeliveryEvent
    ) -> None:
        job = self._jobs.setdefault(
            generation_id,
            {"generation_id": generation_id, "created_at": time.time()},
        )
        job.update(
            {
                "job_id": event.job_id,
                "status": event.status,
                "progress": event.progress or 0.0,
                "error": event.error,
                "updated_at": time.time(),
            }
        )

    def record_event(self, event: RadianceDeliveryEvent) -> None:
        """Update the legacy registry for queue-driven provider polls."""

        self._update_job(event.generation_id, event)

    async def _emit(
        self,
        events: list[RadianceDeliveryEvent],
        event: RadianceDeliveryEvent,
        on_event: EventCallback | None,
    ) -> None:
        events.append(event)
        self._update_job(event.generation_id, event)
        if on_event is not None:
            await on_event(event)

    async def generate(
        self,
        request: RadianceGenerationRequest,
        *,
        project_id: str | None = None,
        generation_id: str | None = None,
        on_event: EventCallback | None = None,
    ) -> list[RadianceDeliveryEvent]:
        """Resolve references, execute one request, and normalize its events."""

        if request.references and not request.resolved_media:
            request = request.with_resolved_media(
                resolve_media_inputs(request.references, project_id=project_id)
            )
        generation_id = generation_id or uuid.uuid4().hex
        self._new_job(generation_id, request)
        events: list[RadianceDeliveryEvent] = []
        if request.operation == "video":
            try:
                job = await self.client.create_video(request)
                event = normalize_video_event(generation_id, job)
                await self._emit(events, event, on_event)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                event = RadianceDeliveryEvent(
                    generation_id=generation_id,
                    status="failed",
                    event="error",
                    error=str(exc),
                )
                await self._emit(events, event, on_event)
            return events

        try:
            async for image_event in self.client.generate_image(request):
                if generation_id in self._cancelled_generation_ids:
                    break
                event = normalize_image_event(generation_id, image_event)
                await self._emit(events, event, on_event)
            if not events:
                event = RadianceDeliveryEvent(
                    generation_id=generation_id,
                    status="interrupted",
                    event="interrupted",
                    error="Radiance image stream ended without an event",
                )
                await self._emit(events, event, on_event)
        except asyncio.CancelledError:
            event = RadianceDeliveryEvent(
                generation_id=generation_id,
                status="interrupted",
                event="interrupted",
                error="Radiance image stream was interrupted",
            )
            await self._emit(events, event, on_event)
            raise
        except (httpx.TransportError, asyncio.IncompleteReadError) as exc:
            event = RadianceDeliveryEvent(
                generation_id=generation_id,
                status="interrupted",
                event="interrupted",
                error=str(exc),
            )
            await self._emit(events, event, on_event)
        except Exception as exc:
            event = RadianceDeliveryEvent(
                generation_id=generation_id,
                status="failed",
                event="error",
                error=str(exc),
            )
            await self._emit(events, event, on_event)
        return events

    async def generate_image(
        self,
        request: RadianceGenerationRequest,
        **kwargs: object,
    ) -> AsyncIterator[RadianceDeliveryEvent]:
        for event in await self.generate(request, **kwargs):  # type: ignore[arg-type]
            yield event

    async def create_video(
        self, request: RadianceGenerationRequest
    ) -> RadianceVideoJob:
        return await self.client.create_video(request)

    def list_jobs(self) -> list[dict[str, Any]]:
        direct_jobs = [dict(job) for job in self._jobs.values()]
        if self._generation_queue is None:
            return direct_jobs
        queued_jobs = self._generation_queue.list_jobs()
        queued_ids = {job["generation_id"] for job in queued_jobs}
        return queued_jobs + [
            job for job in direct_jobs if job.get("generation_id") not in queued_ids
        ]

    def get_job(self, generation_id: str) -> dict[str, Any] | None:
        if self._generation_queue is not None:
            queued_job = self._generation_queue.get_job(generation_id)
            if queued_job is not None:
                return queued_job
        job = self._jobs.get(generation_id)
        if job is None:
            job = next(
                (
                    candidate
                    for candidate in self._jobs.values()
                    if candidate.get("job_id") == generation_id
                ),
                None,
            )
        return dict(job) if job is not None else None

    async def cancel(self, generation_id: str) -> dict[str, Any]:
        if self._generation_queue is not None and self._generation_queue.contains(generation_id):
            self._generation_queue.cancel(generation_id)
            job = self._generation_queue.get_job(generation_id)
            if job is not None:
                return job
        return await self.cancel_direct(generation_id)

    async def cancel_direct(self, generation_id: str) -> dict[str, Any]:
        """Cancel a job in the legacy direct-generation registry."""

        job = self._jobs.get(generation_id)
        if job is None:
            job = next(
                (
                    candidate
                    for candidate in self._jobs.values()
                    if candidate.get("job_id") == generation_id
                ),
                None,
            )
        if job is None:
            raise KeyError(generation_id)
        generation_id = job["generation_id"]
        self._cancelled_generation_ids.add(generation_id)
        job_id = job.get("job_id")
        if isinstance(job_id, str) and job_id:
            await self.client.cancel_video(job_id)
        job["status"] = "cancelled"
        job["updated_at"] = time.time()
        return dict(job)


_radiance_provider: RadianceProvider | None = None


def get_radiance_provider() -> RadianceProvider:
    global _radiance_provider
    if _radiance_provider is None:
        _radiance_provider = RadianceProvider()
    return _radiance_provider


async def close_radiance_provider() -> None:
    global _radiance_provider
    if _radiance_provider is not None:
        await _radiance_provider.aclose()
        _radiance_provider = None


def invalidate_radiance_provider() -> None:
    """Drop the cached singleton so the next provider uses current settings.

    Closing the old client is best-effort: the singleton is cleared first, so
    a slow or failing close never blocks the next lookup. Inside a running
    event loop the close is scheduled as a task; otherwise it runs inline.
    """
    global _radiance_provider
    old = _radiance_provider
    _radiance_provider = None
    if old is None:
        return
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        try:
            asyncio.run(old.aclose())
        except Exception:
            pass
    else:
        try:
            loop.create_task(old.aclose())
        except RuntimeError:
            pass


async def list_models() -> list[dict[str, object]]:
    return await get_radiance_provider().list_models()


async def get_capabilities(model: str) -> RadianceCapabilityManifest:
    return await get_radiance_provider().get_capabilities(model)


async def refresh_capabilities(
    model: str, *, load_model: bool = False
) -> RadianceCapabilityManifest:
    return await get_radiance_provider().refresh_capabilities(
        model, load_model=load_model
    )


async def generate(
    request: RadianceGenerationRequest, **kwargs: object
) -> list[RadianceDeliveryEvent]:
    return await get_radiance_provider().generate(request, **kwargs)  # type: ignore[arg-type]


def enqueue(request: RadianceGenerationRequest, **kwargs: object) -> str:
    return get_radiance_provider().enqueue(request, **kwargs)  # type: ignore[arg-type]


async def cancel(generation_id: str) -> dict[str, Any]:
    return await get_radiance_provider().cancel(generation_id)


def queue_snapshot() -> Any:
    return get_radiance_provider().queue_snapshot()


def list_jobs() -> list[dict[str, Any]]:
    return get_radiance_provider().list_jobs()


__all__ = [
    "RadianceDeliveryEvent",
    "RadianceProvider",
    "close_radiance_provider",
    "enqueue",
    "generate",
    "get_capabilities",
    "get_radiance_provider",
    "invalidate_radiance_provider",
    "list_jobs",
    "list_models",
    "normalize_image_event",
    "normalize_video_event",
    "queue_snapshot",
    "refresh_capabilities",
    "serialize_capability_manifest",
]
