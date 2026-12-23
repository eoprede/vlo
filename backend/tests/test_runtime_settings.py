import json
from pathlib import Path

import pytest

from services import runtime_settings
from services.hardware import VramInfo
from routers import app_settings


def test_runtime_settings_persist_model_work_lease_width(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    settings_path = tmp_path / "app_settings.json"
    monkeypatch.setattr(runtime_settings, "SETTINGS_PATH", settings_path)

    settings = runtime_settings.update_runtime_settings(model_work_lease_width=3)

    assert settings["model_work_lease_width"] == 3
    assert json.loads(settings_path.read_text(encoding="utf-8")) == {
        "model_work_lease_width": 3
    }


def test_runtime_settings_defaults_and_validates_lease_width(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(runtime_settings, "SETTINGS_PATH", tmp_path / "settings.json")

    assert runtime_settings.get_runtime_settings()["model_work_lease_width"] == 1
    assert runtime_settings.get_model_work_lease_width() == 1

    with pytest.raises(ValueError, match="lease width"):
        runtime_settings.update_runtime_settings(model_work_lease_width=0)
    with pytest.raises(ValueError, match="lease width"):
        runtime_settings.update_runtime_settings(model_work_lease_width=9)


def test_public_settings_payload_omits_workflow_fields_and_keeps_hardware(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(runtime_settings, "SETTINGS_PATH", tmp_path / "settings.json")

    payload = app_settings.build_public_settings_payload(
        VramInfo(total_mb=48 * 1024, source="nvidia_smi"),
    )

    assert "workflowMode" not in payload["settings"]
    assert "highVramPromptStatus" not in payload["settings"]
    assert "shouldPromptForHighVram" not in payload["recommendations"]
    assert payload["hardware"]["vram"]["meetsHighVramThreshold"] is True
    assert payload["hardware"]["vram"]["totalMb"] == 48 * 1024


def test_public_settings_payload_includes_radiance_endpoint_without_key(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(runtime_settings, "SETTINGS_PATH", tmp_path / "settings.json")
    monkeypatch.delenv("RADIANCE_URL", raising=False)
    monkeypatch.delenv("RADIANCE_API_KEY", raising=False)
    runtime_settings.update_runtime_settings(
        radiance_base_url="http://radiance.test/",
        radiance_api_key="payload-secret",
    )

    payload = app_settings.build_public_settings_payload(
        VramInfo(total_mb=48 * 1024, source="nvidia_smi"),
    )

    assert payload["settings"]["radianceBaseUrl"] == "http://radiance.test"
    assert payload["settings"]["hasRadianceApiKey"] is True
    assert "radianceApiKey" not in payload["settings"]
    assert "payload-secret" not in str(payload)