from __future__ import annotations

import re
from functools import lru_cache
from typing import Literal

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})

SUPPORTED_LANGUAGES: dict[str, dict[str, str]] = {
    "en": {"code": "en", "name": "English", "native": "English"},
    "es": {"code": "es", "name": "Spanish", "native": "Español"},
    "de": {"code": "de", "name": "German", "native": "Deutsch"},
    "fr": {"code": "fr", "name": "French", "native": "Français"},
    "uk": {"code": "uk", "name": "Ukrainian", "native": "Українська"},
    "pl": {"code": "pl", "name": "Polish", "native": "Polski"},
    "ja": {"code": "ja", "name": "Japanese", "native": "日本語"},
    "ru": {"code": "ru", "name": "Russian", "native": "Русский"},
}

CURATED_PRESET_VOICES: list[dict[str, str]] = [
    {"id": "", "label": "Auto-clone speaker voice", "style": "Zero-shot voice replication"},
    {"id": "Kore", "label": "Kore", "style": "Confident, neutral"},
    {"id": "Puck", "label": "Puck", "style": "Lively, energetic"},
    {"id": "Charon", "label": "Charon", "style": "Deep, informative"},
    {"id": "Fenrir", "label": "Fenrir", "style": "Expressive, dynamic"},
    {"id": "Aoede", "label": "Aoede", "style": "Soft, narrative"},
    {"id": "Zephyr", "label": "Zephyr", "style": "Clear, modern"},
    {"id": "Orus", "label": "Orus", "style": "Crisp, documentary"},
    {"id": "Leda", "label": "Leda", "style": "Calm, warm"},
]

VOICE_NAME_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]+")


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    gemini_api_key: str = Field(default="", alias="GEMINI_API_KEY")
    host: str = Field(default="127.0.0.1", alias="HOST")
    port: int = Field(default=8765, ge=1024, le=65535, alias="PORT")
    gemini_translate_model: str = Field(
        default="gemini-4-live-translate",
        alias="GEMINI_TRANSLATE_MODEL",
    )
    idle_pause_timeout_seconds: int = Field(
        default=45,
        ge=10,
        le=100,
        alias="IDLE_PAUSE_TIMEOUT_SECONDS",
    )
    max_concurrent_sessions: int = Field(default=4, ge=1, le=16, alias="MAX_CONCURRENT_SESSIONS")
    log_level: Literal["DEBUG", "INFO", "WARNING", "ERROR"] = Field(
        default="INFO",
        alias="LOG_LEVEL",
    )

    @field_validator("host")
    @classmethod
    def enforce_loopback_only(cls, value: str) -> str:
        normalized = value.strip().lower()
        if normalized not in LOOPBACK_HOSTS:
            raise ValueError(
                f"HOST must be a loopback address ({', '.join(sorted(LOOPBACK_HOSTS))}); "
                f"refusing to bind to '{value}'."
            )
        return normalized


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()


def sanitize_context_text(value: str | None, max_len: int = 160) -> str:
    """Strip control chars and cap length before embedding metadata in system_instruction."""
    if not value:
        return ""
    cleaned = CONTROL_CHARS_RE.sub(" ", value)
    cleaned = " ".join(cleaned.split())
    return cleaned[:max_len].strip()


def validate_language_code(code: str) -> str:
    normalized = (code or "").strip().lower()
    if normalized not in SUPPORTED_LANGUAGES:
        raise ValueError(
            f"Unsupported target language '{code}'. Allowed: {', '.join(SUPPORTED_LANGUAGES)}"
        )
    return normalized


def validate_voice_name(voice_name: str | None) -> str | None:
    if voice_name is None:
        return None
    cleaned = voice_name.strip()
    if not cleaned:
        return None
    if not VOICE_NAME_RE.match(cleaned):
        raise ValueError("Invalid voice_name format")
    return cleaned
