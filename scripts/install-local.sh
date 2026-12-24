#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if ! command -v docker >/dev/null 2>&1; then
  echo "Docker Engine no está instalado. En Fedora:"
  echo "  sudo dnf install moby-engine docker-compose"
  echo "  sudo systemctl enable --now docker"
  echo "  sudo usermod -aG docker $USER"
  echo "Cierra sesión y vuelve a entrar; después ejecuta: bash scripts/install-local.sh"
  exit 1
fi
if ! docker compose version >/dev/null 2>&1; then
  echo "Falta Docker Compose v2. Instálalo y vuelve a ejecutar este script."
  exit 1
fi
if ! docker info >/dev/null 2>&1; then
  echo "Docker no está activo o tu usuario no tiene permiso."
  echo "Prueba: sudo systemctl enable --now docker"
  echo "Si acabas de añadirte al grupo docker, cierra sesión y vuelve a entrar."
  exit 1
fi

if [[ ! -f .env ]]; then
  command -v openssl >/dev/null 2>&1 || { echo "Instala openssl para generar secretos."; exit 1; }
  cat > .env <<EOF
RUNEVERYTHING_INTERNAL_TOKEN=$(openssl rand -hex 32)
RUNEVERYTHING_RUNNER_TOKEN=$(openssl rand -hex 32)
RUNNER_MAX_ACTIVE_SESSIONS=1
RUNNER_MEMORY_LIMIT=1g
RUNNER_CPU_LIMIT=1.0
RUNNER_PIDS_LIMIT=256
RUNNER_MAX_PACKAGE_BYTES=536870912
RUNNER_SESSION_TTL_SECONDS=3600
RUNEVERYTHING_MAX_UPLOAD_BYTES=536870912
RUNEVERYTHING_UPLOAD_TTL_SECONDS=3600
RUNEVERYTHING_ALLOWED_ORIGINS=https://ftrevino739-ctrl.github.io
RUNEVERYTHING_BIND_ADDRESS=127.0.0.1
RUNEVERYTHING_PORT=8000
EOF
  chmod 600 .env
  echo "Configuración local creada con secretos aleatorios."
else
  echo "Se conserva tu .env existente."
fi

echo "Construyendo imágenes Debian y Wine; la primera vez puede tardar varios minutos."
docker compose --profile build-only build sandbox-image exe-sandbox-image
docker compose build runner api
docker compose up -d runner api cleanup

echo "Esperando API y runner…"
for attempt in $(seq 1 60); do
  if curl --fail --silent http://127.0.0.1:8000/api/health | grep -q '"execution":"session-gateway"'; then
    echo
    echo "RunEverything está listo."
    echo "Abre https://ftrevino739-ctrl.github.io/RunEverything/"
    echo "La web se conectará automáticamente a este equipo por 127.0.0.1:8000."
    exit 0
  fi
  sleep 2
done

echo "Los servicios arrancaron, pero la API aún no responde. Diagnóstico:"
docker compose ps
docker compose logs --tail=80 api runner
exit 1
