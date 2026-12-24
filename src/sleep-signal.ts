// MOB-05 (BRA-429): a step does not go on after this computer slept. OFF by default
// (flag `bv.flags.sleepSignal`).
//
// The signed word to the server comes from native alone (src-tauri/src/computer_executor/sleep.rs):
// it holds the computer's key and the assignment, and macOS tells it before the sleep. This file is
// the second net, for a system that says nothing. The webview has no suspend notification, but a
// suspended host freezes timers, so a tick that arrives much later than scheduled is the evidence
// "the page was not running for at least B-A-tick". It is inferred, never a live "going to sleep"
// notice, and it cannot tell a suspend from a forward wall-clock step (manual change, NTP) or a long
// frozen main thread. So it is good for one thing: to stop the step here, which is always safe. It
// is never sent anywhere. Hidden or minimised webviews throttle timers, so a gap seen while the page
// is hidden is dropped. Page visibility and a released screen wake lock are NOT evidence of sleep
// (see local-awake.ts).

export const SLEEP_SIGNAL_FLAG_KEY = "bv.flags.sleepSignal";

export interface HostGap { suspendedAtMs: number; resumedAtMs: number; gapMs: number }

export interface HostClockOptions {
  now?: () => number;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (id: unknown) => void;
  tickMs?: number;
  // Lateness above this counts as "host was not running".
  gapMs?: number;
  // Throttled timers in a hidden page are not a sleep: drop those gaps.
  hidden?: () => boolean;
  onGap: (gap: HostGap) => void;
}

const MIN_GAP_MS = 30000;
const finite = (n: number | undefined, fallback: number) => (typeof n === "number" && Number.isFinite(n) ? n : fallback);
const pageHidden = () => { try { return globalThis.document?.hidden === true; } catch { return true; } };

// Pure of the DOM; timers and clock are injectable for tests.
export function watchHostClock(opts: HostClockOptions): () => void {
  const now = opts.now ?? Date.now;
  const set = opts.setInterval ?? ((fn: () => void, ms: number) => globalThis.setInterval(fn, ms));
  const clear = opts.clearInterval ?? ((id: unknown) => globalThis.clearInterval(id as number));
  const tickMs = Math.min(60000, Math.max(1000, finite(opts.tickMs, 5000)));
  const threshold = Math.max(tickMs * 2, MIN_GAP_MS, finite(opts.gapMs, MIN_GAP_MS));
  const hidden = opts.hidden ?? pageHidden;
  let last = now();
  // Hidden at any time since the last tick: the lateness proves nothing.
  let wasHidden = hidden();
  const seen = () => { wasHidden ||= hidden(); };
  globalThis.document?.addEventListener?.("visibilitychange", seen);
  const id = set(() => {
    const at = now();
    const late = at - last - tickMs;
    const before = last;
    last = at;
    const covered = wasHidden || hidden();
    wasHidden = hidden();
    // A backwards wall clock (manual change, NTP step) is not a sleep.
    if (!Number.isFinite(late) || late < threshold || covered) return;
    opts.onGap({ suspendedAtMs: before, resumedAtMs: at, gapMs: at - before });
  }, tickMs);
  return () => { globalThis.document?.removeEventListener?.("visibilitychange", seen); clear(id); };
}

function flagOn(): boolean {
  try { return globalThis.localStorage?.getItem(SLEEP_SIGNAL_FLAG_KEY) === "1"; }
  catch { return false; }
}

// Stop the step in progress after such a gap. Returns the stopper; with the flag off nothing is watched.
export function stopAfterSleep(stop: () => void, opts: Omit<HostClockOptions, "onGap"> = {}): () => void {
  return flagOn() ? watchHostClock({ ...opts, onGap: stop }) : () => undefined;
}
