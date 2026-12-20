import { expect, it, vi } from "vitest";
import { createSleepSignal, mountSleepSignal, watchHostClock } from "../sleep-signal";

const A = "aaaaaaaa-1111-4111-8111-bbbbbbbbbbbb";
const C = "22222222-2222-4222-8222-222222222222";

function clock() {
  let t = 1_000_000;
  let tick: (() => void) | undefined;
  let cleared = false;
  return {
    now: () => t,
    advance: (ms: number) => { t += ms; tick?.(); },
    setInterval: (fn: () => void) => { tick = fn; return 1; },
    clearInterval: () => { cleared = true; tick = undefined; },
    cleared: () => cleared,
  };
}

it("reports a gap only when a tick is far later than scheduled", () => {
  const c = clock();
  const gaps: unknown[] = [];
  watchHostClock({ ...c, tickMs: 5000, gapMs: 30000, onGap: g => gaps.push(g) });
  c.advance(5000); c.advance(6000); // normal jitter
  expect(gaps).toEqual([]);
  c.advance(600_000); // host was suspended for ~10 minutes
  expect(gaps).toHaveLength(1);
  expect(gaps[0]).toMatchObject({ gapMs: 600_000 });
});

it("ignores a wall clock that moves backwards", () => {
  const c = clock();
  const onGap = vi.fn();
  watchHostClock({ ...c, tickMs: 5000, onGap });
  c.advance(-3_600_000);
  expect(onGap).not.toHaveBeenCalled();
});

it("stopper clears the timer", () => {
  const c = clock();
  const stop = watchHostClock({ ...c, onGap: () => {} });
  stop();
  expect(c.cleared()).toBe(true);
});

const gap = { suspendedAtMs: 1000, resumedAtMs: 601_000, gapMs: 600_000 };

it("sends one signal bound to the server assignment", async () => {
  const sink = vi.fn();
  const s = createSleepSignal({ assignment: () => ({ assignmentId: A, computerId: C }), sink, flag: () => true });
  expect(await s.onGap(gap)).toBe("sent");
  expect(sink).toHaveBeenCalledWith({
    v: 1, kind: "host-was-unreachable", basis: "clock-gap", assignmentId: A, computerId: C, ...gap,
  });
  expect(s.count()).toBe(1);
});

it("does nothing with the flag off, without a sink, or without a server assignment", async () => {
  const sink = vi.fn();
  const bound = () => ({ assignmentId: A, computerId: C });
  expect(await createSleepSignal({ assignment: bound, sink, flag: () => false }).onGap(gap)).toBe("ignored");
  expect(await createSleepSignal({ assignment: bound, flag: () => true }).onGap(gap)).toBe("ignored");
  expect(await createSleepSignal({ assignment: () => null, sink, flag: () => true }).onGap(gap)).toBe("ignored");
  expect(await createSleepSignal({ assignment: () => { throw new Error("x"); }, sink, flag: () => true }).onGap(gap)).toBe("ignored");
  expect(sink).not.toHaveBeenCalled();
});

it("refuses ids that are not lowercase UUIDs (the 12-hex display suffix, uppercase)", async () => {
  const sink = vi.fn();
  for (const b of [
    { assignmentId: "abcdef012345", computerId: C },
    { assignmentId: A.toUpperCase(), computerId: C },
    { assignmentId: A, computerId: "abcdef012345" },
  ]) expect(await createSleepSignal({ assignment: () => b, sink, flag: () => true }).onGap(gap)).toBe("ignored");
  expect(sink).not.toHaveBeenCalled();
});

it("refuses a malformed gap", async () => {
  const sink = vi.fn();
  const s = createSleepSignal({ assignment: () => ({ assignmentId: A, computerId: C }), sink, flag: () => true });
  expect(await s.onGap({ suspendedAtMs: 5, resumedAtMs: 5, gapMs: 0 })).toBe("ignored");
  expect(await s.onGap({ suspendedAtMs: 9, resumedAtMs: 5, gapMs: -4 })).toBe("ignored");
  expect(await s.onGap({ suspendedAtMs: 1, resumedAtMs: 2, gapMs: Number.NaN })).toBe("ignored");
  expect(sink).not.toHaveBeenCalled();
});

it("a failing sink is reported, not retried", async () => {
  const sink = vi.fn(async () => { throw new Error("offline"); });
  const s = createSleepSignal({ assignment: () => ({ assignmentId: A, computerId: C }), sink, flag: () => true });
  expect(await s.onGap(gap)).toBe("failed");
  expect(sink).toHaveBeenCalledTimes(1);
});

it("mount watches nothing without flag or sink, and signals on a gap when on", async () => {
  const bound = () => ({ assignmentId: A, computerId: C });
  const c = clock();
  expect(mountSleepSignal({ assignment: bound, flag: () => true, ...c })).toBeNull();
  expect(mountSleepSignal({ assignment: bound, sink: vi.fn(), flag: () => false, ...c })).toBeNull();
  const sink = vi.fn();
  const m = mountSleepSignal({ assignment: bound, sink, flag: () => true, tickMs: 5000, ...c })!;
  c.advance(5000);
  expect(sink).not.toHaveBeenCalled();
  c.advance(900_000);
  await Promise.resolve();
  expect(sink).toHaveBeenCalledTimes(1);
  m.stop();
});

it("drops a gap seen while the page is hidden (timer throttling is not sleep)", () => {
  const c = clock();
  const onGap = vi.fn();
  let hidden = true;
  watchHostClock({ ...c, tickMs: 5000, hidden: () => hidden, onGap });
  c.advance(300_000);
  expect(onGap).not.toHaveBeenCalled();
  hidden = false;
  c.advance(300_000);
  expect(onGap).toHaveBeenCalledTimes(1);
});

it("non-finite tick and gap settings fall back to safe defaults", () => {
  const c = clock();
  const onGap = vi.fn();
  watchHostClock({ ...c, tickMs: Number.NaN, gapMs: Number.NaN, onGap });
  c.advance(5000); c.advance(5000); c.advance(5000);
  expect(onGap).not.toHaveBeenCalled();
});

it("the gap threshold is exact and a small or inconsistent gap is refused", async () => {
  const c = clock();
  const onGap = vi.fn();
  watchHostClock({ ...c, tickMs: 5000, gapMs: 30000, onGap });
  c.advance(5000 + 29_999);
  expect(onGap).not.toHaveBeenCalled();
  c.advance(5000 + 30_000);
  expect(onGap).toHaveBeenCalledTimes(1);
  const sink = vi.fn();
  const s = createSleepSignal({ assignment: () => ({ assignmentId: A, computerId: C }), sink, flag: () => true });
  expect(await s.onGap({ suspendedAtMs: 1, resumedAtMs: 1001, gapMs: 1000 })).toBe("ignored");
  expect(await s.onGap({ suspendedAtMs: 1, resumedAtMs: 90_000, gapMs: 31_000 })).toBe("ignored");
  expect(sink).not.toHaveBeenCalled();
});

it("a throwing flag is off, an overlapping send is dropped, mount hides the signal", async () => {
  const bound = () => ({ assignmentId: A, computerId: C });
  const boom = () => { throw new Error("x"); };
  expect(await createSleepSignal({ assignment: bound, sink: vi.fn(), flag: boom }).onGap(gap)).toBe("ignored");
  expect(mountSleepSignal({ assignment: bound, sink: vi.fn(), flag: boom })).toBeNull();
  let release!: () => void;
  const sink = vi.fn(() => new Promise<void>(r => { release = r; }));
  const s = createSleepSignal({ assignment: bound, sink, flag: () => true });
  const first = s.onGap(gap);
  expect(await s.onGap(gap)).toBe("ignored");
  release();
  expect(await first).toBe("sent");
  const c = clock();
  const m = mountSleepSignal({ assignment: bound, sink: vi.fn(), flag: () => true, ...c })!;
  expect(Object.keys(m)).toEqual(["stop"]);
  m.stop();
});

it("reads the assignment at the moment of the gap, not at mount", async () => {
  let current: { assignmentId: string; computerId: string } | null = { assignmentId: A, computerId: C };
  const sink = vi.fn();
  const s = createSleepSignal({ assignment: () => current, sink, flag: () => true });
  current = null;
  expect(await s.onGap(gap)).toBe("ignored");
  expect(sink).not.toHaveBeenCalled();
});
