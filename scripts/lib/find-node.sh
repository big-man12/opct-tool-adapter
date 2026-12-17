# Node.js 20 이상 찾기: 설치된 node → 없으면 OPCT 앱에 들어 있는 node
find_node() {
  for c in "$(command -v node 2>/dev/null)" \
           "/Applications/OPCT.app/Contents/Resources/node/bin/node" \
           "$HOME/Applications/OPCT.app/Contents/Resources/node/bin/node" \
           "/opt/homebrew/bin/node" "/usr/local/bin/node"; do
    [ -n "$c" ] && [ -x "$c" ] || continue
    major="$("$c" -p 'process.versions.node.split(".")[0]' 2>/dev/null)"
    if [ -n "$major" ] && [ "$major" -ge 20 ] 2>/dev/null; then echo "$c"; return 0; fi
  done
  return 1
}
NODE="$(find_node)" || {
  echo "Node.js 20 이상을 찾지 못했습니다. https://nodejs.org 에서 설치하거나 OPCT 앱을 설치하세요."
  exit 1
}
