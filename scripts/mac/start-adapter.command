#!/bin/bash
# 어댑터 켜기 (더블클릭)
cd "$(dirname "$0")/../.." || exit 1
. scripts/lib/find-node.sh
"$NODE" bin/adapter.mjs start "$@"

