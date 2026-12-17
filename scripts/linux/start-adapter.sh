#!/bin/bash
# 어댑터 켜기
cd "$(dirname "$0")/../.." || exit 1
. scripts/lib/find-node.sh
exec "$NODE" bin/adapter.mjs start "$@"

