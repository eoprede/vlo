from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import main
from routers import app_settings
from services import runtime_settings
from services.hardware import VramInfo


@pytest.fixture
def settings_client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(runtime_settings, "SETTINGS_PATH", tmp_path / "app_settings.json")
    monkeypatch.setattr(
        app_settings,
        "detect_local_vram",
        lambda: VramInfo(total_mb=16 * 1024, source="test"),
    )
    # Without a frontend build the catch-all route does not exist; hide any
    # local dist so /workflows must 404 rather than serve index.html.
    monkeypatch.setattr(main, "FRONTEND_INDEX_FILE", tmp_path / "missing-index.html")
    return TestClient(main.app)


def test_workflows_endpoint_is_gone(settings_client) -> None:
    assert settings_client.get("/workflows").status_code == 404


def test_app_settings_omits_workflow_fields(settings_client) -> None:
    response = settings_client.get("/app/settings")

    assert response.status_code == 200
    payload = response.json()
    assert "workflowMode" not in payload["settings"]
    assert "highVramPromptStatus" not in payload["settings"]
    assert "shouldPromptForHighVram" not in payload["recommendations"]
    # Hardware / VRAM payload is kept.
    assert payload["hardware"]["vram"]["totalMb"] == 16 * 1024
    assert "highVramThresholdMb" in payload["hardware"]


def test_patch_with_stale_workflow_keys_is_accepted(settings_client) -> None:
    response = settings_client.patch(
        "/app/settings",
        json={"workflowMode": "high_vram", "highVramPromptStatus": "accepted"},
    )

    assert response.status_code == 200
    assert "workflowMode" not in response.json()["settings"]