from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import config
from services import runtime_settings
from services.hardware import VramInfo
from services.radiance import provider as provider_module
from services.radiance.jobs import GenerationQueueStatus
from services.radiance.provider import (
    RadianceProvider,
    get_radiance_provider,
    invalidate_radiance_provider,
)
from routers import app_settings


@pytest.fixture(autouse=True)
def isolated_settings(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(runtime_settings, "SETTINGS_PATH", tmp_path / "app_settings.json")
    monkeypatch.delenv("RADIANCE_URL", raising=False)
    monkeypatch.delenv("RADIANCE_API_KEY", raising=False)
    monkeypatch.setattr(config, "RADIANCE_URL", "http://fallback.test/")
    monkeypatch.setattr(config, "RADIANCE_API_KEY", None)
    provider_module._radiance_provider = None
    yield
    provider_module._radiance_provider = None


@pytest.fixture
def settings_client(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(
        app_settings,
        "detect_local_vram",
        lambda: VramInfo(total_mb=16 * 1024, source="test"),
    )
    app = FastAPI()
    app.include_router(app_settings.router)
    return TestClient(app)


class _FakeProvider:
    def __init__(self, base_url: str = "http://old.test", snapshot=None) -> None:
        self.client = SimpleNamespace(base_url=base_url)
        self._snapshot = snapshot or GenerationQueueStatus()
        self.aclose_calls = 0

    def queue_snapshot(self):
        return self._snapshot

    async def aclose(self) -> None:
        self.aclose_calls += 1


def test_get_radiance_endpoint_resolution_order(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(config, "RADIANCE_API_KEY", "fallback-key")

    assert runtime_settings.get_radiance_endpoint() == (
        "http://fallback.test",
        "fallback-key",
    )

    monkeypatch.setenv("RADIANCE_URL", "http://env.test/")
    monkeypatch.setenv("RADIANCE_API_KEY", "env-key")
    assert runtime_settings.get_radiance_endpoint() == (
        "http://env.test",
        "env-key",
    )

    runtime_settings.update_runtime_settings(
        radiance_base_url="http://persisted.test/",
        radiance_api_key="persisted-key",
    )
    assert runtime_settings.get_radiance_endpoint() == (
        "http://persisted.test",
        "persisted-key",
    )


def test_update_runtime_settings_radiance_unset_keeps_none_clears_str_sets() -> None:
    runtime_settings.update_runtime_settings(
        radiance_base_url="http://one.test",
        radiance_api_key="first-key",
    )
    assert runtime_settings.get_radiance_endpoint() == (
        "http://one.test",
        "first-key",
    )

    # Omitting both fields (the _UNSET default) keeps the persisted values.
    runtime_settings.update_runtime_settings()
    assert runtime_settings.get_radiance_endpoint() == (
        "http://one.test",
        "first-key",
    )

    runtime_settings.update_runtime_settings(radiance_api_key=None)
    assert runtime_settings.get_radiance_endpoint() == ("http://one.test", None)

    runtime_settings.update_runtime_settings(radiance_base_url=None)
    assert runtime_settings.get_radiance_endpoint() == ("http://fallback.test", None)

    with pytest.raises(ValueError, match="Radiance base URL"):
        runtime_settings.update_runtime_settings(radiance_base_url=123)  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="Radiance API key"):
        runtime_settings.update_runtime_settings(radiance_api_key=123)  # type: ignore[arg-type]


def test_get_exposes_radiance_endpoint_without_raw_key(settings_client) -> None:
    runtime_settings.update_runtime_settings(
        radiance_base_url="http://radiance.test/",
        radiance_api_key="super-secret-key",
    )

    response = settings_client.get("/app/settings")

    assert response.status_code == 200
    settings = response.json()["settings"]
    assert settings["radianceBaseUrl"] == "http://radiance.test"
    assert settings["hasRadianceApiKey"] is True
    assert "radianceApiKey" not in settings
    assert "super-secret-key" not in response.text


def test_patch_persists_and_invalidates_provider(settings_client) -> None:
    provider_module._radiance_provider = _FakeProvider()

    response = settings_client.patch(
        "/app/settings", json={"radianceBaseUrl": "http://new.test/"}
    )

    assert response.status_code == 200
    assert response.json()["settings"]["radianceBaseUrl"] == "http://new.test"
    assert runtime_settings.get_radiance_endpoint()[0] == "http://new.test"

    provider = get_radiance_provider()
    assert provider.client.base_url == "http://new.test"
    assert provider_module._radiance_provider is provider


def test_patch_api_key_null_clears_and_omitting_key_keeps_it(settings_client) -> None:
    runtime_settings.update_runtime_settings(radiance_api_key="keep-me")

    kept = settings_client.patch(
        "/app/settings", json={"radianceBaseUrl": "http://radiance.test"}
    )
    assert kept.status_code == 200
    assert kept.json()["settings"]["hasRadianceApiKey"] is True

    cleared = settings_client.patch("/app/settings", json={"radianceApiKey": None})
    assert cleared.status_code == 200
    assert cleared.json()["settings"]["hasRadianceApiKey"] is False
    assert runtime_settings.get_radiance_endpoint()[1] is None


def test_patch_while_pending_returns_409_and_leaves_provider_and_settings(
    settings_client,
) -> None:
    runtime_settings.update_runtime_settings(radiance_base_url="http://old.test")
    fake = _FakeProvider(
        snapshot=GenerationQueueStatus(pending_jobs=({"generation_id": "job-1"},))
    )
    provider_module._radiance_provider = fake  # type: ignore[assignment]

    response = settings_client.patch(
        "/app/settings", json={"radianceBaseUrl": "http://new.test"}
    )

    assert response.status_code == 409
    assert response.json()["error"]["code"] == "radiance_busy"
    assert provider_module._radiance_provider is fake
    assert runtime_settings.get_radiance_endpoint()[0] == "http://old.test"

    # A non-radiance change is not gated by the busy guard.
    other = settings_client.patch("/app/settings", json={"modelWorkLeaseWidth": 2})
    assert other.status_code == 200


def test_invalidate_radiance_provider_drops_singleton() -> None:
    fake = _FakeProvider()
    provider_module._radiance_provider = fake  # type: ignore[assignment]

    invalidate_radiance_provider()

    assert provider_module._radiance_provider is None
    assert fake.aclose_calls == 1


class _StubRadianceHttp:
    def __init__(self, response: httpx.Response | None = None, error: Exception | None = None):
        self.response = response
        self.error = error
        self.request: httpx.Request | None = None

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_exc):
        return None

    async def get(self, url: str, headers=None):
        self.request = httpx.Request("GET", url, headers=headers or {})
        if self.error is not None:
            raise self.error
        assert self.response is not None
        return self.response


def _stub_httpx_client(monkeypatch: pytest.MonkeyPatch, stub: _StubRadianceHttp):
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: stub)
    return stub


def test_radiance_test_returns_ok_with_model_count(
    settings_client, monkeypatch: pytest.MonkeyPatch
) -> None:
    stub = _StubRadianceHttp(
        response=httpx.Response(200, json={"data": [{"id": "a"}, {"id": "b"}]})
    )
    _stub_httpx_client(monkeypatch, stub)
    provider_module._radiance_provider = _FakeProvider()  # type: ignore[assignment]
    before = provider_module._radiance_provider

    response = settings_client.post(
        "/app/settings/radiance-test",
        json={"baseUrl": "http://stub.test/", "apiKey": "test-key"},
    )

    assert response.status_code == 200
    assert response.json() == {"ok": True, "models": 2}
    assert stub.request is not None
    assert str(stub.request.url) == "http://stub.test/v1/models"
    assert stub.request.headers["Authorization"] == "Bearer test-key"
    assert provider_module._radiance_provider is before


def test_radiance_test_uses_saved_api_key_when_absent_and_null_means_no_key(
    settings_client, monkeypatch: pytest.MonkeyPatch
) -> None:
    runtime_settings.update_runtime_settings(radiance_api_key="saved-key")
    stub = _StubRadianceHttp(response=httpx.Response(200, json={"data": []}))
    _stub_httpx_client(monkeypatch, stub)

    absent = settings_client.post(
        "/app/settings/radiance-test", json={"baseUrl": "http://stub.test"}
    )
    assert absent.status_code == 200
    assert absent.json() == {"ok": True, "models": 0}
    assert stub.request is not None
    assert stub.request.headers["Authorization"] == "Bearer saved-key"

    explicit_null = settings_client.post(
        "/app/settings/radiance-test",
        json={"baseUrl": "http://stub.test", "apiKey": None},
    )
    assert explicit_null.status_code == 200
    assert explicit_null.json() == {"ok": True, "models": 0}
    assert stub.request is not None
    assert "Authorization" not in stub.request.headers


def test_radiance_test_unreachable_returns_ok_false(
    settings_client, monkeypatch: pytest.MonkeyPatch
) -> None:
    stub = _StubRadianceHttp(error=httpx.ConnectError("refused"))
    _stub_httpx_client(monkeypatch, stub)

    response = settings_client.post(
        "/app/settings/radiance-test", json={"baseUrl": "http://unreachable.test"}
    )

    assert response.status_code == 200
    payload = response.json()
    assert payload["ok"] is False
    assert payload["status"] is None
    assert payload["error"]


def test_radiance_test_http_error_returns_status(
    settings_client, monkeypatch: pytest.MonkeyPatch
) -> None:
    stub = _StubRadianceHttp(response=httpx.Response(503, text="unavailable"))
    _stub_httpx_client(monkeypatch, stub)

    response = settings_client.post(
        "/app/settings/radiance-test", json={"baseUrl": "http://stub.test"}
    )

    assert response.status_code == 200
    assert response.json() == {
        "ok": False,
        "status": 503,
        "error": "Radiance returned HTTP 503",
    }


def test_provider_defaults_use_runtime_endpoint() -> None:
    runtime_settings.update_runtime_settings(
        radiance_base_url="http://runtime.test/",
        radiance_api_key="runtime-key",
    )

    provider = RadianceProvider()

    assert provider.client.base_url == "http://runtime.test"
    assert provider.client._client.headers["Authorization"] == "Bearer runtime-key"


def test_provider_explicit_args_override_runtime_endpoint() -> None:
    runtime_settings.update_runtime_settings(radiance_base_url="http://runtime.test")

    provider = RadianceProvider(base_url="http://explicit.test", api_key="explicit-key")

    assert provider.client.base_url == "http://explicit.test"
    assert provider.client._client.headers["Authorization"] == "Bearer explicit-key"


@pytest.mark.anyio
async def test_default_constructed_provider_owns_and_closes_its_client() -> None:
    provider = RadianceProvider()

    assert provider._owns_client is True
    assert provider.client._client.is_closed is False

    await provider.aclose()

    assert provider.client._client.is_closed is True


@pytest.mark.anyio
async def test_injected_client_is_not_owned_or_closed_by_provider() -> None:
    from services.radiance.client import RadianceClient

    http_client = httpx.AsyncClient(
        transport=httpx.MockTransport(lambda request: httpx.Response(200)),
        base_url="http://injected.test",
    )
    client = RadianceClient("http://injected.test", http_client=http_client)
    provider = RadianceProvider(client=client)

    assert provider._owns_client is False

    await provider.aclose()

    assert http_client.is_closed is False
    await client.aclose()


def test_patch_while_active_returns_409_and_leaves_provider_and_settings(
    settings_client,
) -> None:
    runtime_settings.update_runtime_settings(radiance_base_url="http://old.test")
    fake = _FakeProvider(
        snapshot=GenerationQueueStatus(active_jobs=({"generation_id": "job-1"},))
    )
    provider_module._radiance_provider = fake  # type: ignore[assignment]

    response = settings_client.patch(
        "/app/settings", json={"radianceBaseUrl": "http://new.test"}
    )

    assert response.status_code == 409
    assert response.json()["error"]["code"] == "radiance_busy"
    assert provider_module._radiance_provider is fake
    assert runtime_settings.get_radiance_endpoint()[0] == "http://old.test"
