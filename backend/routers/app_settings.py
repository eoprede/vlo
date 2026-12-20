from __future__ import annotations

import asyncio
import logging
from typing import Any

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

    try:
        updated = update_runtime_settings(**update_kwargs)  # type: ignore[arg-type]
    except ValueError as exc:
        return error_response(
            400,
            "invalid_app_settings",
            str(exc),
            retryable=False,
        )

    get_model_work_coordinator().set_resource_width(
        LOCAL_GPU_RESOURCE,
        updated["model_work_lease_width"],
    )
    return build_public_settings_payload()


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
