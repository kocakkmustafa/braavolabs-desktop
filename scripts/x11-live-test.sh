#!/usr/bin/env bash
# BIL-10: runs the live test of the X11 driver on an X server of its own, with a window manager and a
# session bus. Needs: xvfb openbox x11-utils x11-xkb-utils dbus-x11 at-spi2-core python3-gi gir1.2-gtk-3.0
# A red run says in its last lines (and as annotations on GitHub) which step of the script and of the test failed.
# Usage: xvfb-run -a -s '-screen 0 1280x800x24' dbus-run-session -- bash scripts/x11-live-test.sh
set -euo pipefail

unset WAYLAND_DISPLAY XMODIFIERS GTK_IM_MODULE
export XDG_SESSION_TYPE=x11 GDK_BACKEND=x11
logs="$(mktemp -d)"
at='the window manager starts'
openbox >"$logs/openbox.log" 2>&1 &
manager=$!
ended() {
  code=$?
  kill "$manager" 2>/dev/null || true
  [ "$code" = 0 ] && return
  step="$(grep -ao 'live step: .*' "$logs/test.log" 2>/dev/null | tail -n 1 || true)"
  why="$(grep -aE -A 3 'panicked at|^error|not in time' "$logs/test.log" 2>/dev/null | head -n 4 | tr '\n' ' ' | cut -c1-600 || true)"
  echo "::error title=X11 driver test::failed at: $at (exit $code); ${step:-the test did not start}; ${why:-no panic message}"
  echo '--- openbox, last lines'
  tail -n 20 "$logs/openbox.log" || true
  echo '--- the test, last lines'
  tail -n 60 "$logs/test.log" 2>/dev/null || true
}
trap ended EXIT

# The window manager is there when it has named itself on the root window.
for _ in $(seq 1 50); do
  if xprop -root _NET_SUPPORTING_WM_CHECK 2>/dev/null | grep -q 'window id'; then break; fi
  sleep 0.2
done
xprop -root _NET_SUPPORTING_WM_CHECK | grep -q 'window id'

at='the driver test'
cd "$(dirname "$0")/../src-tauri"
cargo test --color never --locked --lib -- --ignored --exact --nocapture computer::host::live::the_driver_works_on_a_real_x_server 2>&1 | tee "$logs/test.log"
# A name that matches no test would pass with nothing run.
at='exactly one test ran and passed'
grep -aq '^test result: ok. 1 passed' "$logs/test.log"
