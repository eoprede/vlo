"""Persistent runtime settings edited from the app UI."""

from __future__ import annotations

import json
import logging
import os
from pathlib import Path
from typing import Any, Literal, TypedDict

import config
from config import RUNTIME_ROOT
from services.hardware import HIGH_VRAM_THRESHOLD_MB

logger = logging.getLogger(__name__)

WorkflowMode = Literal["default", "high_vram"]
HighVramPromptStatus = Literal["accepted", "declined"]

WORKFLOW_MODES: set[str] = {"default", "high_vram"}
HIGH_VRAM_PROMPT_STATUSES: set[str] = {"accepted", "declined"}

DEFAULT_MODEL_WORK_LEASE_WIDTH = 1
MAX_MODEL_WORK_LEASE_WIDTH = 8

SETTINGS_PATH = RUNTIME_ROOT / "app_settings.json"
_UNSET = object()


class RuntimeSettings(TypedDict, total=False):
    workflow_mode: WorkflowMode
    high_vram_prompt_status: HighVramPromptStatus | None
    model_work_lease_width: int
    radiance_base_url: str
    radiance_api_key: str | None


def _env_workflow_mode() -> WorkflowMode:
    raw_mode = os.environ.get("VLO_WORKFLOW_MODE", "default").strip().lower()
    return "high_vram" if raw_mode in {"high_vram", "high-vram", "highvram"} else "default"


def _read_raw_settings() -> dict[str, Any]:
    try:
        payload = json.loads(SETTINGS_PATH.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    except (OSError, json.JSONDecodeError) as exc:
        logger.warning("Failed to read runtime settings from %s: %s", SETTINGS_PATH, exc)
        return {}

    return payload if isinstance(payload, dict) else {}


def _write_raw_settings(settings: dict[str, Any]) -> None:
    SETTINGS_PATH.parent.mkdir(parents=True, exist_ok=True)
    SETTINGS_PATH.write_text(json.dumps(settings, indent=2), encoding="utf-8")


def _normalize_workflow_mode(value: Any, fallback: WorkflowMode) -> WorkflowMode:
    if isinstance(value, str):
        normalized = value.strip().lower().replace("-", "_")
        if normalized in WORKFLOW_MODES:
            return normalized  # type: ignore[return-value]
    return fallback


def _normalize_prompt_status(value: Any, allowed: set[str]) -> str | None:
    if value is None:
        return None
    if isinstance(value, str):
        normalized = value.strip().lower()
        if normalized == "dismissed" and "declined" in allowed:
            return "declined"
        if normalized in allowed:
            return normalized
    return None


def _normalize_lease_width(value: Any) -> int:
    try:
        width = int(value)
    except (TypeError, ValueError):
        return DEFAULT_MODEL_WORK_LEASE_WIDTH
    if width < 1 or width > MAX_MODEL_WORK_LEASE_WIDTH:
        return DEFAULT_MODEL_WORK_LEASE_WIDTH
    return width


def _normalize_radiance_base_url(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    normalized = value.strip().rstrip("/")
    return normalized or None


def _normalize_radiance_api_key(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    normalized = value.strip()
    return normalized or None


def get_radiance_endpoint() -> tuple[str, str | None]:
    """Effective Radiance endpoint: persisted settings > env > config fallback."""
    raw = _read_raw_settings()
    base_url = _normalize_radiance_base_url(raw.get("radiance_base_url"))
    if base_url is None:
        base_url = _normalize_radiance_base_url(os.environ.get("RADIANCE_URL"))
    if base_url is None:
        base_url = _normalize_radiance_base_url(config.RADIANCE_URL) or (
            "http://192.168.1.110:8000"
        )
    api_key = _normalize_radiance_api_key(raw.get("radiance_api_key"))
    if api_key is None:
        api_key = _normalize_radiance_api_key(os.environ.get("RADIANCE_API_KEY"))
    if api_key is None:
        api_key = _normalize_radiance_api_key(config.RADIANCE_API_KEY)
    return base_url, api_key


def get_runtime_settings() -> RuntimeSettings:
    raw = _read_raw_settings()
    workflow_mode = _normalize_workflow_mode(
        raw.get("workflow_mode"),
        _env_workflow_mode(),
    )
    radiance_base_url, radiance_api_key = get_radiance_endpoint()

    return {
        "workflow_mode": workflow_mode,
        "high_vram_prompt_status": _normalize_prompt_status(
            raw.get("high_vram_prompt_status"),
            HIGH_VRAM_PROMPT_STATUSES,
        ),  # type: ignore[typeddict-item]
        "model_work_lease_width": _normalize_lease_width(
            raw.get("model_work_lease_width", DEFAULT_MODEL_WORK_LEASE_WIDTH)
        ),
        "radiance_base_url": radiance_base_url,
        "radiance_api_key": radiance_api_key,
    }


def update_runtime_settings(
    *,
    workflow_mode: WorkflowMode | None = None,
    high_vram_prompt_status: HighVramPromptStatus | None = None,
    model_work_lease_width: int | None = None,
    radiance_base_url: object = _UNSET,
    radiance_api_key: object = _UNSET,
) -> RuntimeSettings:
    raw = _read_raw_settings()

    if workflow_mode is not None:
        if workflow_mode not in WORKFLOW_MODES:
            raise ValueError("Invalid workflow mode")
        raw["workflow_mode"] = workflow_mode
        if workflow_mode == "high_vram" and high_vram_prompt_status is None:
            raw["high_vram_prompt_status"] = "accepted"

    if high_vram_prompt_status is not None:
        if high_vram_prompt_status not in HIGH_VRAM_PROMPT_STATUSES:
            raise ValueError("Invalid high VRAM prompt status")
        raw["high_vram_prompt_status"] = high_vram_prompt_status

    if model_work_lease_width is not None:
        width = int(model_work_lease_width)
        if width < 1 or width > MAX_MODEL_WORK_LEASE_WIDTH:
            raise ValueError(
                f"Model work lease width must be between 1 and {MAX_MODEL_WORK_LEASE_WIDTH}"
            )
        raw["model_work_lease_width"] = width

    if radiance_base_url is not _UNSET:
        if radiance_base_url is None:
            raw.pop("radiance_base_url", None)
        elif isinstance(radiance_base_url, str):
            normalized = _normalize_radiance_base_url(radiance_base_url)
            if normalized is None:
                raw.pop("radiance_base_url", None)
            else:
                raw["radiance_base_url"] = normalized
        else:
            raise ValueError("Radiance base URL must be a string")

    if radiance_api_key is not _UNSET:
        if radiance_api_key is None:
            raw.pop("radiance_api_key", None)
        elif isinstance(radiance_api_key, str):
            normalized = _normalize_radiance_api_key(radiance_api_key)
            if normalized is None:
                raw.pop("radiance_api_key", None)
            else:
                raw["radiance_api_key"] = normalized
        else:
            raise ValueError("Radiance API key must be a string")

    _write_raw_settings(raw)
    return get_runtime_settings()


def get_workflow_mode() -> WorkflowMode:
    return get_runtime_settings()["workflow_mode"]


def get_model_work_lease_width() -> int:
    return get_runtime_settings()["model_work_lease_width"]


def _normalize_install_dir(value: Any) -> str | None:
    if value is None or not isinstance(value, str):
        return None
    normalized = value.strip()
    if not normalized:
        return None
    return str(Path(normalized).expanduser())


def get_comfyui_url() -> str:
    """Legacy workflow-download endpoint configuration."""
    raw = _read_raw_settings().get("comfyui_url")
    if isinstance(raw, str) and raw.strip():
        return raw.strip()
    return (
        os.environ.get("COMFYUI_URL", "http://127.0.0.1:8188").strip()
        or "http://127.0.0.1:8188"
    )


def get_comfyui_install_dir() -> Path | None:
    """Legacy workflow-download destination, never used by Radiance generation."""
    raw = _read_raw_settings()
    value = (
        raw.get("comfyui_install_dir")
        if "comfyui_install_dir" in raw
        else os.environ.get("COMFYUI_INSTALL_DIR")
    )
    normalized = _normalize_install_dir(value)
    return Path(normalized) if normalized is not None else None


def should_prompt_for_high_vram(total_vram_mb: int | None) -> bool:
    settings = get_runtime_settings()
    return (
        total_vram_mb is not None
        and total_vram_mb >= HIGH_VRAM_THRESHOLD_MB
        and settings["workflow_mode"] == "default"
        and settings.get("high_vram_prompt_status") is None
    )
