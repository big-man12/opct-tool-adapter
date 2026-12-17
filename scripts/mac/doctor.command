#!/bin/bash
# 어댑터·모델 서버·OPCT 연결 진단 (더블클릭)
cd "$(dirname "$0")/../.." || exit 1
. scripts/lib/find-node.sh
"$NODE" bin/adapter.mjs doctor "$@"
echo; read -r -p "Enter 를 누르면 창을 닫습니다." _
