#!/bin/bash
# 로그인할 때 자동 시작(systemd --user) + 연결 설정
cd "$(dirname "$0")/../.." || exit 1
. scripts/lib/find-node.sh
"$NODE" bin/adapter.mjs install "$@"

