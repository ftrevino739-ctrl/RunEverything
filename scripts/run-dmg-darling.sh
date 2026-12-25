#!/usr/bin/env bash
set -euo pipefail
IMAGE="${1:-}"
DARLING_BIN="${DARLING_BIN:-darling}"
if [[ -z "$IMAGE" ]]; then echo "Usage: $0 /path/to/application.dmg" >&2; exit 2; fi
[[ -f "$IMAGE" ]] || { echo "DMG file not found: $IMAGE" >&2; exit 2; }
[[ "$IMAGE" == *.dmg || "$IMAGE" == *.DMG ]] || { echo "Only .dmg files are accepted." >&2; exit 2; }
command -v "$DARLING_BIN" >/dev/null 2>&1 || { echo "Darling is not installed. See https://docs.darlinghq.org/build-instructions.html" >&2; exit 1; }
IMAGE="$(realpath "$IMAGE")"
GUEST_IMAGE="/Volumes/SystemRoot$IMAGE"
echo "Checking Darling runtime..."
guest_os="$("$DARLING_BIN" shell uname -s 2>/dev/null | tail -n1 | tr -d '\r')"
[[ "$guest_os" == "Darwin" ]] || { echo "Darling did not start a Darwin environment." >&2; exit 1; }
echo "Attaching the DMG read-only through Darling hdiutil..."
attach_output="$("$DARLING_BIN" shell hdiutil attach -readonly "$GUEST_IMAGE" 2>&1)" || { printf '%s\n' "$attach_output" >&2; exit 1; }
printf '%s\n' "$attach_output"
MOUNT_POINT="$(printf '%s\n' "$attach_output" | grep -oE '/Volumes/[^[:cntrl:]]+' | tail -n1 | sed 's/[[:space:]]*$//')"
[[ -n "$MOUNT_POINT" ]] || { echo "Darling did not return a volume mount path." >&2; exit 1; }
cleanup() { "$DARLING_BIN" shell hdiutil detach "$MOUNT_POINT" >/dev/null 2>&1 || true; }
trap cleanup EXIT INT TERM

echo "Searching for application bundles..."
apps_output="$("$DARLING_BIN" shell find "$MOUNT_POINT" -maxdepth 5 -type d -name '*.app' -print 2>/dev/null || true)"
mapfile -t APPS < <(printf '%s\n' "$apps_output" | grep -E "^${MOUNT_POINT//\//\\/}/.*\.app$" || true)
if (( ${#APPS[@]} == 0 )); then
  echo "No .app bundle was found in this DMG."
  pkgs_output="$("$DARLING_BIN" shell find "$MOUNT_POINT" -maxdepth 5 -type f -name '*.pkg' -print 2>/dev/null || true)"
  if [[ -n "$pkgs_output" ]]; then
    echo "The image contains .pkg installers. This helper does not install package scripts automatically."
    printf '%s\n' "$pkgs_output"
  fi
  exit 1
fi
echo ""
for index in "${!APPS[@]}"; do printf '  %d) %s\n' "$((index + 1))" "${APPS[$index]##*/}"; done
read -r -p "Choose the application to open (1-${#APPS[@]}): " choice
[[ "$choice" =~ ^[0-9]+$ ]] || { echo "Invalid selection." >&2; exit 2; }
(( choice >= 1 && choice <= ${#APPS[@]} )) || { echo "Selection is out of range." >&2; exit 2; }
APP_PATH="${APPS[$((choice - 1))]}"
echo "Selected: $APP_PATH"
echo "Darling is a compatibility layer, not a macOS VM. GUI support is experimental."
echo "Run only trusted apps; Darling is not a security sandbox."
read -r -p "Type RUN to launch this application: " confirmation
[[ "$confirmation" == "RUN" ]] || { echo "Cancelled."; exit 2; }
"$DARLING_BIN" open "$APP_PATH"
read -r -p "Press Enter after closing the application so the DMG can be detached..."
