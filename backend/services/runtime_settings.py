"""Persistent runtime settings edited from the app UI."""

from __future__ import annotations

import json
import logging
import os
from typing import Any, TypedDict

import config
from config import RUNTIME_ROOT

logger = logging.getLogger(__name__)

DEFAULT_MODEL_WORK_LEASE_WIDTH = 1
MAX_MODEL_WORK_LEASE_WIDTH = 8

SETTINGS_PATH = RUNTIME_ROOT / "app_settings.json"
_UNSET = object()


class RuntimeSettings(TypedDict, total=False):
    model_work_lease_width: int
    radiance_base_url: str
    radiance_api_key: str | None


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
    radiance_base_url, radiance_api_key = get_radiance_endpoint()

    return {
        "model_work_lease_width": _normalize_lease_width(
            _read_raw_settings().get("model_work_lease_width", DEFAULT_MODEL_WORK_LEASE_WIDTH)
        ),
        "radiance_base_url": radiance_base_url,
        "radiance_api_key": radiance_api_key,
    }


def update_runtime_settings(
    *,
    model_work_lease_width: int | None = None,
    radiance_base_url: object = _UNSET,
    radiance_api_key: object = _UNSET,
) -> RuntimeSettings:
    raw = _read_raw_settings()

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


def get_model_work_lease_width() -> int:
    return get_runtime_settings()["model_work_lease_width"]