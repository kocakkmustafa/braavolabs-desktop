#!/usr/bin/env bash
# Tries smoke-linux-desktop.sh on stand-in windows: it has to refuse what is not the drawn main window.
# Needs: xdotool imagemagick. Usage: xvfb-run -a -s '-screen 0 1280x800x24' bash scripts/smoke-linux-desktop.test.sh
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# name, pass or the expected reason, title, size, what the window shows
try() {
  local got=pass
  printf '#!/bin/sh\nexec display -title "%s" -size %s %s\n' "$3" "$4" "$5" >"$work/app"
  chmod +x "$work/app"
  SMOKE_APP="$work/app" SMOKE_SECONDS=20 bash "$here/smoke-linux-desktop.sh" >"$work/out" 2>&1 || got=fail
  if [[ "$2" == pass && "$got" == pass ]] || { [[ "$2" != pass && "$got" == fail ]] && grep -qF "$2" "$work/out"; }; then
    echo "ok: $1"
  else
    echo "not ok: $1 ($got)" >&2
    cat "$work/out" >&2
    exit 1
  fi
}

none='no visible Braavolabs window'
try 'the drawn main window passes' pass Braavolabs 1000x700 gradient:red-blue
try 'a helper window named like the program' "$none" braavolabs-desktop 1000x700 gradient:red-blue
try 'the title in other letters' "$none" braavolabs 1000x700 gradient:red-blue
try 'a window smaller than the app can be' "$none" Braavolabs 200x200 gradient:red-blue
try 'an empty window' 'only one colour' Braavolabs 1000x700 xc:black
