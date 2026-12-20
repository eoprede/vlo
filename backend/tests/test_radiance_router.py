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
        json={"model": "model", "prompt": "hello", "operation": "image"},
    )
    assert image.status_code == 200
    assert image.json()["events"][0]["status"] == "completed"
    assert provider.requests[0][0].operation == "image"

    video = client.post(
        "/radiance/generate",
        json={"model": "model", "prompt": "hello", "operation": "video"},
    )
    assert video.status_code == 200
    assert video.json()["job_id"] == "video-1"
    assert provider.requests[1][0].operation == "video"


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
