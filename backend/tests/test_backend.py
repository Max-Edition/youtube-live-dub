from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from app.config import Settings, sanitize_context_text, validate_language_code, validate_voice_name
from app.gemini_session import TranslationSessionParams, build_live_connect_config, build_system_instruction
from app.main import app
from app.security import is_allowed_http_origin, is_allowed_ws_origin


def test_settings_refuses_non_loopback_host() -> None:
    with pytest.raises(ValueError, match="loopback"):
        Settings(HOST="0.0.0.0")


def test_language_and_voice_validation() -> None:
    assert validate_language_code("ru") == "ru"
    assert validate_language_code("UK") == "uk"
    with pytest.raises(ValueError):
        validate_language_code("xx-invalid")

    assert validate_voice_name("") is None
    assert validate_voice_name("Kore") == "Kore"
    with pytest.raises(ValueError):
        validate_voice_name("bad;voice name!")


def test_context_sanitization() -> None:
    dirty = "  Intro\n\r\t to\x00 Rust   2026  "
    assert sanitize_context_text(dirty, max_len=25) == "Intro to Rust 2026"


def test_build_live_connect_config_clone_vs_preset() -> None:
    clone_params = TranslationSessionParams.from_payload(
        {
            "target_language": "uk",
            "voice_name": "",
            "video_title": "Building Agents with Gemini 4",
            "channel_name": "DeepMind",
        }
    )
    clone_cfg = build_live_connect_config(clone_params)
    assert clone_cfg.translation_config.target_language_code == "uk"
    assert clone_cfg.translation_config.echo_target_language is False
    assert clone_cfg.speech_config is None  # Instant voice replication
    assert "Building Agents with Gemini 4" in build_system_instruction(clone_params)

    preset_params = TranslationSessionParams.from_payload(
        {"target_language": "ru", "voice_name": "Kore"}
    )
    preset_cfg = build_live_connect_config(preset_params)
    assert preset_cfg.translation_config.target_language_code == "ru"
    assert preset_cfg.speech_config is not None
    assert preset_cfg.speech_config.voice_config.prebuilt_voice_config.voice_name == "Kore"


def test_origin_security_policy() -> None:
    assert is_allowed_ws_origin("moz-extension://1234-abcd")
    assert is_allowed_ws_origin("chrome-extension://abcdefghijklmnop")
    assert is_allowed_ws_origin("http://127.0.0.1:8765")
    assert not is_allowed_ws_origin("https://evil.example.com")
    assert not is_allowed_http_origin("https://youtube.com")


def test_health_and_voices_endpoints() -> None:
    client = TestClient(app)
    resp = client.get("/health")
    assert resp.status_code == 200
    data = resp.json()
    assert data["status"] == "ok"
    assert data["model"] == "gemini-4-live-translate"
    assert any(lang["code"] == "ru" for lang in data["supported_languages"])
    assert any(lang["code"] == "uk" for lang in data["supported_languages"])
    assert resp.headers["x-content-type-options"] == "nosniff"
    assert resp.headers["x-frame-options"] == "DENY"

    voices_resp = client.get("/api/voices")
    assert voices_resp.status_code == 200
    assert len(voices_resp.json()["voices"]) >= 5


def test_ws_rejects_disallowed_origin_and_handles_missing_key() -> None:
    client = TestClient(app)
    with pytest.raises(Exception):
        with client.websocket_connect(
            "/ws/translate",
            headers={"Origin": "https://malicious.site"},
        ):
            pass

    with client.websocket_connect(
        "/ws/translate",
        headers={"Origin": "moz-extension://test-ext-id"},
    ) as ws:
        ready = ws.receive_json()
        assert ready["type"] == "ready"
        ws.send_json({"type": "ping"})
        assert ws.receive_json() == {"type": "pong"}
        ws.send_json({"type": "start", "target_language": "invalid_lang"})
        err = ws.receive_json()
        assert err["state"] == "error"
        assert err["code"] == "INVALID_INPUT"


def test_ws_firefox_origin_null_requires_single_use_token() -> None:
    client = TestClient(app)

    # Bare Origin: null without token must be rejected (blocks sandboxed iframe CSWSH)
    with pytest.raises(Exception):
        with client.websocket_connect("/ws/translate", headers={"Origin": "null"}):
            pass

    # Mint single-use token via HTTP (only privileged extensions can read this)
    token_resp = client.get("/api/ws-token")
    assert token_resp.status_code == 200
    token = token_resp.json()["token"]
    assert len(token) >= 32

    # First connection with Origin: null + valid token succeeds
    with client.websocket_connect(
        f"/ws/translate?token={token}",
        headers={"Origin": "null"},
    ) as ws:
        ready = ws.receive_json()
        assert ready["type"] == "ready"

    # Reusing the same single-use token must fail
    with pytest.raises(Exception):
        with client.websocket_connect(
            f"/ws/translate?token={token}",
            headers={"Origin": "null"},
        ):
            pass


def test_http_streaming_session_lifecycle() -> None:
    client = TestClient(app)

    # Disallowed web origin rejected on HTTP session start
    bad_resp = client.post(
        "/api/session/start",
        json={"target_language": "ru"},
        headers={"Origin": "https://evil.example.com"},
    )
    assert bad_resp.status_code == 403

    # Firefox extension origin succeeds
    ext_headers = {"Origin": "moz-extension://12345678-abcd"}
    start_resp = client.post(
        "/api/session/start",
        json={"target_language": "uk", "video_title": "AI Talk"},
        headers=ext_headers,
    )
    assert start_resp.status_code == 200
    data = start_resp.json()
    sid = data["session_id"]
    tok = data["token"]

    # Wrong token rejected
    wrong_audio = client.post(
        f"/api/session/{sid}/audio?token=wrong",
        content=b"\x00" * 3200,
        headers=ext_headers,
    )
    assert wrong_audio.status_code == 403

    # Valid audio chunk (both binary and batched base64 JSON) + pause/stop control succeed
    ok_audio = client.post(
        f"/api/session/{sid}/audio?token={tok}",
        content=b"\x00" * 3200,
        headers=ext_headers,
    )
    assert ok_audio.status_code == 200

    import base64 as _b64

    ok_b64 = client.post(
        f"/api/session/{sid}/audio_b64?token={tok}",
        json={"chunks": [_b64.b64encode(b"\x01\x00" * 1600).decode("ascii")]},
        headers=ext_headers,
    )
    assert ok_b64.status_code == 200
    assert ok_b64.json()["received"] == 1

    pause_resp = client.post(
        f"/api/session/{sid}/control?token={tok}",
        json={"type": "pause"},
        headers=ext_headers,
    )
    assert pause_resp.status_code == 200

    stop_resp = client.post(
        f"/api/session/{sid}/control?token={tok}",
        json={"type": "stop"},
        headers=ext_headers,
    )
    assert stop_resp.status_code == 200

    # Session cleaned up after stop
    gone_resp = client.post(
        f"/api/session/{sid}/audio?token={tok}",
        content=b"\x00" * 3200,
        headers=ext_headers,
    )
    assert gone_resp.status_code == 404
