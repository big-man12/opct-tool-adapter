#!/bin/bash
# 자동 시작·OPCT 연결 되돌리기 (더블클릭)
cd "$(dirname "$0")/../.." || exit 1
. scripts/lib/find-node.sh
"$NODE" bin/adapter.mjs uninstall
echo; read -r -p "Enter 를 누르면 창을 닫습니다." _
