#!/usr/bin/env bash
# Starts a built Braavolabs.app on a throwaway Mac, waits for its window, keeps a picture and closes it.
# Usage: scripts/smoke-macos-desktop.sh path/to/Braavolabs.app picture.png
set -euo pipefail
app="$1"
picture="$2"
windows() {
  swift -e 'import CoreGraphics
let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
print(all.filter { ($0[kCGWindowOwnerName as String] as? String) == "Braavolabs" && ($0[kCGWindowLayer as String] as? Int) == 0 }.count)'
}
# The check has to be able to fail: before the start there is no window.
[[ "$(windows)" == 0 ]] || { echo 'A Braavolabs window is there before the start.' >&2; exit 1; }
open "$app"
for _ in $(seq 1 30); do
  if [[ "$(windows)" != 0 ]]; then
    sleep 10
    [[ "$(windows)" != 0 ]] || { echo 'The window went away again.' >&2; exit 1; }
    screencapture -x "$picture"
    echo 'The app opened its window and kept it for 10 seconds.'
    pkill -x braavolabs-desktop || pkill -f Braavolabs.app || true
    exit 0
  fi
  sleep 2
done
echo 'No window within 60 seconds.' >&2
pgrep -fl -i braavo >&2 || echo 'No Braavolabs process is running.' >&2
exit 1
