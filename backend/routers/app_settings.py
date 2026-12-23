from __future__ import annotations

import asyncio
import logging
from typing import Any

import httpx
from fastapi import APIRouter, Request, WebSocket, WebSocketDisconnect
from fastapi.concurrency import run_in_threadpool

from api_errors import error_response
from services.hardware import HIGH_VRAM_THRESHOLD_MB, VramInfo, detect_local_vram
from services.model_work import (
    LEDGER_GAP,
    LOCAL_GPU_RESOURCE,
    get_model_work_coordinator,
)
from services.runtime_settings import (
    get_runtime_settings,
    should_prompt_for_high_vram,
    update_runtime_settings,
)
from services.menu_layouts import (
    MenuLayoutConflictError,
    delete_menu_layout,
    get_menu_layout,
    put_menu_layout,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/app", tags=["app-settings"])


def build_public_settings_payload(
    vram_info: VramInfo | None = None,
) -> dict[str, Any]:
    settings = get_runtime_settings()
    resolved_vram = vram_info if vram_info is not None else detect_local_vram()

    return {
        "settings": {
            "workflowMode": settings["workflow_mode"],
            "highVramPromptStatus": settings.get("high_vram_prompt_status"),
            "modelWorkLeaseWidth": settings.get("model_work_lease_width", 1),
            "radianceBaseUrl": settings.get("radiance_base_url", ""),
            "hasRadianceApiKey": bool(settings.get("radiance_api_key")),
        },
        "hardware": {
            "vram": {
                "totalMb": resolved_vram.total_mb,
                "source": resolved_vram.source,
                "meetsHighVramThreshold": resolved_vram.meets_high_vram_threshold,
            },
            "highVramThresholdMb": HIGH_VRAM_THRESHOLD_MB,
        },
        "recommendations": {
            "shouldPromptForHighVram": should_prompt_for_high_vram(
                resolved_vram.total_mb,
            ),
        },
    }


def _optional_string(payload: dict[str, Any], key: str) -> str | None:
    value = payload.get(key)
    return value if isinstance(value, str) else None


def _snapshot_is_busy(snapshot: Any) -> bool:
    """True when a queue snapshot reports any active or pending job."""
    for attr in ("active_count", "pending_count"):
        value = getattr(snapshot, attr, None)
        if isinstance(value, int) and not isinstance(value, bool):
            if value > 0:
                return True
    for attr in ("active_jobs", "pending_jobs", "active", "pending"):
        value = getattr(snapshot, attr, None)
        if isinstance(value, (list, tuple)) and value:
            return True
    if isinstance(snapshot, dict):
        for key in ("active_count", "pending_count"):
            value = snapshot.get(key)
            if isinstance(value, int) and not isinstance(value, bool) and value > 0:
                return True
        for key in ("active", "pending", "active_jobs", "pending_jobs"):
            value = snapshot.get(key)
            if isinstance(value, (list, tuple)) and value:
                return True
    return False


def _radiance_is_busy() -> bool:
    # Imported here so a PATCH never instantiates the provider just to check.
    from services.radiance import provider as radiance_provider

    current = radiance_provider._radiance_provider
    if current is None:
        return False
    return _snapshot_is_busy(current.queue_snapshot())


@router.get("/settings")
async def get_app_settings():
    return build_public_settings_payload()


@router.patch("/settings")
async def patch_app_settings(request: Request):
    body = await request.json()
    if not isinstance(body, dict):
        return error_response(
            400,
            "invalid_app_settings_payload",
            "Settings payload must be an object",
            retryable=False,
        )

    update_kwargs: dict[str, Any] = {
        "workflow_mode": _optional_string(body, "workflowMode"),
        "high_vram_prompt_status": _optional_string(body, "highVramPromptStatus"),
    }
    if "modelWorkLeaseWidth" in body:
        raw_width = body.get("modelWorkLeaseWidth")
        if not isinstance(raw_width, int) or isinstance(raw_width, bool):
            return error_response(
                400,
                "invalid_model_work_lease_width",
                "Model work lease width must be an integer",
                retryable=False,
            )
        update_kwargs["model_work_lease_width"] = raw_width

    radiance_changed = False
    if "radianceBaseUrl" in body:
        raw_url = body.get("radianceBaseUrl")
        if not isinstance(raw_url, str):
            return error_response(
                400,
                "invalid_radiance_base_url",
                "Radiance base URL must be a string",
                retryable=False,
            )
        update_kwargs["radiance_base_url"] = raw_url
        radiance_changed = True
    if "radianceApiKey" in body:
        raw_key = body.get("radianceApiKey")
        if raw_key is not None and not isinstance(raw_key, str):
            return error_response(
                400,
                "invalid_radiance_api_key",
                "Radiance API key must be a string or null",
                retryable=False,
            )
        update_kwargs["radiance_api_key"] = raw_key
        radiance_changed = True

    if radiance_changed and _radiance_is_busy():
        return error_response(
            409,
            "radiance_busy",
            "Radiance has an active or pending job; wait for it to finish before changing the endpoint",
            retryable=True,
        )

    try:
        updated = update_runtime_settings(**update_kwargs)  # type: ignore[arg-type]
    except ValueError as exc:
        return error_response(
            400,
            "invalid_app_settings",
            str(exc),
            retryable=False,
        )

    if radiance_changed:
        from services.radiance.provider import invalidate_radiance_provider

        invalidate_radiance_provider()

    get_model_work_coordinator().set_resource_width(
        LOCAL_GPU_RESOURCE,
        updated["model_work_lease_width"],
    )
    return build_public_settings_payload()


@router.post("/settings/radiance-test")
async def test_radiance_endpoint(request: Request):
    body = await request.json()
    if not isinstance(body, dict):
        return error_response(
            400,
            "invalid_radiance_test_payload",
            "Radiance test payload must be an object",
            retryable=False,
        )
    raw_url = body.get("baseUrl")
    if not isinstance(raw_url, str) or not raw_url.strip():
        return error_response(
            400,
            "invalid_radiance_test_payload",
            "Radiance test baseUrl must be a non-empty string",
            retryable=False,
        )
    raw_key = body.get("apiKey")
    if raw_key is not None and not isinstance(raw_key, str):
        return error_response(
            400,
            "invalid_radiance_test_payload",
            "Radiance test apiKey must be a string or null",
            retryable=False,
        )
    base_url = raw_url.strip().rstrip("/")
    headers = {"Authorization": f"Bearer {raw_key}"} if raw_key else {}
    try:
        async with httpx.AsyncClient(timeout=5.0) as client:
            response = await client.get(f"{base_url}/v1/models", headers=headers)
    except httpx.HTTPError as exc:
        return {"ok": False, "status": None, "error": str(exc) or type(exc).__name__}
    if not 200 <= response.status_code < 300:
        return {
            "ok": False,
            "status": response.status_code,
            "error": f"Radiance returned HTTP {response.status_code}",
        }
    try:
        payload = response.json()
    except ValueError:
        return {
            "ok": False,
            "status": response.status_code,
            "error": "Radiance returned a non-JSON model list",
        }
    if isinstance(payload, dict):
        models = payload.get("data", payload.get("models"))
    else:
        models = payload if isinstance(payload, list) else None
    if not isinstance(models, list):
        return {
            "ok": False,
            "status": response.status_code,
            "error": "Radiance model list is missing a data array",
        }
    return {"ok": True, "models": len(models)}


@router.get("/model-work")
async def get_model_work_ledger():
    return get_model_work_coordinator().snapshot().to_payload()


@router.post("/model-work/{entry_id}/unsafe-release")
async def unsafe_release_model_work(entry_id: str):
    released = get_model_work_coordinator().unsafe_release(entry_id)
    if not released:
        return error_response(
            404,
            "model_work_entry_not_found",
            "No active model-work entry with that id",
            retryable=False,
        )
    return {"released": True}


@router.websocket("/model-work/ws")
async def model_work_events(websocket: WebSocket):
    await websocket.accept()
    stream = get_model_work_coordinator().open_stream()

    async def _push_events() -> None:
        await websocket.send_json({"type": "snapshot", "data": stream.snapshot.to_payload()})
        async for event in stream.events():
            if event is LEDGER_GAP:
                await websocket.send_json(
                    {"type": "snapshot", "data": stream.resync().to_payload()}
                )
                continue
            await websocket.send_json({"type": "event", "data": event.to_payload()})

    async def _await_disconnect() -> None:
        while True:
            message = await websocket.receive()
            if message["type"] == "websocket.disconnect":
                return

    sender = asyncio.create_task(_push_events())
    receiver = asyncio.create_task(_await_disconnect())
    try:
        done, pending = await asyncio.wait(
            {sender, receiver},
            return_when=asyncio.FIRST_COMPLETED,
        )
        for task in pending:
            task.cancel()
        await asyncio.gather(*pending, return_exceptions=True)
        for task in done:
            exc = task.exception()
            if exc is not None and not isinstance(exc, WebSocketDisconnect):
                logger.warning("Model work event stream ended: %s", exc)
    finally:
        stream.close()


@router.get("/menu-layouts/{menu_id}")
async def get_persisted_menu_layout(menu_id: str):
    try:
        return await run_in_threadpool(get_menu_layout, menu_id)
    except ValueError as exc:
        return error_response(400, "invalid_menu_layout_id", str(exc), retryable=False)
    except OSError as exc:
        return error_response(
            500,
            "menu_layout_read_failed",
            "Failed to read the menu layout",
            retryable=True,
            details={"reason": str(exc)},
        )


@router.put("/menu-layouts/{menu_id}")
async def put_persisted_menu_layout(menu_id: str, request: Request):
    body = await request.json()
    if not isinstance(body, dict):
        return error_response(
            400,
            "invalid_menu_layout_payload",
            "Menu layout payload must be an object",
            retryable=False,
        )
    try:
        return await run_in_threadpool(
            put_menu_layout,
            menu_id,
            body.get("customization"),
            body.get("baseRevision"),
        )
    except MenuLayoutConflictError as exc:
        return error_response(
            409,
            "menu_layout_revision_conflict",
            str(exc),
            retryable=True,
        )
    except ValueError as exc:
        return error_response(
            400,
            "invalid_menu_layout_payload",
            str(exc),
            retryable=False,
        )
    except OSError as exc:
        return error_response(
            500,
            "menu_layout_write_failed",
            "Failed to save the menu layout",
            retryable=True,
            details={"reason": str(exc)},
        )


@router.delete("/menu-layouts/{menu_id}")
async def delete_persisted_menu_layout(menu_id: str):
    try:
        return await run_in_threadpool(delete_menu_layout, menu_id)
    except ValueError as exc:
        return error_response(400, "invalid_menu_layout_id", str(exc), retryable=False)
    except OSError as exc:
        return error_response(
            500,
            "menu_layout_delete_failed",
            "Failed to reset the menu layout",
            retryable=True,
            details={"reason": str(exc)},
        )
