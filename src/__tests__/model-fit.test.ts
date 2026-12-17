import { expect, it, vi } from "vitest";
import { checkModels, estimate } from "../model-fit";

const host = "http://localhost:11434";
const gib = 2 ** 30;
const signal = () => new AbortController().signal;
const ok = (caps: string[]) => Response.json({ capabilities: caps });

it("matches CLI headroom, positive-size and tie-break rules without granting tools", async () => {
  for (const list of [["big", "small", "medium"], ["medium", "small", "big"]]) {
    const size: Record<string, number> = { big: 8, medium: 2, small: 1 };
    const result = await checkModels(host, new Map(list.map(k => [k, size[k] * gib])), async () => 3 * gib,
      signal(), () => true, async () => ok(["completion", "tools"]));
    expect(result.recommended).toBe("small");
    expect(result.verified).toBe(false);
    expect(result.rows.find(r => r.model === "big")).toMatchObject({ fit: "insufficient", tools: "declared" });
  }
  const tied = await checkModels(host, new Map([["z", gib], ["a", gib]]), async () => 2 * gib,
    signal(), () => true, async () => ok(["completion"]));
  expect(tied.recommended).toBe("a");
  expect(tied.rows[0]).toMatchObject({ tools: "not-declared", requiredBytes: 2 * gib });
  for (const val of [-1, NaN, undefined, 0.5, Infinity]) {
    expect(estimate("missing", val, gib).fit).toBe("unknown");
    expect(estimate("missing", gib, val).fit).toBe("unknown");
  }
  expect(estimate("zero", 0, gib).fit).toBe("unknown");
  expect(estimate("odd", 3 * gib + 1, gib).requiredBytes).toBe(4.5 * gib + 2);
});

it.each([
  [{ capabilities: ["embedding"] }, "no-completion"],
  [{ capabilities: ["completion", null] }, "unknown"],
  [{ capabilities: ["completion"], remote_model: "cloud" }, "unknown"],
  [{ capabilities: ["tools"], error: "failed" }, "unknown"],
  [{}, "unknown"],
] as const)("requires local completion evidence %j", async (body, fit) => {
  const result = await checkModels(host, new Map([["small", gib]]), async () => 2 * gib,
    signal(), () => true, async () => Response.json(body));
  expect(result.rows[0].fit).toBe(fit);
  expect(result.recommended).toBeUndefined();
});

it("avoids remote hosts and stops on a stale owner", async () => {
  const ram = vi.fn(async () => 3 * gib);
  let current = true;
  const request = vi.fn(async () => { current = false; return ok(["completion"]); });
  const sizes = new Map([["A", gib], ["B", gib]]);
  await checkModels("http://localhost.invalid", sizes, ram, signal(), () => true, request);
  expect(request).not.toHaveBeenCalled(); expect(ram).not.toHaveBeenCalled();
  const result = await checkModels(host, sizes, ram, signal(), () => current, request);
  expect(request).toHaveBeenCalledOnce();
  expect(result.recommended).toBeUndefined();
});

it("shares a deadline and preserves unknown results for an unresponsive server", async () => {
  vi.useFakeTimers();
  try {
    const pending = checkModels(host, new Map([["a", gib]]), async () => 2 * gib,
      signal(), () => true, () => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(2501);
    expect((await pending).rows[0].tools).toBe("unknown");
  } finally { vi.useRealTimers(); }
});

it("checks potential fits before oversized models while retaining display order", async () => {
  const calls: string[] = [];
  const result = await checkModels(host, new Map([["big", 8 * gib], ["small", gib]]), async () => 3 * gib,
    signal(), () => true, async (_, init) => { calls.push(JSON.parse(String(init.body)).model); return ok(["completion"]); });
  expect(result.freeBytes).toBe(3 * gib);
  expect(calls).toEqual(["small", "big"]);
  expect(result.rows.map(r => r.model)).toEqual(["big", "small"]);
});
