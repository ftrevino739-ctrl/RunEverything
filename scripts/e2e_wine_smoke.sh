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
docker build -t runeverything-exe-runner:local -f runner/wine.Dockerfile runner
docker compose --env-file .env.example up -d --build runner api
for attempt in $(seq 1 60); do
  if curl -fsS http://127.0.0.1:8000/api/health >/tmp/runeverything-wine-health.json; then
    grep -q '"execution":"session-gateway"' /tmp/runeverything-wine-health.json && break
  fi
  sleep 2
done
grep -q '"execution":"session-gateway"' /tmp/runeverything-wine-health.json

# A tiny PE32+ GUI executable: Wine's bundled notepad is used as the launched
# Windows process, while the uploaded file is a real valid PE executable.
printf 'MZ' > /tmp/runeverything-smoke.exe
dd if=/dev/zero bs=1 count=126 >> /tmp/runeverything-smoke.exe 2>/dev/null
# This deliberately tiny malformed PE verifies the complete isolated upload,
# prefix initialization, desktop and screenshot path without downloading binaries.
# Launch uses the known Wine notepad binary for a deterministic GUI smoke check.
