#!/bin/bash
#
# Patch DSH Desktop so CDP is enabled on EVERY normal start (no manual relaunch).
#
# The browser plugin runs in an external Node Host process and can only reach the
# browser panes over network CDP, which requires the Electron main process to be
# started with --remote-debugging-port. DSH never opens that port itself. This
# script adds one line to the vendor app.asar main entry so the port opens on every
# normal launch:
#
#   if (process.env.DSH_DISABLE_CDP !== "1")
#     app.commandLine.appendSwitch("remote-debugging-port", process.env.DSH_CDP_PORT || "9222");
#
# It backs up the original app.asar (+ unpacked) first, repacks with all of
# dsh/node_modules unpacked (native modules must stay unpacked), swaps the result
# in, relaunches DSH normally and verifies the port. Re-run after every DSH update
# (updates replace app.asar). --restore puts the original back.
#
# Usage:
#   scripts/patch-dsh-cdp.sh [--dry-run] [--restore] [--port N]
#
# Requires: macOS builtins + npx @electron/asar (Node). Zero other dependencies.

set -euo pipefail

APP="/Applications/DeepSeek Harness.app"
RES="$APP/Contents/Resources"
ASAR="$RES/app.asar"
UNPACKED="$RES/app.asar.unpacked"
BACKUP="$HOME/.dsh/app-asar-backup"
PORT=9222
DRY_RUN=0
RESTORE=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --restore) RESTORE=1; shift ;;
    --port) PORT="$2"; shift 2 ;;
    --port=*) PORT="${1#--port=}"; shift ;;
    -h|--help) sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "error: unknown argument: $1" >&2; exit 2 ;;
  esac
done

[ -f "$ASAR" ] || { echo "error: $ASAR not found" >&2; exit 1; }

quit_dsh() {
  osascript -e 'quit app "DeepSeek Harness"' >/dev/null 2>&1 || true
  for _ in $(seq 1 30); do
    pgrep -x "DeepSeek Harness" >/dev/null 2>&1 || return 0
    sleep 0.5
  done
  echo "error: DSH still running; quit it manually and retry" >&2
  exit 1
}

verify_port() {
  for _ in $(seq 1 40); do
    if curl -s --max-time 2 "http://127.0.0.1:${PORT}/json/version" 2>/dev/null | grep -q '"Browser"'; then
      echo "CDP up on http://127.0.0.1:${PORT} (normal start)."
      return 0
    fi
    sleep 1
  done
  echo "error: CDP did not answer on port ${PORT}; restore with --restore" >&2
  return 1
}

if [ "$RESTORE" -eq 1 ]; then
  ORIG="$BACKUP/app.asar.orig"
  [ -f "$ORIG" ] || ORIG="$(ls -1 "$BACKUP"/app.asar.*.orig 2>/dev/null | head -1)"
  [ -f "$ORIG" ] || { echo "error: no backup found in $BACKUP" >&2; exit 1; }
  echo "Restoring original app.asar from $ORIG"
  [ "$DRY_RUN" -eq 1 ] && { echo "[dry-run] would restore"; exit 0; }
  quit_dsh
  cp -p "$ORIG" "$ASAR"
  if [ -d "$BACKUP/app.asar.unpacked.orig" ]; then
    rm -rf "$UNPACKED"; cp -Rp "$BACKUP/app.asar.unpacked.orig" "$UNPACKED"
  fi
  open -a "DeepSeek Harness"
  echo "Restored. DSH relaunched (CDP now requires the launcher again)."
  exit 0
fi

VERSION="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$APP/Contents/Info.plist" 2>/dev/null || echo unknown)"
mkdir -p "$BACKUP"
if [ ! -f "$BACKUP/app.asar.${VERSION}.orig" ]; then
  cp -p "$ASAR" "$BACKUP/app.asar.${VERSION}.orig"
  [ -d "$UNPACKED" ] && cp -Rp "$UNPACKED" "$BACKUP/app.asar.unpacked.orig"
  echo "Backed up app.asar (${VERSION}) to $BACKUP"
fi
# A generic restore point, taken from the versioned ORIGINAL backup (never the live
# asar, which may already be patched).
cp -p "$BACKUP/app.asar.${VERSION}.orig" "$BACKUP/app.asar.orig"

WORK="$(mktemp -d /tmp/dsh-asar-patch.XXXXXX)"
trap 'rm -rf "$WORK"' EXIT
echo "Extracting app.asar ..."
npx --yes @electron/asar extract "$ASAR" "$WORK/app"

MAIN="$WORK/app/lib/main.js"
[ -f "$MAIN" ] || { echo "error: lib/main.js not in asar" >&2; exit 1; }

PATCH_LINE="if (process.env.DSH_DISABLE_CDP !== \"1\") app.commandLine.appendSwitch(\"remote-debugging-port\", process.env.DSH_CDP_PORT || \"${PORT}\");"
if grep -q "workspace-browser patch" "$MAIN"; then
  echo "Patch already present in main.js; nothing to insert."
else
  # Insert after the last top-level import (the api-gateway stream-protocol import).
  ANCHOR='import { REMOTE_STREAM_MUX_PATH, parseRemoteStreamServerMessage } from "@deepseek-ai/dsh-api-gateway/stream-protocol";'
  if ! grep -qF "$ANCHOR" "$MAIN"; then
    echo "error: import anchor not found; DSH layout changed. Inspect lib/main.js and patch manually." >&2
    exit 1
  fi
  echo "Inserting CDP appendSwitch into lib/main.js ..."
  # Use awk to insert the comment + patch line right after the anchor line.
  awk -v anchor="$ANCHOR" -v line="$PATCH_LINE" '
    { print }
    $0 == anchor {
      print "// [workspace-browser patch] Enable CDP on every normal start so the browser plugin works without a manual relaunch. Re-apply after DSH updates; backup at ~/.dsh/app-asar-backup/."
      print line
    }
  ' "$MAIN" > "$MAIN.tmp" && mv "$MAIN.tmp" "$MAIN"
fi

if [ "$DRY_RUN" -eq 1 ]; then
  echo "[dry-run] would repack and swap; no action taken."
  grep -n "workspace-browser patch" "$MAIN" || true
  exit 0
fi

echo "Repacking (dsh/node_modules unpacked) ..."
npx --yes @electron/asar pack "$WORK/app" "$WORK/app.asar" --unpack-dir "dsh/node_modules"

echo "Swapping patched asar into the app ..."
quit_dsh
cp "$WORK/app.asar" "$ASAR"
rm -rf "$UNPACKED"
cp -Rp "$WORK/app.asar.unpacked" "$UNPACKED"

echo "Relaunching DSH normally ..."
open -a "DeepSeek Harness"
verify_port