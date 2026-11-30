import os
import certifi
os.environ["SSL_CERT_FILE"] = certifi.where()
import asyncio
import logging
import secrets
import time
from datetime import timedelta
from pathlib import Path

import httpx
from contextlib import asynccontextmanager

from dotenv import load_dotenv
from fastapi import FastAPI, WebSocket, WebSocketDisconnect, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response
from livekit.api import LiveKitAPI, AccessToken, VideoGrants

from backend import db
from backend.monitoring import event_bus, EventType, MonitorEvent

env_path = os.path.join(os.path.dirname(__file__), ".env")
load_dotenv(env_path, override=True)
logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("voicedesk.server")

LIVEKIT_URL = os.getenv("LIVEKIT_URL", "")
LIVEKIT_API_KEY = os.getenv("LIVEKIT_API_KEY", "")
LIVEKIT_API_SECRET = os.getenv("LIVEKIT_API_SECRET", "")

def local_secret(name: str, filename: str) -> str:
    supplied = os.getenv(name)
    if supplied:
        return supplied
    try:
        return (Path.home() / ".serviceflow-runtime" / filename).read_text(encoding="ascii").strip()
    except OSError:
        return ""


STAFF_PASSWORD = local_secret("VOICEDESK_STAFF_PASSWORD", "voicedesk-staff-password.txt")
EVENT_KEY = local_secret("VOICEDESK_EVENT_KEY", "voicedesk-event-key")
STAFF_SESSIONS: dict[str, float] = {}
LAST_LOGIN_ATTEMPT = 0.0
UI_ORIGINS = {f"http://{host}:{port}" for host in ("127.0.0.1", "localhost") for port in (3000, 3010)}
CALL_KEYS: dict[str, tuple[str, float]] = {}
LOOPBACK = {"127.0.0.1", "::1"}


@asynccontextmanager
async def lifespan(app: FastAPI):
    await db.init_db()
    logger.info("Database initialized")
    yield


app = FastAPI(title="VoiceDesk API", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=sorted(UI_ORIGINS),
    allow_methods=["GET", "POST"],
    allow_headers=["Content-Type", "Authorization"],
)


@app.middleware("http")
async def restrict_to_local_demo(request: Request, call_next):
    origin = request.headers.get("origin")
    if request.client is None or request.client.host not in LOOPBACK or (origin and origin not in UI_ORIGINS):
        return JSONResponse({"detail": "VoiceDesk demo only accepts local requests."}, status_code=403)
    return await call_next(request)


@app.get("/api/health")
async def health():
    try:
        async with httpx.AsyncClient(timeout=1.5, trust_env=False) as client:
            worker = await client.get("http://127.0.0.1:8081/")
            worker_ready = worker.status_code == 200
    except httpx.HTTPError:
        worker_ready = False
    if not worker_ready:
        return JSONResponse({"ready": False, "detail": "Voice agent is unavailable. Try again once the worker is running."}, status_code=503)
    return {"ready": True}


def make_token(room: str, identity: str):
    if not LIVEKIT_API_KEY or not LIVEKIT_API_SECRET:
        raise HTTPException(status_code=500, detail="LiveKit credentials not configured")

    token = (
        AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET)
        .with_identity(identity)
        .with_ttl(timedelta(minutes=10))
        .with_name(identity)
        .with_grants(VideoGrants(
            room_join=True,
            room=room,
            can_publish=True,
            can_subscribe=True,
        ))
    )

    return {"token": token.to_jwt(), "url": LIVEKIT_URL}


@app.post("/api/calls")
async def new_call():
    ready = await health()
    if isinstance(ready, JSONResponse):
        return ready
    now = time.monotonic()
    for key, (_, expires) in list(CALL_KEYS.items()):
        if expires <= now:
            del CALL_KEYS[key]
    if len(CALL_KEYS) >= 128:
        raise HTTPException(status_code=429, detail="Too many recent demo calls; try again later.")
    room = "voicedesk-" + secrets.token_hex(12)
    access = make_token(room, "caller-" + secrets.token_hex(8))
    key = secrets.token_urlsafe(32)
    CALL_KEYS[key] = (room, now + 3600)
    return {**access, "monitor_key": key}


def staff_authenticated(token: str) -> bool:
    return STAFF_SESSIONS.get(token, 0) > time.monotonic()


def require_staff(request: Request) -> None:
    scheme, _, token = request.headers.get("authorization", "").partition(" ")
    if scheme.lower() != "bearer" or not staff_authenticated(token):
        raise HTTPException(status_code=401, detail="Staff sign-in required")


@app.post("/api/staff/login")
async def staff_login(request: Request):
    global LAST_LOGIN_ATTEMPT
    if not STAFF_PASSWORD:
        raise HTTPException(status_code=503, detail="Staff sign-in is not configured")
    now = time.monotonic()
    if now - LAST_LOGIN_ATTEMPT < 1.0:
        raise HTTPException(status_code=429, detail="Please wait before trying again")
    LAST_LOGIN_ATTEMPT = now
    try:
        password = (await request.json()).get("password")
    except (AttributeError, ValueError):
        raise HTTPException(status_code=422, detail="Invalid sign-in request")
    if not isinstance(password, str) or len(password) > 256 or not secrets.compare_digest(password.encode(), STAFF_PASSWORD.encode()):
        raise HTTPException(status_code=401, detail="Incorrect staff password")
    for key, expires in list(STAFF_SESSIONS.items()):
        if expires <= now:
            del STAFF_SESSIONS[key]
    if len(STAFF_SESSIONS) >= 24:
        del STAFF_SESSIONS[next(iter(STAFF_SESSIONS))]
    session = secrets.token_urlsafe(32)
    STAFF_SESSIONS[session] = now + 1800
    return JSONResponse({"session": session}, headers={"Cache-Control": "no-store"})


@app.post("/api/token")
async def create_operator_token(request: Request, room: str):
    require_staff(request)
    now = time.monotonic()
    if not any(current == room and expiry > now for current, expiry in CALL_KEYS.values()):
        raise HTTPException(status_code=404, detail="Call is not available")
    return make_token(room, "watcher")


@app.get("/api/appointments")
async def list_appointments(request: Request):
    require_staff(request)
    return {"appointments": await db.get_all_bookings()}


@app.post("/api/transfer-response")
async def transfer_response(request: Request):
    form = await request.form()
    digits = form.get("Digits", "")
    if digits == "1":
        twiml = '<?xml version="1.0" encoding="UTF-8"?><Response><Say voice="Polly.Joanna">Accepted. Connecting...</Say></Response>'
    else:
        twiml = '<?xml version="1.0" encoding="UTF-8"?><Response><Say voice="Polly.Joanna">Declined.</Say><Hangup/></Response>'
    return Response(content=twiml, media_type="application/xml")


@app.post("/api/events")
async def receive_event(request: Request):
    signature = request.headers.get("x-voicedesk-worker", "")
    if not EVENT_KEY or not secrets.compare_digest(signature.encode(), EVENT_KEY.encode()):
        raise HTTPException(status_code=403, detail="Worker authentication required")
    try:
        payload = await request.json()
        kind = EventType(payload.get("type"))
        data, room = payload.get("data", {}), payload.get("room")
        if not isinstance(data, dict) or not isinstance(room, str) or not room or len(room) > 128:
            raise ValueError("Invalid event fields")
    except (AttributeError, ValueError, TypeError):
        raise HTTPException(status_code=422, detail="Invalid monitor event")
    await event_bus.publish(MonitorEvent(type=kind, data=data, room=room))
    return {"status": "ok"}


@app.websocket("/ws/monitor")
async def monitor_websocket(ws: WebSocket):
    origin = ws.headers.get("origin")
    if ws.client is None or ws.client.host not in LOOPBACK or (origin and origin not in UI_ORIGINS):
        await ws.close(code=1008)
        return
    protocol = next((p for p in ws.scope.get("subprotocols", [])
                     if p.startswith(("voicedesk-call.", "voicedesk-staff."))), None)
    key = protocol.split(".", 1)[1] if protocol else ""
    is_staff = bool(protocol and protocol.startswith("voicedesk-staff.") and staff_authenticated(key))
    access = CALL_KEYS.get(key) if protocol and protocol.startswith("voicedesk-call.") else None
    if not is_staff and (not access or access[1] <= time.monotonic()):
        await ws.close(code=1008)
        return
    room = access[0] if access else None
    await ws.accept(subprotocol=protocol)
    queue = event_bus.subscribe(room)
    try:
        while True:
            if is_staff and not staff_authenticated(key):
                await ws.close(code=1008)
                return
            try:
                event = await asyncio.wait_for(queue.get(), timeout=15)
                await ws.send_text(event.to_json())
            except TimeoutError:
                await ws.send_json({"type": "heartbeat"})
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        event_bus.unsubscribe(queue)


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="127.0.0.1", port=8000)
