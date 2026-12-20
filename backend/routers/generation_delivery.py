from __future__ import annotations

from fastapi import APIRouter, WebSocket

from services.generation_delivery import generation_holding_service

router = APIRouter(prefix="/app/generation-delivery", tags=["generation-delivery"])


@router.websocket("/ws")
async def generation_delivery_websocket(ws: WebSocket):
    project_id = ws.query_params.get("projectId", "").strip()
    if not project_id:
        await ws.accept()
        await ws.close(code=1008, reason="projectId is required")
        return
    previous_instance_id = (
        ws.query_params.get("previousInstanceId")
        or ws.query_params.get("previous_instance_id")
        or ws.query_params.get("instanceId")
    )
    await generation_holding_service.attach_consumer(
        project_id,
        ws,
        handshake=True,
        previous_instance_id=previous_instance_id,
    )
