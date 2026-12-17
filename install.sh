#!/usr/bin/env bash
# opct-tool-adapter 한 줄 설치 (macOS / Linux)
#   curl -fsSL https://raw.githubusercontent.com/big-man12/opct-tool-adapter/main/install.sh | bash
# 받는 위치는 OPCT_ADAPTER_DIR 로 바꿀 수 있음 (기본 ~/opct-tool-adapter)
set -euo pipefail
REPO="${OPCT_ADAPTER_REPO:-big-man12/opct-tool-adapter}"
DEST="${OPCT_ADAPTER_DIR:-$HOME/opct-tool-adapter}"
URL="https://github.com/$REPO/archive/refs/heads/main.tar.gz"

echo "▶ 내려받기: $URL"
mkdir -p "$DEST"
curl -fsSL "$URL" | tar -xz -C "$DEST" --strip-components=1
cd "$DEST"
. scripts/lib/find-node.sh
echo "▶ 설치 위치: $DEST"
"$NODE" bin/adapter.mjs install "$@"
