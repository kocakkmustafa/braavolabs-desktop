import { randomUUID } from "node:crypto";
import { describe, it, expect, vi } from "vitest";
import { createHostFetch, dropSecondStep, relativeTo } from "../host-api";
import { apiFetch, secondStep } from "../client";

describe("host API transport (credential never in the webview)", () => {
  it("turns absolute URLs into base-relative paths and refuses other origins", () => {
    expect(relativeTo("https://h.example/api/v1", "https://h.example/api/v1/runs?limit=5")).toBe("/runs?limit=5");
    expect(() => relativeTo("https://h.example/api/v1", "https://evil.example/api/v1/runs")).toThrow();
    expect(() => relativeTo("https://h.example/api/v1", "https://h.example/other")).toThrow();
  });

  it("sends only a relative path + body to the host; no Authorization value crosses", async () => {
    const calls: any[] = [];
    const invoke = vi.fn(async (cmd: string, args?: any) => {
      calls.push({ cmd, args });
      return { status: 200, statusText: "OK", headers: { "x-next-cursor": "c1" }, body: '{"a":1}' };
    });
    const f = createHostFetch("https://h.example/api/v1", { invoke })!;
    const res = await f("https://h.example/api/v1/research/compare", {
      method: "POST", headers: { Authorization: "Bearer placeholder" }, body: JSON.stringify({ q: 1 }),
    });
    expect(await res.json()).toEqual({ a: 1 });
    expect(res.headers.get("X-Next-Cursor")).toBe("c1");
    expect(calls[0].cmd).toBe("api_request");
    const req = calls[0].args.req;
    expect(req.path).toBe("/research/compare");
    expect(req.body).toEqual({ q: 1 });
    expect(JSON.stringify(req)).not.toContain("Bearer");
    expect(JSON.stringify(req)).not.toContain("placeholder");
  });

  it("apiFetch uses the host transport inside Tauri", async () => {
    const invoke = vi.fn(async () => ({ status: 200, statusText: "OK", headers: {}, body: "[]" }));
    vi.stubGlobal("__TAURI__", { core: { invoke } });
    try {
      const out = await apiFetch("/runs", { cfg: { apiUrl: "https://h.example/api/v1", token: "h.p.x" } });
      expect(out).toEqual([]);
      expect((invoke.mock.calls[0] as any[])[0]).toBe("api_request");
    } finally { vi.unstubAllGlobals(); }
  });

  it("the code of a sign-in goes to the host alone, and leaving the question tells the host", async () => {
    const code = randomUUID(), session = { token: randomUUID() };
    const invoke = vi.fn(async (_cmd: string, _args?: any): Promise<unknown> => ({ status: 200, statusText: "OK", headers: {}, body: JSON.stringify(session) }));
    vi.stubGlobal("__TAURI__", { core: { invoke } });
    try {
      expect(await secondStep({ apiUrl: "https://h.example/api/v1" }, code)).toEqual(session);
      expect(invoke).toHaveBeenCalledOnce();
      expect(invoke.mock.calls[0][1].req).toMatchObject({ method: "POST", path: "/auth/second-step", body: { code }, auth: false, sse: false });
      await dropSecondStep();
      expect(invoke.mock.calls[1]).toEqual(["second_step_drop"]);
      invoke.mockRejectedValueOnce(new Error("gone"));
      await expect(dropSecondStep()).resolves.toBeUndefined();
    } finally { vi.unstubAllGlobals(); }
    await expect(dropSecondStep()).resolves.toBeUndefined();
  });
});
