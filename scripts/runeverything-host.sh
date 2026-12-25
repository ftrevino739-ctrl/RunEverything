#!/usr/bin/env bash
set -Eeuo pipefail

# Fedora/Linux launcher for the local services controlled by the RunEverything web UI.
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
PYTHON="${RUNE_PYTHON:-python3}"
API_URL="http://127.0.0.1:8000"
ANDROID_URL="http://127.0.0.1:8011"
DMG_URL="http://127.0.0.1:8012"
ORIGIN="${RUNEVERYTHING_ALLOWED_ORIGIN:-https://ftrevino739-ctrl.github.io}"
SDK_ROOT="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-$HOME/Android/Sdk}}"
STATE_ROOT="${XDG_RUNTIME_DIR:-$HOME/.cache}/runeverything"
mkdir -p "$STATE_ROOT"
chmod 700 "$STATE_ROOT"

if [[ "$(uname -s)" != Linux ]]; then
  echo "This launcher is for Fedora/Linux. Use the Windows Android agent directly on Windows." >&2
  exit 2
fi
if ! command -v "$PYTHON" >/dev/null 2>&1; then
  echo "Python was not found: $PYTHON" >&2
  exit 2
fi
if ! command -v curl >/dev/null 2>&1; then
  echo "curl is required for local health checks." >&2
  exit 2
fi

is_running() {
  local pidfile="$STATE_ROOT/$1.pid"
  [[ -f "$pidfile" ]] && kill -0 "$(cat "$pidfile")" 2>/dev/null
}

stop_service() {
  local name="$1" pidfile="$STATE_ROOT/$1.pid"
  if [[ -f "$pidfile" ]]; then
    local pid
    pid="$(cat "$pidfile")"
    if [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
      for _ in {1..20}; do
        kill -0 "$pid" 2>/dev/null || break
        sleep 0.25
      done
      kill -9 "$pid" 2>/dev/null || true
      echo "Stopped $name."
    fi
    rm -f "$pidfile"
  fi
}

start_service() {
  local name="$1"; shift
  if is_running "$name"; then
    echo "$name already running (PID $(cat "$STATE_ROOT/$name.pid"))."
    return
  fi
  nohup "$@" >"$STATE_ROOT/$name.log" 2>&1 </dev/null &
  echo "$!" >"$STATE_ROOT/$name.pid"
  echo "Started $name (PID $(cat "$STATE_ROOT/$name.pid")); log: $STATE_ROOT/$name.log"
}

health() {
  local url="$1" with_origin="${2:-no}"
  if [[ "$with_origin" == yes ]]; then
    curl --silent --show-error --max-time 3 -H "Origin: $ORIGIN" "$url" || true
  else
    curl --silent --show-error --max-time 3 "$url" || true
  fi
}

wait_api() {
  for _ in {1..40}; do
    if curl --silent --fail --max-time 2 "$API_URL/api/health" >/dev/null; then return 0; fi
    sleep 0.5
  done
  echo "Local API did not become ready. See $STATE_ROOT/api.log" >&2
  return 1
}

case "${1:-start}" in
  stop)
    stop_service dmg-agent
    stop_service android-agent
    stop_service api
    ;;
  status)
    echo "API: $(health "$API_URL/api/health")"
    echo "IPA: $(health "$API_URL/api/ios/runtime/health")"
    echo "APK: $(health "$ANDROID_URL/health" yes)"
    echo "DMG: $(health "$DMG_URL/health" yes)"
    ;;
  start)
    "$PYTHON" -c 'import fastapi, uvicorn' 2>/dev/null || {
      echo "FastAPI/Uvicorn are missing. Install backend/requirements.txt in the selected Python environment first." >&2
      exit 2
    }
    if ! curl --silent --fail --max-time 2 "$API_URL/api/health" >/dev/null; then
      start_service api env PYTHONPATH="$ROOT/backend" "$PYTHON" -m uvicorn app.main:app --app-dir "$ROOT/backend" --host 127.0.0.1 --port 8000
      wait_api
    else
      echo "API already responds at $API_URL."
    fi

    if ! curl --silent --fail --max-time 3 "$API_URL/api/ios/runtime/health" | "$PYTHON" -c 'import json,sys; raise SystemExit(0 if json.load(sys.stdin).get("available") else 1)' 2>/dev/null; then
      echo "Preparing the pinned SiLike IPA runtime locally..."
      "$PYTHON" "$ROOT/scripts/install-silike-runtime.py" --yes
    else
      echo "IPA runtime assets are already validated."
    fi

    start_service dmg-agent env RUNEVERYTHING_ALLOWED_ORIGIN="$ORIGIN" "$PYTHON" "$ROOT/scripts/dmg-host-agent.py" --host 127.0.0.1 --port 8012 --api-url "$API_URL" --origin "$ORIGIN"

    if [[ -x "$SDK_ROOT/emulator/emulator" && -x "$SDK_ROOT/platform-tools/adb" ]] \
      && "$SDK_ROOT/emulator/emulator" -list-avds 2>/dev/null | grep -Fxq "RunEverything_API_37"; then
      ANDROID_AGENT_ARGS=(--host 127.0.0.1 --port 8011 --api-url "$API_URL" --origin "$ORIGIN" --avd-name RunEverything_API_37)
      if [[ "${RUNEVERYTHING_ANDROID_ALLOW_NETWORK:-0}" == "1" ]]; then
        ANDROID_AGENT_ARGS+=(--allow-network)
        echo "WARNING: Android guest Internet is enabled without an egress firewall. Only run APKs you trust."
      else
        echo "Android guest Internet is disabled. Enable it explicitly with RUNEVERYTHING_ANDROID_ALLOW_NETWORK=1."
      fi
      start_service android-agent env ANDROID_SDK_ROOT="$SDK_ROOT" RUNEVERYTHING_ALLOWED_ORIGIN="$ORIGIN" "$PYTHON" "$ROOT/scripts/android-host-agent.py" "${ANDROID_AGENT_ARGS[@]}"
    else
      echo "APK agent not started: install the Android SDK/RunEverything_API_37 AVD first:"
      echo "  $PYTHON $ROOT/scripts/install-android-runtime.py"
    fi

    echo
    echo "RunEverything local services:"
    echo "  API: $(health "$API_URL/api/health")"
    echo "  IPA: $(health "$API_URL/api/ios/runtime/health")"
    echo "  APK: $(health "$ANDROID_URL/health" yes)"
    echo "  DMG: $(health "$DMG_URL/health" yes)"
    echo
    echo "If IPA assets are missing, run the installer and approve its local-only download:"
    echo "  $PYTHON $ROOT/scripts/install-silike-runtime.py"
    echo "Stop services with: $0 stop"
    ;;
  *)
    echo "Usage: $0 [start|status|stop]" >&2
    exit 2
    ;;
esac
