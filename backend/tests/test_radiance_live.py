"""Opt-in acceptance tests against a deployed Radiance image API.

The wire tests deliberately use ``httpx`` directly because Radiance's model
cards can expose capability flags without a normalized parameter mapping.
The capability tests below still exercise VLO's real client/provider path.
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import tempfile
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
import pytest
from PIL import Image

from services.radiance.capabilities import (
    clear_capability_manifest_cache,
    get_cached_capability_manifest,
)
from services.radiance.client import RadianceClient
from services.radiance.provider import RadianceProvider
from services.radiance.requests import RadianceImageEvent

RADIANCE_URL = os.environ.get("RADIANCE_URL")
RADIANCE_API_KEY = os.environ.get("RADIANCE_API_KEY")
IMAGE_MODEL = "qwen-image-2.1"
VIDEO_MODEL = "minimax-h3-ref2va"

pytestmark = pytest.mark.skipif(
    not RADIANCE_URL, reason="RADIANCE_URL is not set; live Radiance tests are opt-in"
)


def _artifact_dir(label: str) -> Path:
    configured = os.environ.get("RADIANCE_LIVE_ARTIFACTS")
    if configured:
        root = Path(configured)
    elif os.name == "nt":
        root = Path.home() / "AppData" / "Local" / "Temp" / "opencode" / "radiance-live"
    else:
        root = Path(tempfile.gettempdir()) / "radiance-live"
    destination = root / f"{uuid.uuid4().hex[:10]}-{label}"
    destination.mkdir(parents=True, exist_ok=True)
    return destination


def _save_json(path: Path, value: object) -> None:
    path.write_text(json.dumps(value, indent=2, default=str), encoding="utf-8")


def _write_png(path: Path, color: tuple[int, int, int]) -> None:
    Image.new("RGB", (128, 128), color).save(path)


@asynccontextmanager
async def _clients(
    request_hook: Callable[[httpx.Request], Awaitable[None]] | None = None,
    timeout_seconds: float = 600.0,
):
    timeout = httpx.Timeout(timeout_seconds, connect=10.0)
    hooks = {"request": [request_hook]} if request_hook is not None else {}
    async with httpx.AsyncClient(
        base_url=RADIANCE_URL, timeout=timeout, event_hooks=hooks
    ) as http:
        if RADIANCE_API_KEY:
            http.headers["Authorization"] = f"Bearer {RADIANCE_API_KEY}"
        client = RadianceClient(
            RADIANCE_URL, api_key=RADIANCE_API_KEY, http_client=http
        )
        yield http, client


async def _model_entry(client: RadianceClient, model: str) -> dict[str, object]:
    models = await client.list_models()
    entry = next((item for item in models if item.get("id") == model), None)
    assert entry is not None, f"required model {model!r} is not installed"
    return entry


def _event(event_name: str | None, payload: object) -> RadianceImageEvent:
    if not isinstance(payload, Mapping):
        return RadianceImageEvent(event_name or "message", {"value": payload})
    data = dict(payload)
    name = event_name or data.get("type") or data.get("event") or data.get("status")
    if not isinstance(name, str) or not name.strip():
        name = "error" if data.get("error") is not None else "message"
    return RadianceImageEvent(name, data)


async def _sse_events(
    response: httpx.Response, raw_lines: list[str] | None = None
) -> AsyncIterator[RadianceImageEvent]:
    event_name: str | None = None
    data_lines: list[str] = []

    async for line in response.aiter_lines():
        if raw_lines is not None:
            raw_lines.append(line)
        if not line:
            if data_lines:
                raw_data = "\n".join(data_lines)
                if raw_data.strip() != "[DONE]":
                    yield _event(event_name, json.loads(raw_data))
                data_lines = []
                event_name = None
            continue
        if line.startswith(":"):
            continue
        if line.startswith("event:"):
            event_name = line[len("event:") :].strip()
        elif line.startswith("data:"):
            data_lines.append(line[len("data:") :].lstrip())
    if data_lines:
        raw_data = "\n".join(data_lines)
        if raw_data.strip() != "[DONE]":
            yield _event(event_name, json.loads(raw_data))


def _save_event_image(event: RadianceImageEvent, destination: Path) -> None:
    encoded = event.data.get("b64_json")
    assert isinstance(encoded, str) and encoded, event.data
    destination.write_bytes(base64.b64decode(encoded))
    with Image.open(destination) as image:
        image.verify()


@pytest.mark.anyio
async def test_qwen_image_generation_streams_partial_and_completed_images() -> None:
    root = _artifact_dir("image-generation")
    request = {
        "model": IMAGE_MODEL,
        "prompt": "a lighthouse beside a calm sea at sunset",
        "stream": True,
        "partial_images": 1,
    }
    events: list[RadianceImageEvent] = []
    raw_lines: list[str] = []
    status: int | None = None
    try:
        async with _clients() as (http, _client):
            async with http.stream("POST", "/v1/images/generations", json=request) as response:
                status = response.status_code
                if status != 200:
                    body = await response.aread()
                    raw_lines.append(body.decode("utf-8", errors="replace"))
                    assert status == 200, body.decode("utf-8", errors="replace")
                assert "text/event-stream" in response.headers.get("content-type", "")
                async for event in _sse_events(response, raw_lines):
                    events.append(event)
                    if event.event.endswith(".partial_image") and not (root / "partial.png").exists():
                        _save_event_image(event, root / "partial.png")
                    if event.event.endswith(".completed") and not (root / "completed.png").exists():
                        _save_event_image(event, root / "completed.png")
    finally:
        _save_json(
            root / "request.json",
            {
                "request": request,
                "status": status,
                "events": [
                    {"event": event.event, "data": dict(event.data)} for event in events
                ],
            },
        )
        (root / "response.sse").write_text("\n".join(raw_lines), encoding="utf-8")

    errors = [event for event in events if event.event == "error"]
    assert not errors, errors
    assert any(event.event.endswith(".partial_image") for event in events), events
    assert any(event.event.endswith(".completed") for event in events), events
    assert (root / "partial.png").is_file()
    assert (root / "completed.png").is_file()


@pytest.mark.anyio
async def test_qwen_image_editing_preserves_ordered_multipart_images() -> None:
    root = _artifact_dir("image-edit")
    first = root / "first.png"
    second = root / "second.png"
    _write_png(first, (180, 40, 40))
    _write_png(second, (40, 80, 180))
    request_data = {
        "model": IMAGE_MODEL,
        "prompt": "combine both references into one quiet landscape",
        "stream": "false",
    }
    recorded: list[httpx.Request] = []

    async def record(request: httpx.Request) -> None:
        recorded.append(request)

    try:
        async with _clients(record, timeout_seconds=180.0) as (http, _client):
            with first.open("rb") as first_handle, second.open("rb") as second_handle:
                response = await http.post(
                    "/v1/images/edits",
                    data=request_data,
                    files=[
                        ("image", (first.name, first_handle, "image/png")),
                        ("image", (second.name, second_handle, "image/png")),
                    ],
                )
            body = await response.aread()
            (root / "response.json").write_bytes(body)
            assert response.status_code == 200, body.decode("utf-8", errors="replace")
            payload = response.json()
            assert isinstance(payload.get("data"), list) and payload["data"]
            encoded = payload["data"][0].get("b64_json")
            assert isinstance(encoded, str) and encoded
            output = root / "edited.png"
            output.write_bytes(base64.b64decode(encoded))
            with Image.open(output) as image:
                image.verify()
        assert recorded, "the multipart request was not recorded"
        multipart = recorded[0].content.decode("latin-1")
        assert multipart.count('name="image"') == 2
        assert multipart.index(f'filename="{first.name}"') < multipart.index(
            f'filename="{second.name}"'
        )
        _save_json(
            root / "request.json",
            {"request": request_data, "files": [first.name, second.name]},
        )
    finally:
        if not (root / "request.json").exists():
            _save_json(root / "request.json", {"request": request_data})


@pytest.mark.anyio
async def test_image_stream_cancellation_closes_the_connection() -> None:
    root = _artifact_dir("image-cancellation")
    request = {
        "model": IMAGE_MODEL,
        "prompt": "a slow cinematic panorama with many preview frames",
        "stream": True,
        "partial_images": 1,
    }
    response_started = asyncio.Event()
    closed = False
    events: list[RadianceImageEvent] = []
    status: int | None = None

    async with _clients() as (http, _client):
        async def consume() -> None:
            nonlocal closed, status
            try:
                async with http.stream("POST", "/v1/images/generations", json=request) as response:
                    status = response.status_code
                    response_started.set()
                    if status != 200:
                        body = await response.aread()
                        assert status == 200, body.decode("utf-8", errors="replace")
                    async for event in _sse_events(response):
                        events.append(event)
            finally:
                closed = True

        task = asyncio.create_task(consume())
        await asyncio.wait_for(response_started.wait(), timeout=180)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    _save_json(
        root / "request.json",
        {"request": request, "status": status, "events": [event.event for event in events]},
    )
    assert closed
    errors: list[RadianceImageEvent] = []
    for event in events:
        if event.event != "error":
            continue
        error = event.data.get("error")
        if isinstance(error, Mapping) and error.get("code") in {"cancelled", "canceled"}:
            continue
        errors.append(event)
    assert not errors, errors


@pytest.mark.anyio
async def test_capability_refresh_is_separate_from_cold_model_initialization() -> None:
    root = _artifact_dir("capability-bootstrap")
    clear_capability_manifest_cache()
    try:
        async with _clients() as (_http, client):
            provider = RadianceProvider(client=client)
            before = await _model_entry(client, IMAGE_MODEL)
            _save_json(root / "models-before.json", before)
            if before.get("state") in {"cold", "failed"}:
                with pytest.raises(ValueError, match="capability manifest unavailable"):
                    await provider.refresh_capabilities(IMAGE_MODEL)
            try:
                manifest = await provider.refresh_capabilities(IMAGE_MODEL, load_model=True)
            except httpx.HTTPStatusError as exc:
                _save_json(
                    root / "load-error.json",
                    {"status": exc.response.status_code, "body": exc.response.text},
                )
                pytest.fail(
                    f"could not initialize {IMAGE_MODEL}: HTTP {exc.response.status_code} "
                    f"{exc.response.text}"
                )
            assert manifest.model == IMAGE_MODEL
            before_refresh = await _model_entry(client, IMAGE_MODEL)
            await provider.refresh_capabilities(IMAGE_MODEL)
            after_refresh = await _model_entry(client, IMAGE_MODEL)
            assert after_refresh.get("state") == before_refresh.get("state")
            assert after_refresh.get("loads") == before_refresh.get("loads")
            _save_json(
                root / "capabilities.json",
                {
                    "model": manifest.model,
                    "schema_version": manifest.schema_version,
                    "parameters": [parameter.name for parameter in manifest.parameters],
                },
            )
    finally:
        clear_capability_manifest_cache()


@pytest.mark.anyio
async def test_model_swap_invalidates_the_previous_capability_manifest() -> None:
    root = _artifact_dir("model-swap")
    clear_capability_manifest_cache()
    try:
        async with _clients() as (_http, client):
            provider = RadianceProvider(client=client)
            first = await provider.refresh_capabilities(IMAGE_MODEL, load_model=True)
            assert get_cached_capability_manifest(IMAGE_MODEL) is first
            _save_json(
                root / "first-capabilities.json",
                {"model": first.model, "parameters": [item.name for item in first.parameters]},
            )
            second = await provider.refresh_capabilities(VIDEO_MODEL, load_model=True)
            assert second.model == VIDEO_MODEL
            assert get_cached_capability_manifest(IMAGE_MODEL) is None
            assert get_cached_capability_manifest(VIDEO_MODEL) is second
            _save_json(
                root / "second-capabilities.json",
                {
                    "model": second.model,
                    "parameters": [item.name for item in second.parameters],
                    "previous_model_cached": get_cached_capability_manifest(IMAGE_MODEL) is not None,
                },
            )
    finally:
        clear_capability_manifest_cache()
