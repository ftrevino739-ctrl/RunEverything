#!/usr/bin/env bash
set -euo pipefail

session_id=""
cleanup() {
  if [[ -n "$session_id" ]]; then
    docker ps -aq --filter "label=runeverything.session=$session_id" | xargs -r docker rm -f >/dev/null 2>&1 || true
  fi
  docker compose --env-file .env.example down -v >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker build -t runeverything-deb-runner:local -f runner/Dockerfile runner
docker compose --env-file .env.example up -d --build runner api

for attempt in $(seq 1 60); do
  if curl -fsS http://127.0.0.1:8000/api/health >/tmp/runeverything-deb-health.json; then
    grep -q '"execution":"session-gateway"' /tmp/runeverything-deb-health.json && break
  fi
  sleep 2
done
grep -q '"execution":"session-gateway"' /tmp/runeverything-deb-health.json

package_root=$(mktemp -d)
mkdir -p "$package_root/DEBIAN" "$package_root/usr/share/applications"
cat > "$package_root/DEBIAN/control" <<'EOF'
Package: runeverything-deb-smoke
Version: 1.0.0
Section: utils
Priority: optional
Architecture: all
Maintainer: RunEverything CI
Description: Minimal desktop application used to verify the isolated DEB runtime.
EOF
cat > "$package_root/usr/share/applications/runeverything-deb-smoke.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=RunEverything DEB Smoke
Exec=xterm -title RunEverything-DEB-Smoke
Terminal=false
Categories=Utility;
EOF
dpkg-deb --build "$package_root" /tmp/runeverything-deb-smoke.deb >/dev/null
rm -rf "$package_root"

upload_response=$(curl -sS -w $'\n%{http_code}' -F file=@/tmp/runeverything-deb-smoke.deb http://127.0.0.1:8000/api/files/deb)
upload_code=$(printf '%s\n' "$upload_response" | tail -n 1)
upload=$(printf '%s\n' "$upload_response" | sed '$d')
if [[ "$upload_code" != "200" ]]; then echo "DEB upload failed ($upload_code): $upload"; docker compose --env-file .env.example logs api runner; exit 1; fi
mapfile -t upload_fields < <(python -c 'import json,sys; d=json.load(sys.stdin); print(d["id"]); print(d["upload_token"]); assert d["format"] == "deb" and d["execution"]["available"]' <<<"$upload")
file_id="${upload_fields[0]}"
upload_token="${upload_fields[1]}"

session_response=$(curl -sS -w $'\n%{http_code}' -X POST -H 'Content-Type: application/json' \
  -d "{\"file_id\":\"$file_id\",\"upload_token\":\"$upload_token\",\"format\":\"deb\"}" \
  http://127.0.0.1:8000/api/sessions)
session_code=$(printf '%s\n' "$session_response" | tail -n 1)
session=$(printf '%s\n' "$session_response" | sed '$d')
if [[ "$session_code" != "201" ]]; then echo "DEB session failed ($session_code): $session"; docker compose --env-file .env.example logs api runner; exit 1; fi
mapfile -t session_fields < <(python -c 'import json,sys; d=json.load(sys.stdin); print(d["id"]); print(d["session_token"]); assert d["format"] == "deb" and d["container"] == "isolated"' <<<"$session")
session_id="${session_fields[0]}"
session_token="${session_fields[1]}"
auth="Authorization: Bearer $session_token"

apps=$(curl -fsS -H "$auth" "http://127.0.0.1:8000/api/sessions/$session_id/applications")
grep -q 'runeverything-deb-smoke' <<<"$apps"
curl -fsS -X POST -H "$auth" -H 'Content-Type: application/json' \
  -d '{"application_id":"runeverything-deb-smoke"}' \
  "http://127.0.0.1:8000/api/sessions/$session_id/launch" >/dev/null
sleep 3
curl -fsS -o /tmp/runeverything-deb-screen.png -H "$auth" \
  "http://127.0.0.1:8000/api/sessions/$session_id/screen"
file /tmp/runeverything-deb-screen.png | grep -q 'PNG image data'
curl -fsS -X POST -H "$auth" -H 'Content-Type: application/json' \
  -d '{"x":40,"y":40,"button":"left"}' \
  "http://127.0.0.1:8000/api/sessions/$session_id/input/click" >/dev/null
curl -fsS -X POST -H "$auth" -H 'Content-Type: application/json' \
  -d '{"key":"Return"}' \
  "http://127.0.0.1:8000/api/sessions/$session_id/input/key" >/dev/null
curl -fsS -X DELETE -H "$auth" "http://127.0.0.1:8000/api/sessions/$session_id" | grep -q '"status":"deleted"'
echo 'End-to-end DEB install, launch, screenshot, input and cleanup passed.'
