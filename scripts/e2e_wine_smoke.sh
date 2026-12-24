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

sudo apt-get update
sudo apt-get install -y --no-install-recommends gcc-mingw-w64-x86-64
docker build -t runeverything-deb-runner:local -f runner/Dockerfile runner
docker build -t runeverything-exe-runner:local -f runner/wine.Dockerfile runner
docker compose --env-file .env.example up -d --build runner api

for attempt in $(seq 1 60); do
  if curl -fsS http://127.0.0.1:8000/api/health >/tmp/runeverything-wine-health.json; then
    grep -q '"execution":"session-gateway"' /tmp/runeverything-wine-health.json && break
  fi
  sleep 2
done
grep -q '"execution":"session-gateway"' /tmp/runeverything-wine-health.json

cat >/tmp/runeverything-smoke.c <<'EOF'
#include <windows.h>
int WINAPI WinMain(HINSTANCE instance, HINSTANCE previous, LPSTR command, int show) {
    MessageBoxA(NULL, "RunEverything Wine end-to-end passed", "RunEverything CI", MB_OK | MB_ICONINFORMATION);
    return 0;
}
EOF
x86_64-w64-mingw32-gcc -Os -mwindows -o /tmp/runeverything-smoke.exe /tmp/runeverything-smoke.c
file /tmp/runeverything-smoke.exe | grep -q 'PE32+'

upload_response=$(curl -sS -w $'\n%{http_code}' -F file=@/tmp/runeverything-smoke.exe http://127.0.0.1:8000/api/files/exe)
upload_code=$(printf '%s\n' "$upload_response" | tail -n 1)
upload=$(printf '%s\n' "$upload_response" | sed '$d')
if [[ "$upload_code" != "200" ]]; then
  echo "EXE upload failed ($upload_code): $upload"
  docker compose --env-file .env.example logs api runner
  exit 1
fi
mapfile -t upload_fields < <(python -c 'import json,sys; d=json.load(sys.stdin); print(d["id"]); print(d["upload_token"]); assert d["format"] == "exe" and d["execution"]["available"]' <<<"$upload")
file_id="${upload_fields[0]}"
upload_token="${upload_fields[1]}"

session_response=$(curl -sS -w $'\n%{http_code}' -X POST -H 'Content-Type: application/json' \
  -d "{\"file_id\":\"$file_id\",\"upload_token\":\"$upload_token\",\"format\":\"exe\"}" \
  http://127.0.0.1:8000/api/sessions)
session_code=$(printf '%s\n' "$session_response" | tail -n 1)
session=$(printf '%s\n' "$session_response" | sed '$d')
if [[ "$session_code" != "201" ]]; then
  echo "Wine session creation failed ($session_code): $session"
  docker compose --env-file .env.example logs api runner
  exit 1
fi
mapfile -t session_fields < <(python -c 'import json,sys; d=json.load(sys.stdin); print(d["id"]); print(d["session_token"]); assert d["format"] == "exe" and d["runtime"] == "wine"' <<<"$session")
session_id="${session_fields[0]}"
session_token="${session_fields[1]}"
auth="Authorization: Bearer $session_token"

apps=$(curl -fsS -H "$auth" "http://127.0.0.1:8000/api/sessions/$session_id/applications")
grep -q 'runeverything-exe' <<<"$apps"
curl -fsS -X POST -H "$auth" -H 'Content-Type: application/json' \
  -d '{"application_id":"runeverything-exe"}' \
  "http://127.0.0.1:8000/api/sessions/$session_id/launch" >/dev/null
sleep 5
curl -fsS -o /tmp/runeverything-wine-screen.png -H "$auth" \
  "http://127.0.0.1:8000/api/sessions/$session_id/screen"
file /tmp/runeverything-wine-screen.png | grep -q 'PNG image data'
test -s /tmp/runeverything-wine-screen.png

curl -fsS -X DELETE -H "$auth" "http://127.0.0.1:8000/api/sessions/$session_id" | grep -q '"status":"deleted"'
echo 'End-to-end Windows PE upload, Wine launch and PNG capture passed.'
