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
sudo apt-get install -y --no-install-recommends gcc-multilib gcc-mingw-w64-x86-64
docker build -t runeverything-deb-runner:local -f runner/Dockerfile runner
docker build -t runeverything-exe-runner:local -f runner/wine.Dockerfile runner
docker compose --env-file .env.example up -d --build runner api

cat > /tmp/runeverything-socket-probe.c <<'EOF'
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>
#include <stdio.h>
int main(void) {
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (fd < 0) { perror("AF_UNIX socket"); return 1; }
    close(fd);
    puts("AF_UNIX socket syscall passed under the container security profile.");
    return 0;
}
EOF
gcc -O2 /tmp/runeverything-socket-probe.c -o /tmp/runeverything-socket-probe
docker run --rm --network none \
  -v /tmp/runeverything-socket-probe:/tmp/runeverything-socket-probe:ro \
  --entrypoint /tmp/runeverything-socket-probe runeverything-exe-runner:local

# Wine's helper processes can be 32-bit even when the uploaded PE is 64-bit.
# Probe the i386 syscall ABI separately: a 64-bit pass alone does not clear seccomp.
gcc -m32 -O2 /tmp/runeverything-socket-probe.c -o /tmp/runeverything-socket-probe-32
docker run --rm --network none \
  -v /tmp/runeverything-socket-probe-32:/tmp/runeverything-socket-probe-32:ro \
  --entrypoint /tmp/runeverything-socket-probe-32 runeverything-exe-runner:local

for attempt in $(seq 1 60); do
  if curl -fsS http://127.0.0.1:8000/api/health >/tmp/runeverything-wine-health.json; then
    grep -q '"execution":"session-gateway"' /tmp/runeverything-wine-health.json && break
  fi
  sleep 2
done
grep -q '"execution":"session-gateway"' /tmp/runeverything-wine-health.json

cat > /tmp/runeverything-smoke.c <<'EOF'
#include <windows.h>
static LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    if (msg == WM_DESTROY) { PostQuitMessage(0); return 0; }
    return DefWindowProc(hwnd, msg, wp, lp);
}
int WINAPI WinMain(HINSTANCE instance, HINSTANCE previous, LPSTR command, int show) {
    const char cls[] = "RunEverythingWineSmoke";
    WNDCLASSA wc = {0}; wc.lpfnWndProc = WndProc; wc.hInstance = instance; wc.lpszClassName = cls;
    RegisterClassA(&wc);
    HWND hwnd = CreateWindowExA(0, cls, "RunEverything EXE smoke test", WS_OVERLAPPEDWINDOW,
      CW_USEDEFAULT, CW_USEDEFAULT, 640, 360, 0, 0, instance, 0);
    if (!hwnd) return 2;
    ShowWindow(hwnd, show);
    MSG msg; while (GetMessage(&msg, 0, 0, 0) > 0) { TranslateMessage(&msg); DispatchMessage(&msg); }
    return 0;
}
EOF
x86_64-w64-mingw32-gcc -mwindows -O2 /tmp/runeverything-smoke.c -o /tmp/runeverything-smoke.exe

upload_response=$(curl -sS -w $'\n%{http_code}' -F file=@/tmp/runeverything-smoke.exe http://127.0.0.1:8000/api/files/exe)
upload_code=$(printf '%s\n' "$upload_response" | tail -n 1)
upload=$(printf '%s\n' "$upload_response" | sed '$d')
if [[ "$upload_code" != "200" ]]; then echo "EXE upload failed ($upload_code): $upload"; docker compose --env-file .env.example logs api runner; exit 1; fi
mapfile -t upload_fields < <(python -c 'import json,sys; d=json.load(sys.stdin); print(d["id"]); print(d["upload_token"]); assert d["format"] == "exe" and d["execution"]["available"]' <<<"$upload")
file_id="${upload_fields[0]}"
upload_token="${upload_fields[1]}"

session_response=$(curl -sS -w $'\n%{http_code}' -X POST -H 'Content-Type: application/json' \
  -d "{\"file_id\":\"$file_id\",\"upload_token\":\"$upload_token\",\"format\":\"exe\"}" \
  http://127.0.0.1:8000/api/sessions)
session_code=$(printf '%s\n' "$session_response" | tail -n 1)
session=$(printf '%s\n' "$session_response" | sed '$d')
if [[ "$session_code" != "201" ]]; then echo "Wine session failed ($session_code): $session"; docker compose --env-file .env.example logs api runner; exit 1; fi
mapfile -t session_fields < <(python -c 'import json,sys; d=json.load(sys.stdin); print(d["id"]); print(d["session_token"]); assert d["format"] == "exe" and d["runtime"] == "wine"' <<<"$session")
session_id="${session_fields[0]}"
session_token="${session_fields[1]}"
auth="Authorization: Bearer $session_token"

apps=$(curl -fsS -H "$auth" "http://127.0.0.1:8000/api/sessions/$session_id/applications")
grep -q 'runeverything-exe' <<<"$apps"
curl -fsS -X POST -H "$auth" -H 'Content-Type: application/json' \
  -d '{"application_id":"runeverything-exe"}' \
  "http://127.0.0.1:8000/api/sessions/$session_id/launch" >/dev/null
sleep 4
curl -fsS -o /tmp/runeverything-wine-screen.png -H "$auth" \
  "http://127.0.0.1:8000/api/sessions/$session_id/screen"
file /tmp/runeverything-wine-screen.png | grep -q 'PNG image data'
curl -fsS -X POST -H "$auth" -H 'Content-Type: application/json' \
  -d '{"x":40,"y":40,"button":"left"}' \
  "http://127.0.0.1:8000/api/sessions/$session_id/input/click" >/dev/null
curl -fsS -X POST -H "$auth" -H 'Content-Type: application/json' \
  -d '{"key":"Return"}' \
  "http://127.0.0.1:8000/api/sessions/$session_id/input/key" >/dev/null
curl -fsS -X DELETE -H "$auth" "http://127.0.0.1:8000/api/sessions/$session_id" | grep -q '"status":"deleted"'
echo 'End-to-end Windows PE executable Wine session passed.'
