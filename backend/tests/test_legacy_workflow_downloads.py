import json
from pathlib import Path

from services import model_registry, runtime_settings


def test_configured_legacy_install_enables_workflow_downloads(
    tmp_path: Path,
    monkeypatch,
) -> None:
    settings_path = tmp_path / "app_settings.json"
    settings_path.write_text(
        json.dumps(
            {
                "comfyui_install_dir": str(tmp_path),
                "comfyui_url": "http://127.0.0.1:8188",
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setattr(runtime_settings, "SETTINGS_PATH", settings_path)
    workflow = {
        "nodes": [
            {
                "properties": {
                    "models": [
                        {
                            "name": "model.safetensors",
                            "url": "https://huggingface.co/acme/repo/resolve/main/model.safetensors",
                            "directory": "checkpoints",
                        }
                    ]
                }
            }
        ]
    }

    assert model_registry.is_comfyui_model_downloads_enabled()
    models = model_registry.get_available_workflow_models("workflow", workflow)
    assert len(models) == 1
    specs = model_registry.get_workflow_download_specs(
        "workflow", "checkpoints:model.safetensors", workflow
    )
    assert Path(specs[0].dest_path) == (
        tmp_path / "models" / "checkpoints" / "model.safetensors"
    )
