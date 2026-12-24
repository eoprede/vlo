"""Opt-in acceptance tests for the VLO client against deployed Radiance."""

from __future__ import annotations

import asyncio
import base64
import json
import os
import tempfile
import uuid
import urllib.parse
from collections.abc import Awaitable, Callable, Mapping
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
from services.radiance.requests import (
    RadianceAssetReference,
    RadianceGenerationRequest,
    RadianceImageEvent,
    ResolvedRadianceMedia,
)

RADIANCE_URL = os.environ.get("RADIANCE_URL")
RADIANCE_API_KEY = os.environ.get("RADIANCE_API_KEY")
IMAGE_MODEL = "qwen-image-2.1-iq8r"
VIDEO_MODEL = "minimax-h3-ref2va"
TERMINAL_VIDEO_STATES = {
    "completed",
    "succeeded",
    "failed",
    "cancelled",
    "canceled",
    "expired",
    "output_unavailable",
}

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
    response_hook: Callable[[httpx.Response], Awaitable[None]] | None = None,
    timeout_seconds: float = 600.0,
):
    timeout = httpx.Timeout(timeout_seconds, connect=10.0)
    hooks: dict[str, list[object]] = {}
    if request_hook is not None:
        hooks["request"] = [request_hook]
    if response_hook is not None:
        hooks["response"] = [response_hook]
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


async def _preload_model(
    http: httpx.AsyncClient, client: RadianceClient, model: str, root: Path
) -> bool:
    """Use asynchronous admin loading when available, then poll model state."""

    artifact: dict[str, object] = {"model": model, "attempts": []}
    encoded = urllib.parse.quote(model, safe="")
    try:
        response = await http.post(
            f"/admin/models/{encoded}/load", params={"wait": "0"}
        )
        if response.status_code in {401, 403, 404, 405}:
            artifact["admin_unavailable"] = {
                "status": response.status_code,
                "body": response.text,
            }
            return False
        assert response.status_code in {200, 202}, response.text
        artifact["admin_response"] = response.text
        deadline = asyncio.get_running_loop().time() + float(
            os.environ.get("RADIANCE_LIVE_PRELOAD_TIMEOUT", "120")
        )
        while True:
            entry = await _model_entry(client, model)
            artifact["attempts"].append(entry)
            _save_json(root / "preload.json", artifact)
            if entry.get("error"):
                raise AssertionError(f"model {model!r} failed to load: {entry}")
            if entry.get("state") in {"resident", "ready", "loaded", "parked"}:
                return True
            if asyncio.get_running_loop().time() >= deadline:
                raise TimeoutError(f"model {model!r} did not finish loading")
            await asyncio.sleep(1)
    finally:
        _save_json(root / "preload.json", artifact)


def _lifecycle_image_request(model: str) -> RadianceGenerationRequest:
    return RadianceGenerationRequest(
        model=model,
        prompt="cold initialization and model swap probe",
        parameters={
            "stream": False,
            "num_inference_steps": 2,
            "size": "768x448",
        },
    )


def _lifecycle_video_request(reference: Path, model: str = VIDEO_MODEL) -> RadianceGenerationRequest:
    reference_asset = RadianceAssetReference("lifecycle-reference", "reference")
    return RadianceGenerationRequest(
        model=model,
        prompt="cold initialization and model swap probe",
        operation="video",
        parameters={
            "seconds": 6,
            "size": "768x448",
            "num_inference_steps": 2,
        },
        references=(reference_asset,),
        resolved_media=(
            ResolvedRadianceMedia(
                reference_asset.asset_id,
                reference_asset.kind,
                reference,
                "image/png",
            ),
        ),
    )


async def _submit_lifecycle_image(
    client: RadianceClient,
    request: RadianceGenerationRequest,
    root: Path,
    label: str,
) -> None:
    events = [event async for event in client.generate_image(request)]
    _save_json(
        root / f"{label}-events.json",
        [{"event": event.event, "data": dict(event.data)} for event in events],
    )
    errors = [event for event in events if event.event == "error"]
    assert not errors, errors
    assert any(event.event.endswith("completed") for event in events), events


async def _wait_for_model_state(
    client: RadianceClient, model: str, expected: str, timeout: float = 60
) -> None:
    deadline = asyncio.get_running_loop().time() + timeout
    while True:
        entry = await _model_entry(client, model)
        if entry.get("state") == expected:
            return
        if asyncio.get_running_loop().time() >= deadline:
            raise TimeoutError(f"model {model!r} did not reach state {expected!r}")
        await asyncio.sleep(1)


async def _ensure_cold_model(
    client: RadianceClient,
    target: str,
    displacement_model: str,
    root: Path,
) -> None:
    """Use a real request to displace a resident model when admin is unavailable."""

    current = await _model_entry(client, target)
    if current.get("state") == "cold":
        return
    label = f"{target}-displacement"
    if displacement_model == VIDEO_MODEL:
        reference = root / f"{label}.png"
        _write_png(reference, (50, 100, 180))
        await _submit_lifecycle_video(
            client,
            _lifecycle_video_request(reference, displacement_model),
            root,
            label,
        )
    else:
        await _submit_lifecycle_image(
            client,
            _lifecycle_image_request(displacement_model),
            root,
            label,
        )
    await _wait_for_model_state(client, target, "cold")


def _assert_model_transition(
    before: dict[str, object], after: dict[str, object], model: str
) -> None:
    before_loads = before.get("loads", 0)
    after_loads = after.get("loads", 0)
    assert type(before_loads) is int and type(after_loads) is int
    assert after.get("state") != before.get("state") or after_loads > before_loads, (
        f"model {model!r} had no load/state transition: before={before}, after={after}"
    )


async def _submit_lifecycle_video(
    client: RadianceClient,
    request: RadianceGenerationRequest,
    root: Path,
    label: str = "swap-video",
) -> None:
    job = await asyncio.wait_for(
        client.create_video(request),
        timeout=float(os.environ.get("RADIANCE_LIVE_VIDEO_SUBMIT_TIMEOUT", "120")),
    )
    assert job.raw.get("model") == request.model, dict(job.raw)
    deadline = asyncio.get_running_loop().time() + float(
        os.environ.get("RADIANCE_LIVE_VIDEO_TIMEOUT", "300")
    )
    while job.status not in TERMINAL_VIDEO_STATES:
        assert asyncio.get_running_loop().time() < deadline, (
            f"video {job.id} did not finish before the lifecycle timeout"
        )
        await asyncio.sleep(2)
        job = await client.get_video(job.id)
    _save_json(
        root / f"{label}.json",
        {"id": job.id, "status": job.status, "raw": dict(job.raw)},
    )
    assert job.status in {"completed", "succeeded"}, dict(job.raw)


def _request_metadata(request: RadianceGenerationRequest) -> dict[str, object]:
    return {
        "model": request.model,
        "prompt": request.prompt,
        "operation": request.operation,
        "parameters": dict(request.parameters),
    }


async def _refresh_with_optional_load(
    provider: RadianceProvider,
    http: httpx.AsyncClient,
    client: RadianceClient,
    model: str,
    root: Path,
    submit: Callable[[], Awaitable[None]],
):
    """Refresh capabilities and always exercise a real generation submission."""

    try:
        manifest = await provider.refresh_capabilities(model, load_model=True)
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code not in {401, 403, 404, 405}:
            raise
        _save_json(
            root / "admin-load-error.json",
            {"status": exc.response.status_code, "body": exc.response.text},
        )
    else:
        status = provider.last_model_load.get(model, {})
        if status.get("status") not in {"unauthorized", "unavailable"}:
            await submit()
            return manifest
        _save_json(root / "admin-load-error.json", status)
    preloaded = await _preload_model(http, client, model, root)
    manifest = await provider.refresh_capabilities(model, load_model=False)
    if not preloaded:
        _save_json(
            root / "submission-load.json",
            {"model": model, "submission_required": True},
        )
    await submit()
    return manifest


def _save_event_image(event: RadianceImageEvent, destination: Path) -> None:
    encoded = event.data.get("b64_json")
    assert isinstance(encoded, str) and encoded, event.data
    destination.write_bytes(base64.b64decode(encoded))
    with Image.open(destination) as image:
        image.verify()


@pytest.mark.anyio
async def test_qwen_image_generation_streams_partial_and_completed_images() -> None:
    root = _artifact_dir("image-generation")
    request = RadianceGenerationRequest(
        model=IMAGE_MODEL,
        prompt="a lighthouse beside a calm sea at sunset",
        parameters={
            "stream": True,
            "partial_images": 1,
            "num_inference_steps": 4,
            "size": "768x448",
        },
    )
    events: list[RadianceImageEvent] = []
    try:
        async with _clients() as (http, client):
            await _preload_model(http, client, IMAGE_MODEL, root)
            events = [event async for event in client.generate_image(request)]
            for event in events:
                if event.event.endswith(".partial_image") and not (root / "partial.png").exists():
                    _save_event_image(event, root / "partial.png")
                if event.event.endswith(".completed") and not (root / "completed.png").exists():
                    _save_event_image(event, root / "completed.png")
    finally:
        _save_json(
            root / "request.json",
            {
                "request": _request_metadata(request),
                "events": [
                    {"event": event.event, "data": dict(event.data)} for event in events
                ],
            },
        )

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
    references = (
        RadianceAssetReference("first", "edit_image"),
        RadianceAssetReference("second", "edit_image"),
    )
    media = tuple(
        ResolvedRadianceMedia(
            reference.asset_id,
            reference.kind,
            path,
            "image/png",
        )
        for reference, path in zip(references, (first, second))
    )
    request = RadianceGenerationRequest(
        model=IMAGE_MODEL,
        prompt="combine both references into one quiet landscape",
        operation="edit",
        parameters={
            "stream": False,
            "num_inference_steps": 4,
            "size": "768x448",
        },
        references=references,
        resolved_media=media,
    )
    recorded: list[httpx.Request] = []

    async def record(request: httpx.Request) -> None:
        await request.aread()
        recorded.append(request)

    try:
        async with _clients(record) as (http, client):
            await _preload_model(http, client, IMAGE_MODEL, root)
            events = [event async for event in client.generate_image(request)]
            completed = next(
                (event for event in events if event.event.endswith(".completed")), None
            )
            assert completed is not None, events
            _save_event_image(completed, root / "edited.png")
        edit_requests = [
            item for item in recorded if item.url.path == "/v1/images/edits"
        ]
        assert edit_requests, "the edit request was not recorded"
        multipart = edit_requests[0].content.decode("latin-1")
        assert multipart.count('name="image"') == 2
        assert multipart.index(f'filename="{first.name}"') < multipart.index(
            f'filename="{second.name}"'
        )
        _save_json(
            root / "request.json",
            {"request": _request_metadata(request), "files": [first.name, second.name]},
        )
    finally:
        if not (root / "request.json").exists():
            _save_json(root / "request.json", {"request": _request_metadata(request)})


@pytest.mark.anyio
async def test_image_stream_cancellation_closes_the_connection() -> None:
    root = _artifact_dir("image-cancellation")
    request = RadianceGenerationRequest(
        model=IMAGE_MODEL,
        prompt="a slow cinematic panorama with many preview frames",
        parameters={
            "stream": True,
            "partial_images": 1,
            "num_inference_steps": 20,
            "size": "768x448",
        },
    )
    response_started = asyncio.Event()
    closed = False
    cancel_requested = False
    events: list[RadianceImageEvent] = []

    async def mark_response(response: httpx.Response) -> None:
        if response.request.url.path == "/v1/images/generations":
            response_started.set()

    try:
        async with _clients(response_hook=mark_response) as (http, client):
            await _preload_model(http, client, IMAGE_MODEL, root)

            async def consume() -> None:
                nonlocal closed
                try:
                    async for event in client.generate_image(request):
                        events.append(event)
                finally:
                    closed = True

            task = asyncio.create_task(consume())
            await asyncio.wait_for(response_started.wait(), timeout=180)
            cancel_requested = task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass
        assert cancel_requested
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
    finally:
        _save_json(
            root / "request.json",
            {
                "request": _request_metadata(request),
                "cancel_requested": cancel_requested,
                "closed": closed,
                "events": [event.event for event in events],
            },
        )


@pytest.mark.anyio
async def test_capability_refresh_is_separate_from_cold_model_initialization() -> None:
    root = _artifact_dir("capability-bootstrap")
    clear_capability_manifest_cache()
    try:
        async with _clients() as (http, client):
            provider = RadianceProvider(client=client)
            await _ensure_cold_model(
                client, IMAGE_MODEL, VIDEO_MODEL, root
            )
            before = await _model_entry(client, IMAGE_MODEL)
            assert before.get("state") == "cold", before
            _save_json(root / "models-before.json", before)
            clear_capability_manifest_cache()
            manifest = await provider.refresh_capabilities(IMAGE_MODEL)
            after_refresh = await _model_entry(client, IMAGE_MODEL)
            assert after_refresh.get("state") == before.get("state")
            assert after_refresh.get("loads") == before.get("loads")

            async def submit_cold_initialization() -> None:
                await _submit_lifecycle_image(
                    client,
                    _lifecycle_image_request(IMAGE_MODEL),
                    root,
                    "cold-initialization",
                )

            manifest = await _refresh_with_optional_load(
                provider,
                http,
                client,
                IMAGE_MODEL,
                root,
                submit_cold_initialization,
            )
            after_initialization = await _model_entry(client, IMAGE_MODEL)
            _assert_model_transition(before, after_initialization, IMAGE_MODEL)
            _save_json(
                root / "initialization-transition.json",
                {"before": before, "after": after_initialization},
            )
            assert manifest.model == IMAGE_MODEL
            before_second_refresh = await _model_entry(client, IMAGE_MODEL)
            await provider.refresh_capabilities(IMAGE_MODEL)
            after_second_refresh = await _model_entry(client, IMAGE_MODEL)
            assert after_second_refresh.get("state") == before_second_refresh.get("state")
            assert after_second_refresh.get("loads") == before_second_refresh.get("loads")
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
        async with _clients() as (http, client):
            provider = RadianceProvider(client=client)
            await _ensure_cold_model(
                client, IMAGE_MODEL, VIDEO_MODEL, root
            )
            first_before = await _model_entry(client, IMAGE_MODEL)
            assert first_before.get("state") == "cold", first_before

            async def submit_first_model() -> None:
                await _submit_lifecycle_image(
                    client,
                    _lifecycle_image_request(IMAGE_MODEL),
                    root,
                    "swap-first",
                )

            first = await _refresh_with_optional_load(
                provider,
                http,
                client,
                IMAGE_MODEL,
                root,
                submit_first_model,
            )
            first_after = await _model_entry(client, IMAGE_MODEL)
            _assert_model_transition(first_before, first_after, IMAGE_MODEL)
            _save_json(
                root / "first-transition.json",
                {"before": first_before, "after": first_after},
            )
            assert get_cached_capability_manifest(IMAGE_MODEL) is first
            _save_json(
                root / "first-capabilities.json",
                {"model": first.model, "parameters": [item.name for item in first.parameters]},
            )

            reference = root / "swap-reference.png"
            _write_png(reference, (50, 100, 180))
            video_request = _lifecycle_video_request(reference)
            await _ensure_cold_model(client, VIDEO_MODEL, IMAGE_MODEL, root)
            second_before = await _model_entry(client, VIDEO_MODEL)
            assert second_before.get("state") == "cold", second_before

            async def submit_second_model() -> None:
                await _submit_lifecycle_video(client, video_request, root)

            second = await _refresh_with_optional_load(
                provider,
                http,
                client,
                VIDEO_MODEL,
                root,
                submit_second_model,
            )
            second_after = await _model_entry(client, VIDEO_MODEL)
            _assert_model_transition(second_before, second_after, VIDEO_MODEL)
            _save_json(
                root / "second-transition.json",
                {"before": second_before, "after": second_after},
            )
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
