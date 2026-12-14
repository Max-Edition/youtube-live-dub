from __future__ import annotations

import re
import secrets
import time
from fastapi import Request, Response, WebSocket
from starlette.middleware.base import BaseHTTPMiddleware

ALLOWED_EXTENSION_ORIGIN_RE = re.compile(
    r"^(moz-extension|chrome-extension)://[a-zA-Z0-9._-]+$"
)
ALLOWED_LOCAL_ORIGIN_RE = re.compile(
    r"^https?://(127\.0\.0\.1|localhost)(:[0-9]{1,5})?$"
)


class SingleUseTokenStore:
    """Short-lived, single-use tokens minted by GET /api/ws-token for Firefox MV3.

    Firefox intentionally strips WebSocket Origin headers to 'null' from background
    scripts to prevent extension UUID fingerprinting. Instead of blindly allowing
    'Origin: null' (which sandboxed web iframes can spoof), the extension fetches
    a single-use token over HTTP (blocked from webpages by CORS/Origin policy) and
    presents it on the WebSocket handshake.
    """

    def __init__(self, ttl_seconds: float = 60.0, max_pending: int = 128) -> None:
        self._ttl = ttl_seconds
        self._max_pending = max_pending
        self._tokens: dict[str, float] = {}

    def _prune(self, now: float) -> None:
        expired = [tok for tok, exp in self._tokens.items() if exp <= now]
        for tok in expired:
            self._tokens.pop(tok, None)

    def issue(self) -> str:
        now = time.monotonic()
        self._prune(now)
        if len(self._tokens) >= self._max_pending:
            oldest = min(self._tokens, key=self._tokens.get)
            self._tokens.pop(oldest, None)
        token = secrets.token_urlsafe(32)
        self._tokens[token] = now + self._ttl
        return token

    def consume(self, token: str | None) -> bool:
        if not token:
            return False
        now = time.monotonic()
        self._prune(now)
        exp = self._tokens.pop(token, None)
        return exp is not None and exp > now


ws_token_store = SingleUseTokenStore()


def is_allowed_ws_origin(origin: str | None) -> bool:
    """Allow explicit extension/localhost origins (reject web origins and bare 'null')."""
    if not origin:
        return True
    return bool(
        ALLOWED_EXTENSION_ORIGIN_RE.match(origin)
        or ALLOWED_LOCAL_ORIGIN_RE.match(origin)
    )


def is_allowed_http_origin(origin: str | None) -> bool:
    if not origin:
        return True
    return bool(
        ALLOWED_EXTENSION_ORIGIN_RE.match(origin)
        or ALLOWED_LOCAL_ORIGIN_RE.match(origin)
    )


def get_client_host(ws: WebSocket) -> str:
    return ws.client.host if ws.client else "unknown"


class LocalSecurityHeadersMiddleware(BaseHTTPMiddleware):
    """Add strict security headers and extension-only CORS for loopback API."""

    async def dispatch(self, request: Request, call_next):
        origin = request.headers.get("origin")
        if origin and not is_allowed_http_origin(origin):
            return Response(status_code=403, content="Forbidden origin")

        if request.method == "OPTIONS":
            response = Response(status_code=204)
        else:
            response = await call_next(request)

        if origin and is_allowed_http_origin(origin):
            response.headers["Access-Control-Allow-Origin"] = origin
            response.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
            response.headers["Access-Control-Allow-Headers"] = "Content-Type, X-Session-Token"
            response.headers["Vary"] = "Origin"

        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["Cache-Control"] = "no-store"
        response.headers["Content-Security-Policy"] = "default-src 'none'"
        return response
