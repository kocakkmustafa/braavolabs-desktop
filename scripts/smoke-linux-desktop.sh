#!/usr/bin/env bash
set -euo pipefail

# The package has already been installed on a native Linux runner. A successful
# bundle build alone cannot show whether the installed GUI actually starts.
export WEBKIT_DISABLE_COMPOSITING_MODE=1
runtime_log="${RUNNER_TEMP:-/tmp}/braavolabs-linux-smoke.log"
/usr/bin/braavolabs-desktop >"$runtime_log" 2>&1 &
app_pid=$!
trap 'kill "$app_pid" 2>/dev/null || true; wait "$app_pid" 2>/dev/null || true' EXIT

for _ in $(seq 1 30); do
  window_id=$(xdotool search --name '^Braavolabs' 2>/dev/null | head -n 1 || true)
  if [[ -n "$window_id" ]]; then
    echo "Native Linux window opened: $(xdotool getwindowname "$window_id")"
    # A picture of the first screen, when the caller asks for one.
    if [[ -n "${SMOKE_PICTURE:-}" ]]; then
      sleep 8
      kill -0 "$app_pid" 2>/dev/null || { echo 'Braavolabs closed again.' >&2; exit 1; }
      import -window root "$SMOKE_PICTURE"
    fi
    exit 0
  fi

  if ! kill -0 "$app_pid" 2>/dev/null; then
    echo 'Braavolabs exited before its window appeared.' >&2
    tail -n 40 "$runtime_log" >&2
    exit 1
  fi
  sleep 1
done

echo 'Braavolabs remained running but opened no matching window in 30 seconds.' >&2
tail -n 40 "$runtime_log" >&2
exit 1
