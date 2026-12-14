#!/usr/bin/env bash
set -eou pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXT_DIR="${ROOT_DIR}/extension"
DIST_DIR="${ROOT_DIR}/dist"
OUT_FILE="${DIST_DIR}/yt-live-dub-firefox.xpi"

mkdir -p "${DIST_DIR}"
rm -f "${OUT_FILE}"

cd "${EXT_DIR}"
zip -r -9 "${OUT_FILE}" manifest.json background.js content.js icons popup worklets

echo "[*] Built Firefox extension package: ${OUT_FILE}"
echo "    To sign privately (unlisted, permanent install in release Firefox):"
echo "    npx web-ext sign --source-dir=${EXT_DIR} --channel=unlisted --api-key=\$AMO_JWT_ISSUER --api-secret=\$AMO_JWT_SECRET"
