#!/bin/zsh
set -eu
cd "${0:A:h}"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
export PORT=4197
unset PUBLIC_ORIGIN BIND_ADDRESS STUDIO_DATA
url="http://127.0.0.1:$PORT"
studio_is_running() {
  /usr/bin/curl --noproxy '*' -sf --max-time 1 "$url/api/config" | /usr/bin/grep -q '"studio":"GAH"'
}
if studio_is_running; then
  /usr/bin/open -a "Google Chrome" "$url/"
  exit 0
fi
if ! command -v node >/dev/null; then
  echo 'Install Node.js 22 or later, then open the studio again.'
  exit 1
fi
if [[ ! -d node_modules/ws || ! -d node_modules/qrcode || ! -d node_modules/esbuild ]]; then
  npm ci --omit=dev --ignore-scripts
fi
if [[ ! -x mac/bin/vocaster || mac/main.swift -nt mac/bin/vocaster || mac/Capture.swift -nt mac/bin/vocaster || mac/WAV.swift -nt mac/bin/vocaster ]]; then
  ./mac/build.sh || echo 'Vocaster isolation is unavailable. The browser recorder can still run.'
fi
echo 'Keep this window open while you record and upload. Press Control-C to stop the server when finished.'
(
  for attempt in {1..50}; do
    if studio_is_running; then
      /usr/bin/open -a "Google Chrome" "$url/"
      break
    fi
    sleep 0.2
  done
) &
exec node server.js
