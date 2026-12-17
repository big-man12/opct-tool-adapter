#!/bin/bash
# 설치된 모델 도구 호출 점검 (어댑터가 켜져 있어야 함)
cd "$(dirname "$0")/../.." || exit 1
. scripts/lib/find-node.sh
"$NODE" bin/adapter.mjs check "$@"
echo; read -r -p "Enter 를 누르면 창을 닫습니다." _
