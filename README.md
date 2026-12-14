# YouTube Live Dub

Real-time speech-to-speech YouTube translation extension for Firefox (Manifest V3) backed by a loopback-only FastAPI proxy and Gemini Live Translate.

![YouTube Live Dub architecture and controls](./preview.png)

## Architecture

```mermaid
flowchart LR
  YT[YouTube Player] -->|AudioWorklet 48kHz -> 16kHz PCM| BG[background.js]
  BG -->|HTTP + NDJSON 127.0.0.1:8765| API[FastAPI Local Proxy]
  API -->|Live Audio Stream| Gemini[Gemini Live Translate API]
  Gemini -->|24kHz PCM + Transcripts| API
  API -->|NDJSON Stream| BG
  BG -->|Ring Buffer + Auto-Ducking| YT
```

## Key Features

- **Real-time speech-to-speech translation (<2s latency)**: captures live audio directly from the YouTube `<video>` element via Web Audio `AudioWorklet`, working on videos without captions and YouTube Live streams.
- **8 target languages with live switching**: English, Spanish, German, French, Ukrainian, Polish, Japanese, and Russian selectable directly in the toolbar popup or in-player mixer.
- **Zero-shot voice cloning or preset voices**: replicates the original speaker's timbre by default, or switches to curated preset voices (`Kore`, `Puck`, `Charon`, `Fenrir`, `Aoede`, `Zephyr`, `Orus`, `Leda`).
- **Auto-ducking & bilingual subtitles**: smoothly attenuates original video volume to ~12% while translated speech plays and renders source + translated captions in a Shadow DOM overlay.
- **Security-first local proxy (BYOK)**: `GEMINI_API_KEY` never leaves `backend/.env`; FastAPI refuses non-loopback binds (`127.0.0.1` only), enforces extension `Origin` checks and single-use session tokens (blocking CSWSH), and auto-closes idle sessions after 45s on pause.

## Quick Start (BYOK Self-Hosted)

### 1. Configure your API key

```bash
cp backend/.env.example backend/.env
chmod 600 backend/.env
# Add your GEMINI_API_KEY from https://aistudio.google.com/apikey
```

### 2. Start the local FastAPI proxy

```bash
./start.sh
curl -s http://127.0.0.1:8765/health
```

### 3. Load the extension in Firefox

1. Open `about:debugging#/runtime/this-firefox`
2. Click **Load Temporary Add-on...** and select `extension/manifest.json`
3. Open any YouTube video and click the wave icon in the player bar (or the toolbar popup)

To package a `.xpi` archive for personal Mozilla AMO signing:

```bash
./package-xpi.sh
```

## Running Tests

```bash
cd backend
uv run pytest -v
```
