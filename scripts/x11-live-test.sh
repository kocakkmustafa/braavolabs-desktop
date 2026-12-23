#!/usr/bin/env bash
# BIL-10: runs the live test of the X11 driver on an X server of its own, with a window manager and a
# session bus. Needs: xvfb openbox dbus-x11 at-spi2-core python3-gi gir1.2-gtk-3.0
# Usage: xvfb-run -a -s '-screen 0 1280x800x24' dbus-run-session -- bash scripts/x11-live-test.sh
set -euo pipefail

unset WAYLAND_DISPLAY XMODIFIERS GTK_IM_MODULE
export XDG_SESSION_TYPE=x11 GDK_BACKEND=x11
openbox &
manager=$!
trap 'kill "$manager" 2>/dev/null || true' EXIT

# The window manager is there when it has named itself on the root window.
for _ in $(seq 1 50); do
  if xprop -root _NET_SUPPORTING_WM_CHECK 2>/dev/null | grep -q 'window id'; then break; fi
  sleep 0.2
done
xprop -root _NET_SUPPORTING_WM_CHECK | grep -q 'window id'

cd "$(dirname "$0")/../src-tauri"
# A name that matches no test would pass with nothing run.
cargo test --locked --lib -- --ignored --exact computer::host::live::the_driver_works_on_a_real_x_server 2>&1 | tee /dev/stderr | grep -q '^test result: ok. 1 passed'
