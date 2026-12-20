"""Opt-in acceptance tests for Radiance video jobs and downloads.

Submission uses the wire API directly so job acceptance remains independent of
optional capability metadata; polling, cancellation, and download use the VLO
client contract.
"""

from __future__ import annotations

import asyncio
import json
import os
import tempfile
import uuid
from collections.abc import Awaitable, Callable
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
import pytest
from PIL import Image

from services.radiance.client import RadianceClient
from services.radiance.requests import RadianceVideoJob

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


def _job_mapping(job: RadianceVideoJob) -> dict[str, object]:
    return {"id": job.id, "status": job.status, "progress": job.progress, "raw": dict(job.raw)}


@pytest.mark.anyio
async def test_ordered_video_references_and_cancellation() -> None:
    root = _artifact_dir("video-references")
    first = root / "first.png"
    second = root / "second.png"
    _write_png(first, (40, 140, 80))
    _write_png(second, (180, 80, 40))
    request_data = {
        "model": VIDEO_MODEL,
        "prompt": "two ordered reference pictures become one scene",
        "seconds": "1",
        "size": "1344x768",
        "task": "ref2va",
    }
    recorded: list[httpx.Request] = []

    async def record(request: httpx.Request) -> None:
        recorded.append(request)

    job_id: str | None = None
    try:
        async with _clients(record) as (http, client):
            try:
                with first.open("rb") as first_handle, second.open("rb") as second_handle:
                    response = await asyncio.wait_for(
                        http.post(
                            "/v1/videos",
                            data=request_data,
                            files=[
                                ("ref_image_1", (first.name, first_handle, "image/png")),
                                ("ref_image_2", (second.name, second_handle, "image/png")),
                            ],
                        ),
                        timeout=float(
                            os.environ.get("RADIANCE_LIVE_VIDEO_SUBMIT_TIMEOUT", "180")
                        ),
                    )
                body = await response.aread()
                (root / "submission.json").write_bytes(body)
                assert response.status_code == 200, body.decode("utf-8", errors="replace")
                payload = response.json()
                job_id = payload["id"]
                assert payload.get("task") == "ref2va"
                assert payload.get("refs") == ["ref_image_1", "ref_image_2"]
                assert recorded, "the multipart request was not recorded"
                multipart = recorded[0].content.decode("latin-1")
                (root / "multipart.txt").write_text(multipart, encoding="latin-1")
                assert multipart.index('name="ref_image_1"') < multipart.index(
                    'name="ref_image_2"'
                )
                assert multipart.index(f'filename="{first.name}"') < multipart.index(
                    f'filename="{second.name}"'
                )
                _save_json(root / "request.json", {"request": request_data, "job": payload})

                await client.cancel_video(job_id)
                try:
                    cancelled = await client.get_video(job_id)
                except httpx.HTTPStatusError as exc:
                    assert exc.response.status_code == 404, exc.response.text
                    _save_json(
                        root / "cancellation.json",
                        {"deleted": True, "status": exc.response.status_code},
                    )
                else:
                    assert cancelled.status in {"cancelled", "canceled", "failed"}
                    _save_json(root / "cancellation.json", _job_mapping(cancelled))
            finally:
                if job_id is not None:
                    try:
                        await client.cancel_video(job_id)
                    except httpx.HTTPError:
                        pass
    finally:
        if not (root / "request.json").exists():
            _save_json(root / "request.json", {"request": request_data})


@pytest.mark.anyio
@pytest.mark.skipif(
    os.environ.get("RADIANCE_LIVE_VIDEO") != "1",
    reason="expensive video generation requires RADIANCE_LIVE_VIDEO=1",
)
async def test_video_progress_completion_and_download() -> None:
    root = _artifact_dir("video-download")
    reference = root / "reference.png"
    _write_png(reference, (50, 100, 180))
    request_data = {
        "model": VIDEO_MODEL,
        "prompt": "a lighthouse in calm water",
        "seconds": "5",
        "size": "1344x768",
        "num_inference_steps": "30",
        "task": "ref2va",
    }
    job_id: str | None = None
    polls: list[dict[str, object]] = []
    try:
        async with _clients() as (http, client):
            try:
                with reference.open("rb") as handle:
                    response = await asyncio.wait_for(
                        http.post(
                            "/v1/videos",
                            data=request_data,
                            files=[("ref_image_1", (reference.name, handle, "image/png"))],
                        ),
                        timeout=float(
                            os.environ.get("RADIANCE_LIVE_VIDEO_SUBMIT_TIMEOUT", "180")
                        ),
                    )
                body = await response.aread()
                (root / "submission.json").write_bytes(body)
                assert response.status_code == 200, body.decode("utf-8", errors="replace")
                created = response.json()
                job_id = created["id"]
                polls.append(created)
                _save_json(root / "request.json", {"request": request_data, "job": created})

                deadline = asyncio.get_running_loop().time() + float(
                    os.environ.get("RADIANCE_LIVE_VIDEO_TIMEOUT", "900")
                )
                current = RadianceVideoJob.from_mapping(created)
                while current.status not in TERMINAL_STATES:
                    assert asyncio.get_running_loop().time() < deadline, (
                        f"video {job_id} did not finish before the live timeout"
                    )
                    await asyncio.sleep(float(os.environ.get("RADIANCE_LIVE_VIDEO_POLL_INTERVAL", "2")))
                    current = await client.get_video(job_id)
                    polls.append(_job_mapping(current))
                    _save_json(root / "polls.json", polls)

                assert current.status in {"completed", "succeeded"}, _job_mapping(current)
                assert current.progress == 100
                progress = [float(item["progress"]) for item in polls]
                assert progress == sorted(progress), progress
                destination = await client.download_video(job_id, root / "output.mp4")
                assert destination == root / "output.mp4"
                assert destination.stat().st_size > 1024
                _save_json(
                    root / "download.json",
                    {"job": _job_mapping(current), "path": str(destination), "bytes": destination.stat().st_size},
                )
            finally:
                if job_id is not None:
                    try:
                        await client.cancel_video(job_id)
                    except httpx.HTTPError:
                        pass
    finally:
        _save_json(root / "polls.json", polls)
        if not (root / "request.json").exists():
            _save_json(root / "request.json", {"request": request_data})
