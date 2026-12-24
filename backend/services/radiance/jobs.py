"""Non-durable generation lifecycle, bounded scheduling, and provenance.

The queue owns execution order, while :class:`RadianceProvider` remains the
owner of Radiance HTTP transport.  A small optional state journal is used only
to mark work left by a previous backend process as interrupted; it never
resubmits that work automatically.
"""

from __future__ import annotations

import asyncio
import base64
import inspect
import json
import logging
import mimetypes
import os
import tempfile
import time
import uuid
from math import isfinite
from collections import deque
from types import MappingProxyType
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from pathlib import Path

import httpx

from .provider import RadianceDeliveryEvent, normalize_video_event
from .requests import (
    RadianceAssetReference,
    RadianceGenerationRequest,
    RadianceVideoJob,
    ResolvedRadianceMedia,
)
from .types import UNSET

logger = logging.getLogger(__name__)

GENERATION_STATES = frozenset(
    {
        "submitting",
        "queued",
        "running",
        "streaming",
        "partial",
        "completed",
        "downloading",
        "succeeded",
        "failed",
        "cancelled",
        "expired",
        "output_unavailable",
        "interrupted",
    }
)
TERMINAL_GENERATION_STATES = frozenset(
    {"succeeded", "failed", "cancelled", "expired", "output_unavailable", "interrupted"}
)
ACTIVE_GENERATION_STATES = GENERATION_STATES - TERMINAL_GENERATION_STATES

EventCallback = Callable[[RadianceDeliveryEvent], Awaitable[None]]


def normalize_generation_status(status: str) -> str:
    """Map provider spellings onto VLO's provider-neutral lifecycle."""

    normalized = status.strip().lower().replace("-", "_").replace(" ", "_")
    aliases = {
        "canceled": "cancelled",
        "done": "completed",
        "success": "completed",
        "error": "failed",
        "pending": "queued",
        "processing": "running",
        "in_progress": "running",
        "generating": "running",
        "image_generation": "streaming",
        "video_generation": "running",
    }
    normalized = aliases.get(normalized, normalized)
    if normalized in GENERATION_STATES:
        return normalized
    # Radiance can add a transient provider-specific state.  It is still an
    # active generation, rather than an unexplained terminal failure.
    return "running"


def _json_default(value: object) -> object:
    if isinstance(value, Mapping):
        return dict(value)
    if isinstance(value, Path):
        return str(value)
    if value is UNSET:
        return None
    if hasattr(value, "to_dict"):
        return value.to_dict()  # type: ignore[attr-defined]
    raise TypeError(f"value of type {type(value).__name__} is not JSON serializable")


def _json_value(value: object) -> object:
    if isinstance(value, Mapping):
        return {str(key): _json_value(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_json_value(item) for item in value]
    if isinstance(value, Path):
        return str(value)
    if value is UNSET:
        return None
    return value


def _atomic_write_json(path: Path, payload: Mapping[str, object]) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=path.parent,
            prefix=f".{path.name}.",
            suffix=".tmp",
            delete=False,
        ) as output:
            temporary = Path(output.name)
            json.dump(payload, output, indent=2, sort_keys=True, default=_json_default)
            output.write("\n")
        os.replace(temporary, path)
        temporary = None
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def _atomic_write_bytes(path: Path, content: bytes) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="wb", dir=path.parent, prefix=f".{path.name}.", suffix=".tmp", delete=False
        ) as output:
            temporary = Path(output.name)
            output.write(content)
        os.replace(temporary, path)
        temporary = None
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


@dataclass
class GenerationManifest:
    """Provenance retained with a generated output.

    Submitted and overridden values are captured at enqueue time.  Resolved
    values are filled only from an explicit Radiance response payload.
    """

    generation_id: str
    provider: str = "radiance"
    model: str = ""
    prompt: str = ""
    operation: str = "image"
    submitted_parameters: Mapping[str, object] = field(default_factory=dict)
    overridden_parameters: Mapping[str, object] = field(default_factory=dict)
    resolved_parameters: Mapping[str, object] = field(default_factory=dict)
    model_revision: str | None = None
    seed: object = None
    reference_asset_ids: tuple[str, ...] = ()
    lora_selections: Mapping[str, object] = field(default_factory=dict)
    lora_weights: Mapping[str, object] = field(default_factory=dict)
    radiance_job_id: str | None = None
    client_submission_id: str | None = None
    capability_manifest_version: int | str | None = None
    generated_at: float = field(default_factory=time.time)
    output_filename: str | None = None
    media_metadata: Mapping[str, object] = field(default_factory=dict)
    project_id: str | None = None
    status: str = "queued"

    def __post_init__(self) -> None:
        if not isinstance(self.generation_id, str) or not self.generation_id.strip():
            raise ValueError("generation manifest ID must be a non-empty string")
        for name in (
            "submitted_parameters",
            "overridden_parameters",
            "resolved_parameters",
            "lora_selections",
            "lora_weights",
            "media_metadata",
        ):
            value = getattr(self, name)
            if not isinstance(value, Mapping):
                raise TypeError(f"{name} must be a mapping")
            object.__setattr__(self, name, MappingProxyType(dict(value)))
        object.__setattr__(self, "reference_asset_ids", tuple(self.reference_asset_ids))
        self.status = normalize_generation_status(self.status)

    @property
    def job_id(self) -> str | None:
        return self.radiance_job_id

    @property
    def submitted(self) -> Mapping[str, object]:
        return self.submitted_parameters

    @property
    def overridden(self) -> Mapping[str, object]:
        return self.overridden_parameters

    @property
    def resolved(self) -> Mapping[str, object]:
        return self.resolved_parameters

    @property
    def capability_version(self) -> int | str | None:
        return self.capability_manifest_version

    def to_dict(self) -> dict[str, object]:
        payload: dict[str, object] = {
            "generation_id": self.generation_id,
            "provider": self.provider,
            "model": self.model,
            "prompt": self.prompt,
            "operation": self.operation,
            "submitted_parameters": _json_value(self.submitted_parameters),
            "overridden_parameters": _json_value(self.overridden_parameters),
            "resolved_parameters": _json_value(self.resolved_parameters),
            "model_revision": self.model_revision,
            "seed": _json_value(self.seed),
            "reference_asset_ids": list(self.reference_asset_ids),
            "lora_selections": _json_value(self.lora_selections),
            "lora_weights": _json_value(self.lora_weights),
            "radiance_job_id": self.radiance_job_id,
            "job_id": self.radiance_job_id,
            "client_submission_id": self.client_submission_id,
            "capability_manifest_version": self.capability_manifest_version,
            "generated_at": self.generated_at,
            "generation_timestamp": self.generated_at,
            "output_filename": self.output_filename,
            "media_metadata": _json_value(self.media_metadata),
            "project_id": self.project_id,
            "status": self.status,
        }
        return payload

    @classmethod
    def from_dict(cls, payload: Mapping[str, object]) -> GenerationManifest:
        if not isinstance(payload, Mapping):
            raise TypeError("generation manifest payload must be a mapping")
        generation_id = payload.get("generation_id")
        if not isinstance(generation_id, str):
            raise ValueError("generation manifest payload is missing an ID")
        references = payload.get("reference_asset_ids", ())
        if not isinstance(references, (list, tuple)):
            references = ()
        job_id = payload.get("radiance_job_id", payload.get("job_id"))
        version = payload.get("capability_manifest_version")
        generated_at = payload.get("generated_at", payload.get("generation_timestamp", time.time()))
        if isinstance(generated_at, bool) or not isinstance(generated_at, (int, float)):
            generated_at = time.time()
        return cls(
            generation_id=generation_id,
            provider=str(payload.get("provider", "radiance")),
            model=str(payload.get("model", "")),
            prompt=str(payload.get("prompt", "")),
            operation=str(payload.get("operation", "image")),
            submitted_parameters=_mapping_payload(payload.get("submitted_parameters")),
            overridden_parameters=_mapping_payload(payload.get("overridden_parameters")),
            resolved_parameters=_mapping_payload(payload.get("resolved_parameters")),
            model_revision=(
                str(payload["model_revision"]) if payload.get("model_revision") is not None else None
            ),
            seed=payload.get("seed"),
            reference_asset_ids=tuple(str(item) for item in references),
            lora_selections=_mapping_payload(payload.get("lora_selections")),
            lora_weights=_mapping_payload(payload.get("lora_weights")),
            radiance_job_id=str(job_id) if job_id is not None else None,
            client_submission_id=(
                str(payload["client_submission_id"])
                if payload.get("client_submission_id") is not None
                else None
            ),
            capability_manifest_version=version if isinstance(version, (int, str)) else None,
            generated_at=float(generated_at),
            output_filename=(
                str(payload["output_filename"]) if payload.get("output_filename") is not None else None
            ),
            media_metadata=_mapping_payload(payload.get("media_metadata")),
            project_id=str(payload["project_id"]) if payload.get("project_id") is not None else None,
            status=str(payload.get("status", "queued")),
        )

    def save(self, path: str | Path) -> Path:
        destination = Path(path)
        _atomic_write_json(destination, self.to_dict())
        return destination

    def persist(self, path: str | Path) -> Path:
        return self.save(path)


def _mapping_payload(value: object) -> Mapping[str, object]:
    return dict(value) if isinstance(value, Mapping) else {}


@dataclass(frozen=True)
class GenerationQueueStatus:
    """Immutable, JSON-friendly view of active, pending, and retained jobs."""

    jobs: tuple[dict[str, object], ...] = ()
    active_jobs: tuple[dict[str, object], ...] = ()
    pending_jobs: tuple[dict[str, object], ...] = ()
    max_active: int = 1
    max_pending: int = 8
    instance_id: str | None = None

    @property
    def active_count(self) -> int:
        return len(self.active_jobs)

    @property
    def pending_count(self) -> int:
        return len(self.pending_jobs)

    @property
    def active(self) -> tuple[dict[str, object], ...]:
        return self.active_jobs

    @property
    def pending(self) -> tuple[dict[str, object], ...]:
        return self.pending_jobs

    @property
    def active_limit(self) -> int:
        return self.max_active

    @property
    def pending_limit(self) -> int:
        return self.max_pending

    def to_dict(self) -> dict[str, object]:
        return {
            "jobs": [dict(job) for job in self.jobs],
            "active": [dict(job) for job in self.active_jobs],
            "pending": [dict(job) for job in self.pending_jobs],
            "active_jobs": [dict(job) for job in self.active_jobs],
            "pending_jobs": [dict(job) for job in self.pending_jobs],
            "active_count": self.active_count,
            "pending_count": self.pending_count,
            "max_active": self.max_active,
            "max_pending": self.max_pending,
            "active_limit": self.max_active,
            "pending_limit": self.max_pending,
            "instance_id": self.instance_id,
            "instanceId": self.instance_id,
        }

    def __getitem__(self, key: str) -> object:
        return self.to_dict()[key]


class QueueFullError(RuntimeError):
    """The explicitly bounded pending queue has no free slot."""

    def __init__(self, generation_id: str, *, max_active: int, max_pending: int) -> None:
        self.generation_id = generation_id
        self.max_active = max_active
        self.max_pending = max_pending
        super().__init__(
            f"Radiance generation queue is full (active limit {max_active}, "
            f"pending limit {max_pending})"
        )


@dataclass
class _QueueEntry:
    request: RadianceGenerationRequest
    manifest: GenerationManifest
    status: str = "queued"
    progress: float = 0.0
    job_id: str | None = None
    error: str | None = None
    task: asyncio.Task[None] | None = None
    cancel_requested: bool = False
    cancellation_pending: bool = False
    created_at: float = field(default_factory=time.time)
    updated_at: float = field(default_factory=time.time)
    completed_events: list[RadianceDeliveryEvent] = field(default_factory=list)
    seen_events: set[int] = field(default_factory=set)
    output_paths: list[Path] = field(default_factory=list)
    raw_job: Mapping[str, object] = field(default_factory=dict)
    image_finalized: bool = False
    on_event: EventCallback | None = None

    def to_dict(self) -> dict[str, object]:
        return {
            "generation_id": self.manifest.generation_id,
            "job_id": self.job_id,
            "radiance_job_id": self.job_id,
            "status": self.status,
            "progress": self.progress,
            "error": self.error,
            "operation": self.request.operation,
            "model": self.request.model,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
            "output_filename": self.manifest.output_filename,
            "manifest": self.manifest.to_dict(),
        }


class GenerationQueue:
    """FIFO scheduler with one active generation by default.

    ``enqueue`` and ``cancel`` are synchronous by contract.  Execution tasks
    are created on the current asyncio loop when one is running; callers that
    enqueue outside a loop can invoke :meth:`start` or :meth:`wait` later.
    """

    def __init__(
        self,
        provider: object | None = None,
        *,
        max_active: int = 1,
        max_pending: int = 8,
        active_limit: int | None = None,
        pending_limit: int | None = None,
        output_dir: str | Path | None = None,
        manifest_dir: str | Path | None = None,
        state_path: str | Path | None = None,
        poll_interval: float = 0.25,
        instance_id: str | None = None,
    ) -> None:
        if active_limit is not None:
            max_active = active_limit
        if pending_limit is not None:
            max_pending = pending_limit
        if isinstance(max_active, bool) or not isinstance(max_active, int) or max_active < 1:
            raise ValueError("max_active must be a positive integer")
        if isinstance(max_pending, bool) or not isinstance(max_pending, int) or max_pending < 0:
            raise ValueError("max_pending must be a non-negative integer")
        if isinstance(poll_interval, bool) or not isinstance(poll_interval, (int, float)):
            raise TypeError("poll_interval must be numeric")
        if poll_interval < 0:
            raise ValueError("poll_interval must be non-negative")
        self.provider = provider
        self.max_active = max_active
        self.max_pending = max_pending
        self.output_dir = Path(output_dir) if output_dir is not None else None
        self.manifest_dir = Path(manifest_dir) if manifest_dir is not None else None
        self.state_path = Path(state_path) if state_path is not None else None
        self.poll_interval = float(poll_interval)
        self._instance_id = instance_id
        self._entries: dict[str, _QueueEntry] = {}
        self._pending: deque[str] = deque()
        self._active: set[str] = set()
        self._tasks: set[asyncio.Task[None]] = set()
        self._cancellation_tasks: set[asyncio.Task[None]] = set()
        self._listeners: list[EventCallback] = []
        self._closed = False
        self._loading_state = False
        self._load_state()

    def _get_provider(self) -> object:
        if self.provider is None:
            from .provider import get_radiance_provider

            self.provider = get_radiance_provider()
        return self.provider

    def _current_instance_id(self) -> str | None:
        if self._instance_id is not None:
            return self._instance_id
        try:
            from services.generation_delivery.service import get_backend_instance_id

            return get_backend_instance_id()
        except ImportError:
            return None

    def add_listener(self, callback: EventCallback) -> Callable[[], None]:
        self._listeners.append(callback)

        def unsubscribe() -> None:
            if callback in self._listeners:
                self._listeners.remove(callback)

        return unsubscribe

    def contains(self, generation_id: str) -> bool:
        if generation_id in self._entries:
            return True
        return any(entry.job_id == generation_id for entry in self._entries.values())

    def _entry_for(self, generation_id: str) -> _QueueEntry | None:
        entry = self._entries.get(generation_id)
        if entry is not None:
            return entry
        return next((entry for entry in self._entries.values() if entry.job_id == generation_id), None)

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
        if not isinstance(request, RadianceGenerationRequest):
            raise TypeError("request must be a RadianceGenerationRequest")
        generation_id = generation_id or uuid.uuid4().hex
        if generation_id in self._entries:
            raise ValueError(f"generation ID already exists: {generation_id}")
        if len(self._active) >= self.max_active and len(self._pending) >= self.max_pending:
            raise QueueFullError(
                generation_id, max_active=self.max_active, max_pending=self.max_pending
            )

        if overridden_parameters is None:
            overridden_parameters = getattr(request, "overridden_parameters", {})
        if client_submission_id is None:
            client_submission_id = getattr(request, "client_submission_id", None)
        if capability_manifest_version is None:
            capability_manifest_version = getattr(request, "capability_manifest_version", None)
        parameters = dict(request.parameters)
        manifest = GenerationManifest(
            generation_id=generation_id,
            model=request.model,
            prompt=request.prompt,
            operation=request.operation,
            submitted_parameters=parameters,
            overridden_parameters=dict(overridden_parameters or {}),
            seed=parameters.get("seed"),
            reference_asset_ids=tuple(reference.asset_id for reference in request.references),
            lora_selections={
                str(key): value
                for key, value in parameters.items()
                if "lora" in str(key).lower()
            },
            lora_weights={
                str(key): value
                for key, value in parameters.items()
                if "lora" in str(key).lower() and "weight" in str(key).lower()
            },
            client_submission_id=client_submission_id,
            capability_manifest_version=capability_manifest_version,
            project_id=project_id,
            status="queued",
        )
        entry = _QueueEntry(request=request, manifest=manifest, on_event=on_event)
        self._entries[generation_id] = entry
        self._pending.append(generation_id)
        self._persist_state()
        self._schedule()
        return generation_id

    def _schedule(self) -> None:
        if self._closed:
            return
        # Activate queued entries synchronously so queue limits and snapshots
        # do not depend on a task getting its first event-loop turn.
        while self._pending and len(self._active) < self.max_active:
            generation_id = self._pending.popleft()
            entry = self._entries.get(generation_id)
            if entry is None or entry.status in TERMINAL_GENERATION_STATES:
                continue
            self._active.add(generation_id)
            entry.status = "submitting"
            entry.manifest.status = entry.status
            entry.updated_at = time.time()
            try:
                loop = asyncio.get_running_loop()
            except RuntimeError:
                # A later start/wait call schedules this already-active entry.
                continue
            if entry.task is None or entry.task.done():
                task = loop.create_task(self._execute(entry))
                entry.task = task
                self._tasks.add(task)
                task.add_done_callback(self._task_done)
        self._persist_state()

    def _task_done(self, task: asyncio.Task[None]) -> None:
        self._tasks.discard(task)
        # Retrieve exceptions even though _execute normally handles them.
        exception = None
        if not task.cancelled():
            exception = task.exception()
            if exception is not None:
                logger.warning("Radiance generation task failed: %s", exception)
        # A task cancelled before its first coroutine turn never enters
        # _execute/finally.  Finalize it here so its active slot is released.
        for entry in self._entries.values():
            if entry.task is not task or entry.manifest.generation_id not in self._active:
                continue
            if entry.cancellation_pending:
                break
            if entry.status not in TERMINAL_GENERATION_STATES:
                entry.status = "failed"
                entry.manifest.status = entry.status
                entry.error = str(exception) if exception is not None else entry.error
            self._finalize_entry(entry)
            break

    def _request_cancellation(self, entry: _QueueEntry) -> bool:
        """Start provider cancellation and report whether it is still pending."""

        provider = self._get_provider()
        cancel = getattr(provider, "cancel_direct", None) or getattr(provider, "cancel", None)
        if cancel is None:
            return False
        target = entry.job_id or entry.manifest.generation_id
        try:
            result = cancel(target)
        except (KeyError, RuntimeError):
            # Cancellation is best-effort for an orphaned provider job. The
            # local generation is already in its cancelled state.
            return False
        if not inspect.isawaitable(result):
            return False

        async def await_cancellation() -> None:
            error: str | None = None
            try:
                await result
            except asyncio.CancelledError:
                error = "Radiance cancellation was interrupted"
            except Exception as exc:
                error = str(exc)
                logger.debug("Radiance cancellation failed", exc_info=True)
            finally:
                await self._complete_cancellation(entry, error)

        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            # A synchronous caller outside an event loop still gets the local
            # cancellation; there is no loop on which to await HTTP.
            if inspect.iscoroutine(result):
                result.close()
            return False
        entry.cancellation_pending = True
        task = loop.create_task(await_cancellation())
        self._cancellation_tasks.add(task)
        task.add_done_callback(self._cancellation_tasks.discard)
        return True

    async def _complete_cancellation(self, entry: _QueueEntry, error: str | None) -> None:
        entry.cancellation_pending = False
        if error is not None:
            entry.status = "failed"
            entry.manifest.status = entry.status
            entry.error = f"Radiance cancellation failed: {error}"
            entry.updated_at = time.time()
            await self._emit(
                entry,
                self._event(entry, "failed", error=entry.error),
                allow_terminal=True,
            )
        if entry.task is not None and not entry.task.done():
            entry.task.cancel()
        else:
            self._finalize_entry(entry)

    def _emit_from_sync(self, entry: _QueueEntry, event: RadianceDeliveryEvent) -> None:
        """Fan out a cancellation without changing the synchronous API."""

        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            self._emit_nowait(entry, event)
            return
        task = loop.create_task(self._emit(entry, event))
        self._cancellation_tasks.add(task)
        task.add_done_callback(self._cancellation_tasks.discard)

    def cancel(self, generation_id: str) -> None:
        entry = self._entry_for(generation_id)
        if entry is None:
            raise KeyError(generation_id)
        if entry.status in TERMINAL_GENERATION_STATES:
            return
        entry.cancel_requested = True
        if generation_id in self._pending or entry.manifest.generation_id in self._pending:
            try:
                self._pending.remove(entry.manifest.generation_id)
            except ValueError:
                pass
            entry.status = "cancelled"
            entry.manifest.status = entry.status
            entry.error = "Generation cancelled by user"
            entry.updated_at = time.time()
            self._emit_from_sync(entry, self._event(entry, "cancelled", error=entry.error))
            self._finalize_entry(entry)
            return

        # Keep the entry in _active until provider cancellation is confirmed,
        # so a replacement cannot overlap the old Radiance request.
        cancellation_pending = self._request_cancellation(entry)
        entry.status = "cancelled"
        entry.manifest.status = entry.status
        entry.error = "Generation cancelled by user"
        entry.updated_at = time.time()
        self._emit_from_sync(entry, self._event(entry, "cancelled", error=entry.error))
        if cancellation_pending:
            return
        if entry.task is not None and not entry.task.done():
            entry.task.cancel()
        else:
            self._finalize_entry(entry)

    def _event(
        self,
        entry: _QueueEntry,
        status: str,
        *,
        event_name: str | None = None,
        data: Mapping[str, object] | None = None,
        error: str | None = None,
        progress: float | None = None,
        job_id: str | None = None,
    ) -> RadianceDeliveryEvent:
        return RadianceDeliveryEvent(
            generation_id=entry.manifest.generation_id,
            status=normalize_generation_status(status),
            event=event_name or normalize_generation_status(status),
            data=data or {},
            job_id=job_id if job_id is not None else entry.job_id,
            progress=progress,
            error=error,
        )

    async def _emit(
        self,
        entry: _QueueEntry,
        event: RadianceDeliveryEvent,
        *,
        collect_completed: bool = True,
        allow_terminal: bool = False,
    ) -> None:
        event_status = normalize_generation_status(event.status)
        # Finalization can discover that a provider-level success had no
        # downloadable file. Only that explicit finalization path may replace
        # a retained success; late provider events still cannot reopen it.
        terminal_transition = (
            allow_terminal
            and entry.status == "succeeded"
            and event_status in {"downloading", "failed", "output_unavailable", "interrupted"}
        )
        terminal_retained = entry.status in TERMINAL_GENERATION_STATES and not terminal_transition
        if terminal_retained:
            # Once a terminal state is recorded, late provider events may carry
            # completed image data for preservation but cannot change the state.
            status = entry.status
        else:
            status = event_status
            if entry.cancel_requested and status in {"interrupted", "failed"}:
                status = "cancelled"
            if entry.cancel_requested and entry.status == "cancelled" and event_status != "cancelled":
                # A late provider event may carry a completed image, but it cannot
                # resurrect a generation the user already cancelled.
                status = "cancelled"
        entry.status = status
        entry.manifest.status = status
        entry.updated_at = time.time()
        if event.job_id is not None:
            entry.job_id = event.job_id
            entry.manifest.radiance_job_id = event.job_id
        if event.progress is not None:
            entry.progress = max(0.0, min(1.0, event.progress))
        if event.error is not None and not (terminal_retained and event_status != status):
            entry.error = event.error
        if event.data:
            entry.raw_job = dict(event.data)
            resolved = self._resolved_parameters(event.data)
            if resolved:
                entry.manifest.resolved_parameters = MappingProxyType(
                    {**dict(entry.manifest.resolved_parameters), **resolved}
                )
            revision = self._model_revision(event.data)
            if revision is not None and entry.manifest.model_revision is None:
                entry.manifest.model_revision = revision
        if (
            collect_completed
            and event_status in {"completed", "succeeded"}
            and entry.request.operation != "video"
        ):
            entry.completed_events.append(event)
        self._persist_state()
        # Forward the same terminal state that is retained internally.  This
        # prevents a late provider event from reopening an SSE response or a
        # frontend job after shutdown has already settled it.  Include the
        # manifest after all event-driven provenance and output updates so the
        # browser can persist the exact values used for the delivered asset.
        event_name = event.event if status == event.status else status
        delivery_event = RadianceDeliveryEvent(
            generation_id=event.generation_id,
            status=status,
            event=event_name,
            data={**event.data, "manifest": entry.manifest.to_dict()},
            job_id=event.job_id,
            progress=event.progress,
            error=event.error,
        )
        callbacks = ([entry.on_event] if entry.on_event is not None else []) + list(self._listeners)
        for callback in callbacks:
            try:
                result = callback(delivery_event)
                if inspect.isawaitable(result):
                    await result
            except Exception:
                # A disconnected browser must not change the provider result.
                logger.debug("Generation event listener failed", exc_info=True)

    @staticmethod
    def _resolved_parameters(data: Mapping[str, object]) -> Mapping[str, object]:
        for key in ("resolved_parameters", "resolvedParams", "resolved"):
            value = data.get(key)
            if isinstance(value, Mapping):
                return value
        nested = data.get("job")
        if isinstance(nested, Mapping):
            return GenerationQueue._resolved_parameters(nested)
        return {}

    @staticmethod
    def _model_revision(data: Mapping[str, object]) -> str | None:
        """Read a revision only when Radiance actually reports one."""

        for key in (
            "model_revision",
            "modelRevision",
            "revision",
            "server_version",
            "serverVersion",
        ):
            value = data.get(key)
            if isinstance(value, bool):
                continue
            if isinstance(value, (str, int)) and str(value).strip():
                return str(value)
        for key in ("job", "model", "data"):
            nested = data.get(key)
            if isinstance(nested, Mapping):
                revision = GenerationQueue._model_revision(nested)
                if revision is not None:
                    return revision
        return None

    async def _handle_provider_event(
        self, entry: _QueueEntry, event: RadianceDeliveryEvent
    ) -> None:
        entry.seen_events.add(id(event))
        if entry.cancel_requested and normalize_generation_status(event.status) in {
            "interrupted",
            "failed",
        }:
            return
        await self._emit(entry, event)

    async def _set_capability_version(self, entry: _QueueEntry) -> None:
        provider = self._get_provider()
        get_capabilities = getattr(provider, "get_capabilities", None)
        manifest = None
        if entry.manifest.capability_manifest_version is None:
            if get_capabilities is None:
                entry.manifest.capability_manifest_version = 1
            else:
                manifest = await get_capabilities(entry.request.model)
                entry.manifest.capability_manifest_version = getattr(manifest, "schema_version", 1)
        if entry.manifest.model_revision is None and get_capabilities is not None:
            if manifest is None:
                manifest = await get_capabilities(entry.request.model)
            revision = getattr(manifest, "model_revision", None) or getattr(
                manifest, "server_version", None
            )
            if revision is not None:
                entry.manifest.model_revision = str(revision)

    async def _execute(self, entry: _QueueEntry) -> None:
        provider = self._get_provider()
        try:
            await self._set_capability_version(entry)
            if entry.cancel_requested:
                return
            callback = lambda event: self._handle_provider_event(entry, event)
            kwargs: dict[str, object] = {"generation_id": entry.manifest.generation_id, "on_event": callback}
            if entry.manifest.project_id is not None:
                kwargs["project_id"] = entry.manifest.project_id
            generate = getattr(provider, "generate")
            try:
                signature = inspect.signature(generate)
                accepts_kwargs = any(
                    parameter.kind is inspect.Parameter.VAR_KEYWORD
                    for parameter in signature.parameters.values()
                )
                if not accepts_kwargs:
                    kwargs = {
                        key: value for key, value in kwargs.items() if key in signature.parameters
                    }
            except (TypeError, ValueError):
                pass
            result = await generate(entry.request, **kwargs)
            events = list(result or [])
            for event in events:
                if id(event) not in entry.seen_events:
                    await self._handle_provider_event(entry, event)
            if entry.cancel_requested:
                return
            if entry.request.operation == "video":
                await self._continue_video(entry, events)
            else:
                await self._finish_image(entry)
        except asyncio.CancelledError:
            if not entry.cancel_requested:
                await self._emit(
                    entry,
                    self._event(
                        entry,
                        "interrupted",
                        error="Generation was interrupted by the backend",
                    ),
                )
        except (httpx.TransportError, asyncio.IncompleteReadError) as exc:
            status = "interrupted" if entry.request.operation != "video" else "failed"
            await self._emit(entry, self._event(entry, status, error=str(exc)))
        except Exception as exc:
            # HTTP status errors and local finalization failures are failed
            # generations; only transport interruption is marked interrupted.
            await self._emit(entry, self._event(entry, "failed", error=str(exc)))
        finally:
            if entry.request.operation != "video" and (
                entry.completed_events or entry.status not in TERMINAL_GENERATION_STATES
            ):
                await self._finish_image(entry)
            elif (
                entry.request.operation == "video"
                and entry.status in {"completed", "succeeded"}
                and not entry.output_paths
            ):
                # A provider can report succeeded before the queue has a
                # downloadable file. Finalize that state exactly once instead
                # of allowing the terminal-state early return to skip it.
                if entry.job_id is None:
                    await self._emit(
                        entry,
                        self._event(
                            entry,
                            "output_unavailable",
                            error="Radiance video completed without a job ID",
                        ),
                        allow_terminal=True,
                    )
                else:
                    await self._download_video(entry)
            elif entry.status not in TERMINAL_GENERATION_STATES:
                await self._emit(
                    entry,
                    self._event(
                        entry,
                        "failed",
                        error=entry.error or "Generation ended without a terminal result",
                    ),
                )
            self._finalize_entry(entry)

    async def _continue_video(
        self, entry: _QueueEntry, events: list[RadianceDeliveryEvent]
    ) -> None:
        if entry.status in TERMINAL_GENERATION_STATES:
            return
        job_id = entry.job_id or next((event.job_id for event in events if event.job_id), None)
        if not job_id:
            raise RuntimeError("Radiance video submission did not return a job ID")
        entry.job_id = job_id
        entry.manifest.radiance_job_id = job_id
        if entry.status in {"completed", "succeeded"}:
            await self._download_video(entry)
            return
        provider = self._get_provider()
        client = getattr(provider, "client")
        while entry.status not in TERMINAL_GENERATION_STATES:
            await asyncio.sleep(self.poll_interval)
            try:
                raw_job = await client.get_video(job_id)
            except httpx.HTTPStatusError as exc:
                status = "output_unavailable" if exc.response.status_code in {404, 410} else "failed"
                await self._emit(entry, self._event(entry, status, error=str(exc)))
                return
            if isinstance(raw_job, Mapping):
                raw_job = RadianceVideoJob.from_mapping(raw_job)
            if not isinstance(raw_job, RadianceVideoJob):
                raise TypeError("Radiance video poll returned an invalid job")
            event = normalize_video_event(entry.manifest.generation_id, raw_job)
            # Polling is a provider operation too; keep the legacy registry in
            # sync when the provider exposes its small update seam.
            record_event = getattr(provider, "record_event", None)
            if record_event is not None:
                record_event(event)
            await self._handle_provider_event(entry, event)
            if entry.status in {"completed", "succeeded"}:
                await self._download_video(entry)
                return
            if entry.status in TERMINAL_GENERATION_STATES:
                return

    async def _download_video(self, entry: _QueueEntry) -> None:
        if entry.cancel_requested or entry.job_id is None:
            return
        await self._emit(
            entry,
            self._event(entry, "downloading", progress=1.0),
            allow_terminal=True,
        )
        provider = self._get_provider()
        client = getattr(provider, "client")
        output_dir = self.output_dir
        if output_dir is None:
            from config import RUNTIME_ROOT

            output_dir = RUNTIME_ROOT / "radiance" / "outputs"
            self.output_dir = output_dir
        output_dir.mkdir(parents=True, exist_ok=True)
        filename = self._output_filename(entry, entry.raw_job, ".mp4")
        destination = self._output_destination(entry, filename)
        destination.parent.mkdir(parents=True, exist_ok=True)
        temporary = destination.parent / f".{destination.name}.{uuid.uuid4().hex}.tmp"
        try:
            result = await client.download_video(entry.job_id, temporary)
            downloaded = Path(result) if result is not None else temporary
            if downloaded != temporary:
                if not downloaded.is_file():
                    raise FileNotFoundError(str(downloaded))
                os.replace(downloaded, temporary)
            if not temporary.is_file():
                raise FileNotFoundError(f"Radiance download did not create {temporary}")
            os.replace(temporary, destination)
        except httpx.HTTPStatusError as exc:
            status = "output_unavailable" if exc.response.status_code in {404, 410} else "failed"
            await self._emit(
                entry, self._event(entry, status, error=str(exc)), allow_terminal=True
            )
            return
        except (FileNotFoundError, OSError) as exc:
            status = "output_unavailable" if isinstance(exc, FileNotFoundError) else "failed"
            await self._emit(
                entry, self._event(entry, status, error=str(exc)), allow_terminal=True
            )
            return
        finally:
            temporary.unlink(missing_ok=True)

        entry.output_paths.append(destination)
        metadata = self._media_metadata(destination)
        entry.manifest.output_filename = destination.name
        entry.manifest.media_metadata = MappingProxyType(
            {**dict(entry.manifest.media_metadata), **metadata}
        )
        await self._emit(
            entry,
            self._event(
                entry,
                "succeeded",
                event_name="succeeded",
                data=metadata,
                progress=1.0,
            ),
        )
        self._persist_manifest(entry)

    def _output_destination(self, entry: _QueueEntry, filename: str) -> Path:
        """Keep provider names while isolating every generation's files."""

        output_dir = self.output_dir
        if output_dir is None:
            output_dir = Path(tempfile.gettempdir()) / "vlo-radiance"
        return output_dir / entry.manifest.generation_id / filename

    def _output_filename(
        self,
        entry: _QueueEntry,
        data: Mapping[str, object],
        default_suffix: str,
    ) -> str:
        filename: str | None = None
        for key in ("output_filename", "filename", "content_filename", "name"):
            value = data.get(key)
            if isinstance(value, str) and value.strip():
                filename = Path(value).name
                break
        if filename is None:
            filename = f"{entry.manifest.generation_id}{default_suffix}"
        return filename

    @staticmethod
    def _media_metadata(path: Path) -> dict[str, object]:
        return {
            "filename": path.name,
            "path": str(path),
            "mime_type": mimetypes.guess_type(path.name)[0] or "application/octet-stream",
            "size_bytes": path.stat().st_size,
        }

    async def _finish_image(self, entry: _QueueEntry) -> None:
        if entry.request.operation == "video" or entry.image_finalized:
            return
        entry.image_finalized = True
        # A stream can fail after one or more completed images. Finalize only
        # completed events; partial previews never become output files.
        terminal_before = entry.status in TERMINAL_GENERATION_STATES
        finalized = 0
        for index, event in enumerate(entry.completed_events, start=1):
            if await self._finalize_image_event(entry, event, index):
                finalized += 1
        if not terminal_before and entry.status not in TERMINAL_GENERATION_STATES:
            if entry.completed_events and finalized == len(entry.completed_events):
                await self._emit(entry, self._event(entry, "succeeded", progress=1.0))
            elif entry.completed_events:
                # Every completed event must produce a file before the job can
                # be called successful, even when a provider omitted content.
                await self._emit(
                    entry,
                    self._event(
                        entry,
                        "output_unavailable",
                        error="Radiance completed image did not produce a finalized file",
                    ),
                    allow_terminal=True,
                )
            else:
                await self._emit(
                    entry,
                    self._event(
                        entry,
                        "interrupted",
                        error="Radiance image stream ended without a completed image",
                    ),
                )
        elif terminal_before and entry.completed_events:
            # The terminal provider event was delivered before the completed
            # image was finalized. Notify the browser again without changing
            # the retained terminal state so its manifest includes the output.
            await self._emit(
                entry,
                self._event(
                    entry,
                    entry.status,
                    event_name=entry.status,
                    progress=entry.progress,
                    error=entry.error,
                ),
                collect_completed=False,
            )
        self._persist_manifest(entry)

    async def _finalize_image_event(
        self, entry: _QueueEntry, event: RadianceDeliveryEvent, index: int
    ) -> bool:
        data = event.data
        encoded = data.get("b64_json", data.get("b64"))
        content: bytes | None = None
        if isinstance(encoded, str):
            if encoded.startswith("data:") and "," in encoded:
                encoded = encoded.split(",", 1)[1]
            content = base64.b64decode(encoded, validate=True)
        elif isinstance(encoded, bytes):
            content = encoded
        filename = self._output_filename(entry, data, ".png")
        destination = self._output_destination(entry, filename)
        if destination in entry.output_paths or destination.exists():
            path = Path(filename)
            filename = f"{path.stem}-{index}{path.suffix}"
            destination = self._output_destination(entry, filename)
        destination.parent.mkdir(parents=True, exist_ok=True)
        if content is not None:
            _atomic_write_bytes(destination, content)
        elif isinstance(data.get("url"), str) and data["url"]:
            # The real client exposes its HTTP transport for URL outputs. A
            # lightweight fake can instead provide a download_image method.
            provider = self._get_provider()
            client = getattr(provider, "client", None)
            download = getattr(client, "download_image", None)
            if download is None:
                await self._emit(
                    entry,
                    self._event(
                        entry,
                        "output_unavailable",
                        error=f"No image downloader is available for {filename}",
                    ),
                    allow_terminal=True,
                )
                return False
            try:
                result = await download(data["url"], destination)
                downloaded = Path(result) if result is not None else destination
                if downloaded != destination:
                    if not downloaded.is_file():
                        raise FileNotFoundError(str(downloaded))
                    os.replace(downloaded, destination)
            except httpx.HTTPStatusError as exc:
                status = (
                    "output_unavailable"
                    if exc.response.status_code in {404, 410}
                    else "failed"
                )
                await self._emit(
                    entry, self._event(entry, status, error=str(exc)), allow_terminal=True
                )
                return False
            except OSError as exc:
                status = "output_unavailable" if isinstance(exc, FileNotFoundError) else "failed"
                await self._emit(
                    entry, self._event(entry, status, error=str(exc)), allow_terminal=True
                )
                return False
        if not destination.is_file():
            await self._emit(
                entry,
                self._event(
                    entry,
                    "output_unavailable",
                    error=f"Radiance completed image did not produce {filename}",
                    data={"provider_payload": _json_value(data)},
                ),
                allow_terminal=True,
            )
            return False

        entry.output_paths.append(destination)
        metadata = self._media_metadata(destination)
        if index == 1:
            entry.manifest.output_filename = filename
        outputs = list(entry.manifest.media_metadata.get("outputs", []))
        outputs.append(metadata)
        entry.manifest.media_metadata = MappingProxyType(
            {**dict(entry.manifest.media_metadata), "outputs": outputs}
        )
        return True

    def _finalize_entry(self, entry: _QueueEntry) -> None:
        if entry.cancellation_pending:
            return
        generation_id = entry.manifest.generation_id
        self._active.discard(generation_id)
        if entry.status in TERMINAL_GENERATION_STATES:
            self._persist_manifest(entry)
        self._persist_state()
        self._schedule()

    def _persist_manifest(self, entry: _QueueEntry) -> None:
        if self.manifest_dir is None or entry.status not in TERMINAL_GENERATION_STATES:
            return
        entry.manifest.save(self.manifest_dir / f"{entry.manifest.generation_id}.json")

    def _request_payload(self, entry: _QueueEntry) -> dict[str, object]:
        request = entry.request
        return {
            "model": request.model,
            "prompt": request.prompt,
            "operation": request.operation,
            "parameters": _json_value(request.parameters),
            "references": [
                {"asset_id": item.asset_id, "kind": item.kind, "position": item.position}
                for item in request.references
            ],
            "resolved_media": [
                {
                    "asset_id": item.asset_id,
                    "kind": item.kind,
                    "path": str(item.path),
                    "media_type": item.media_type,
                    "filename": item.filename,
                    "position": item.position,
                }
                for item in request.resolved_media
            ],
        }

    def _entry_payload(self, entry: _QueueEntry) -> dict[str, object]:
        return {**entry.to_dict(), "request": self._request_payload(entry)}

    def _persist_state(self) -> None:
        if self.state_path is None or self._loading_state:
            return
        payload = {
            "instance_id": self._current_instance_id(),
            "jobs": [self._entry_payload(entry) for entry in self._entries.values()],
        }
        _atomic_write_json(self.state_path, payload)

    def _load_state(self) -> None:
        if self.state_path is None or not self.state_path.is_file():
            return
        self._loading_state = True
        try:
            payload = json.loads(self.state_path.read_text(encoding="utf-8"))
            records = payload.get("jobs", []) if isinstance(payload, Mapping) else []
            if not isinstance(records, list):
                return
            for record in records:
                if not isinstance(record, Mapping):
                    continue
                manifest_payload = record.get("manifest")
                if not isinstance(manifest_payload, Mapping):
                    continue
                try:
                    manifest = GenerationManifest.from_dict(manifest_payload)
                    request = self._request_from_payload(record.get("request"), manifest)
                    status = normalize_generation_status(
                        str(record.get("status", manifest.status))
                    )
                    if status not in TERMINAL_GENERATION_STATES:
                        status = "interrupted"
                    progress = float(record.get("progress", 0.0) or 0.0)
                    created_at = float(record.get("created_at", time.time()))
                    if not isfinite(progress) or not isfinite(created_at):
                        raise ValueError("queue timestamps and progress must be finite")
                    entry = _QueueEntry(
                        request=request,
                        manifest=manifest,
                        status=status,
                        progress=progress,
                        job_id=(str(record["job_id"]) if record.get("job_id") is not None else None),
                        error=(str(record["error"]) if record.get("error") is not None else None),
                        created_at=created_at,
                        updated_at=time.time(),
                    )
                except (TypeError, ValueError, KeyError, OverflowError):
                    logger.warning("Ignoring invalid Radiance queue state record", exc_info=True)
                    continue
                if status == "interrupted" and entry.error is None:
                    entry.error = "Backend restarted before generation completed"
                entry.manifest.status = status
                entry.manifest.radiance_job_id = entry.job_id
                self._entries[manifest.generation_id] = entry
        except (OSError, json.JSONDecodeError):
            logger.warning("Could not read Radiance queue state", exc_info=True)
        finally:
            self._loading_state = False
        # Persist the new instance's interrupted markers, but never schedule
        # any loaded request for automatic execution.
        self._persist_state()

    @staticmethod
    def _request_from_payload(
        payload: object, manifest: GenerationManifest
    ) -> RadianceGenerationRequest:
        if not isinstance(payload, Mapping):
            return RadianceGenerationRequest(
                model=manifest.model,
                prompt=manifest.prompt,
                operation=manifest.operation,
                parameters=manifest.submitted_parameters,
            )
        references = tuple(
            RadianceAssetReference(
                str(item.get("asset_id")),
                str(item.get("kind", "reference")),
                item.get("position"),
                item.get("options") or {},
            )
            for item in payload.get("references", [])
            if isinstance(item, Mapping) and item.get("asset_id") is not None
        )
        media = tuple(
            ResolvedRadianceMedia(
                asset_id=str(item["asset_id"]),
                kind=str(item.get("kind", "reference")),
                path=Path(str(item["path"])),
                media_type=str(item.get("media_type", "application/octet-stream")),
                filename=(str(item["filename"]) if item.get("filename") is not None else None),
                position=item.get("position"),
            )
            for item in payload.get("resolved_media", [])
            if isinstance(item, Mapping) and item.get("asset_id") is not None and item.get("path") is not None
        )
        parameters = payload.get("parameters", {})
        return RadianceGenerationRequest(
            model=str(payload.get("model", manifest.model)),
            prompt=str(payload.get("prompt", manifest.prompt)),
            operation=str(payload.get("operation", manifest.operation)),
            parameters=_mapping_payload(parameters),
            references=references,
            resolved_media=media,
        )

    def get_job(self, generation_id: str) -> dict[str, object] | None:
        entry = self._entry_for(generation_id)
        return entry.to_dict() if entry is not None else None

    def get_output_path(self, generation_id: str, filename: str) -> Path | None:
        """Resolve a finalized output without exposing arbitrary filesystem paths."""

        if not filename or filename in {".", ".."} or Path(filename).name != filename:
            return None
        entry = self._entry_for(generation_id)
        if entry is None:
            return None
        candidates = list(entry.output_paths)
        direct_path = entry.manifest.media_metadata.get("path")
        if isinstance(direct_path, str):
            candidates.append(Path(direct_path))
        media_outputs = entry.manifest.media_metadata.get("outputs", [])
        if isinstance(media_outputs, (list, tuple)):
            for item in media_outputs:
                if not isinstance(item, Mapping) or item.get("filename") != filename:
                    continue
                path = item.get("path")
                if isinstance(path, str):
                    candidates.append(Path(path))
        output_dir = self.output_dir
        if output_dir is None:
            from config import RUNTIME_ROOT

            output_dir = RUNTIME_ROOT / "radiance" / "outputs"
        try:
            output_root = output_dir.resolve()
        except OSError:
            return None
        candidates.append(output_dir / entry.manifest.generation_id / filename)
        candidates.append(output_dir / filename)
        for candidate in candidates:
            if candidate.name != filename:
                continue
            try:
                if candidate.is_symlink():
                    continue
                resolved = candidate.resolve()
            except OSError:
                continue
            if resolved.is_symlink() or not resolved.is_file():
                continue
            # Manifest metadata is persisted, but it is not an authorization
            # to serve an arbitrary path on the host filesystem.
            if not resolved.is_relative_to(output_root):
                continue
            return resolved
        return None

    def get_manifest(self, generation_id: str) -> GenerationManifest | None:
        entry = self._entry_for(generation_id)
        return entry.manifest if entry is not None else None

    def list_jobs(self) -> list[dict[str, object]]:
        return [entry.to_dict() for entry in self._entries.values()]

    def snapshot(self) -> GenerationQueueStatus:
        jobs = tuple(entry.to_dict() for entry in self._entries.values())
        active = tuple(
            self._entries[generation_id].to_dict()
            for generation_id in self._entries
            if generation_id in self._active
        )
        pending = tuple(
            self._entries[generation_id].to_dict() for generation_id in self._pending
        )
        return GenerationQueueStatus(
            jobs=jobs,
            active_jobs=active,
            pending_jobs=pending,
            max_active=self.max_active,
            max_pending=self.max_pending,
            instance_id=self._current_instance_id(),
        )

    def interrupt_unfinished(self) -> None:
        """Mark every unfinished generation interrupted; never resubmit it."""

        for entry in list(self._entries.values()):
            if entry.status in TERMINAL_GENERATION_STATES:
                continue
            if entry.manifest.generation_id in self._pending:
                try:
                    self._pending.remove(entry.manifest.generation_id)
                except ValueError:
                    pass
            entry.cancel_requested = False
            entry.status = "interrupted"
            entry.manifest.status = entry.status
            entry.error = entry.error or "Backend restarted before generation completed"
            entry.updated_at = time.time()
            if entry.task is not None and not entry.task.done():
                entry.task.cancel()
            else:
                self._active.discard(entry.manifest.generation_id)
                self._emit_from_sync(
                    entry, self._event(entry, "interrupted", error=entry.error)
                )
                self._persist_manifest(entry)
        self._persist_state()

    def _emit_nowait(self, entry: _QueueEntry, event: RadianceDeliveryEvent) -> None:
        # State shutdown is synchronous.  Update the retained record even when
        # there is no running loop for the async listener fan-out.
        entry.status = event.status
        entry.manifest.status = event.status
        entry.error = event.error
        entry.updated_at = time.time()

    async def wait(self) -> None:
        """Wait until all currently queued and active work has settled."""

        self._schedule()
        while True:
            tasks = [task for task in self._tasks if not task.done()]
            if not tasks:
                if not self._active and not self._pending:
                    return
                await asyncio.sleep(0)
                continue
            await asyncio.gather(*tasks, return_exceptions=True)

    async def start(self) -> None:
        self._closed = False
        await self.wait()

    async def aclose(self) -> None:
        self._closed = True
        self.interrupt_unfinished()
        tasks = list(self._tasks) + list(self._cancellation_tasks)
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._persist_state()

    async def aenter(self) -> GenerationQueue:
        return self

    async def aexit(self, *_exc: object) -> None:
        await self.aclose()


__all__ = [
    "ACTIVE_GENERATION_STATES",
    "GENERATION_STATES",
    "GenerationManifest",
    "GenerationQueue",
    "GenerationQueueStatus",
    "QueueFullError",
    "TERMINAL_GENERATION_STATES",
    "normalize_generation_status",
]
