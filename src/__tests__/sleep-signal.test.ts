import { afterEach, expect, it, vi } from "vitest";
import { stopAfterSleep, watchHostClock } from "../sleep-signal";

afterEach(() => vi.unstubAllGlobals());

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

it("drops a gap seen while the page is hidden (timer throttling is not sleep)", () => {
  const c = clock();
  const onGap = vi.fn();
  let hidden = true;
  watchHostClock({ ...c, tickMs: 5000, hidden: () => hidden, onGap });
  c.advance(300_000);
  expect(onGap).not.toHaveBeenCalled();
  hidden = false;
  c.advance(5000); // seen again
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

it("the gap threshold is exact and a small gap is refused", () => {
  const c = clock();
  const onGap = vi.fn();
  watchHostClock({ ...c, tickMs: 5000, gapMs: 30000, onGap });
  c.advance(5000 + 29_999);
  expect(onGap).not.toHaveBeenCalled();
  c.advance(5000 + 30_000);
  expect(onGap).toHaveBeenCalledTimes(1);
});

it("stops the step after a gap, only with the flag, until it is unmounted", () => {
  const stop = vi.fn();
  for (const flag of [() => null, () => "0", () => { throw new Error("x"); }]) {
    vi.stubGlobal("localStorage", { getItem: flag });
    const c = clock();
    stopAfterSleep(stop, c)();
    c.advance(900_000);
  }
  expect(stop).not.toHaveBeenCalled();
  vi.stubGlobal("localStorage", { getItem: (k: string) => (k === "bv.flags.sleepSignal" ? "1" : null) });
  const c = clock();
  const end = stopAfterSleep(stop, c);
  c.advance(5000);
  expect(stop).not.toHaveBeenCalled();
  c.advance(900_000);
  expect(stop).toHaveBeenCalledTimes(1);
  end();
  expect(c.cleared()).toBe(true);
});
