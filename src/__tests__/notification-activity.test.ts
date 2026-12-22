import { afterEach, expect, it, vi } from "vitest";
import { watchActivity } from "../notification-activity";

afterEach(() => { vi.restoreAllMocks(); });

it("reports focused input only, clears on hide and detaches on account replacement", () => {
  // Fixed clocks: the event is 10 ms old whatever the machine does in between.
  const timeOrigin = 1_766_361_600_000;
  vi.spyOn(performance, "timeOrigin", "get").mockReturnValue(timeOrigin);
  vi.spyOn(performance, "now").mockReturnValue(20_000);
  vi.spyOn(Date, "now").mockReturnValue(timeOrigin + 20_000);
  const events = new Map<string, (event?: unknown) => void>();
  let current = true, focused = false;
  const target = {
    addEventListener: events.set.bind(events), removeEventListener: events.delete.bind(events),
    hasFocus: () => focused, visibilityState: "visible",
  };
  const post = vi.fn().mockResolvedValue({});
  const stop = watchActivity("s", () => current, post, target as unknown as Window & typeof globalThis, target as unknown as Document);
  const timeStamp = performance.now() - 10;
  const input = events.get("keydown")!;
  input({ timeStamp, isTrusted: true });
  focused = true;
  input({ timeStamp, isTrusted: false });
  input({ timeStamp: timeStamp - 6000, isTrusted: true });
  input({ timeStamp, isTrusted: true, repeat: true });
  expect(post).not.toHaveBeenCalled();
  input({ timeStamp, isTrusted: true, key: "a" });
  events.get("pointerdown")!({ timeStamp, isTrusted: true });
  expect(post).toHaveBeenCalledExactlyOnceWith({ sessionId: "s", foreground: true, interactedAt: expect.any(Number) });
  target.visibilityState = "hidden";
  events.get("visibilitychange")!();
  input({ timeStamp, isTrusted: true });
  expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ foreground: false }));
  target.visibilityState = "visible";
  current = false;
  input({ timeStamp, isTrusted: true });
  stop();
  current = true;
  input({ timeStamp, isTrusted: true });
  expect(post).toHaveBeenCalledTimes(2);
  expect(events.size).toBe(0);
});
