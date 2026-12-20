from __future__ import annotations

import asyncio
import logging
import uuid
from collections.abc import Mapping
from typing import Any

from fastapi import WebSocket, WebSocketDisconnect

logger = logging.getLogger(__name__)

# One identity per backend process. Radiance job snapshots and the delivery
# WebSocket handshake use the same value so clients can detect a restart.
BACKEND_INSTANCE_ID = uuid.uuid4().hex
_UNSCOPED_DELIVERY_PROJECT = "__unscoped__"


def get_backend_instance_id() -> str:
    return BACKEND_INSTANCE_ID


class GenerationCancelError(RuntimeError):
    """A provider refused a cancellation request."""


class _ProjectConsumer:
    def __init__(self, project_id: str, websocket: WebSocket) -> None:
        self.id = str(uuid.uuid4())
        self.project_id = project_id
        self.websocket = websocket
        self.connected_at = asyncio.get_running_loop().time()


class GenerationHoldingService:
    """Provider-neutral WebSocket fan-out for normalized generation events.

    The name is retained as the existing import seam. Legacy provider delivery
    manifests and replay monitors do not participate in this service.
    """

    def __init__(self, root=None) -> None:
        del root
        self._lock = asyncio.Lock()
        self._project_consumers: dict[str, list[_ProjectConsumer]] = {}
        self._active_consumer_id_by_project: dict[str, str] = {}
        self._provider_events: dict[str, dict[str, Any]] = {}

    async def publish_provider_event(
        self, event: object, project_id: str | None = None
    ) -> dict[str, Any]:
        if hasattr(event, "to_dict"):
            payload = dict(event.to_dict())  # type: ignore[attr-defined]
        elif isinstance(event, Mapping):
            payload = dict(event)
        else:
            raise TypeError("provider delivery events must be mappings or event objects")

        scoped_project_id = project_id or _UNSCOPED_DELIVERY_PROJECT
        payload["project_id"] = scoped_project_id
        payload.setdefault("instance_id", get_backend_instance_id())
        payload.setdefault("instanceId", get_backend_instance_id())
        generation_id = payload.get("generation_id")
        if isinstance(generation_id, str) and generation_id:
            self._provider_events[f"{scoped_project_id}:{generation_id}"] = payload

        message = {
            "type": "radiance_event",
            "data": payload,
            "project_id": scoped_project_id,
        }
        await self._broadcast_payload(scoped_project_id, message)
        return payload

    def provider_event_snapshot(self) -> list[dict[str, Any]]:
        return [dict(event) for event in self._provider_events.values()]

    async def interrupt_provider_generations(
        self, project_id: str | None = None
    ) -> list[dict[str, Any]]:
        """Mark retained unfinished events after a backend restart."""
        terminal = {
            "succeeded",
            "failed",
            "cancelled",
            "canceled",
            "expired",
            "output_unavailable",
            "interrupted",
        }
        interrupted: list[dict[str, Any]] = []
        for key, payload in list(self._provider_events.items()):
            scope = str(payload.get("project_id", _UNSCOPED_DELIVERY_PROJECT))
            if project_id is not None and scope != project_id:
                continue
            status = payload.get("status")
            if not isinstance(status, str) or status.lower() in terminal:
                continue
            update = {
                **payload,
                "status": "interrupted",
                "event": "interrupted",
                "error": payload.get("error")
                or "Backend restarted before generation completed",
                "instance_id": get_backend_instance_id(),
                "instanceId": get_backend_instance_id(),
            }
            self._provider_events[key] = update
            await self.publish_provider_event(update, scope)
            interrupted.append(update)
        return interrupted

    async def attach_consumer(
        self,
        project_id: str,
        websocket: WebSocket,
        *,
        handshake: bool = False,
        previous_instance_id: str | None = None,
    ) -> None:
        consumer = _ProjectConsumer(project_id, websocket)
        await websocket.accept()
        await self._register_consumer(
            consumer,
            handshake=handshake,
            previous_instance_id=previous_instance_id,
        )
        try:
            while True:
                # Acknowledge and reject frames are accepted for wire
                # compatibility; provider events remain the delivery source.
                await websocket.receive_json()
        except WebSocketDisconnect:
            pass
        except Exception as exc:
            logger.warning(
                "Generation delivery consumer for project %s failed: %s",
                project_id,
                exc,
            )
        finally:
            await self._unregister_consumer(consumer)

    async def _register_consumer(
        self,
        consumer: _ProjectConsumer,
        *,
        handshake: bool = False,
        previous_instance_id: str | None = None,
    ) -> None:
        instance_changed = bool(
            handshake
            and previous_instance_id
            and previous_instance_id != get_backend_instance_id()
        )
        if instance_changed:
            await self.interrupt_provider_generations(consumer.project_id)

        async with self._lock:
            consumers = self._project_consumers.setdefault(consumer.project_id, [])
            consumers.append(consumer)
            previous_active_id = self._active_consumer_id_by_project.get(consumer.project_id)
            self._active_consumer_id_by_project[consumer.project_id] = consumer.id
            previous_active = next(
                (candidate for candidate in consumers if candidate.id == previous_active_id),
                None,
            )

        if previous_active and previous_active.id != consumer.id:
            await self._send_payload(
                previous_active,
                {
                    "type": "lease_state",
                    "data": {"project_id": consumer.project_id, "active": False},
                },
            )

        if handshake:
            instance_id = get_backend_instance_id()
            await self._send_payload(
                consumer,
                {
                    "type": "handshake",
                    "data": {
                        "instance_id": instance_id,
                        "instanceId": instance_id,
                        "previous_instance_id": previous_instance_id,
                        "instance_changed": instance_changed,
                    },
                },
            )

        await self._send_payload(
            consumer,
            {"type": "lease_state", "data": {"project_id": consumer.project_id, "active": True}},
        )
        snapshot_data: dict[str, Any] = {
            "project_id": consumer.project_id,
            "deliveries": [],
        }
        if handshake:
            snapshot_data["instance_id"] = get_backend_instance_id()
            snapshot_data["provider_events"] = [
                event
                for event in self.provider_event_snapshot()
                if event.get("project_id") == consumer.project_id
            ]
        await self._send_payload(
            consumer,
            {"type": "snapshot", "data": snapshot_data},
        )

    async def _unregister_consumer(self, consumer: _ProjectConsumer) -> None:
        replacement: _ProjectConsumer | None = None
        async with self._lock:
            consumers = self._project_consumers.get(consumer.project_id, [])
            self._project_consumers[consumer.project_id] = [
                candidate for candidate in consumers if candidate.id != consumer.id
            ]
            active_id = self._active_consumer_id_by_project.get(consumer.project_id)
            if active_id == consumer.id:
                remaining = self._project_consumers.get(consumer.project_id, [])
                if remaining:
                    replacement = max(remaining, key=lambda candidate: candidate.connected_at)
                    self._active_consumer_id_by_project[consumer.project_id] = replacement.id
                else:
                    self._active_consumer_id_by_project.pop(consumer.project_id, None)

        if replacement:
            await self._send_payload(
                replacement,
                {
                    "type": "lease_state",
                    "data": {"project_id": consumer.project_id, "active": True},
                },
            )
            await self._send_payload(
                replacement,
                {
                    "type": "snapshot",
                    "data": {
                        "project_id": consumer.project_id,
                        "deliveries": [],
                    },
                },
            )

    async def _send_payload(self, consumer: _ProjectConsumer, payload: dict[str, Any]) -> bool:
        try:
            await consumer.websocket.send_json(payload)
            return True
        except Exception:
            return False

    async def _broadcast_payload(self, project_id: str, payload: dict[str, Any]) -> None:
        async with self._lock:
            consumers = list(self._project_consumers.get(project_id, []))
            active_id = self._active_consumer_id_by_project.get(project_id)
            active_consumer = next(
                (consumer for consumer in consumers if consumer.id == active_id),
                None,
            )
        if active_consumer is None:
            return
        sent = await self._send_payload(active_consumer, payload)
        if not sent:
            await self._unregister_consumer(active_consumer)


class ProviderNeutralDeliveryService:
    """Provider-neutral facade over the normalized event fan-out owner."""

    def __init__(self, delegate: GenerationHoldingService | None = None) -> None:
        self._delegate = delegate

    def _get_delegate(self) -> GenerationHoldingService:
        return self._delegate or generation_holding_service

    async def publish_event(
        self, event: object, project_id: str | None = None
    ) -> dict[str, Any]:
        return await self._get_delegate().publish_provider_event(event, project_id)

    async def publish_provider_event(
        self, event: object, project_id: str | None = None
    ) -> dict[str, Any]:
        return await self.publish_event(event, project_id)

    async def publish(
        self, event: object, project_id: str | None = None
    ) -> dict[str, Any]:
        return await self.publish_event(event, project_id)

    def snapshot(self) -> list[dict[str, Any]]:
        return self._get_delegate().provider_event_snapshot()


generation_holding_service = GenerationHoldingService()
provider_neutral_delivery_service = ProviderNeutralDeliveryService(
    generation_holding_service
)


__all__ = [
    "BACKEND_INSTANCE_ID",
    "GenerationCancelError",
    "GenerationHoldingService",
    "ProviderNeutralDeliveryService",
    "generation_holding_service",
    "get_backend_instance_id",
    "provider_neutral_delivery_service",
]
