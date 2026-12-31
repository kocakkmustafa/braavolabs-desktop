import { afterEach, describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decideApproval } from "../client";
import {
  approvalFingerprint, createDecider, createNotifier, isInboxEnabled, isLocalGovernanceKind, INBOX_FLAG_KEY,
} from "../inbox";
import type { Config } from "../config";

const cfg = (): Config => ({ apiUrl: "http://127.0.0.1:18183/api/v1", token: "t", refreshToken: "r" });
const res = (status: number, body: unknown = {}) => ({
  status, ok: status >= 200 && status < 300, statusText: String(status),
  headers: { get: () => null }, json: vi.fn(async () => body),
});
const A = { id: "a1", runId: "r1", type: "SPEND", status: "PENDING", description: "Send mail", amountUsd: 2, metadata: { toolName: "gmail" }, details: { risk: "HIGH" } };

/** Platform fake: GET /approvals returns `current`; POST decide recorded. */
function platform(current: any[], decideStatus = 200) {
  const posts: any[] = [];
  const fetchImpl = vi.fn(async (url: string, init: any) => {
    if (url.endsWith("/open")) return res(404, { error: "Not found" }); // an older platform
    if (init.method === "POST") { posts.push({ url, body: JSON.parse(init.body) }); return res(decideStatus, decideStatus < 300 ? { ok: true } : { error: decideStatus === 409 ? "Approval already decided" : "x" }); }
    return res(200, current);
  });
  return { fetchImpl, posts };
}

describe("contract with 04g / platform decide", () => {
  it("decide: POST /approvals/:id/decide with { decision } only (no hash/nonce from client)", async () => {
    const { fetchImpl, posts } = platform([]);
    await decideApproval(cfg(), "a/1", { decision: "REJECTED", note: "n" }, { fetchImpl });
    expect(posts[0]).toEqual({ url: "http://127.0.0.1:18183/api/v1/approvals/a%2F1/decide", body: { decision: "REJECTED", note: "n" } });
  });
});

describe("decider", () => {
  it("offline: fail-closed, no request at all, never approved", async () => {
    const { fetchImpl, posts } = platform([A]);
    const d = createDecider({ cfg: cfg(), fetchImpl, isOnline: () => false });
    expect(await d.decide(A, "APPROVED")).toEqual({ ok: false, reason: "offline" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(posts).toHaveLength(0);
  });
  it("network failure while deciding is offline, not approved", async () => {
    const fetchImpl = vi.fn(async () => { throw new TypeError("fetch failed"); });
    const d = createDecider({ cfg: cfg(), fetchImpl, isOnline: () => true });
    expect(await d.decide(A, "APPROVED")).toMatchObject({ ok: false, reason: "offline" });
  });
  it("unchanged content: approves via platform decide", async () => {
    const { fetchImpl, posts } = platform([A]);
    const d = createDecider({ cfg: cfg(), fetchImpl, isOnline: () => true });
    expect(await d.decide(A, "APPROVED")).toEqual({ ok: true, decision: "APPROVED" });
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toEqual({ decision: "APPROVED" });
  });
  it("a saved yes whose run was not taken over is not a plain success, and is never sent again", async () => {
    const errorReason = { code: "HANDOFF_INCOMPLETE", params: {} };
    let posts = 0;
    const fetchImpl = vi.fn(async (url: string, init: any) => url.endsWith("/open") ? res(404, { error: "Not found" })
      : init.method === "POST" ? (posts++, res(200, { success: true, decision: "APPROVED", claimFailed: true, error: "raw", errorReason })) : res(200, [A]));
    const d = createDecider({ cfg: cfg(), fetchImpl, isOnline: () => true });
    expect(await d.decide(A, "APPROVED")).toEqual({ ok: true, decision: "APPROVED", handoff: { error: "raw", errorReason } });
    expect(await d.decide(A, "APPROVED")).toEqual({ ok: false, reason: "already" });
    expect(posts).toBe(1);
  });
  // The order of events is fixed: the yes is answered with 401, the renewal waits, the person rejects, the renewal ends.
  describe.each(["page", "host"])("a yes behind a sign-in that is renewed by the %s", by => {
    const started = () => {
      const posts: string[] = [];
      let renewing = () => {}, renewed = () => {};
      const reached = new Promise<void>(r => { renewing = r; }), gate = new Promise<void>(r => { renewed = r; });
      let fresh = false;
      const answer = async (path: string, method: string, body: any, held: boolean): Promise<[number, unknown, Record<string, string>?]> => {
        if (path.endsWith("/auth/refresh")) { renewing(); await gate; fresh = true; return [200, { token: "t2", refreshToken: "r2" }]; }
        if (path.endsWith("/open")) return [404, { error: "Not found" }];
        if (method !== "POST") return [200, [A]];
        posts.push(body.decision);
        if (fresh) return [200, { ok: true }];
        if (by === "page") return [401, { error: "Unauthorized" }];
        // What the host does with a 401: it renews, and sends again by itself unless it is told not to.
        renewing(); await gate; fresh = true;
        if (held) return [401, { error: "Unauthorized" }, { "x-braavo-send-again": "1" }];
        posts.push(body.decision);
        return [200, { ok: true }];
      };
      const fetchImpl = vi.fn(async (url: string, init: any) => {
        const [status, body] = await answer(url, init.method, init.body && JSON.parse(init.body), false);
        return res(status, body);
      });
      const invoke = vi.fn(async (cmd: string, args: any) => {
        if (cmd !== "api_request") return { signedIn: true };
        const [status, body, headers] = await answer(args.req.path, args.req.method, args.req.body, args.req.holdReplay === true);
        return { status, statusText: "", headers: headers ?? {}, body: JSON.stringify(body) };
      });
      if (by === "host") vi.stubGlobal("__TAURI__", { core: { invoke } });
      const config = by === "host" ? { ...cfg(), refreshToken: undefined } : cfg();
      const d = createDecider({ cfg: config, isOnline: () => true, save: () => {}, ...(by === "page" ? { fetchImpl } : {}) });
      return { d, posts, reached, renewed: () => renewed() };
    };
    afterEach(() => { vi.unstubAllGlobals(); });

    it("goes out once more when nobody took it back", async () => {
      const { d, posts, reached, renewed } = started();
      const yes = d.decide(A, "APPROVED");
      await reached; renewed();
      expect(await yes).toEqual({ ok: true, decision: "APPROVED" });
      expect(posts).toEqual(["APPROVED", "APPROVED"]);
    });
    it("does not go out again after a rejection: only the rejection is sent", async () => {
      const { d, posts, reached, renewed } = started();
      const yes = d.decide(A, "APPROVED");
      await reached;
      const no = d.decide(A, "REJECTED");
      renewed();
      expect(await yes).toEqual({ ok: false, reason: "withdrawn" });
      expect(await no).toEqual({ ok: true, decision: "REJECTED" });
      expect(posts).toEqual(["APPROVED", "REJECTED"]);
    });
  });

  it("a yes whose renewed sign-in is refused again is sent no third time, and is no approval", async () => {
    let sent = 0;
    vi.stubGlobal("__TAURI__", { core: { invoke: async (cmd: string, { req }: any = {}) => {
      if (cmd !== "api_request") return { signedIn: true };
      if (req.path.endsWith("/open")) return { status: 404, statusText: "", headers: {}, body: "{}" };
      if (req.method !== "POST") return { status: 200, statusText: "", headers: {}, body: JSON.stringify([A]) };
      sent++;
      return { status: 401, statusText: "", headers: { "x-braavo-send-again": "1" }, body: "{}" };
    } } });
    try {
      const d = createDecider({ cfg: { ...cfg(), refreshToken: undefined }, isOnline: () => true });
      expect(await d.decide(A, "APPROVED")).toMatchObject({ ok: false, reason: "error" });
      expect(sent).toBe(2);
    } finally { vi.unstubAllGlobals(); }
  });

  it("content changed since the user saw it: refused, nothing posted", async () => {
    const { fetchImpl, posts } = platform([{ ...A, description: "Send mail to EVERYONE" }]);
    const d = createDecider({ cfg: cfg(), fetchImpl, isOnline: () => true });
    expect(await d.decide(A, "APPROVED")).toEqual({ ok: false, reason: "changed" });
    expect(posts).toHaveLength(0);
  });
  it("amount / details change also refuses; no longer pending refuses", async () => {
    for (const cur of [[{ ...A, amountUsd: 99 }], [{ ...A, details: { risk: "LOW" } }], []]) {
      const { fetchImpl, posts } = platform(cur);
      const d = createDecider({ cfg: cfg(), fetchImpl, isOnline: () => true });
      const o = await d.decide(A, "APPROVED");
      expect(o.ok).toBe(false);
      expect(posts).toHaveLength(0);
    }
  });
  it("status/expiry re-check: expired, non-PENDING, missing status all refuse with gone; no POST", async () => {
    const now = () => Date.parse("2026-11-14T12:00:00Z");
    const cases: any[] = [
      { ...A, expiresAt: "2026-11-14T11:59:59Z" },
      { ...A, expiresAt: "garbage" },
      { ...A, status: "APPROVED" },
      { ...A, status: "REJECTED" },
      { ...A, status: "EXPIRED" },
    ];
    const noStatus: any = { ...A }; delete noStatus.status;
    for (const cur of cases) {
      const { fetchImpl, posts } = platform([cur]);
      const d = createDecider({ cfg: cfg(), fetchImpl, isOnline: () => true, now });
      expect(await d.decide(A, "APPROVED")).toEqual({ ok: false, reason: "gone" });
      expect(posts).toHaveLength(0);
    }
    const { fetchImpl, posts } = platform([noStatus]);
    const d = createDecider({ cfg: cfg(), fetchImpl, isOnline: () => true, now });
    expect(await d.decide(noStatus, "APPROVED")).toEqual({ ok: false, reason: "gone" });
    expect(posts).toHaveLength(0);
    const ok = platform([{ ...A, expiresAt: "2026-11-15T00:00:00Z" }]);
    const d2 = createDecider({ cfg: cfg(), fetchImpl: ok.fetchImpl, isOnline: () => true, now });
    expect(await d2.decide({ ...A, expiresAt: "2026-11-15T00:00:00Z" }, "APPROVED")).toEqual({ ok: true, decision: "APPROVED" });
  });
  it("reject is not blocked by an expired/decided record", async () => {
    const { fetchImpl, posts } = platform([{ ...A, status: "APPROVED" }]);
    const d = createDecider({ cfg: cfg(), fetchImpl, isOnline: () => true });
    expect(await d.decide(A, "REJECTED")).toEqual({ ok: true, decision: "REJECTED" });
    expect(posts).toHaveLength(1);
  });
  it("reject is always allowed without re-read", async () => {
    const { fetchImpl, posts } = platform([]);
    const d = createDecider({ cfg: cfg(), fetchImpl, isOnline: () => true });
    expect(await d.decide(A, "REJECTED")).toEqual({ ok: true, decision: "REJECTED" });
    expect(posts).toHaveLength(1);
  });
  it("no double record: concurrent and repeated decides post once", async () => {
    const { fetchImpl, posts } = platform([A]);
    const d = createDecider({ cfg: cfg(), fetchImpl, isOnline: () => true });
    const [x, y] = await Promise.all([d.decide(A, "APPROVED"), d.decide(A, "APPROVED")]);
    expect(x).toEqual(y);
    expect(await d.decide(A, "APPROVED")).toEqual({ ok: false, reason: "already" });
    expect(posts).toHaveLength(1);
  });
  it("409 from platform = already decided, settled", async () => {
    const { fetchImpl } = platform([A], 409);
    const d = createDecider({ cfg: cfg(), fetchImpl, isOnline: () => true });
    expect(await d.decide(A, "REJECTED")).toMatchObject({ ok: false, reason: "already" });
    expect(d.isSettled("a1")).toBe(true);
  });
  it("fingerprint is key-order independent", () => {
    expect(approvalFingerprint({ ...A, details: { a: 1, b: 2 } })).toBe(approvalFingerprint({ ...A, details: { b: 2, a: 1 } }));
  });
});

describe("notifier", () => {
  it("notifies each approval once across polls", () => {
    const n = vi.fn();
    const f = createNotifier(n);
    expect(f.feed([A])).toBe(1);
    expect(f.feed([A, { ...A, id: "a2" }])).toBe(1);
    expect(n).toHaveBeenCalledTimes(2);
  });
});

describe("flag + local governance scope", () => {
  it("default OFF; only literal 1 enables", () => {
    expect(isInboxEnabled({ getItem: () => null })).toBe(false);
    expect(isInboxEnabled({ getItem: () => "true" })).toBe(false);
    expect(isInboxEnabled({ getItem: (k) => (k === INBOX_FLAG_KEY ? "1" : null) })).toBe(true);
    expect(isInboxEnabled({ getItem: () => { throw new Error("blocked"); } })).toBe(false);
  });
  it("local governance covers desktop-only kinds, not platform-backed ones", () => {
    for (const k of ["computer.read", "computer.interact", "file.write"]) expect(isLocalGovernanceKind(k)).toBe(true);
    for (const k of ["server.dispatch", "mcp.tool", "approval", "spend"]) expect(isLocalGovernanceKind(k)).toBe(false);
  });
  it("flag off: authenticated chat picker bypasses approvals and polling, governance untouched", () => {
    const ui = readFileSync(join(process.cwd(), "src", "ui.ts"), "utf8");
    expect(ui).toContain("const chatOnly = !isInboxEnabled();");
    expect(ui).toContain("if (!chatOnly || cfg.token)");
    expect(ui).toContain("mountInbox(root, cfg, t, deps.persist, chatOnly, containDialog)");
    const panel = readFileSync(join(process.cwd(), "src", "inbox-ui.ts"), "utf8");
    expect(panel).toContain("if (chatOnly) return void pickRun();");
    expect(panel.indexOf("return void pickRun()")).toBeLessThan(panel.indexOf("void refresh();"));
    expect(panel.indexOf("return void pickRun()")).toBeLessThan(panel.indexOf("setInterval(()"));
    expect(ui.match(/mountInbox\(/g)).toHaveLength(1);
    const inboxSrc = readFileSync(join(process.cwd(), "src", "inbox.ts"), "utf8");
    expect(/from "\.\/governance"/.test(inboxSrc)).toBe(false); // platform approvals never enter the local gate
  });
});
