from __future__ import annotations

import asyncio
import base64
import contextlib
import hmac
import json
import logging
import secrets
import uuid
from collections import deque
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import datetime, timezone

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse, StreamingResponse

from .config import (
    CURATED_PRESET_VOICES,
    SUPPORTED_LANGUAGES,
    get_settings,
)
from .gemini_session import GeminiLiveTranslationBridge, TranslationSessionParams
from .logging_setup import configure_logging
from .security import (
    LocalSecurityHeadersMiddleware,
    get_client_host,
    is_allowed_ws_origin,
    ws_token_store,
)

logger = logging.getLogger("yt_live_dub.api")

_active_sessions: set[str] = set()
_sessions_lock = asyncio.Lock()
_recent_events: deque[dict] = deque(maxlen=40)


def _record_event(event: str, **fields) -> None:
    _recent_events.append(
        {
            "ts": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "event": event,
            **fields,
        }
    )


@dataclass
class HttpStreamingSession:
    session_id: str
    token: str
    bridge: GeminiLiveTranslationBridge
    events_queue: asyncio.Queue[str | None] = field(
        default_factory=lambda: asyncio.Queue(maxsize=512)
    )
    pcm_in_chunks: int = 0
    pcm_out_chunks: int = 0
    closed: bool = False


_http_sessions: dict[str, HttpStreamingSession] = {}


async def _cleanup_http_session(session_id: str) -> None:
    sess = _http_sessions.pop(session_id, None)
    async with _sessions_lock:
        _active_sessions.discard(session_id)
    if sess and not sess.closed:
        sess.closed = True
        with contextlib.suppress(asyncio.QueueFull):
            sess.events_queue.put_nowait(None)
        await sess.bridge.close()
        _record_event(
            "http_session_closed",
            session_id=session_id,
            pcm_in_chunks=sess.pcm_in_chunks,
            pcm_out_chunks=sess.pcm_out_chunks,
        )


def _verify_http_session(session_id: str, token: str | None) -> HttpStreamingSession:
    sess = _http_sessions.get(session_id)
    if not sess or sess.closed:
        raise HTTPException(status_code=404, detail="Session not found")
    if not token or not hmac.compare_digest(sess.token, token):
        raise HTTPException(status_code=403, detail="Invalid session token")
    return sess


@asynccontextmanager
async def lifespan(_app: FastAPI):
    settings = get_settings()
    configure_logging(settings.log_level)
    logger.info(
        "Starting YouTube Live Dub local backend",
        extra={
            "extra_fields": {
                "host": settings.host,
                "port": settings.port,
                "model": settings.gemini_translate_model,
                "api_key_configured": bool(settings.gemini_api_key),
            }
        },
    )
    yield
    for sid in list(_http_sessions.keys()):
        await _cleanup_http_session(sid)
    logger.info("Shutting down YouTube Live Dub local backend")


app = FastAPI(
    title="YouTube Live Dub Local Proxy",
    version="1.1.0",
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
    lifespan=lifespan,
)
app.add_middleware(LocalSecurityHeadersMiddleware)


@app.get("/health")
async def health() -> JSONResponse:
    settings = get_settings()
    return JSONResponse(
        {
            "status": "ok",
            "model": settings.gemini_translate_model,
            "api_key_configured": bool(settings.gemini_api_key),
            "active_sessions": len(_active_sessions),
            "max_concurrent_sessions": settings.max_concurrent_sessions,
            "supported_languages": list(SUPPORTED_LANGUAGES.values()),
        }
    )


@app.get("/api/voices")
async def list_voices() -> JSONResponse:
    return JSONResponse({"voices": CURATED_PRESET_VOICES})


@app.get("/api/ws-token")
async def issue_ws_token() -> JSONResponse:
    """Mint a short-lived single-use token for WebSocket handshake."""
    _record_event("ws_token_issued")
    return JSONResponse({"token": ws_token_store.issue(), "expires_in": 60})


@app.get("/api/diagnostics")
async def diagnostics() -> JSONResponse:
    """Return recent non-secret connection events for local troubleshooting."""
    return JSONResponse(
        {"active_sessions": len(_active_sessions), "events": list(_recent_events)}
    )


# ---------------------------------------------------------------------------
# Pure HTTP Streaming Transport (Primary for Firefox: immune to HTTPS-Only
# Mode upgrading ws://127.0.0.1 -> wss://127.0.0.1 with WS_1015 TLS errors)
# ---------------------------------------------------------------------------


@app.post("/api/session/start")
async def http_session_start(request: Request) -> JSONResponse:
    settings = get_settings()
    try:
        payload = await request.json()
        if not isinstance(payload, dict):
            raise ValueError("Expected JSON object")
        params = TranslationSessionParams.from_payload(payload)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Invalid JSON payload") from exc

    session_id = uuid.uuid4().hex[:12]
    token = secrets.token_urlsafe(32)

    async with _sessions_lock:
        if len(_active_sessions) >= settings.max_concurrent_sessions:
            raise HTTPException(status_code=429, detail="Too many active sessions")
        _active_sessions.add(session_id)

    holder: dict[str, HttpStreamingSession] = {}

    def _enqueue_line(obj: dict) -> None:
        sess = holder.get("sess")
        if not sess or sess.closed:
            return
        line = json.dumps(obj, ensure_ascii=False) + "\n"
        if sess.events_queue.full():
            with contextlib.suppress(asyncio.QueueEmpty):
                sess.events_queue.get_nowait()
        with contextlib.suppress(asyncio.QueueFull):
            sess.events_queue.put_nowait(line)

    async def send_json(obj: dict) -> None:
        _enqueue_line(obj)

    async def send_bytes(data: bytes) -> None:
        sess = holder.get("sess")
        if not sess or sess.closed or not data:
            return
        sess.pcm_out_chunks += 1
        if sess.pcm_out_chunks == 1:
            _record_event("first_pcm_out", session_id=session_id, bytes=len(data))
        _enqueue_line({"type": "audio", "data": base64.b64encode(data).decode("ascii")})

    bridge = GeminiLiveTranslationBridge(
        settings=settings,
        send_json=send_json,
        send_bytes=send_bytes,
        session_id=session_id,
    )
    sess = HttpStreamingSession(
        session_id=session_id,
        token=token,
        bridge=bridge,
    )
    holder["sess"] = sess
    _http_sessions[session_id] = sess

    _record_event(
        "http_session_started",
        session_id=session_id,
        target_language=params.target_language,
    )
    await bridge.start(params)

    return JSONResponse(
        {
            "session_id": session_id,
            "token": token,
            "model": settings.gemini_translate_model,
        }
    )


@app.get("/api/session/{session_id}/events")
async def http_session_events(session_id: str, token: str, request: Request) -> StreamingResponse:
    sess = _verify_http_session(session_id, token)

    async def event_stream():
        try:
            yield json.dumps({"type": "ready", "session_id": session_id}) + "\n"
            while not sess.closed:
                if await request.is_disconnected():
                    break
                try:
                    line = await asyncio.wait_for(sess.events_queue.get(), timeout=12.0)
                except asyncio.TimeoutError:
                    yield '{"type":"keepalive"}\n'
                    continue
                if line is None:
                    break
                yield line
        finally:
            await _cleanup_http_session(session_id)

    return StreamingResponse(
        event_stream(),
        media_type="application/x-ndjson",
        headers={
            "Cache-Control": "no-store",
            "X-Accel-Buffering": "no",
        },
    )


@app.post("/api/session/{session_id}/audio")
async def http_session_audio(
    session_id: str,
    request: Request,
    token: str | None = None,
) -> JSONResponse:
    auth_tok = token or request.headers.get("x-session-token")
    sess = _verify_http_session(session_id, auth_tok)
    body = await request.body()
    if len(body) > 262144:
        raise HTTPException(status_code=413, detail="Audio chunk too large")
    if body:
        sess.pcm_in_chunks += 1
        if sess.pcm_in_chunks == 1:
            _record_event("first_pcm_in", session_id=session_id, bytes=len(body))
        await sess.bridge.push_audio(body)
    return JSONResponse({"ok": True})


@app.post("/api/session/{session_id}/audio_b64")
async def http_session_audio_b64(
    session_id: str,
    request: Request,
    token: str | None = None,
) -> JSONResponse:
    """Accept batched base64 16kHz PCM chunks over JSON POST (zero Xray/binary overhead)."""
    auth_tok = token or request.headers.get("x-session-token")
    sess = _verify_http_session(session_id, auth_tok)
    try:
        payload = await request.json()
        chunks = payload.get("chunks") if isinstance(payload, dict) else None
        if not isinstance(chunks, list) or len(chunks) > 64:
            raise ValueError("Invalid chunks list")
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Invalid audio_b64 payload") from exc

    for item in chunks:
        if not isinstance(item, str) or not item or len(item) > 65536:
            continue
        raw = base64.b64decode(item)
        if raw:
            sess.pcm_in_chunks += 1
            if sess.pcm_in_chunks == 1:
                _record_event("first_pcm_in", session_id=session_id, bytes=len(raw))
            await sess.bridge.push_audio(raw)
    return JSONResponse({"ok": True, "received": len(chunks)})


@app.post("/api/session/{session_id}/control")
async def http_session_control(
    session_id: str,
    request: Request,
    token: str | None = None,
) -> JSONResponse:
    auth_tok = token or request.headers.get("x-session-token")
    sess = _verify_http_session(session_id, auth_tok)
    try:
        payload = await request.json()
        if not isinstance(payload, dict):
            raise ValueError("Expected JSON object")
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Invalid JSON") from exc

    cmd = str(payload.get("type", "")).lower()
    try:
        if cmd == "update_config":
            params = TranslationSessionParams.from_payload(payload)
            await sess.bridge.update_config(params)
        elif cmd == "pause":
            await sess.bridge.pause()
        elif cmd == "resume":
            await sess.bridge.resume()
        elif cmd == "seek":
            await sess.bridge.handle_seek()
        elif cmd == "stop":
            await _cleanup_http_session(session_id)
        else:
            raise HTTPException(status_code=400, detail=f"Unknown command: {cmd}")
    except ValueError as val_err:
        raise HTTPException(status_code=400, detail=str(val_err)) from val_err

    return JSONResponse({"ok": True})


# ---------------------------------------------------------------------------
# WebSocket Transport (CLI / Chromium / non-HTTPS-Only clients)
# ---------------------------------------------------------------------------


@app.websocket("/ws/translate")
async def ws_translate(websocket: WebSocket) -> None:
    settings = get_settings()
    origin = websocket.headers.get("origin")
    client_host = get_client_host(websocket)
    token = websocket.query_params.get("token")

    authorized_by_token = ws_token_store.consume(token)
    authorized_by_origin = is_allowed_ws_origin(origin)
    if not (authorized_by_token or authorized_by_origin):
        _record_event("ws_rejected", origin=origin or "none", has_token=bool(token))
        logger.warning(
            "Rejected WebSocket from disallowed origin without valid token",
            extra={"extra_fields": {"origin": origin, "client_host": client_host}},
        )
        await websocket.close(code=1008, reason="Forbidden origin")
        return

    session_id = uuid.uuid4().hex[:12]
    async with _sessions_lock:
        if len(_active_sessions) >= settings.max_concurrent_sessions:
            await websocket.close(code=1013, reason="Too many active sessions")
            return
        _active_sessions.add(session_id)

    await websocket.accept()
    _record_event(
        "ws_accepted",
        session_id=session_id,
        origin=origin or "none",
        by_token=authorized_by_token,
    )
    pcm_in_chunks = 0
    pcm_out_chunks = 0
    logger.info(
        "WebSocket client connected",
        extra={
            "extra_fields": {
                "session_id": session_id,
                "origin": origin or "none",
                "client_host": client_host,
            }
        },
    )

    ws_send_lock = asyncio.Lock()

    async def safe_send_json(payload: dict) -> None:
        async with ws_send_lock:
            try:
                await websocket.send_text(json.dumps(payload, ensure_ascii=False))
            except Exception:
                pass

    async def safe_send_bytes(data: bytes) -> None:
        nonlocal pcm_out_chunks
        pcm_out_chunks += 1
        if pcm_out_chunks == 1:
            _record_event("first_pcm_out", session_id=session_id, bytes=len(data))
        async with ws_send_lock:
            try:
                await websocket.send_bytes(data)
            except Exception:
                pass

    bridge = GeminiLiveTranslationBridge(
        settings=settings,
        send_json=safe_send_json,
        send_bytes=safe_send_bytes,
        session_id=session_id,
    )

    try:
        await safe_send_json(
            {
                "type": "ready",
                "session_id": session_id,
                "model": settings.gemini_translate_model,
                "api_key_configured": bool(settings.gemini_api_key),
            }
        )

        while True:
            message = await websocket.receive()
            msg_type = message.get("type")

            if msg_type == "websocket.disconnect":
                break

            raw_bytes = message.get("bytes")
            if raw_bytes is not None:
                if len(raw_bytes) <= 65536:
                    pcm_in_chunks += 1
                    if pcm_in_chunks == 1:
                        _record_event("first_pcm_in", session_id=session_id, bytes=len(raw_bytes))
                    await bridge.push_audio(raw_bytes)
                continue

            raw_text = message.get("text")
            if raw_text is None:
                continue

            if len(raw_text) > 8192:
                await safe_send_json(
                    {"type": "status", "state": "error", "detail": "Control frame too large"}
                )
                continue

            try:
                payload = json.loads(raw_text)
                if not isinstance(payload, dict):
                    raise ValueError("Expected JSON object")
            except Exception:
                await safe_send_json(
                    {"type": "status", "state": "error", "detail": "Invalid JSON control message"}
                )
                continue

            cmd = str(payload.get("type", "")).lower()
            try:
                if cmd == "start":
                    params = TranslationSessionParams.from_payload(payload)
                    await bridge.start(params)
                elif cmd == "update_config":
                    params = TranslationSessionParams.from_payload(payload)
                    await bridge.update_config(params)
                elif cmd == "pause":
                    await bridge.pause()
                elif cmd == "resume":
                    await bridge.resume()
                elif cmd == "seek":
                    await bridge.handle_seek()
                elif cmd == "stop":
                    await bridge.stop()
                elif cmd == "ping":
                    await safe_send_json({"type": "pong"})
                else:
                    await safe_send_json(
                        {"type": "status", "state": "error", "detail": f"Unknown command: {cmd}"}
                    )
            except ValueError as val_err:
                await safe_send_json(
                    {"type": "status", "state": "error", "code": "INVALID_INPUT", "detail": str(val_err)}
                )
    except WebSocketDisconnect:
        pass
    finally:
        _record_event(
            "ws_closed",
            session_id=session_id,
            pcm_in_chunks=pcm_in_chunks,
            pcm_out_chunks=pcm_out_chunks,
        )
        await bridge.close()
        async with _sessions_lock:
            _active_sessions.discard(session_id)
        logger.info(
            "WebSocket client disconnected and upstream closed",
            extra={"extra_fields": {"session_id": session_id}},
        )
