#!/usr/bin/env bash
set -eou pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="${ROOT_DIR}/backend"
ENV_FILE="${BACKEND_DIR}/.env"

if [[ ! -f "${ENV_FILE}" ]]; then
  cp "${BACKEND_DIR}/.env.example" "${ENV_FILE}"
  chmod 600 "${ENV_FILE}"
  echo "[!] Created ${ENV_FILE} (chmod 600). Paste your GEMINI_API_KEY into it and re-run ./start.sh"
  exit 1
fi

chmod 600 "${ENV_FILE}"

# Check key presence without printing its value
if ! grep -Eq '^[[:space:]]*GEMINI_API_KEY=[^[:space:]#]+' "${ENV_FILE}"; then
  echo "[!] GEMINI_API_KEY is empty in ${ENV_FILE}"
  echo "    Get a key at https://aistudio.google.com/apikey and set GEMINI_API_KEY=..."
  exit 1
fi

cd "${BACKEND_DIR}"
if [[ ! -d ".venv" ]]; then
  uv sync
fi

echo "[*] Starting YouTube Live Dub proxy on http://127.0.0.1:8765 (loopback only)"
exec uv run uvicorn app.main:app --host 127.0.0.1 --port 8765 --log-level warning
