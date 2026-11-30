import asyncio
import json
import time
import logging
import os
from pathlib import Path
from contextvars import ContextVar
from dataclasses import dataclass, field, asdict
from enum import Enum
from typing import Any


current_room: ContextVar[str | None] = ContextVar("current_room", default=None)
logger = logging.getLogger(__name__)


class EventType(str, Enum):
    TRANSCRIPT = "transcript"
    AGENT_STATE = "agent_state"
    INTENT = "intent_detected"
    ACTION = "action_update"
    CALL_STATUS = "call_status"
    APPOINTMENT_DATA = "appointment_data"
    CALL_SUMMARY = "call_summary"
    CALL_WARNING = "call_warning"


@dataclass
class MonitorEvent:
    type: EventType
    data: dict = field(default_factory=dict)
    timestamp: float = field(default_factory=time.time)
    room: str | None = None

    def to_json(self) -> str:
        return json.dumps({"type": self.type.value, "data": self.data, "ts": self.timestamp, "room": self.room})


class EventBus:
    """Broadcasts monitoring events to all connected WebSocket clients."""

    def __init__(self):
        self._subscribers: list[tuple[asyncio.Queue, str | None]] = []
        self._history: list[MonitorEvent] = []

    def subscribe(self, room: str | None = None) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(maxsize=256)
        for event in self._history:
            if room is not None and event.room != room:
                continue
            try:
                q.put_nowait(event)
            except asyncio.QueueFull:
                break
        self._subscribers.append((q, room))
        return q

    def unsubscribe(self, q: asyncio.Queue):
        self._subscribers = [(s, room) for s, room in self._subscribers if s is not q]

    async def publish(self, event: MonitorEvent):
        self._history.append(event)
        if len(self._history) > 100:
            self._history.pop(0)
        dead = []
        for q, room in self._subscribers:
            if room is not None and event.room != room:
                continue
            try:
                q.put_nowait(event)
            except asyncio.QueueFull:
                dead.append(q)
        for q in dead:
            self.unsubscribe(q)

    async def emit(self, event_type: EventType, data: dict | None = None):
        room = current_room.get()
        await self.publish(MonitorEvent(type=event_type, data=data or {}, room=room))
        if room is None:
            return
        try:
            import httpx
            key = os.getenv("VOICEDESK_EVENT_KEY") or (
                Path.home() / ".serviceflow-runtime" / "voicedesk-event-key"
            ).read_text(encoding="ascii").strip()
            async with httpx.AsyncClient(trust_env=False) as client:
                response = await client.post(
                    "http://127.0.0.1:8000/api/events",
                    json={"type": event_type.value, "data": data or {}, "room": room},
                    headers={"X-VoiceDesk-Worker": key},
                    timeout=2.0,
                )
                response.raise_for_status()
        except Exception as exc:
            logger.warning("Monitor delivery failed (%s): %s", event_type.value, type(exc).__name__)


event_bus = EventBus()

