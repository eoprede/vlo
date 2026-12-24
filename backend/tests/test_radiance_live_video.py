"""Opt-in acceptance tests for VLO client video jobs and downloads."""

from __future__ import annotations

import asyncio
import json
import os
import tempfile
import uuid
import urllib.parse
from collections.abc import Awaitable, Callable
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
import pytest
from PIL import Image

from services.radiance.client import RadianceClient
from services.radiance.requests import (
    RadianceAssetReference,
    RadianceGenerationRequest,
    RadianceVideoJob,
    ResolvedRadianceMedia,
)

RADIANCE_URL = os.environ.get("RADIANCE_URL")
RADIANCE_API_KEY = os.environ.get("RADIANCE_API_KEY")
VIDEO_MODEL = "minimax-h3-ref2va"
TERMINAL_STATES = {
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
):
    # Each HTTP request has a finite timeout; the job itself is polled for up
    # to RADIANCE_LIVE_VIDEO_TIMEOUT rather than treating it as a chat request.
    timeout = httpx.Timeout(600.0, connect=10.0)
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


async def _preload_model(
    http: httpx.AsyncClient, client: RadianceClient, model: str, root: Path
) -> bool:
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


def _job_mapping(job: RadianceVideoJob) -> dict[str, object]:
    return {
        "id": job.id,
        "status": job.status,
        "progress": job.progress,
        "raw": dict(job.raw),
    }


def _request_metadata(request: RadianceGenerationRequest) -> dict[str, object]:
    return {
        "model": request.model,
        "prompt": request.prompt,
        "operation": request.operation,
        "parameters": dict(request.parameters),
    }


async def _create_video(
    client: RadianceClient, request: RadianceGenerationRequest
) -> RadianceVideoJob:
    return await asyncio.wait_for(
        client.create_video(request),
        timeout=float(os.environ.get("RADIANCE_LIVE_VIDEO_SUBMIT_TIMEOUT", "120")),
    )


async def _cancel_video_and_wait(
    http: httpx.AsyncClient, client: RadianceClient, job_id: str, root: Path
) -> None:
    """Delete a job and allow its final denoise step before model swapping."""

    await client.cancel_video(job_id)
    started = asyncio.get_running_loop().time()
    grace = float(os.environ.get("RADIANCE_LIVE_CANCELLATION_GRACE", "10"))
    deadline = started + float(os.environ.get("RADIANCE_LIVE_CANCELLATION_TIMEOUT", "90"))
    states: list[dict[str, object]] = []
    while True:
        try:
            job = await client.get_video(job_id)
        except httpx.HTTPStatusError as exc:
            if exc.response.status_code != 404:
                raise
            job = None
        else:
            states.append(_job_mapping(job))

        fleet: object = None
        response = await http.get("/admin/fleet")
        if response.status_code == 200:
            fleet = response.json()
        job_stopped = (
            job is None or job.status in {"cancelled", "canceled", "failed"}
        ) and (fleet is None or job_id not in json.dumps(fleet))
        elapsed = asyncio.get_running_loop().time() - started
        if job_stopped and elapsed >= grace:
            _save_json(
                root / "cancellation.json",
                {"job_id": job_id, "states": states, "fleet": fleet},
            )
            return
        if asyncio.get_running_loop().time() >= deadline:
            raise TimeoutError(f"video {job_id} did not stop after cancellation")
        await asyncio.sleep(1)


@pytest.mark.anyio
async def test_ordered_video_references_and_cancellation() -> None:
    root = _artifact_dir("video-references")
    first = root / "first.png"
    second = root / "second.png"
    _write_png(first, (40, 140, 80))
    _write_png(second, (180, 80, 40))
    references = (
        RadianceAssetReference("first", "reference"),
        RadianceAssetReference("second", "reference"),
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
        model=VIDEO_MODEL,
        prompt="two ordered reference pictures become one scene",
        operation="video",
        parameters={
            "seconds": 6,
            "size": "768x448",
            "num_inference_steps": 2,
        },
        references=references,
        resolved_media=media,
    )
    recorded: list[httpx.Request] = []

    async def record(request: httpx.Request) -> None:
        await request.aread()
        recorded.append(request)

    job: RadianceVideoJob | None = None
    try:
        async with _clients(record) as (http, client):
            try:
                await _preload_model(http, client, VIDEO_MODEL, root)
                job = await _create_video(client, request)
                assert job.raw.get("task") == "ref2va"
                assert job.raw.get("refs") == ["ref_image_1", "ref_image_2"]
                video_requests = [
                    item for item in recorded if item.url.path == "/v1/videos"
                ]
                assert video_requests, "the video request was not recorded"
                multipart = video_requests[0].content.decode("latin-1")
                (root / "multipart.txt").write_text(multipart, encoding="latin-1")
                assert multipart.index('name="ref_image_1"') < multipart.index(
                    'name="ref_image_2"'
                )
                assert multipart.index(f'filename="{first.name}"') < multipart.index(
                    f'filename="{second.name}"'
                )
                _save_json(
                    root / "request.json",
                    {"request": _request_metadata(request), "job": _job_mapping(job)},
                )
                await _cancel_video_and_wait(http, client, job.id, root)
            finally:
                if job is not None:
                    try:
                        await _cancel_video_and_wait(http, client, job.id, root)
                    except httpx.HTTPError:
                        pass
    finally:
        if not (root / "request.json").exists():
            _save_json(root / "request.json", {"request": _request_metadata(request)})


@pytest.mark.anyio
@pytest.mark.skipif(
    os.environ.get("RADIANCE_LIVE_VIDEO") != "1",
    reason="expensive video generation requires RADIANCE_LIVE_VIDEO=1",
)
async def test_video_progress_completion_and_download() -> None:
    root = _artifact_dir("video-download")
    reference = root / "reference.png"
    _write_png(reference, (50, 100, 180))
    reference_asset = RadianceAssetReference("reference", "reference")
    request = RadianceGenerationRequest(
        model=VIDEO_MODEL,
        prompt="a lighthouse in calm water",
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
    job: RadianceVideoJob | None = None
    polls: list[dict[str, object]] = []
    try:
        async with _clients() as (http, client):
            try:
                await _preload_model(http, client, VIDEO_MODEL, root)
                job = await _create_video(client, request)
                polls.append(_job_mapping(job))
                _save_json(
                    root / "request.json",
                    {"request": _request_metadata(request), "job": _job_mapping(job)},
                )

                deadline = asyncio.get_running_loop().time() + float(
                    os.environ.get("RADIANCE_LIVE_VIDEO_TIMEOUT", "1800")
                )
                current = job
                while current.status not in TERMINAL_STATES:
                    assert asyncio.get_running_loop().time() < deadline, (
                        f"video {job.id} did not finish before the live timeout"
                    )
                    await asyncio.sleep(
                        float(os.environ.get("RADIANCE_LIVE_VIDEO_POLL_INTERVAL", "5"))
                    )
                    current = await client.get_video(job.id)
                    polls.append(_job_mapping(current))
                    _save_json(root / "polls.json", polls)

                assert current.status in {"completed", "succeeded"}, _job_mapping(current)
                assert current.progress == 100
                progress = [float(item["progress"]) for item in polls]
                assert progress == sorted(progress), progress
                destination = await client.download_video(job.id, root / "output.mp4")
                assert destination == root / "output.mp4"
                assert destination.stat().st_size > 1024
                _save_json(
                    root / "download.json",
                    {
                        "job": _job_mapping(current),
                        "path": str(destination),
                        "bytes": destination.stat().st_size,
                    },
                )
            finally:
                if job is not None:
                    try:
                        await _cancel_video_and_wait(http, client, job.id, root)
                    except httpx.HTTPError:
                        pass
    finally:
        _save_json(root / "polls.json", polls)
        if not (root / "request.json").exists():
            _save_json(root / "request.json", {"request": _request_metadata(request)})
