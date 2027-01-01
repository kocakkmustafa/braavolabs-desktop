#!/usr/bin/env bash
# Starts the installed app on an X server and passes only when its main window is there, has its real size and shows
# something. A helper window of the same process or an empty picture is not enough.
# Needs: xdotool imagemagick. Usage: xvfb-run -a -s '-screen 0 1280x800x24' bash scripts/smoke-linux-desktop.sh
# SMOKE_PICTURE keeps the picture of the window, or of the whole screen when there was no such window. SMOKE_APP and SMOKE_SECONDS are for smoke-linux-desktop.test.sh.
set -euo pipefail

app="${SMOKE_APP:-/usr/bin/braavolabs-desktop}"
seconds="${SMOKE_SECONDS:-90}"
for tool in xdotool import identify; do
  command -v "$tool" >/dev/null || { echo "$tool is not installed." >&2; exit 1; }
done

work="$(mktemp -d)"
picture="${SMOKE_PICTURE:-$work/window.png}"
export WEBKIT_DISABLE_COMPOSITING_MODE=1
"$app" >"$work/app.log" 2>&1 &
app_pid=$!
trap 'kill "$app_pid" 2>/dev/null || true; wait "$app_pid" 2>/dev/null || true; rm -rf "$work"' EXIT

fail() {
  echo "$1" >&2
  [[ -s "$picture" ]] || import -window root "$picture" 2>/dev/null || true
  echo '--- visible windows' >&2
  for id in $(xdotool search --onlyvisible --name '' 2>/dev/null || true); do
    echo "$id '$(xdotool getwindowname "$id" 2>/dev/null)' $(xdotool getwindowgeometry --shell "$id" 2>/dev/null | grep -E 'WIDTH|HEIGHT' | tr '\n' ' ')" >&2
  done
  echo '--- the app, last lines' >&2
  tail -n 40 "$work/app.log" >&2
  exit 1
}

# The visible window titled exactly Braavolabs, not smaller than minWidth x minHeight in tauri.conf.json.
# xdotool searches without regard to case, so the title is compared again.
main_window() {
  local id WIDTH HEIGHT
  for id in $(xdotool search --onlyvisible --name '^Braavolabs$' 2>/dev/null || true); do
    [[ "$(xdotool getwindowname "$id" 2>/dev/null)" == Braavolabs ]] || continue
    WIDTH=0 HEIGHT=0
    eval "$(xdotool getwindowgeometry --shell "$id" 2>/dev/null | grep -E '^(WIDTH|HEIGHT)=[0-9]+$')"
    if ((WIDTH >= 880 && HEIGHT >= 600)); then echo "$id"; return; fi
  done
}

# The window alone: a blank window on the black root would make two colours.
colours() {
  import -window "$1" "$picture" 2>/dev/null && identify -format '%k' "$picture" || echo 0
}

why='no visible Braavolabs window of at least 880x600'
shown=0
end=$((SECONDS + seconds))
while ((SECONDS < end)); do
  kill -0 "$app_pid" 2>/dev/null || fail 'Braavolabs exited before its window showed anything.'
  window="$(main_window)"
  if [[ -n "$window" ]]; then
    count="$(colours "$window")"
    if ((count > 1)); then shown=$((shown + 1)); else shown=0; why='the window has only one colour'; fi
    # Still there and still drawn some seconds after the first picture.
    if ((shown > 5)); then
      echo "The main window is open and drawn: $(xdotool getwindowgeometry "$window" | tail -n 1 | xargs), $count colours."
      exit 0
    fi
  else
    shown=0
  fi
  sleep 1
done
fail "Not passed within $seconds seconds: $why."
