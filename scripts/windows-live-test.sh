#!/usr/bin/env bash
# BIL-10: runs the live test of the Windows driver on the desktop of this machine, in two windows of its own.
# Only for a machine nobody works at: it types, clicks, moves the pointer and uses the clipboard.
# It fails where no desktop takes input, and never passes with nothing tried.
# A red run says in its annotation on GitHub at which step it ended.
# Usage: bash scripts/windows-live-test.sh
set -euo pipefail

log="$(mktemp -d)/test.log"
ended() {
  code=$?
  [ "$code" = 0 ] && return
  step="$(grep -ao 'live step: .*' "$log" 2>/dev/null | tail -n 1 | tr -d '\r' || true)"
  why="$(grep -aE -A 3 'panicked at|^error|not in time' "$log" 2>/dev/null | head -n 4 | tr '\r\n' '  ' | cut -c1-600 || true)"
  echo "::error title=Windows driver test::failed (exit $code); ${step:-the test did not start}; ${why:-no panic message}"
}
trap ended EXIT

cd "$(dirname "$0")/../src-tauri"
export BRAAVO_LIVE_TEST=1 # src-tauri/build.rs: this test has the app in it
run() { cargo test --color never --locked --lib -- --ignored --exact --nocapture computer::host::live::the_driver_works_in_a_real_window; }
run 2>&1 | tee "$log"
grep -aq '^test result: ok. 1 passed' "$log"
# Trial: every guard out once. This run is meant to end red.
export PYTHONUTF8=1
cd ..
for guard in password-in-a-text password-field-of-a-step window-in-front covered-both stop held-key place-between-parts place-before-a-key pointer-moved hidden-from-captures changed-picture password-before-a-key password-first-look covered-by-the-list covered-by-the-hit; do
  echo "=== guard out: $guard"
  python scripts/trial-guards.py "$guard"
  (cd src-tauri && run) >"$log" 2>&1 && end=GREEN || end=RED
  echo "TRIAL $end $guard | $(grep -ao 'live step: .*' "$log" | tail -n 1 | tr -d '\r') | $(grep -aE -A 4 'panicked at|^error' "$log" | head -n 6 | tr '\r\n' '  ' | cut -c1-400)"
  git checkout -q -- src-tauri/src
done
echo "trial done"
exit 3
