import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import main
from routers import workflows


client = TestClient(main.app)


def test_workflow_catalog_contains_packaged_workflows() -> None:
    response = client.get("/workflows")

    assert response.status_code == 200
    payload = (
        response.json()
        if "application/json" in response.headers.get("content-type", "")
        else {}
    )
    assert any(item["id"] == "vlo_krea2_turbo.json" for item in payload)


def test_workflow_rules_endpoint_preserves_section_contract() -> None:
    response = client.get("/workflows/vlo_krea2_turbo.json/rules")

    assert response.status_code == 200
    payload = (
        response.json()
        if "application/json" in response.headers.get("content-type", "")
        else {}
    )
    assert payload.get("workflow_id") == "vlo_krea2_turbo.json"
    assert payload["rules"]["sections"] == [
        {
            "id": "lora_loaders",
            "title": "LoRA loaders",
            "order": 3,
            "default_open": True,
        },
        {
            "id": "advanced_settings",
            "title": "Advanced Settings",
            "order": 4,
            "default_open": False,
        },
    ]


def test_workflow_rules_endpoint_preserves_extension_config(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_dir = tmp_path / "user"
    packaged_dir = tmp_path / "packaged"
    user_dir.mkdir()
    packaged_dir.mkdir()
    (user_dir / "selected.json").write_text("{}", encoding="utf-8")
    (user_dir / "selected.rules.json").write_text(
        json.dumps(
            {
                "version": 3,
                "sections": [
                    {
                        "id": "prompts",
                        "title": "Selected title",
                        "order": 7,
                        "extension": {
                            "extension_id": "example.host",
                            "contribution_id": "host-section",
                            "config": {"answer": 42},
                        },
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setattr(workflows, "WORKFLOWS_DIR", user_dir)
    monkeypatch.setattr(workflows, "get_packaged_workflows_dir", lambda: packaged_dir)

    response = client.get("/workflows/selected.json/rules")

    assert response.status_code == 200
    section = response.json()["rules"]["sections"][0]
    assert section["title"] == "Selected title"
    assert section["order"] == 7
    assert section["extension"]["config"] == {"answer": 42}
