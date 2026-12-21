from __future__ import annotations

import asyncio
import base64
import json
from pathlib import Path

import httpx
import pytest

from services.radiance.provider import RadianceDeliveryEvent
from services.radiance.requests import RadianceGenerationRequest


def _request(operation: str = "image", prompt: str = "prompt") -> RadianceGenerationRequest:
    return RadianceGenerationRequest(model="model", prompt=prompt, operation=operation)


def _event(
    generation_id: str,
    status: str,
    *,
    job_id: str | None = None,
    progress: float | None = None,
    data: dict[str, object] | None = None,
    error: str | None = None,
) -> RadianceDeliveryEvent:
    return RadianceDeliveryEvent(
        generation_id=generation_id,
        status=status,
        event=status,
        job_id=job_id,
        progress=progress,
        data=data or {},
        error=error,
    )


class _FakeClient:
    def __init__(self, jobs: list[object] | None = None, download_error: Exception | None = None) -> None:
        self.jobs = list(jobs or [])
        self.download_error = download_error
        self.downloads: list[tuple[str, Path]] = []
        self.polls = 0

    async def get_video(self, job_id: str) -> object:
        self.polls += 1
        if not self.jobs:
            raise AssertionError("unexpected video poll")
        job = self.jobs.pop(0)
        if isinstance(job, Exception):
            raise job
        return job

    async def download_video(self, job_id: str, destination: Path) -> Path:
        self.downloads.append((job_id, destination))
        if self.download_error is not None:
            raise self.download_error
        destination.write_bytes(b"completed video")
        return destination


class _FakeProvider:
    def __init__(
        self,
        *,
        video_jobs: list[object] | None = None,
        image_events: list[str] | None = None,
        error: Exception | None = None,
        download_error: Exception | None = None,
        block: bool = False,
        video_status: str = "queued",
    ) -> None:
        from services.radiance.requests import RadianceVideoJob

        self.client = _FakeClient(video_jobs, download_error)
        self.video_jobs = video_jobs
        self.image_events = image_events or []
        self.error = error
        self.block = block
        self.video_status = video_status
        self.requests: list[tuple[RadianceGenerationRequest, str]] = []
        self.cancelled: list[str] = []
        self._video_job_type = RadianceVideoJob

    async def generate(
        self,
        request: RadianceGenerationRequest,
        *,
        project_id: str | None = None,
        generation_id: str | None = None,
        on_event=None,
    ) -> list[RadianceDeliveryEvent]:
        del project_id
        generation_id = generation_id or "generation"
        self.requests.append((request, generation_id))
        if self.block:
            await asyncio.Event().wait()
        if request.operation == "video":
            event = _event(generation_id, self.video_status, job_id="video-1")
            if on_event is not None:
                await on_event(event)
            return [event]

        events: list[RadianceDeliveryEvent] = []
        for name in self.image_events:
            data: dict[str, object] = {}
            if name == "completed":
                data = {"b64_json": base64.b64encode(b"completed image").decode()}
            elif name == "resolved":
                data = {"resolved_parameters": {"steps": 7}}
            event = _event(generation_id, "partial" if name == "partial" else "completed", data=data)
            events.append(event)
            if on_event is not None:
                await on_event(event)
        if self.error is not None:
            raise self.error
        if not events:
            event = _event(generation_id, "completed", data={"b64_json": "Y29tcGxldGVkIGltYWdl"})
            events.append(event)
            if on_event is not None:
                await on_event(event)
        return events

    async def cancel_direct(self, generation_id: str) -> dict[str, object]:
        self.cancelled.append(generation_id)
        return {"generation_id": generation_id, "status": "cancelled"}


async def _wait_for_queue(queue) -> None:
    await asyncio.wait_for(queue.wait(), timeout=2)


@pytest.mark.anyio
async def test_video_progress_download_and_manifest_persistence(tmp_path: Path) -> None:
    from services.radiance.jobs import GenerationQueue
    from services.radiance.requests import RadianceVideoJob

    provider = _FakeProvider(
        video_jobs=[
            RadianceVideoJob(
                "video-1", "running", 0.5, raw={"resolved_parameters": {"steps": 7}}
            ),
            RadianceVideoJob("video-1", "completed", 1.0),
        ]
    )
    queue = GenerationQueue(
        provider,  # type: ignore[arg-type]
        output_dir=tmp_path / "outputs",
        manifest_dir=tmp_path / "manifests",
        state_path=tmp_path / "queue.json",
        poll_interval=0,
    )
    generation_id = queue.enqueue(
        RadianceGenerationRequest(
            model="model",
            prompt="prompt",
            operation="video",
            parameters={"seed": 123},
        ),
        overridden_parameters={"seed": 0},
        client_submission_id="submission-1",
    )
    await _wait_for_queue(queue)

    job = queue.get_job(generation_id)
    assert job is not None
    assert job["status"] == "succeeded"
    assert job["progress"] == 1.0
    assert provider.client.downloads[0][0] == "video-1"
    assert (tmp_path / "outputs" / generation_id / f"{generation_id}.mp4").read_bytes() == b"completed video"
    assert queue.get_output_path(generation_id, f"{generation_id}.mp4") == (
        tmp_path / "outputs" / generation_id / f"{generation_id}.mp4"
    )
    assert queue.get_output_path(generation_id, "missing.mp4") is None
    assert queue.get_output_path("missing-generation", f"{generation_id}.mp4") is None
    manifest_path = tmp_path / "manifests" / f"{generation_id}.json"
    persisted = json.loads(manifest_path.read_text(encoding="utf-8"))
    assert persisted["submitted_parameters"] == {"seed": 123}
    assert persisted["overridden_parameters"] == {"seed": 0}
    assert persisted["resolved_parameters"] == {"steps": 7}
    assert persisted["capability_manifest_version"] == 1
    assert persisted["client_submission_id"] == "submission-1"
    assert persisted["output_filename"] == f"{generation_id}.mp4"

    reloaded = GenerationQueue(
        provider,
        output_dir=tmp_path / "outputs",
        manifest_dir=tmp_path / "manifests",
        state_path=tmp_path / "queue.json",
    )  # type: ignore[arg-type]
    assert reloaded.get_output_path(generation_id, f"{generation_id}.mp4") == (
        tmp_path / "outputs" / generation_id / f"{generation_id}.mp4"
    )


@pytest.mark.anyio
async def test_missing_completed_video_output_is_output_unavailable(tmp_path: Path) -> None:
    from services.radiance.jobs import GenerationQueue
    from services.radiance.requests import RadianceVideoJob

    error = httpx.HTTPStatusError(
        "expired", request=httpx.Request("GET", "http://radiance.test/content"), response=httpx.Response(404)
    )
    provider = _FakeProvider(download_error=error)
    queue = GenerationQueue(provider, output_dir=tmp_path, poll_interval=0)  # type: ignore[arg-type]
    generation_id = queue.enqueue(_request("video"))
    provider.client.jobs = [RadianceVideoJob("video-1", "completed", 1.0)]
    await _wait_for_queue(queue)

    assert queue.get_job(generation_id)["status"] == "output_unavailable"
    assert provider.client.polls == 1


@pytest.mark.anyio
async def test_provider_succeeded_video_is_downloaded_before_success(tmp_path: Path) -> None:
    from services.radiance.jobs import GenerationQueue

    provider = _FakeProvider(video_status="succeeded")
    queue = GenerationQueue(provider, output_dir=tmp_path, poll_interval=0)  # type: ignore[arg-type]
    generation_id = queue.enqueue(_request("video"))
    await _wait_for_queue(queue)

    assert queue.get_job(generation_id)["status"] == "succeeded"
    assert len(provider.client.downloads) == 1
    assert (tmp_path / generation_id / f"{generation_id}.mp4").is_file()


@pytest.mark.anyio
async def test_provider_succeeded_video_without_content_is_output_unavailable(tmp_path: Path) -> None:
    from services.radiance.jobs import GenerationQueue

    error = httpx.HTTPStatusError(
        "expired",
        request=httpx.Request("GET", "http://radiance.test/content"),
        response=httpx.Response(404),
    )
    provider = _FakeProvider(video_status="succeeded", download_error=error)
    queue = GenerationQueue(provider, output_dir=tmp_path, poll_interval=0)  # type: ignore[arg-type]
    generation_id = queue.enqueue(_request("video"))
    await _wait_for_queue(queue)

    assert queue.get_job(generation_id)["status"] == "output_unavailable"
    assert len(provider.client.downloads) == 1


@pytest.mark.anyio
async def test_output_path_rejects_files_outside_the_output_root(tmp_path: Path) -> None:
    from services.radiance.jobs import GenerationQueue

    provider = _FakeProvider(video_status="failed")
    output_dir = tmp_path / "outputs"
    queue = GenerationQueue(provider, output_dir=output_dir, poll_interval=0)  # type: ignore[arg-type]
    generation_id = queue.enqueue(_request("video"))
    await _wait_for_queue(queue)
    external = tmp_path / "outside" / "external.mp4"
    external.parent.mkdir()
    external.write_bytes(b"outside")
    manifest = queue.get_manifest(generation_id)
    assert manifest is not None
    manifest.media_metadata = {"path": str(external), "filename": external.name}

    assert queue.get_output_path(generation_id, external.name) is None


@pytest.mark.anyio
async def test_failed_download_leaves_no_finalized_or_temporary_output(tmp_path: Path) -> None:
    from services.radiance.jobs import GenerationQueue
    from services.radiance.requests import RadianceVideoJob

    error = httpx.HTTPStatusError(
        "server error",
        request=httpx.Request("GET", "http://radiance.test/content"),
        response=httpx.Response(500),
    )
    provider = _FakeProvider(download_error=error)
    queue = GenerationQueue(provider, output_dir=tmp_path, poll_interval=0)  # type: ignore[arg-type]
    generation_id = queue.enqueue(_request("video"))
    provider.client.jobs = [RadianceVideoJob("video-1", "completed", 1.0)]
    await _wait_for_queue(queue)

    assert queue.get_job(generation_id)["status"] == "failed"
    assert list(tmp_path.rglob("*.mp4")) == []
    assert list(tmp_path.rglob("*.tmp")) == []


@pytest.mark.anyio
async def test_expired_video_does_not_poll_again(tmp_path: Path) -> None:
    from services.radiance.jobs import GenerationQueue
    from services.radiance.requests import RadianceVideoJob

    provider = _FakeProvider(video_jobs=[RadianceVideoJob("video-1", "expired", 1.0)])
    queue = GenerationQueue(provider, output_dir=tmp_path, poll_interval=0)  # type: ignore[arg-type]
    generation_id = queue.enqueue(_request("video"))
    await _wait_for_queue(queue)

    assert queue.get_job(generation_id)["status"] == "expired"
    assert provider.client.polls == 1


@pytest.mark.anyio
async def test_fifo_ordering_across_image_edit_and_video(tmp_path: Path) -> None:
    from services.radiance.jobs import GenerationQueue

    provider = _FakeProvider()
    queue = GenerationQueue(provider, output_dir=tmp_path, poll_interval=0, max_pending=2)  # type: ignore[arg-type]
    queue.enqueue(_request("image", "first"))
    queue.enqueue(_request("edit", "second"))
    queue.enqueue(_request("video", "third"))
    await _wait_for_queue(queue)

    assert [request.operation for request, _generation_id in provider.requests] == ["image", "edit", "video"]


@pytest.mark.anyio
async def test_full_pending_queue_is_rejected_and_cancellation_frees_slot(tmp_path: Path) -> None:
    from services.radiance.jobs import GenerationQueue, QueueFullError

    provider = _FakeProvider(block=True)
    queue = GenerationQueue(provider, output_dir=tmp_path, max_pending=1)  # type: ignore[arg-type]
    first = queue.enqueue(_request("image", "first"))
    await asyncio.sleep(0)
    second = queue.enqueue(_request("image", "second"))
    with pytest.raises(QueueFullError):
        queue.enqueue(_request("image", "third"))

    queue.cancel(second)
    third = queue.enqueue(_request("image", "third"))
    assert third
    queue.cancel(first)
    queue.cancel(third)
    await queue.aclose()
    assert [request.prompt for request, _generation_id in provider.requests] == ["first"]


@pytest.mark.anyio
async def test_queued_cancellation_never_submits_to_radiance(tmp_path: Path) -> None:
    from services.radiance.jobs import GenerationQueue

    provider = _FakeProvider(block=True)
    queue = GenerationQueue(provider, output_dir=tmp_path)  # type: ignore[arg-type]
    first = queue.enqueue(_request("image", "first"))
    await asyncio.sleep(0)
    queued = queue.enqueue(_request("edit", "queued"))
    queue.cancel(queued)
    queue.cancel(first)
    await queue.aclose()

    assert [request.prompt for request, _generation_id in provider.requests] == ["first"]
    assert queue.get_job(queued)["status"] == "cancelled"


@pytest.mark.anyio
async def test_active_cancellation_propagates_to_radiance(tmp_path: Path) -> None:
    from services.radiance.jobs import GenerationQueue
    from services.radiance.requests import RadianceVideoJob

    provider = _FakeProvider(video_jobs=[RadianceVideoJob("video-1", "running", 0.25)])

    async def pending_poll(_job_id: str):
        await asyncio.Event().wait()

    provider.client.get_video = pending_poll  # type: ignore[method-assign]
    queue = GenerationQueue(provider, output_dir=tmp_path, poll_interval=0)  # type: ignore[arg-type]
    generation_id = queue.enqueue(_request("video"))
    for _ in range(20):
        await asyncio.sleep(0)
        if provider.cancelled:
            break
    queue.cancel(generation_id)
    await queue.aclose()

    assert queue.get_job(generation_id)["status"] == "cancelled"
    assert "video-1" in provider.cancelled


@pytest.mark.anyio
async def test_queue_status_exposes_limits_and_counts(tmp_path: Path) -> None:
    from services.radiance.jobs import GenerationQueue

    provider = _FakeProvider(block=True)
    queue = GenerationQueue(provider, output_dir=tmp_path, max_active=1, max_pending=2)  # type: ignore[arg-type]
    first = queue.enqueue(_request("image", "first"))
    second = queue.enqueue(_request("image", "second"))
    snapshot = queue.snapshot()

    assert snapshot.max_active == 1
    assert snapshot.max_pending == 2
    assert snapshot.active_count == 1
    assert snapshot.pending_count == 1
    assert snapshot.to_dict()["pending_limit"] == 2
    assert {job["generation_id"] for job in snapshot.jobs} >= {first, second}
    queue.cancel(first)
    queue.cancel(second)
    await queue.aclose()


@pytest.mark.anyio
async def test_failure_releases_active_slot_and_preserves_error(tmp_path: Path) -> None:
    from services.radiance.jobs import GenerationQueue

    provider = _FakeProvider(error=RuntimeError("boom"))
    queue = GenerationQueue(provider, output_dir=tmp_path, poll_interval=0)  # type: ignore[arg-type]
    failed = queue.enqueue(_request("image", "failed"))
    succeeded = queue.enqueue(_request("image", "next"))
    await _wait_for_queue(queue)

    assert queue.get_job(failed)["status"] == "failed"
    assert "boom" in queue.get_job(failed)["error"]
    assert len(provider.requests) == 2
    assert queue.get_job(succeeded)["status"] == "failed"


@pytest.mark.anyio
async def test_interrupted_image_stream_preserves_only_completed_output(tmp_path: Path) -> None:
    from services.radiance.jobs import GenerationQueue

    provider = _FakeProvider(
        image_events=["partial", "completed"],
        error=httpx.RemoteProtocolError("stream lost"),
    )
    queue = GenerationQueue(provider, output_dir=tmp_path, poll_interval=0)  # type: ignore[arg-type]
    events = []

    async def collect(event) -> None:
        events.append(event)

    queue.add_listener(collect)
    generation_id = queue.enqueue(_request("image"))
    await _wait_for_queue(queue)

    job = queue.get_job(generation_id)
    assert job["status"] == "interrupted"
    assert (tmp_path / generation_id / f"{generation_id}.png").read_bytes() == b"completed image"
    assert len(list(tmp_path.rglob("*.png"))) == 1
    terminal_events = [event for event in events if event.status == "interrupted"]
    assert terminal_events
    manifest = terminal_events[-1].data.get("manifest")
    assert isinstance(manifest, dict)
    assert manifest.get("output_filename") == f"{generation_id}.png"
    assert manifest["media_metadata"]["outputs"][0]["filename"] == f"{generation_id}.png"


@pytest.mark.anyio
async def test_late_completed_image_does_not_overwrite_cancellation(tmp_path: Path) -> None:
    from services.radiance.jobs import GenerationQueue

    class LateCompletionProvider(_FakeProvider):
        async def generate(self, request, **kwargs):
            generation_id = kwargs.get("generation_id", "generation")
            on_event = kwargs.get("on_event")
            self.requests.append((request, generation_id))
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                event = _event(
                    generation_id,
                    "completed",
                    data={"b64_json": base64.b64encode(b"late image").decode()},
                )
                if on_event is not None:
                    await on_event(event)
                return [event]
            return []

    provider = LateCompletionProvider()
    queue = GenerationQueue(provider, output_dir=tmp_path, poll_interval=0)  # type: ignore[arg-type]
    generation_id = queue.enqueue(_request("image"))
    await asyncio.sleep(0)
    queue.cancel(generation_id)
    await _wait_for_queue(queue)

    assert queue.get_job(generation_id)["status"] == "cancelled"
    assert (tmp_path / generation_id / f"{generation_id}.png").read_bytes() == b"late image"
    await queue.aclose()


@pytest.mark.anyio
async def test_restart_marks_unfinished_generation_interrupted_without_resubmission(tmp_path: Path) -> None:
    from services.radiance.jobs import GenerationQueue

    state_path = tmp_path / "queue.json"
    first_provider = _FakeProvider(block=True)
    first_queue = GenerationQueue(first_provider, output_dir=tmp_path, state_path=state_path)  # type: ignore[arg-type]
    generation_id = first_queue.enqueue(_request("video"))
    await asyncio.sleep(0)
    await first_queue.aclose()

    second_provider = _FakeProvider()
    second_queue = GenerationQueue(second_provider, output_dir=tmp_path, state_path=state_path)  # type: ignore[arg-type]
    await asyncio.sleep(0)

    assert second_queue.get_job(generation_id)["status"] == "interrupted"
    assert second_provider.requests == []
    await second_queue.aclose()


@pytest.mark.anyio
async def test_backend_instance_change_interrupts_only_unfinished_delivery_events(tmp_path: Path) -> None:
    from services.generation_delivery import service as delivery_service

    service = delivery_service.GenerationHoldingService(root=tmp_path / "holding")
    await service.publish_provider_event(_event("active", "running"), "project")
    await service.publish_provider_event(_event("done", "succeeded"), "project")
    monkeypatch = pytest.MonkeyPatch()
    monkeypatch.setattr(delivery_service, "BACKEND_INSTANCE_ID", "new-instance")
    try:
        await service.interrupt_provider_generations()
    finally:
        monkeypatch.undo()

    events = {event["generation_id"]: event for event in service.provider_event_snapshot()}
    assert events["active"]["status"] == "interrupted"
    assert events["done"]["status"] == "succeeded"


@pytest.mark.anyio
async def test_provider_facade_runs_and_retains_queued_generation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import config
    from services.radiance.client import RadianceClient
    from services.radiance.provider import RadianceProvider

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/models":
            return httpx.Response(
                200,
                json={
                    "data": [
                        {
                            "id": "model",
                            "capabilities": {
                                "parameters": {"prompt": {"type": "string", "required": True}}
                            },
                        }
                    ]
                },
            )
        assert request.url.path == "/v1/images/generations"
        return httpx.Response(200, json={"data": [{"b64_json": "Y29tcGxldGVkIGltYWdl"}]})

    monkeypatch.setattr(config, "RUNTIME_ROOT", tmp_path)
    async with RadianceClient(
        "http://radiance.test",
        http_client=httpx.AsyncClient(
            transport=httpx.MockTransport(handler), base_url="http://radiance.test"
        ),
    ) as client:
        provider = RadianceProvider(client=client)
        generation_id = provider.enqueue(_request())
        await asyncio.wait_for(provider.generation_queue.wait(), timeout=2)
        job = provider.get_job(generation_id)

    assert job is not None
    assert job["status"] == "succeeded"
    assert (tmp_path / "radiance" / "manifests" / f"{generation_id}.json").is_file()


@pytest.mark.anyio
async def test_url_completed_image_is_downloaded_before_success(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import config
    from services.radiance.client import RadianceClient
    from services.radiance.provider import RadianceProvider

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/models":
            return httpx.Response(
                200,
                json={"data": [{"id": "model", "capabilities": {"parameters": {}}}]},
            )
        if request.url.path == "/v1/images/generations":
            return httpx.Response(200, json={"data": [{"url": "/completed.png"}]})
        assert request.url.path == "/completed.png"
        return httpx.Response(200, content=b"downloaded image", headers={"content-type": "image/png"})

    monkeypatch.setattr(config, "RUNTIME_ROOT", tmp_path)
    async with RadianceClient(
        "http://radiance.test",
        http_client=httpx.AsyncClient(
            transport=httpx.MockTransport(handler), base_url="http://radiance.test"
        ),
    ) as client:
        provider = RadianceProvider(client=client)
        generation_id = provider.enqueue(_request())
        await asyncio.wait_for(provider.generation_queue.wait(), timeout=2)
        job = provider.get_job(generation_id)

    assert job["status"] == "succeeded"
    output = tmp_path / "radiance" / "outputs" / generation_id / f"{generation_id}.png"
    assert output.read_bytes() == b"downloaded image"


@pytest.mark.anyio
async def test_name_only_image_output_uses_provider_filename(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import config
    from services.radiance.client import RadianceClient
    from services.radiance.provider import RadianceProvider

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/models":
            return httpx.Response(
                200,
                json={"data": [{"id": "model", "capabilities": {"parameters": {}}}]},
            )
        if request.url.path == "/v1/images/generations":
            return httpx.Response(
                200,
                json={"data": [{"name": "final.png", "b64_json": "Y29tcGxldGVkIGltYWdl"}]},
            )
        raise AssertionError(f"unexpected request: {request.url}")

    monkeypatch.setattr(config, "RUNTIME_ROOT", tmp_path)
    async with RadianceClient(
        "http://radiance.test",
        http_client=httpx.AsyncClient(
            transport=httpx.MockTransport(handler), base_url="http://radiance.test"
        ),
    ) as client:
        provider = RadianceProvider(client=client)
        generation_id = provider.enqueue(_request())
        await asyncio.wait_for(provider.generation_queue.wait(), timeout=2)
        job = provider.get_job(generation_id)

    assert job["status"] == "succeeded"
    assert (tmp_path / "radiance" / "outputs" / generation_id / "final.png").read_bytes() == b"completed image"


def test_routes_expose_queue_submission_and_status(monkeypatch: pytest.MonkeyPatch) -> None:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from services.radiance.jobs import GenerationQueueStatus
    from routers import radiance as radiance_router

    class FakeQueueProvider:
        def __init__(self) -> None:
            self.submissions = []

        def enqueue(self, request, **kwargs):
            self.submissions.append((request, kwargs))
            return "queued-generation"

        def queue_snapshot(self):
            job = {"generation_id": "queued-generation", "status": "queued"}
            return GenerationQueueStatus(
                jobs=(job,), pending_jobs=(job,), max_active=1, max_pending=3, instance_id="instance"
            )

        def list_jobs(self):
            return [{"generation_id": "queued-generation", "status": "queued"}]

        async def cancel(self, generation_id):
            return {"generation_id": generation_id, "status": "cancelled"}

    provider = FakeQueueProvider()
    monkeypatch.setattr(radiance_router, "get_radiance_provider", lambda: provider)
    app = FastAPI()
    app.include_router(radiance_router.router)
    client = TestClient(app)

    response = client.post(
        "/radiance/generate",
        json={"model": "model", "prompt": "hello", "projectId": "project"},
    )
    assert response.status_code == 200
    assert response.json()["generation_id"] == "queued-generation"
    assert response.json()["status"] == "queued"
    assert response.json()["queue"]["pending_count"] == 1
    assert len(provider.submissions) == 1

    jobs = client.get("/radiance/jobs")
    assert jobs.status_code == 200
    assert jobs.json()["queue"]["pending_limit"] == 3


def test_websocket_previous_instance_restores_interrupted_events(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from services.generation_delivery import service as delivery_service
    from routers import generation_delivery as generation_delivery_router

    service = delivery_service.GenerationHoldingService(root=tmp_path / "holding")
    asyncio.run(service.publish_provider_event(_event("active", "running"), "project"))
    monkeypatch.setattr(generation_delivery_router, "generation_holding_service", service)
    app = FastAPI()
    app.include_router(generation_delivery_router.router)

    with TestClient(app).websocket_connect(
        "/app/generation-delivery/ws?projectId=project&previousInstanceId=old-instance"
    ) as websocket:
        handshake = websocket.receive_json()
        snapshot = websocket.receive_json()
        while snapshot.get("type") != "snapshot":
            snapshot = websocket.receive_json()

    assert handshake["data"]["instance_changed"] is True
    events = snapshot["data"]["provider_events"]
    assert events[0]["generation_id"] == "active"
    assert events[0]["status"] == "interrupted"


@pytest.mark.anyio
async def test_cancellation_before_first_task_turn_releases_active_slot(tmp_path: Path) -> None:
    from services.radiance.jobs import GenerationQueue

    provider = _FakeProvider()
    queue = GenerationQueue(provider, output_dir=tmp_path, poll_interval=0)  # type: ignore[arg-type]
    first = queue.enqueue(_request("image", "first"))
    second = queue.enqueue(_request("image", "second"))
    queue.cancel(first)

    await asyncio.wait_for(queue.wait(), timeout=1)

    assert queue.get_job(first)["status"] == "cancelled"
    assert queue.get_job(second)["status"] == "succeeded"
    assert queue.snapshot().active_count == 0
    await queue.aclose()


def test_interrupt_unfinished_without_event_loop_releases_active_entry(tmp_path: Path) -> None:
    from services.radiance.jobs import GenerationQueue

    provider = _FakeProvider(block=True)
    queue = GenerationQueue(provider, output_dir=tmp_path)  # type: ignore[arg-type]
    generation_id = queue.enqueue(_request("video"))

    queue.interrupt_unfinished()

    assert queue.get_job(generation_id)["status"] == "interrupted"
    assert queue.snapshot().active_count == 0


@pytest.mark.anyio
async def test_shutdown_late_completion_remains_interrupted_and_preserves_image(
    tmp_path: Path,
) -> None:
    from services.radiance.jobs import GenerationQueue

    class LateCompletionProvider(_FakeProvider):
        async def generate(self, request, **kwargs):
            generation_id = kwargs.get("generation_id", "generation")
            on_event = kwargs.get("on_event")
            self.requests.append((request, generation_id))
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                event = _event(
                    generation_id,
                    "completed",
                    data={"b64_json": base64.b64encode(b"late image").decode()},
                )
                if on_event is not None:
                    await on_event(event)
                return [event]
            return []

    provider = LateCompletionProvider()
    queue = GenerationQueue(provider, output_dir=tmp_path, poll_interval=0)  # type: ignore[arg-type]
    generation_id = queue.enqueue(_request("image"))
    await asyncio.sleep(0)
    queue.interrupt_unfinished()
    await _wait_for_queue(queue)

    assert queue.get_job(generation_id)["status"] == "interrupted"
    assert (tmp_path / generation_id / f"{generation_id}.png").read_bytes() == b"late image"
    await queue.aclose()


@pytest.mark.anyio
async def test_queue_event_stream_treats_terminal_aliases_as_finished() -> None:
    from routers.radiance import _queue_event_stream

    events: asyncio.Queue = asyncio.Queue()
    await events.put(_event("generation", "error"))

    class Provider:
        cancelled = False

        async def cancel(self, _generation_id: str) -> None:
            self.cancelled = True

    provider = Provider()

    async def collect() -> list[str]:
        return [chunk async for chunk in _queue_event_stream(provider, "generation", events)]

    chunks = await asyncio.wait_for(collect(), timeout=1)

    assert len(chunks) == 1
    payload = json.loads(chunks[0].split("data: ", 1)[1])
    assert payload["status"] == "failed"
    assert provider.cancelled is False


@pytest.mark.anyio
@pytest.mark.parametrize(
    ("error_kind", "expected"),
    [
        ("404", "output_unavailable"),
        ("410", "output_unavailable"),
        ("500", "failed"),
        ("transport", "interrupted"),
    ],
)
async def test_image_download_errors_have_explicit_terminal_states(
    error_kind: str, expected: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import config
    from services.radiance.client import RadianceClient
    from services.radiance.provider import RadianceProvider

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/models":
            return httpx.Response(
                200, json={"data": [{"id": "model", "capabilities": {"parameters": {}}}]}
            )
        if request.url.path == "/v1/images/generations":
            return httpx.Response(200, json={"data": [{"url": "/completed.png"}]})
        assert request.url.path == "/completed.png"
        if error_kind == "transport":
            raise httpx.RemoteProtocolError("stream lost", request=request)
        return httpx.Response(int(error_kind))

    monkeypatch.setattr(config, "RUNTIME_ROOT", tmp_path)
    async with RadianceClient(
        "http://radiance.test",
        http_client=httpx.AsyncClient(
            transport=httpx.MockTransport(handler), base_url="http://radiance.test"
        ),
    ) as client:
        provider = RadianceProvider(client=client)
        generation_id = provider.enqueue(_request())
        await asyncio.wait_for(provider.generation_queue.wait(), timeout=2)
        job = provider.get_job(generation_id)

    assert job["status"] == expected
    assert list((tmp_path / "radiance" / "outputs").glob("*.png")) == []


@pytest.mark.anyio
async def test_final_delivery_event_carries_complete_generation_manifest(
    tmp_path: Path,
) -> None:
    from services.radiance.jobs import GenerationQueue
    from services.radiance.requests import RadianceAssetReference, RadianceVideoJob

    provider = _FakeProvider(
        video_jobs=[
            RadianceVideoJob(
                "video-1",
                "running",
                0.5,
                raw={"model_revision": "revision-9", "resolved_parameters": {"steps": 7}},
            ),
            RadianceVideoJob("video-1", "completed", 1.0),
        ]
    )
    queue = GenerationQueue(
        provider,  # type: ignore[arg-type]
        output_dir=tmp_path / "outputs",
        manifest_dir=tmp_path / "manifests",
        poll_interval=0,
    )
    events = []

    async def collect(event) -> None:
        events.append(event)

    queue.add_listener(collect)
    generation_id = queue.enqueue(
        RadianceGenerationRequest(
            model="model",
            prompt="prompt",
            operation="video",
            parameters={"seed": 123, "steps": 20},
            references=(
                RadianceAssetReference("asset-b", "reference"),
                RadianceAssetReference("asset-a", "keyframe", "last"),
            ),
        ),
        overridden_parameters={"seed": 0},
        capability_manifest_version="capabilities-3",
        client_submission_id="submission-1",
    )
    await _wait_for_queue(queue)

    terminal_events = [event for event in events if event.status == "succeeded"]
    assert len(terminal_events) == 1
    manifest = terminal_events[0].data.get("manifest")
    assert isinstance(manifest, dict)
    assert manifest["submitted_parameters"] == {"seed": 123, "steps": 20}
    assert manifest["overridden_parameters"] == {"seed": 0}
    assert manifest["resolved_parameters"] == {"steps": 7}
    assert manifest["model_revision"] == "revision-9"
    assert manifest["reference_asset_ids"] == ["asset-b", "asset-a"]
    assert manifest["capability_manifest_version"] == "capabilities-3"
    assert manifest["client_submission_id"] == "submission-1"
    assert manifest["output_filename"] == f"{generation_id}.mp4"
    assert manifest["media_metadata"]["filename"] == f"{generation_id}.mp4"
    assert manifest["media_metadata"]["mime_type"] == "video/mp4"


@pytest.mark.anyio
async def test_each_completed_image_uses_its_own_generation_scoped_output(tmp_path: Path) -> None:
    from services.radiance.jobs import GenerationQueue

    class MultiOutputProvider(_FakeProvider):
        async def generate(self, request, **kwargs):
            generation_id = kwargs.get("generation_id", "generation")
            on_event = kwargs.get("on_event")
            self.requests.append((request, generation_id))
            events = [
                _event(
                    generation_id,
                    "completed",
                    data={
                        "name": "first.png",
                        "b64_json": base64.b64encode(b"first image").decode(),
                    },
                ),
                _event(
                    generation_id,
                    "completed",
                    data={
                        "name": "second.png",
                        "b64_json": base64.b64encode(b"second image").decode(),
                    },
                ),
            ]
            if on_event is not None:
                for event in events:
                    await on_event(event)
            return events

    provider = MultiOutputProvider()
    queue = GenerationQueue(provider, output_dir=tmp_path, poll_interval=0)  # type: ignore[arg-type]
    generation_id = queue.enqueue(_request("image"))
    await _wait_for_queue(queue)

    assert queue.get_job(generation_id)["status"] == "succeeded"
    assert (tmp_path / generation_id / "first.png").read_bytes() == b"first image"
    assert (tmp_path / generation_id / "second.png").read_bytes() == b"second image"
    outputs = queue.get_manifest(generation_id).media_metadata["outputs"]
    assert [item["filename"] for item in outputs] == ["first.png", "second.png"]


@pytest.mark.anyio
async def test_same_provider_filename_does_not_overwrite_another_generation(tmp_path: Path) -> None:
    from services.radiance.jobs import GenerationQueue

    class SharedNameProvider(_FakeProvider):
        async def generate(self, request, **kwargs):
            generation_id = kwargs.get("generation_id", "generation")
            on_event = kwargs.get("on_event")
            self.requests.append((request, generation_id))
            event = _event(
                generation_id,
                "completed",
                data={
                    "name": "shared.png",
                    "b64_json": base64.b64encode(request.prompt.encode()).decode(),
                },
            )
            if on_event is not None:
                await on_event(event)
            return [event]

    provider = SharedNameProvider()
    queue = GenerationQueue(provider, output_dir=tmp_path, poll_interval=0)  # type: ignore[arg-type]
    queue.enqueue(_request("image", "first job"), generation_id="job-a")
    queue.enqueue(_request("image", "second job"), generation_id="job-b")
    await _wait_for_queue(queue)

    assert (tmp_path / "job-a" / "shared.png").read_bytes() == b"first job"
    assert (tmp_path / "job-b" / "shared.png").read_bytes() == b"second job"


@pytest.mark.anyio
async def test_content_less_completion_does_not_declare_success(tmp_path: Path) -> None:
    from services.radiance.jobs import GenerationQueue

    class ContentLessProvider(_FakeProvider):
        async def generate(self, request, **kwargs):
            generation_id = kwargs.get("generation_id", "generation")
            on_event = kwargs.get("on_event")
            self.requests.append((request, generation_id))
            event = _event(generation_id, "completed", data={"name": "missing.png"})
            if on_event is not None:
                await on_event(event)
            return [event]

    provider = ContentLessProvider()
    queue = GenerationQueue(provider, output_dir=tmp_path, poll_interval=0)  # type: ignore[arg-type]
    events = []

    async def collect(event) -> None:
        events.append(event)

    queue.add_listener(collect)
    generation_id = queue.enqueue(_request("image"))
    await _wait_for_queue(queue)

    assert queue.get_job(generation_id)["status"] == "output_unavailable"
    assert not any(event.status == "succeeded" for event in events)
    assert list(tmp_path.rglob("*.png")) == []


@pytest.mark.anyio
async def test_next_request_waits_for_provider_cancellation(tmp_path: Path) -> None:
    from services.radiance.jobs import GenerationQueue

    class StoppingProvider(_FakeProvider):
        def __init__(self) -> None:
            super().__init__()
            self.cancel_started = asyncio.Event()
            self.allow_cancel = asyncio.Event()

        async def generate(self, request, **kwargs):
            if request.operation != "video":
                return await super().generate(request, **kwargs)
            generation_id = kwargs.get("generation_id", "generation")
            on_event = kwargs.get("on_event")
            self.requests.append((request, generation_id))
            event = _event(generation_id, "queued", job_id="video-1")
            if on_event is not None:
                await on_event(event)
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                return []
            return []

        async def cancel_direct(self, generation_id: str) -> dict[str, object]:
            self.cancelled.append(generation_id)
            self.cancel_started.set()
            await self.allow_cancel.wait()
            return {"generation_id": generation_id, "status": "cancelled"}

    provider = StoppingProvider()
    queue = GenerationQueue(provider, output_dir=tmp_path, poll_interval=0)  # type: ignore[arg-type]
    first = queue.enqueue(_request("video"))
    second = queue.enqueue(_request("image", "next"))
    for _ in range(20):
        await asyncio.sleep(0)
        if provider.requests and provider.client.polls == 0:
            break
    queue.cancel(first)
    await asyncio.wait_for(provider.cancel_started.wait(), timeout=1)
    await asyncio.sleep(0)
    await asyncio.sleep(0)

    assert [request.prompt for request, _ in provider.requests] == ["prompt"]
    assert queue.snapshot().active_count == 1

    provider.allow_cancel.set()
    await _wait_for_queue(queue)
    assert [request.prompt for request, _ in provider.requests] == ["prompt", "next"]
    assert queue.get_job(second)["status"] == "succeeded"
    await queue.aclose()


@pytest.mark.anyio
async def test_provider_cancellation_failure_is_explicit(tmp_path: Path) -> None:
    from services.radiance.jobs import GenerationQueue

    class FailingCancellationProvider(_FakeProvider):
        async def generate(self, request, **kwargs):
            generation_id = kwargs.get("generation_id", "generation")
            on_event = kwargs.get("on_event")
            self.requests.append((request, generation_id))
            event = _event(generation_id, "queued", job_id="video-1")
            if on_event is not None:
                await on_event(event)
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                return []
            return []

        async def cancel_direct(self, generation_id: str) -> dict[str, object]:
            self.cancelled.append(generation_id)
            raise RuntimeError("provider stop failed")

    provider = FailingCancellationProvider()
    queue = GenerationQueue(provider, output_dir=tmp_path, poll_interval=0)  # type: ignore[arg-type]
    generation_id = queue.enqueue(_request("video"))
    for _ in range(20):
        await asyncio.sleep(0)
        if provider.requests:
            break
    queue.cancel(generation_id)
    await asyncio.wait_for(queue.wait(), timeout=2)

    job = queue.get_job(generation_id)
    assert job["status"] == "failed"
    assert "provider stop failed" in job["error"]
    await queue.aclose()


@pytest.mark.anyio
async def test_discovery_revision_reaches_generation_manifest(tmp_path: Path) -> None:
    from services.radiance.jobs import GenerationQueue
    from services.radiance.types import RadianceCapabilityManifest

    class DiscoveryProvider(_FakeProvider):
        async def get_capabilities(self, model: str) -> RadianceCapabilityManifest:
            manifest = RadianceCapabilityManifest(model=model)
            object.__setattr__(manifest, "model_revision", "discovery-revision")
            return manifest

    provider = DiscoveryProvider()
    queue = GenerationQueue(
        provider,
        output_dir=tmp_path,
        manifest_dir=tmp_path / "manifests",
        poll_interval=0,
    )  # type: ignore[arg-type]
    generation_id = queue.enqueue(_request("image"))
    await _wait_for_queue(queue)

    assert queue.get_manifest(generation_id).model_revision == "discovery-revision"


def test_malformed_journal_record_is_skipped_without_aborting_startup(tmp_path: Path) -> None:
    from services.radiance.jobs import GenerationQueue

    state_path = tmp_path / "queue.json"
    first_provider = _FakeProvider(block=True)
    first_queue = GenerationQueue(first_provider, state_path=state_path)  # type: ignore[arg-type]
    first_queue.enqueue(_request("video"))
    asyncio.run(first_queue.aclose())
    payload = json.loads(state_path.read_text(encoding="utf-8"))
    payload["jobs"][0]["progress"] = "not-a-number"
    state_path.write_text(json.dumps(payload), encoding="utf-8")

    second_queue = GenerationQueue(_FakeProvider(), state_path=state_path)  # type: ignore[arg-type]

    assert second_queue.list_jobs() == []


@pytest.mark.anyio
async def test_vlo_route_provider_queue_and_output_acceptance(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import config
    from fastapi import FastAPI
    from routers import radiance as radiance_router
    from services.radiance.client import RadianceClient
    from services.radiance.provider import RadianceProvider

    def radiance_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/models":
            return httpx.Response(
                200, json={"data": [{"id": "model", "capabilities": {"parameters": {}}}]}
            )
        assert request.url.path == "/v1/images/generations"
        return httpx.Response(200, json={"data": [{"b64_json": "Y29tcGxldGVkIGltYWdl"}]})

    monkeypatch.setattr(config, "RUNTIME_ROOT", tmp_path)
    async with RadianceClient(
        "http://radiance.test",
        http_client=httpx.AsyncClient(
            transport=httpx.MockTransport(radiance_handler), base_url="http://radiance.test"
        ),
    ) as client:
        provider = RadianceProvider(client=client)
        monkeypatch.setattr(radiance_router, "get_radiance_provider", lambda: provider)
        app = FastAPI()
        app.include_router(radiance_router.router)
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://vlo.test"
        ) as vlo:
            response = await vlo.post(
                "/radiance/generate",
                json={
                    "model": "model",
                    "prompt": "acceptance",
                    "projectId": "project",
                    "generationId": "acceptance-generation",
                },
            )
            assert response.status_code == 200
            await asyncio.wait_for(provider.generation_queue.wait(), timeout=2)

            jobs = await vlo.get("/radiance/jobs")
            assert jobs.status_code == 200
            job = next(
                item
                for item in jobs.json()["jobs"]
                if item["generation_id"] == "acceptance-generation"
            )
            assert job["status"] == "succeeded"

            output = await vlo.get(
                "/radiance/outputs/acceptance-generation/acceptance-generation.png"
            )
            assert output.status_code == 200
            assert output.content == b"completed image"
