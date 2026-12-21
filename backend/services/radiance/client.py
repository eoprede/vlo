"""Async HTTP and SSE transport for the Radiance API."""

from __future__ import annotations

import asyncio
import json
import os
import tempfile
import urllib.parse
from collections.abc import AsyncIterator, Mapping
from contextlib import ExitStack
from pathlib import Path

import httpx

from .capabilities import (
    cache_capability_manifest,
    get_cached_capability_manifest,
    normalize_capability_manifest,
)
from .requests import (
    RadianceGenerationRequest,
    RadianceImageEvent,
    RadianceVideoJob,
    ResolvedRadianceMedia,
    build_image_request,
    build_video_request,
)
from .types import RadianceCapabilityManifest

_DEFAULT_BASE_URL = "http://192.168.1.110:8000"


def _json_default(value: object) -> object:
    if isinstance(value, Mapping):
        return dict(value)
    if isinstance(value, Path):
        return str(value)
    raise TypeError(f"value of type {type(value).__name__} is not JSON serializable")


def _multipart_value(value: object) -> str:
    if isinstance(value, str):
        return value
    return json.dumps(value, default=_json_default, separators=(",", ":"))


class RadianceClient:
    """Small async client; an injected httpx client keeps tests offline."""

    def __init__(
        self,
        base_url: str = _DEFAULT_BASE_URL,
        *,
        api_key: str | None = None,
        http_client: httpx.AsyncClient | None = None,
        timeout: float = 60.0,
    ) -> None:
        if not isinstance(base_url, str) or not base_url.strip():
            raise ValueError("Radiance base URL must be a non-empty string")
        self.base_url = base_url.strip().rstrip("/")
        self._owns_client = http_client is None
        if http_client is None:
            http_client = httpx.AsyncClient(
                base_url=self.base_url,
                timeout=httpx.Timeout(timeout, connect=min(10.0, timeout)),
            )
        self._client = http_client
        if api_key:
            self._client.headers["Authorization"] = f"Bearer {api_key}"

    async def __aenter__(self) -> RadianceClient:
        return self

    async def __aexit__(self, *_exc: object) -> None:
        await self.aclose()

    async def aclose(self) -> None:
        if self._owns_client:
            await self._client.aclose()

    @staticmethod
    def _response_mapping(response: httpx.Response) -> dict[str, object]:
        response.raise_for_status()
        try:
            payload = response.json()
        except (ValueError, json.JSONDecodeError) as exc:
            raise ValueError("Radiance returned a non-JSON response") from exc
        if not isinstance(payload, Mapping):
            raise ValueError("Radiance returned a non-object JSON response")
        return dict(payload)

    async def list_models(self) -> list[dict[str, object]]:
        response = await self._client.get("/v1/models")
        response.raise_for_status()
        try:
            payload = response.json()
        except (ValueError, json.JSONDecodeError) as exc:
            raise ValueError("Radiance returned a non-JSON model list") from exc

        if isinstance(payload, Mapping):
            data = payload.get("data", payload.get("models"))
        elif isinstance(payload, list):
            data = payload
        else:
            data = None
        if not isinstance(data, (list, tuple)):
            raise ValueError("Radiance model list is missing a data array")
        models: list[dict[str, object]] = []
        for item in data:
            if not isinstance(item, Mapping):
                raise ValueError("Radiance model entries must be objects")
            models.append(dict(item))
        return models

    async def load_model(self, model: str) -> dict[str, object]:
        """Explicitly initialize a model through Radiance's admin API."""

        encoded_model = urllib.parse.quote(model, safe="")
        response = await self._client.post(f"/admin/models/{encoded_model}/load")
        response.raise_for_status()
        if not response.content:
            return {}
        try:
            payload = response.json()
        except (ValueError, json.JSONDecodeError):
            return {"response": response.text}
        if isinstance(payload, Mapping):
            return dict(payload)
        return {"response": payload}

    async def get_capabilities(self, model: str) -> RadianceCapabilityManifest:
        cached = get_cached_capability_manifest(model)
        if cached is not None:
            return cached
        models = await self.list_models()
        raw = next(
            (
                item
                for item in models
                if item.get("id") == model or item.get("name") == model
            ),
            None,
        )
        if raw is None:
            raise ValueError(f"Radiance model {model!r} was not found")
        try:
            manifest = normalize_capability_manifest(model, raw)
        except (TypeError, ValueError) as exc:
            raise ValueError(
                f"capability manifest unavailable for model {model!r}: {exc}"
            ) from exc
        cache_capability_manifest(manifest)
        return manifest

    def _transport_kwargs(
        self, payload: Mapping[str, object], stack: ExitStack
    ) -> dict[str, object]:
        data: dict[str, object] = {}
        files: list[tuple[str, object]] = []

        def add_file(field_name: str, value: ResolvedRadianceMedia | Path | bytes) -> None:
            if isinstance(value, bytes):
                files.append(
                    (field_name, (f"{field_name}.bin", value, "application/octet-stream"))
                )
            elif isinstance(value, ResolvedRadianceMedia):
                handle = stack.enter_context(value.path.open("rb"))
                files.append(
                    (
                        field_name,
                        (value.filename or value.path.name, handle, value.media_type),
                    )
                )
            else:
                handle = stack.enter_context(value.open("rb"))
                files.append((field_name, (value.name, handle, "application/octet-stream")))

        for field_name, value in payload.items():
            if isinstance(value, (ResolvedRadianceMedia, Path, bytes)):
                add_file(field_name, value)
            elif (
                isinstance(value, (list, tuple))
                and value
                and all(isinstance(item, (ResolvedRadianceMedia, bytes)) for item in value)
            ):
                for item in value:
                    add_file(field_name, item)
            else:
                data[field_name] = value
        if not files:
            return {"json": payload}
        return {
            "data": {name: _multipart_value(value) for name, value in data.items()},
            "files": files,
        }

    @staticmethod
    def _image_event(
        payload: object, event_name: str | None = None
    ) -> RadianceImageEvent:
        if not isinstance(payload, Mapping):
            return RadianceImageEvent(event_name or "message", {"value": payload})
        data = dict(payload)
        event = event_name or data.get("event") or data.get("type") or data.get("status")
        if not isinstance(event, str) or not event.strip():
            if data.get("error") is not None:
                event = "error"
            elif data.get("done") is True or data.get("completed") is True:
                event = "completed"
            elif data.get("partial") is True:
                event = "partial"
            else:
                event = "message"
        if event in {"done", "[DONE]"}:
            event = "completed"
        return RadianceImageEvent(event, data)

    async def _image_stream(
        self, response: httpx.Response, *, edit: bool = False
    ) -> AsyncIterator[RadianceImageEvent]:
        content_type = response.headers.get("content-type", "")
        if "text/event-stream" not in content_type.lower():
            body = await response.aread()
            if not body:
                return
            try:
                payload = json.loads(body)
            except (ValueError, json.JSONDecodeError) as exc:
                raise ValueError("Radiance returned an invalid image response") from exc
            if isinstance(payload, Mapping) and isinstance(payload.get("data"), list):
                completed_event = "image_edit.completed" if edit else "image_generation.completed"
                for item in payload["data"]:
                    event_name = (
                        "error"
                        if isinstance(item, Mapping) and item.get("error") is not None
                        else completed_event
                    )
                    yield self._image_event(item, event_name)
                return
            yield self._image_event(payload)
            return

        event_name: str | None = None
        data_lines: list[str] = []
        async for line in response.aiter_lines():
            if not line:
                if data_lines:
                    raw_data = "\n".join(data_lines)
                    if raw_data.strip() != "[DONE]":
                        try:
                            payload = json.loads(raw_data)
                        except (ValueError, json.JSONDecodeError) as exc:
                            raise ValueError("Radiance returned invalid image SSE data") from exc
                        yield self._image_event(payload, event_name)
                    data_lines = []
                    event_name = None
                continue
            if line.startswith(":"):
                continue
            if line.startswith("event:"):
                event_name = line[len("event:") :].strip()
                continue
            if line.startswith("data:"):
                data_lines.append(line[len("data:") :].lstrip())
        if data_lines:
            raw_data = "\n".join(data_lines)
            if raw_data.strip() != "[DONE]":
                try:
                    payload = json.loads(raw_data)
                except (ValueError, json.JSONDecodeError) as exc:
                    raise ValueError("Radiance returned invalid image SSE data") from exc
                yield self._image_event(payload, event_name)

    async def generate_image(
        self, request: RadianceGenerationRequest
    ) -> AsyncIterator[RadianceImageEvent]:
        manifest = await self.get_capabilities(request.model)
        payload = build_image_request(request, manifest)
        is_edit = request.operation == "edit" or bool(request.resolved_media)
        endpoint = "/v1/images/edits" if is_edit else "/v1/images/generations"
        with ExitStack() as stack:
            kwargs = self._transport_kwargs(payload, stack)
            async with self._client.stream("POST", endpoint, **kwargs) as response:
                response.raise_for_status()
                async for event in self._image_stream(response, edit=is_edit):
                    yield event

    async def create_video(self, request: RadianceGenerationRequest) -> RadianceVideoJob:
        manifest = await self.get_capabilities(request.model)
        payload = build_video_request(request, manifest)
        with ExitStack() as stack:
            kwargs = self._transport_kwargs(payload, stack)
            response = await self._client.post("/v1/videos", **kwargs)
        return RadianceVideoJob.from_mapping(self._response_mapping(response))

    async def get_video(self, job_id: str) -> RadianceVideoJob:
        response = await self._client.get(f"/v1/videos/{job_id}")
        return RadianceVideoJob.from_mapping(self._response_mapping(response))

    async def cancel_video(
        self, job_id: str, *, poll_interval: float = 0.1, timeout: float = 30.0
    ) -> None:
        response = await self._client.delete(f"/v1/videos/{job_id}")
        response.raise_for_status()
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout
        stopped_states = {
            "cancelled",
            "canceled",
            "failed",
            "error",
            "expired",
            "completed",
            "succeeded",
            "done",
            "stopped",
            "interrupted",
            "output_unavailable",
        }
        while True:
            try:
                job = await self.get_video(job_id)
            except httpx.HTTPStatusError as exc:
                if exc.response.status_code in {404, 410}:
                    return
                raise
            if job.status.strip().lower().replace("-", "_") in stopped_states:
                return
            if loop.time() >= deadline:
                raise TimeoutError(
                    f"Radiance video {job_id} did not stop within {timeout} seconds"
                )
            await asyncio.sleep(poll_interval)

    async def download_video(self, job_id: str, destination: Path) -> Path:
        destination = Path(destination)
        destination.parent.mkdir(parents=True, exist_ok=True)
        temporary: Path | None = None
        try:
            async with self._client.stream(
                "GET", f"/v1/videos/{job_id}/content"
            ) as response:
                response.raise_for_status()
                with tempfile.NamedTemporaryFile(
                    mode="wb",
                    dir=destination.parent,
                    prefix=f".{destination.name}.",
                    suffix=".tmp",
                    delete=False,
                ) as output:
                    temporary = Path(output.name)
                    async for chunk in response.aiter_bytes():
                        output.write(chunk)
                os.replace(temporary, destination)
                temporary = None
            return destination
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)

    async def download_image(self, source: str, destination: Path) -> Path:
        """Download a completed image through the same atomic file boundary."""

        destination = Path(destination)
        destination.parent.mkdir(parents=True, exist_ok=True)
        temporary: Path | None = None
        try:
            async with self._client.stream("GET", source) as response:
                response.raise_for_status()
                with tempfile.NamedTemporaryFile(
                    mode="wb",
                    dir=destination.parent,
                    prefix=f".{destination.name}.",
                    suffix=".tmp",
                    delete=False,
                ) as output:
                    temporary = Path(output.name)
                    async for chunk in response.aiter_bytes():
                        output.write(chunk)
                os.replace(temporary, destination)
                temporary = None
            return destination
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)


__all__ = ["RadianceClient"]
