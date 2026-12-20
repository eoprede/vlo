from __future__ import annotations

from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from services.generation_delivery.service import (
    GenerationHoldingService,
    get_backend_instance_id,
)
from services.radiance.provider import RadianceDeliveryEvent
from services.radiance.types import RadianceCapabilityManifest


class _FakeProvider:
    def __init__(self) -> None:
        self.requests = []
        self.refresh_load_flags = []
        self.cancelled = []

    async def list_models(self):
        return [{"id": "model"}]

    async def get_capabilities(self, model: str) -> RadianceCapabilityManifest:
        return RadianceCapabilityManifest(model=model)

    async def refresh_capabilities(self, model: str, *, load_model: bool = False):
        self.refresh_load_flags.append(load_model)
        return RadianceCapabilityManifest(model=model)

    async def generate(self, request, *, project_id: str | None = None):
        self.requests.append((request, project_id))
        if request.operation == "video":
            return [
                RadianceDeliveryEvent(
                    generation_id="generation-1",
                    status="queued",
                    job_id="video-1",
                )
            ]
        return [
            RadianceDeliveryEvent(
                generation_id="generation-1",
                status="completed",
                event="image_generation.completed",
                data={"b64_json": "image"},
            )
        ]

    def list_jobs(self):
        return [{"generation_id": "generation-1", "job_id": "video-1"}]

    async def cancel(self, generation_id: str):
        self.cancelled.append(generation_id)
        return {"generation_id": generation_id, "status": "cancelled"}


@pytest.fixture
def radiance_app(monkeypatch: pytest.MonkeyPatch):
    from routers import radiance as radiance_router

    provider = _FakeProvider()
    monkeypatch.setattr(radiance_router, "get_radiance_provider", lambda: provider)
    app = FastAPI()
    app.include_router(radiance_router.router)
    return app, provider


def test_model_capability_and_refresh_routes(radiance_app) -> None:
    app, provider = radiance_app
    client = TestClient(app)

    assert client.get("/radiance/models").json() == {"models": [{"id": "model"}]}
    capabilities = client.get("/radiance/capabilities", params={"model": "model"})
    assert capabilities.status_code == 200
    assert capabilities.json()["model"] == "model"
    assert provider.refresh_load_flags == []

    refreshed = client.post(
        "/radiance/capabilities/refresh", json={"model": "model", "load_model": True}
    )
    assert refreshed.status_code == 200
    assert refreshed.json()["model"] == "model"
    assert provider.refresh_load_flags == [True]


def test_generate_and_video_routes_return_normalized_events(radiance_app) -> None:
    app, provider = radiance_app
    client = TestClient(app)

    image = client.post(
        "/radiance/generate",
        json={"model": "model", "prompt": "hello", "operation": "image", "projectId": "project-1"},
    )
    assert image.status_code == 200
    assert image.json()["events"][0]["status"] == "completed"
    assert provider.requests[0][0].operation == "image"

    video = client.post(
        "/radiance/generate",
        json={"model": "model", "prompt": "hello", "operation": "video", "projectId": "project-1"},
    )
    assert video.status_code == 200
    assert video.json()["job_id"] == "video-1"
    assert provider.requests[1][0].operation == "video"


def test_asset_upload_route_supports_browser_persisted_assets(
    radiance_app, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from services.radiance import media
    from services.radiance.requests import RadianceAssetReference

    app, _provider = radiance_app
    monkeypatch.setattr(media, "ASSET_UPLOAD_ROOT", tmp_path / "uploads")
    client = TestClient(app)

    response = client.post(
        "/radiance/assets/upload",
        data={"projectId": "project-1", "assetId": "browser-asset"},
        files={"file": ("pixel.png", b"browser image", "image/png")},
    )

    assert response.status_code == 200
    resolved = media.resolve_media_inputs(
        [RadianceAssetReference("browser-asset")], project_id="project-1"
    )
    assert resolved[0].path.read_bytes() == b"browser image"


def test_generate_requires_a_project_id(radiance_app) -> None:
    app, _provider = radiance_app
    client = TestClient(app)

    response = client.post(
        "/radiance/generate",
        json={"model": "model", "prompt": "hello", "operation": "image"},
    )

    assert response.status_code == 422


def test_jobs_and_cancel_routes_expose_backend_identity(radiance_app) -> None:
    app, provider = radiance_app
    client = TestClient(app)

    jobs = client.get("/radiance/jobs")
    assert jobs.status_code == 200
    assert jobs.json()["instance_id"] == get_backend_instance_id()
    assert jobs.json()["jobs"][0]["job_id"] == "video-1"

    cancelled = client.post("/radiance/cancel", json={"generation_id": "generation-1"})
    assert cancelled.status_code == 200
    assert cancelled.json()["status"] == "cancelled"
    assert provider.cancelled == ["generation-1"]


def test_generation_delivery_websocket_handshake_contains_instance_id(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from routers import generation_delivery as generation_delivery_router

    service = GenerationHoldingService(root=tmp_path / "holding")
    monkeypatch.setattr(
        generation_delivery_router, "generation_holding_service", service
    )
    app = FastAPI()
    app.include_router(generation_delivery_router.router)

    with TestClient(app).websocket_connect(
        "/app/generation-delivery/ws?projectId=project-1"
    ) as websocket:
        handshake = websocket.receive_json()

    assert handshake["type"] == "handshake"
    assert handshake["data"]["instance_id"] == get_backend_instance_id()


def test_output_route_serves_finalized_files_through_vlo(
    radiance_app, tmp_path: Path
) -> None:
    app, provider = radiance_app
    output = tmp_path / "result.png"
    output.write_bytes(b"final image")

    class Queue:
        def get_output_path(self, generation_id: str, filename: str):
            if (generation_id, filename) == ("generation-1", "result.png"):
                return output
            return None

    provider.generation_queue = Queue()
    client = TestClient(app)

    response = client.get("/radiance/outputs/generation-1/result.png")
    assert response.status_code == 200
    assert response.content == b"final image"
    assert client.get("/radiance/outputs/generation-1/missing.png").status_code == 404


@pytest.mark.anyio
async def test_provider_neutral_delivery_service_publishes_event_log(
    tmp_path: Path,
) -> None:
    from services.generation_delivery.service import ProviderNeutralDeliveryService

    delegate = GenerationHoldingService(root=tmp_path / "holding")
    service = ProviderNeutralDeliveryService(delegate)
    event = RadianceDeliveryEvent(generation_id="generation-1", status="running")

    await service.publish_event(event, "project-1")

    assert service.snapshot()[0]["generation_id"] == "generation-1"


@pytest.mark.anyio
async def test_provider_events_are_isolated_by_project(tmp_path: Path) -> None:
    from services.generation_delivery.service import GenerationHoldingService, _ProjectConsumer

    class FakeSocket:
        def __init__(self) -> None:
            self.sent_payloads = []

        async def send_json(self, payload) -> None:
            self.sent_payloads.append(payload)

    service = GenerationHoldingService(root=tmp_path / "holding")
    first_socket = FakeSocket()
    second_socket = FakeSocket()
    await service._register_consumer(_ProjectConsumer("project-a", first_socket))  # type: ignore[arg-type]
    await service._register_consumer(_ProjectConsumer("project-b", second_socket))  # type: ignore[arg-type]
    first_socket.sent_payloads.clear()
    second_socket.sent_payloads.clear()
    event = RadianceDeliveryEvent(generation_id="generation-1", status="running")

    await service.publish_provider_event(event)

    assert first_socket.sent_payloads == []
    assert second_socket.sent_payloads == []

    await service.publish_provider_event(event, "project-a")

    first_events = [
        payload for payload in first_socket.sent_payloads if payload["type"] == "radiance_event"
    ]
    assert len(first_events) == 1
    assert first_events[0]["data"]["project_id"] == "project-a"
    assert first_events[0]["project_id"] == "project-a"
    assert second_socket.sent_payloads == []
