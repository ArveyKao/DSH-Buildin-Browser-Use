#!/bin/bash
#
# Relaunch DSH Desktop (DeepSeek Harness) with the CDP debug port enabled, then
# verify the endpoint answers as DSH.
#
# A normal DSH launch drops --remote-debugging-port, so the plugin's browser
# tools fail until DSH is started with the flag. This script is the maintained
# remedy: it refuses to touch a working instance, quits DSH gracefully (never
# force-kills), relaunches it with the flag, and fails loudly if the flag did
# not take effect.
#
# Usage:
#   scripts/launch-dsh-cdp.sh [--dry-run] [--port N]
#
#   --dry-run   Print every action it would take, execute none, exit 0.
#   --port N    CDP port to publish and verify (default 9222).
#
# Zero dependencies beyond macOS builtins (curl, pgrep, osascript, open).

PORT=9222
DRY_RUN=0

APP_NAME="DeepSeek Harness"
APP_BIN="/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness"
LOG_PATH="/tmp/dsh-cdp.log"
EXIT_TIMEOUT=15
VERIFY_TIMEOUT=30

usage() {
  sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
}

# --- argument parsing -------------------------------------------------------

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --port)
      if [ "$#" -lt 2 ]; then
        echo "error: --port needs a value" >&2
        exit 2
      fi
      PORT="$2"
      shift 2
      ;;
    --port=*)
      PORT="${1#*=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

case "$PORT" in
  ''|*[!0-9]*)
    echo "error: --port must be an integer between 1 and 65535, got '$PORT'" >&2
    exit 2
    ;;
esac

if [ "$PORT" -eq 0 ] || [ "$PORT" -gt 65535 ]; then
  echo "error: --port must be between 1 and 65535, got '$PORT'" >&2
  exit 2
fi

# --- CDP probes -------------------------------------------------------------

endpoint_version() {
  curl -s --max-time 2 "http://127.0.0.1:${PORT}/json/version" 2>/dev/null
}

endpoint_list() {
  curl -s --max-time 2 "http://127.0.0.1:${PORT}/json/list" 2>/dev/null
}

# /json/version answers and reports a Chrome or Electron Browser.
endpoint_answered() {
  local body
  body="$(endpoint_version)"
  [ -n "$body" ] || return 1
  printf '%s' "$body" | grep -Eq '"Browser"[[:space:]]*:[[:space:]]*"[^"]*(Chrome|Electron)'
}

# /json/list holds a page target DSH owns: a dsh-app:// URL or the
# " — DeepSeek Harness" window-title suffix, either raw UTF-8 or the JSON
# \u2014 escape Chromium may emit.
dsh_target_present() {
  local body
  body="$(endpoint_list)"
  [ -n "$body" ] || return 1
  if printf '%s' "$body" | grep -Eq '"url"[[:space:]]*:[[:space:]]*"dsh-app://'; then
    return 0
  fi
  printf '%s' "$body" | grep -Eq '"title"[[:space:]]*:[[:space:]]*"[^"]*(—|\\u2014) DeepSeek Harness"'
}

# The endpoint is up AND identity-verified as DSH, so it must not be restarted.
already_running() {
  endpoint_answered && dsh_target_present
}

browser_string() {
  endpoint_version | sed -n 's/.*"Browser"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1
}

dsh_process_running() {
  pgrep -x "$APP_NAME" >/dev/null 2>&1
}

# --- dry run ----------------------------------------------------------------

if [ "$DRY_RUN" -eq 1 ]; then
  echo "[dry-run] Probe CDP identity on port ${PORT}:"
  echo "[dry-run]   curl -s http://127.0.0.1:${PORT}/json/version   (expect a Chrome/Electron Browser)"
  echo "[dry-run]   curl -s http://127.0.0.1:${PORT}/json/list      (expect a dsh-app:// page or a ' — DeepSeek Harness' title)"
  echo "[dry-run] If DSH is already running and identity-valid, it would print 'already running' and exit 0 without restarting."
  echo "[dry-run] Otherwise it would quit DSH: osascript -e 'quit app \"${APP_NAME}\"'"
  echo "[dry-run] Then poll up to ${EXIT_TIMEOUT}s for the process to exit (never force-kill)."
  echo "[dry-run] Then launch: nohup \"${APP_BIN}\" --remote-debugging-port=${PORT} >${LOG_PATH} 2>&1 &"
  echo "[dry-run] Then poll up to ${VERIFY_TIMEOUT}s: curl -s http://127.0.0.1:${PORT}/json/version"
  echo "[dry-run] Once the endpoint is identity-verified, bring it forward: open -a \"${APP_NAME}\""
  echo "[dry-run] No action was taken."
  exit 0
fi

# --- already running --------------------------------------------------------

if already_running; then
  echo "already running: DSH CDP is up on http://127.0.0.1:${PORT} (Browser: $(browser_string)); nothing to do."
  exit 0
fi

# --- quit gracefully --------------------------------------------------------

echo "Quitting DSH Desktop gracefully: osascript -e 'quit app \"${APP_NAME}\"'"
osascript -e "quit app \"${APP_NAME}\"" >/dev/null 2>&1 || true

start=$SECONDS
while dsh_process_running; do
  if [ $(( SECONDS - start )) -ge "$EXIT_TIMEOUT" ]; then
    echo "ERROR: DSH Desktop is still running after ${EXIT_TIMEOUT}s; refusing to force-kill." >&2
    echo "Quit DSH Desktop manually, then re-run this launcher." >&2
    exit 1
  fi
  sleep 0.5
done

# --- launch with the flag ---------------------------------------------------

echo "Launching DSH Desktop with CDP on port ${PORT} (log: ${LOG_PATH})"
nohup "$APP_BIN" --remote-debugging-port="${PORT}" >"${LOG_PATH}" 2>&1 &

# --- self-verify ------------------------------------------------------------

echo "Waiting up to ${VERIFY_TIMEOUT}s for http://127.0.0.1:${PORT}/json/version ..."
start=$SECONDS
while :; do
  if already_running; then
    echo "CDP endpoint is up on http://127.0.0.1:${PORT} (Browser: $(browser_string))."
    # The flagged instance owns the singleton now, so this only activates it.
    open -a "$APP_NAME" >/dev/null 2>&1 || true
    exit 0
  fi
  if [ $(( SECONDS - start )) -ge "$VERIFY_TIMEOUT" ]; then
    echo "ERROR: CDP did not answer as DSH on http://127.0.0.1:${PORT}/json/version within ${VERIFY_TIMEOUT}s." >&2
    echo "The relaunch flag did not take effect. Log: ${LOG_PATH}" >&2
    echo "Confirm DSH Desktop started with --remote-debugging-port=${PORT}, then retry." >&2
    exit 1
  fi
  sleep 0.5
done
