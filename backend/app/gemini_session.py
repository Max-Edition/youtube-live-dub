from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from dataclasses import dataclass
from typing import Awaitable, Callable

from google import genai
from google.genai import types

from .config import (
    Settings,
    sanitize_context_text,
    validate_language_code,
    validate_voice_name,
)

logger = logging.getLogger("yt_live_dub.gemini")

LANGUAGE_STYLE_HINTS: dict[str, str] = {
    "ru": (
        "Translate into natural, idiomatic Russian suitable for live video dubbing. "
        "Keep sentences concise so pacing matches the speaker. "
        "Preserve well-known brand names, code identifiers, and technical terms where appropriate."
    ),
    "uk": (
        "Translate into natural, idiomatic Ukrainian suitable for live video dubbing. "
        "Keep sentences concise so pacing matches the speaker. "
        "Preserve well-known brand names, code identifiers, and technical terms where appropriate."
    ),
}


@dataclass(frozen=True)
class TranslationSessionParams:
    target_language: str
    voice_name: str | None = None
    video_title: str = ""
    channel_name: str = ""
    custom_glossary: str = ""

    @classmethod
    def from_payload(cls, payload: dict) -> TranslationSessionParams:
        target_language = validate_language_code(str(payload.get("target_language", "ru")))
        voice_name = validate_voice_name(payload.get("voice_name"))
        video_title = sanitize_context_text(payload.get("video_title"), max_len=140)
        channel_name = sanitize_context_text(payload.get("channel_name"), max_len=80)
        custom_glossary = sanitize_context_text(payload.get("custom_glossary"), max_len=240)
        return cls(
            target_language=target_language,
            voice_name=voice_name,
            video_title=video_title,
            channel_name=channel_name,
            custom_glossary=custom_glossary,
        )


def build_system_instruction(params: TranslationSessionParams) -> str:
    parts: list[str] = [
        LANGUAGE_STYLE_HINTS.get(
            params.target_language,
            "Translate naturally and concisely for live video dubbing, matching speaker pacing.",
        )
    ]
    if params.video_title or params.channel_name:
        meta_bits: list[str] = []
        if params.video_title:
            meta_bits.append(f"Video title: {params.video_title}")
        if params.channel_name:
            meta_bits.append(f"Channel: {params.channel_name}")
        parts.append("Context metadata (for terminology accuracy only): " + "; ".join(meta_bits) + ".")
    if params.custom_glossary:
        parts.append(f"Domain terminology / glossary hints: {params.custom_glossary}.")
    return " ".join(parts)


def build_live_connect_config(params: TranslationSessionParams) -> types.LiveConnectConfig:
    speech_config = None
    if params.voice_name:
        speech_config = types.SpeechConfig(
            voice_config=types.VoiceConfig(
                prebuilt_voice_config=types.PrebuiltVoiceConfig(
                    voice_name=params.voice_name
                )
            )
        )

    return types.LiveConnectConfig(
        response_modalities=[types.Modality.AUDIO],
        translation_config=types.TranslationConfig(
            target_language_code=params.target_language,
            echo_target_language=False,
        ),
        system_instruction=build_system_instruction(params),
        speech_config=speech_config,
        input_audio_transcription=types.AudioTranscriptionConfig(),
        output_audio_transcription=types.AudioTranscriptionConfig(),
    )


SendJsonFn = Callable[[dict], Awaitable[None]]
SendBytesFn = Callable[[bytes], Awaitable[None]]


class GeminiLiveTranslationBridge:
    """Manages a live bidirectional audio stream to Gemini 4 Live Translate.

    Handles:
    - Seamless GoAway reconnection before the 60-minute continuous session limit
    - Pause/idle standby shutdown before Gemini's 120s inactivity timeout (1008/409)
    - Instant reconnect on resume, language switch, or seek
    - Guaranteed upstream session teardown on client disconnect
    """

    def __init__(
        self,
        settings: Settings,
        send_json: SendJsonFn,
        send_bytes: SendBytesFn,
        session_id: str,
    ) -> None:
        self._settings = settings
        self._send_json = send_json
        self._send_bytes = send_bytes
        self._session_id = session_id

        self._params: TranslationSessionParams | None = None
        self._audio_queue: asyncio.Queue[bytes | None] = asyncio.Queue(maxsize=120)
        self._runner_task: asyncio.Task[None] | None = None
        self._reconnect_event = asyncio.Event()
        self._stop_event = asyncio.Event()
        self._standby_mode = False
        self._paused = False
        self._last_audio_ts = time.monotonic()
        self._lock = asyncio.Lock()

        if settings.gemini_api_key:
            self._client: genai.Client | None = genai.Client(
                api_key=settings.gemini_api_key,
                http_options={"api_version": "v1beta"},
            )
        else:
            self._client = None

    @property
    def is_running(self) -> bool:
        return self._runner_task is not None and not self._runner_task.done()

    async def start(self, params: TranslationSessionParams) -> None:
        async with self._lock:
            if not self._client:
                await self._send_json(
                    {
                        "type": "status",
                        "state": "error",
                        "code": "MISSING_API_KEY",
                        "detail": "GEMINI_API_KEY is not configured in backend/.env",
                    }
                )
                return

            await self._teardown_runner_locked()
            self._params = params
            self._stop_event.clear()
            self._reconnect_event.clear()
            self._standby_mode = False
            self._paused = False
            self._drain_audio_queue()
            self._last_audio_ts = time.monotonic()
            self._runner_task = asyncio.create_task(
                self._run_supervisor(),
                name=f"gemini-live-{self._session_id}",
            )

    async def update_config(self, params: TranslationSessionParams) -> None:
        """Language/voice/context updates require a fresh setup handshake."""
        logger.info(
            "Updating translation session config",
            extra={
                "extra_fields": {
                    "session_id": self._session_id,
                    "target_language": params.target_language,
                    "voice_mode": params.voice_name or "instant_clone",
                }
            },
        )
        await self.start(params)

    async def push_audio(self, pcm_bytes: bytes) -> None:
        if not pcm_bytes or self._stop_event.is_set() or self._paused:
            return
        self._last_audio_ts = time.monotonic()

        # If we were in standby after a long pause, transparently wake up!
        if self._standby_mode and self._params is not None:
            logger.info(
                "Waking Gemini session from pause standby",
                extra={"extra_fields": {"session_id": self._session_id}},
            )
            await self.start(self._params)

        if not self.is_running:
            return

        if self._audio_queue.full():
            with contextlib.suppress(asyncio.QueueEmpty):
                self._audio_queue.get_nowait()
        with contextlib.suppress(asyncio.QueueFull):
            self._audio_queue.put_nowait(pcm_bytes)

    async def pause(self) -> None:
        self._paused = True
        self._drain_audio_queue()
        # Signal audio_stream_end via sentinel so Gemini flushes the tail cleanly
        if self.is_running:
            with contextlib.suppress(asyncio.QueueFull):
                self._audio_queue.put_nowait(b"")
        await self._send_json({"type": "status", "state": "paused", "detail": "Video paused"})

    async def resume(self) -> None:
        self._paused = False
        self._last_audio_ts = time.monotonic()
        if self._standby_mode and self._params is not None:
            await self.start(self._params)
        elif self.is_running:
            await self._send_json({"type": "status", "state": "live", "detail": "Resumed"})

    async def handle_seek(self) -> None:
        """Flush buffered audio and cleanly reset session so old dialogue never bleeds."""
        self._drain_audio_queue()
        if self._params is not None and not self._stop_event.is_set():
            if self._standby_mode:
                return
            self._reconnect_event.set()

    async def stop(self) -> None:
        async with self._lock:
            self._stop_event.set()
            self._standby_mode = False
            self._paused = False
            await self._teardown_runner_locked()
            await self._send_json({"type": "status", "state": "stopped", "detail": "Stopped"})

    async def close(self) -> None:
        async with self._lock:
            self._stop_event.set()
            self._standby_mode = False
            await self._teardown_runner_locked()

    async def _teardown_runner_locked(self) -> None:
        self._drain_audio_queue()
        if self._runner_task and not self._runner_task.done():
            self._runner_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await self._runner_task
        self._runner_task = None

    def _drain_audio_queue(self) -> None:
        while not self._audio_queue.empty():
            with contextlib.suppress(asyncio.QueueEmpty):
                self._audio_queue.get_nowait()

    async def _run_supervisor(self) -> None:
        assert self._client is not None
        assert self._params is not None

        backoff_seconds = 1.0
        while not self._stop_event.is_set():
            self._reconnect_event.clear()
            params = self._params
            config = build_live_connect_config(params)

            await self._send_json(
                {
                    "type": "status",
                    "state": "connecting",
                    "target_language": params.target_language,
                    "voice_name": params.voice_name or "",
                    "detail": f"Connecting to {self._settings.gemini_translate_model}...",
                }
            )

            try:
                async with self._client.aio.live.connect(
                    model=self._settings.gemini_translate_model,
                    config=config,
                ) as session:
                    backoff_seconds = 1.0
                    logger.info(
                        "Connected to Gemini 4 Live Translate",
                        extra={
                            "extra_fields": {
                                "session_id": self._session_id,
                                "model": self._settings.gemini_translate_model,
                                "target_language": params.target_language,
                                "voice_mode": params.voice_name or "instant_clone",
                            }
                        },
                    )
                    await self._send_json(
                        {
                            "type": "status",
                            "state": "live",
                            "target_language": params.target_language,
                            "voice_name": params.voice_name or "",
                            "detail": "Live translation active",
                        }
                    )

                    entered_standby = await self._pump_session(session)
                    if entered_standby:
                        return
                    if self._stop_event.is_set():
                        return
                    if self._reconnect_event.is_set():
                        await self._send_json(
                            {
                                "type": "status",
                                "state": "reconnecting",
                                "detail": "Refreshing live translation stream...",
                            }
                        )
                        continue
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.warning(
                    "Gemini live session interrupted",
                    extra={
                        "extra_fields": {
                            "session_id": self._session_id,
                            "error_type": type(exc).__name__,
                            "error": str(exc)[:300],
                        }
                    },
                )
                if self._stop_event.is_set():
                    return
                await self._send_json(
                    {
                        "type": "status",
                        "state": "error",
                        "code": type(exc).__name__,
                        "detail": str(exc)[:240],
                    }
                )
                # Don't spin aggressively on auth/invalid-arg errors
                err_lower = str(exc).lower()
                if any(tok in err_lower for tok in ("api key", "invalid_argument", "permission", "403", "401")):
                    return
                await asyncio.sleep(backoff_seconds)
                backoff_seconds = min(backoff_seconds * 2.0, 10.0)

    async def _pump_session(self, session) -> bool:
        """Pump upstream PCM audio and downstream audio/transcripts concurrently.

        Returns True if we intentionally entered pause standby (caller should exit loop).
        """
        standby_triggered = False

        async def sender_loop() -> None:
            nonlocal standby_triggered
            idle_limit = float(self._settings.idle_pause_timeout_seconds)
            while not self._stop_event.is_set() and not self._reconnect_event.is_set():
                try:
                    chunk = await asyncio.wait_for(self._audio_queue.get(), timeout=2.0)
                except asyncio.TimeoutError:
                    idle_elapsed = time.monotonic() - self._last_audio_ts
                    if idle_elapsed >= idle_limit:
                        logger.info(
                            "Closing upstream session due to pause/idle standby",
                            extra={
                                "extra_fields": {
                                    "session_id": self._session_id,
                                    "idle_seconds": round(idle_elapsed, 1),
                                }
                            },
                        )
                        with contextlib.suppress(Exception):
                            await session.send_realtime_input(audio_stream_end=True)
                        standby_triggered = True
                        self._standby_mode = True
                        await self._send_json(
                            {
                                "type": "status",
                                "state": "paused_standby",
                                "detail": "Paused (standby to save API quota; resumes on play)",
                            }
                        )
                        return
                    continue

                if chunk is None:
                    return
                if chunk == b"":
                    with contextlib.suppress(Exception):
                        await session.send_realtime_input(audio_stream_end=True)
                    continue

                blob = types.Blob(data=chunk, mime_type="audio/pcm;rate=16000")
                await session.send_realtime_input(audio=blob)

        async def receiver_loop() -> None:
            while not self._stop_event.is_set() and not self._reconnect_event.is_set():
                async for msg in session.receive():
                    if self._stop_event.is_set() or self._reconnect_event.is_set():
                        return

                    if msg.go_away:
                        time_left = getattr(msg.go_away, "time_left", None)
                        logger.info(
                            "GoAway received from Gemini; scheduling seamless reconnect",
                            extra={
                                "extra_fields": {
                                    "session_id": self._session_id,
                                    "time_left": str(time_left),
                                }
                            },
                        )
                        self._reconnect_event.set()
                        return

                    sc = msg.server_content
                    if not sc:
                        continue

                    if sc.interrupted is True:
                        await self._send_json({"type": "interrupted"})

                    if sc.input_transcription and sc.input_transcription.text:
                        await self._send_json(
                            {
                                "type": "transcript",
                                "role": "input",
                                "text": sc.input_transcription.text,
                            }
                        )

                    if sc.output_transcription and sc.output_transcription.text:
                        await self._send_json(
                            {
                                "type": "transcript",
                                "role": "output",
                                "text": sc.output_transcription.text,
                            }
                        )

                    if sc.model_turn and sc.model_turn.parts:
                        for part in sc.model_turn.parts:
                            if part.inline_data and part.inline_data.data:
                                raw = part.inline_data.data
                                if isinstance(raw, (bytes, bytearray)) and len(raw) > 0:
                                    await self._send_bytes(bytes(raw))

        sender = asyncio.create_task(sender_loop())
        receiver = asyncio.create_task(receiver_loop())
        reconnect_waiter = asyncio.create_task(self._reconnect_event.wait())

        try:
            done, pending = await asyncio.wait(
                {sender, receiver, reconnect_waiter},
                return_when=asyncio.FIRST_COMPLETED,
            )
            for task in pending:
                task.cancel()
            for task in pending:
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await task
            for task in done:
                if task is not reconnect_waiter:
                    exc = task.exception()
                    if exc is not None:
                        raise exc
        finally:
            for task in (sender, receiver, reconnect_waiter):
                if not task.done():
                    task.cancel()
                    with contextlib.suppress(asyncio.CancelledError, Exception):
                        await task

        return standby_triggered
