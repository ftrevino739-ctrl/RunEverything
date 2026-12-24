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
  if curl -fsS http://127.0.0.1:8000/api/health >/tmp/runeverything-health.json; then
    if grep -q '"execution":"session-gateway"' /tmp/runeverything-health.json; then break; fi
  fi
  sleep 2
done
if ! grep -q '"execution":"session-gateway"' /tmp/runeverything-health.json; then
  echo "API or private runner did not become healthy:"
  cat /tmp/runeverything-health.json
  docker compose --env-file .env.example logs api runner
  exit 1
fi

mkdir -p /tmp/re-demo/DEBIAN /tmp/re-demo/usr/share/applications
cat > /tmp/re-demo/DEBIAN/control <<'EOF'
Package: runeverything-smoke
Version: 1.0
Section: utils
Priority: optional
Architecture: all
Maintainer: CI <ci@example.invalid>
Description: Disposable desktop smoke-test package
EOF
cat > /tmp/re-demo/usr/share/applications/runeverything-smoke.desktop <<'EOF'
[Desktop Entry]
Type=Application
Name=RunEverything Smoke
Exec=xterm
Terminal=false
Categories=Utility;
EOF
dpkg-deb --build --root-owner-group /tmp/re-demo /tmp/runeverything-smoke.deb >/dev/null

upload_response=$(curl -sS -w $'\n%{http_code}' -F file=@/tmp/runeverything-smoke.deb http://127.0.0.1:8000/api/files/deb)
upload_code=$(printf '%s\n' "$upload_response" | tail -n 1)
upload=$(printf '%s\n' "$upload_response" | sed '$d')
if [[ "$upload_code" != "200" ]]; then
  echo "Package upload failed ($upload_code): $upload"
  docker compose --env-file .env.example logs api runner
  exit 1
fi
mapfile -t upload_fields < <(python -c 'import json,sys; d=json.load(sys.stdin); print(d["id"]); print(d["upload_token"]); assert d["execution"]["available"]' <<<"$upload")
file_id="${upload_fields[0]}"
upload_token="${upload_fields[1]}"

session_response=$(curl -sS -w $'\n%{http_code}' -X POST -H 'Content-Type: application/json' \
  -d "{\"file_id\":\"$file_id\",\"upload_token\":\"$upload_token\"}" \
  http://127.0.0.1:8000/api/sessions)
session_code=$(printf '%s\n' "$session_response" | tail -n 1)
session=$(printf '%s\n' "$session_response" | sed '$d')
if [[ "$session_code" != "201" ]]; then
  echo "Session creation failed ($session_code): $session"
  docker compose --env-file .env.example logs api runner
  exit 1
fi
mapfile -t session_fields < <(python -c 'import json,sys; d=json.load(sys.stdin); print(d["id"]); print(d["session_token"]); assert d["desktop"]["available"]' <<<"$session")
session_id="${session_fields[0]}"
session_token="${session_fields[1]}"
auth="Authorization: Bearer $session_token"

apps=$(curl -fsS -H "$auth" "http://127.0.0.1:8000/api/sessions/$session_id/applications")
grep -q 'runeverything-smoke' <<<"$apps"

curl -fsS -X POST -H "$auth" -H 'Content-Type: application/json' \
  -d '{"application_id":"runeverything-smoke"}' \
  "http://127.0.0.1:8000/api/sessions/$session_id/launch" >/dev/null
curl -fsS -o /tmp/runeverything-screen.png -H "$auth" \
  "http://127.0.0.1:8000/api/sessions/$session_id/screen"
test -s /tmp/runeverything-screen.png
file /tmp/runeverything-screen.png | grep -q 'PNG image data'

curl -fsS -X POST -H "$auth" -H 'Content-Type: application/json' \
  -d '{"x":40,"y":40,"button":"left"}' \
  "http://127.0.0.1:8000/api/sessions/$session_id/input/click" >/dev/null
curl -fsS -X POST -H "$auth" -H 'Content-Type: application/json' \
  -d '{"text":"RunEverything CI"}' \
  "http://127.0.0.1:8000/api/sessions/$session_id/input/text" >/dev/null
curl -fsS -X POST -H "$auth" -H 'Content-Type: application/json' \
  -d '{"key":"Return"}' \
  "http://127.0.0.1:8000/api/sessions/$session_id/input/key" >/dev/null

curl -fsS -X DELETE -H "$auth" \
  "http://127.0.0.1:8000/api/sessions/$session_id" | grep -q '"status":"deleted"'
echo 'End-to-end Debian desktop session passed.'
