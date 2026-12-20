// MOB-05 (BRA-429): host sleep signal for the phone, bound to trusted state.
//
// OFF by default (flag `bv.flags.sleepSignal`) and inert without an injected
// sink. Two facts are kept apart on purpose:
//  1. OS state: the webview has no suspend notification. A suspended host
//     freezes timers, so a tick that arrives much later than scheduled is the
//     evidence "the page was not running for at least B-A-tick". It is inferred,
//     never a live "going to sleep" notice, and it cannot tell a suspend from a
//     forward wall-clock step (manual change, NTP) or a long frozen main thread.
//     Hidden or minimised webviews throttle timers, so a gap seen while the
//     page is hidden is dropped (a missed signal only leaves the phone at
//     "unknown", a false one would say the host was gone). Page visibility and
//     a released screen wake lock are NOT evidence of sleep (see local-awake.ts).
//  2. Trusted transport: a signal may only name an assignment that the
//     authenticated server gave this computer (MOB-04 executor contract,
//     platform #742). The binding comes from the caller's server state, never
//     from the page, the phone or the signal itself. The platform has no
//     sleep event and no mounted route yet (#754 pending), so delivery is an
//     injected sink: nothing is sent unless trusted code supplies one.

export const SLEEP_SIGNAL_FLAG_KEY = "bv.flags.sleepSignal";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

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
  const id = set(() => {
    const at = now();
    const late = at - last - tickMs;
    const before = last;
    last = at;
    // A backwards wall clock (manual change, NTP step) is not a sleep.
    if (!Number.isFinite(late) || late < threshold || hidden()) return;
    opts.onGap({ suspendedAtMs: before, resumedAtMs: at, gapMs: at - before });
  }, tickMs);
  return () => clear(id);
}

// What the authenticated server said about this computer's live assignment.
export interface TrustedAssignment { assignmentId: string; computerId: string }

export interface SleepSignal {
  v: 1;
  kind: "host-was-unreachable";
  assignmentId: string;
  computerId: string;
  suspendedAtMs: number;
  resumedAtMs: number;
  gapMs: number;
  // The only basis there is: a late timer tick. Never "asleep now".
  basis: "clock-gap";
}

export type SleepSink = (signal: SleepSignal) => Promise<void> | void;
export type SleepOutcome = "sent" | "ignored" | "failed";

export interface SleepSignalOptions {
  // Resolved at the moment of the gap, from server state only.
  assignment: () => TrustedAssignment | null;
  sink?: SleepSink;
  flag?: () => boolean;
}

function flagOn(): boolean {
  try { return globalThis.localStorage?.getItem(SLEEP_SIGNAL_FLAG_KEY) === "1"; }
  catch { return false; }
}

export function createSleepSignal(opts: SleepSignalOptions) {
  const enabled = opts.flag ?? flagOn;
  let reported = 0;
  let inFlight = false;
  // One signal per gap, never retried and never persisted: a lost send is
  // simply lost, and the phone keeps treating the host as unknown.
  async function onGap(gap: HostGap): Promise<SleepOutcome> {
    try { if (!opts.sink || !enabled()) return "ignored"; } catch { return "ignored"; }
    if (!Number.isFinite(gap.gapMs) || gap.gapMs < MIN_GAP_MS || gap.resumedAtMs - gap.suspendedAtMs !== gap.gapMs) return "ignored";
    if (inFlight) return "ignored";
    let bound: TrustedAssignment | null;
    try { bound = opts.assignment(); } catch { return "ignored"; }
    if (!bound || !UUID.test(bound.assignmentId) || !UUID.test(bound.computerId)) return "ignored";
    reported += 1;
    inFlight = true;
    try {
      await opts.sink({
        v: 1, kind: "host-was-unreachable", basis: "clock-gap",
        assignmentId: bound.assignmentId, computerId: bound.computerId,
        suspendedAtMs: gap.suspendedAtMs, resumedAtMs: gap.resumedAtMs, gapMs: gap.gapMs,
      });
      return "sent";
    } catch { return "failed"; }
    finally { inFlight = false; }
  }
  return { onGap, count: () => reported };
}

// Convenience: wire the clock watcher to the signal. Returns a stopper, or
// null when the flag or the sink is missing (nothing is watched then).
export function mountSleepSignal(opts: SleepSignalOptions & Partial<Pick<HostClockOptions, "now" | "setInterval" | "clearInterval" | "tickMs" | "gapMs" | "hidden">>) {
  try { if (!opts.sink || !(opts.flag ?? flagOn)()) return null; } catch { return null; }
  const signal = createSleepSignal(opts);
  // The signal object stays private: page code cannot feed it invented gaps.
  const stop = watchHostClock({ ...opts, onGap: gap => { void signal.onGap(gap); } });
  return { stop };
}
