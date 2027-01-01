import { afterEach, describe, expect, it, vi } from "vitest";
import { disposeActiveInbox, mountInbox } from "../inbox-ui";
import { createDecider } from "../inbox";
import { makeT } from "../i18n";
import type { Config } from "../config";

class El {
  textContent = ""; className = ""; disabled = false; style: Record<string, string> = {};
  attrs: Record<string, string> = {}; children: El[] = []; handlers = new Map<string, () => unknown>(); parent: El | null = null;
  constructor(readonly tag: string) {}
  append(...c: El[]) { for (const x of c) { x.parent = this; this.children.push(x); } }
  replaceChildren(...c: El[]) { this.children = []; this.append(...c); }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  addEventListener(n: string, h: () => unknown) { this.handlers.set(n, h); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(x => x !== this); this.parent = null; }
  all(): El[] { return [this, ...this.children.flatMap(c => c.all())]; }
  button(text: string) { const b = this.all().find(e => e.tag === "button" && e.textContent === text); if (!b) throw Error("no button " + text); return b; }
}
const cfg = (): Config => ({ apiUrl: "http://127.0.0.1:18183/api/v1", token: "t", refreshToken: "r" });
const t = makeT("en");
const A = { id: "a1", runId: "r1", type: "SPEND", status: "PENDING", description: "Send mail", amountUsd: 1 };
const res = (status: number, body: unknown) => ({ status, ok: status < 300, statusText: String(status), headers: { get: () => null }, json: async () => body });

function stubDom() {
  vi.stubGlobal("document", { createElement: (tag: string) => new El(tag) });
  const host = new El("div");
  return host;
}
function stubNet(approvals: unknown[], opts: { decide?: number; fail?: boolean } = {}) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: any) => {
    calls.push(`${init.method} ${url}`);
    if (opts.fail) throw new TypeError("fetch failed");
    if (url.endsWith("/open")) return res(404, { error: "Not found" }); // an older platform
    if (init.method === "POST") return res(opts.decide ?? 200, opts.decide && opts.decide >= 300 ? { error: "x" } : {});
    if (url.includes("/runs")) return res(200, { runs: [], nextCursor: null });
    return res(200, approvals);
  }));
  return calls;
}
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise(r => setTimeout(r, 0)); };

afterEach(() => { disposeActiveInbox(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("inbox panel", () => {
  it("a count of which only the first runs are here says so, for waiting jobs too", async () => {
    const host = stubDom();
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (!url.includes("/runs")) return res(200, []);
      const waits = url.includes("bucket=needs_approval"), works = url.includes("bucket=working");
      return res(200, { runs: waits || works ? Array.from({ length: works ? 2 : 25 }, (_, i) => ({ id: `r${i}` })) : [], nextCursor: waits ? "next" : null });
    }));
    mountInbox(host as any, cfg(), t).open();
    await flush();
    const heads = host.all().filter(e => e.tag === "h3").map(e => e.textContent);
    expect(heads).toContain(`${t("inbox.bucket.needs_approval")} (25+)`);
    expect(heads).toContain(`${t("inbox.bucket.working")} (2)`);
  });
  it("OTO-03: a stop asks for a reason, keeps the typed words over a redraw and sends them", async () => {
    const host = stubDom();
    const review = { approvalId: "s1", runId: "r1", userId: "u", connectionId: "c", targetId: "9", action: "STOP", revision: "a".repeat(64) };
    const S = { id: "s1", runId: "r1", type: "EXTERNAL_CONTROL", status: "PENDING", description: "STOP MAKE · c · 9 · r1", controlReview: review };
    const sent: unknown[] = [];
    let shown: object = S;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: any) => {
      if (url.endsWith("/open")) return res(404, { error: "Not found" }); // an older platform
      if (init.method === "POST") { sent.push(JSON.parse(init.body)); return res(200, {}); }
      return res(200, url.includes("/runs") ? { runs: [], nextCursor: null } : [shown]);
    }));
    const h = mountInbox(host as any, cfg(), t);
    h.open(); await flush();
    const panel = host.children[0];
    const field = () => panel.all().find(e => e.tag === "input") as El & { value: string; focus(): void };
    const first = field();
    let focused = 0;
    first.value = ""; first.focus = () => { focused++; };
    expect(first.attrs["aria-label"]).toBe(t("inbox.stopReason"));
    panel.button("Approve").handlers.get("click")!(); await flush();
    expect(sent).toEqual([]);
    expect(focused).toBe(1);
    expect(panel.all().find(e => e.attrs.role === "status")!.textContent).toBe(t("inbox.reasonNeeded"));
    first.value = "It sends twice";
    (document as any).activeElement = first;
    shown = { ...S, artifact: { id: "another draft" } }; // a new draft of the company changes the card, not the question
    h.open(); await flush();
    expect(field()).toBe(first);
    expect(focused).toBe(2);
    panel.button("Approve").handlers.get("click")!(); await flush();
    expect(sent).toEqual([{ decision: "APPROVED", controlReview: review, reason: "It sends twice" }]);
  });
  it("a saved yes whose run was not taken over says so, with the reason and what may have cost money", async () => {
    const saved = t("refusal.handoff"), before = t("refusal.paidBefore");
    for (const [answer, said] of [
      [{ error: "raw", errorReason: { code: "HANDOFF_INCOMPLETE", params: {} } }, `${saved} raw`],
      [{ error: "raw", errorReason: { code: "HANDOFF_INCOMPLETE", params: { mayHaveCost: 1 } } }, `${saved} ${before} raw`],
      [{ error: "raw", errorReason: { code: "SPEND_HALTED", params: { mayHaveCost: 1 } } }, `${saved} ${t("refusal.halted")} ${before}`],
      [{ error: "raw" }, `${saved} ${t("refusal.general")} raw`], // an older server
      [{}, saved],
    ] as const) {
      const host = stubDom();
      let left: unknown[] = [A];
      vi.stubGlobal("fetch", vi.fn(async (url: string, init: any) => {
        if (url.endsWith("/open")) return res(404, { error: "Not found" });
        if (init.method === "POST") { left = []; return res(200, { success: true, decision: "APPROVED", claimFailed: true, ...answer }); }
        return res(200, url.includes("/runs") ? { runs: [], nextCursor: null } : left);
      }));
      mountInbox(host as any, cfg(), t).open(); await flush();
      host.children[0].button("Approve").handlers.get("click")!(); await flush();
      expect(host.children[0].all().find(e => e.attrs.role === "status")!.textContent).toBe(said);
    }
  });
  it("keeps the keyboard: on the same button over a redraw, on the next question after a decision, never on its button", async () => {
    const host = stubDom();
    let at: El | null = null;
    const create = (document as any).createElement;
    vi.stubGlobal("document", {
      get activeElement() { return at; },
      createElement: (tag: string) => { const e = create(tag); return Object.assign(e, { isConnected: true, focus() { at = e; } }); },
    });
    let left: unknown[] = [A, { ...A, id: "a2", description: "Pay the bill" }];
    let refuse = false;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: any) => {
      if (url.endsWith("/open")) return res(404, { error: "Not found" }); // an older platform
      if (init.method === "POST") { if (refuse) throw new TypeError("offline"); left = left.slice(1); return res(200, {}); }
      return res(200, url.includes("/runs") ? { runs: [], nextCursor: null } : left);
    }));
    const h = mountInbox(host as any, cfg(), t);
    h.open(); await flush();
    const panel = host.children[0];
    const approve = () => panel.button("Approve");
    const press = async () => { approve().handlers.get("click")!(); at = null; await flush(); }; // an engine that drops the focus of a disabled button
    const now = () => at as El | null;
    const first = approve();
    at = first;
    h.open(); await flush();
    expect(now()).toBe(approve());
    expect(now()).not.toBe(first); // drawn again
    refuse = true;
    const same = approve();
    at = same;
    await press();
    expect(now()).toBe(same); // it can be tried again
    refuse = false;
    await press();
    expect(now()?.textContent).toBe("Pay the bill"); // the next question, not its button
    expect(now()?.tag).toBe("span");
    const read = now();
    h.open(); await flush(); // the next look at the server draws it again
    expect(now()?.textContent).toBe("Pay the bill");
    expect(now()).not.toBe(read);
    at = approve();
    await press();
    expect(now()?.tag).toBe("h2"); // that was the last one
    left = [A, { ...A, id: "a2" }];
    h.open(); await flush();
    at = panel.button(t("inbox.close"));
    approve().handlers.get("click")!(); await flush();
    expect(now()?.textContent).toBe(t("inbox.close")); // pressed without the keyboard: nothing is moved
  });
  it("OTO-03: a Make retry says that today's scenario runs; a pause shows neither line nor field", async () => {
    for (const [action, shown] of [["RETRY", true], ["PAUSE", false]] as const) {
      const host = stubDom();
      stubNet([{ id: "s1", runId: "r1", type: "EXTERNAL_CONTROL", status: "PENDING", description: `${action} MAKE · c · 9 · r1`,
        controlReview: { approvalId: "s1", runId: "r1", userId: "u", connectionId: "c", targetId: "9", action, revision: "a".repeat(64) } }]);
      mountInbox(host as any, cfg(), t).open(); await flush();
      expect(host.children[0].all().some(e => e.textContent === t("inbox.makeReplay"))).toBe(shown);
      expect(host.children[0].all().some(e => e.tag === "input")).toBe(false);
    }
  });
  it("decision error message survives the redraw", async () => {
    const host = stubDom();
    // Pending list shows A, but by decide time it is gone from the platform -> "gone"
    let phase = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: any) => {
      if (url.includes("/runs")) return res(200, { runs: [], nextCursor: null });
      if (init.method === "POST") return res(200, {});
      return res(200, phase++ === 0 ? [A] : []);
    }));
    const h = mountInbox(host as any, cfg(), t);
    h.open(); await flush();
    const panel = host.children[0];
    panel.button("Approve").handlers.get("click")!(); await flush();
    const msg = panel.all().find(e => e.attrs.role === "status")!;
    expect(msg.textContent).toBe(t("inbox.gone"));
  });
  it("failed refresh keeps the Close button", async () => {
    const host = stubDom(); stubNet([], { fail: true });
    mountInbox(host as any, cfg(), t).open(); await flush();
    const panel = host.children[0];
    expect(panel.button("Close")).toBeTruthy();
    expect(panel.all().find(e => e.attrs.role === "status")!.textContent).toBe(t("inbox.offline"));
  });
  it("dispose stops polling and re-mount disposes the previous instance", async () => {
    vi.useFakeTimers();
    const host = stubDom(); const calls = stubNet([]);
    const first = mountInbox(host as any, cfg(), t); first.open();
    await vi.advanceTimersByTimeAsync(0);
    const n0 = calls.length;
    mountInbox(host as any, cfg(), t); // replaces first
    expect(host.children).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(calls.length).toBe(n0); // old poller dead, new one never opened
    disposeActiveInbox();
    expect(host.children).toHaveLength(0);
  });
});

describe("advice on a waiting approval (ONY-07)", () => {
  const body = { version: "pending-advisory.v1", authority: "none", approvalId: "a1", restriction: "deny", refusedBy: ["agent_month"], unchecked: [],
    budget: { state: "not_paid", limitMicros: null, remainingMicros: null, estimateMicros: null }, agentMonth: null };
  const net = (status: number, answer: unknown) => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: any) => {
      calls.push(`${init.method} ${new URL(url).pathname}`);
      if (url.includes("/advice")) return res(status, answer);
      if (url.includes("/runs")) return res(200, { runs: [], nextCursor: null });
      if (url.endsWith("/open")) return res(404, { error: "Not found" }); // an older platform
      return init.method === "POST" ? res(200, {}) : res(200, [A]);
    }));
    return calls;
  };
  const said = (panel: El) => panel.all().filter(e => e.attrs.role === "status").map(e => e.textContent).join("|");

  it("is read only when asked, and a refusal neither blocks nor sends a decision", async () => {
    const host = stubDom(); const calls = net(200, body);
    mountInbox(host as any, cfg(), t).open(); await flush();
    const panel = host.children[0];
    expect(calls.filter(c => c.includes("/advice"))).toEqual([]);
    panel.button("Check before deciding").handlers.get("click")!(); await flush();
    expect(calls.filter(c => c.includes("/advice"))).toEqual(["GET /api/v1/approvals/a1/advice"]);
    expect(said(panel)).toContain("The server would refuse this call now: the agent's monthly limit");
    expect(calls.some(c => c.startsWith("POST"))).toBe(false);
    expect(panel.button("Approve").disabled).toBe(false);
    panel.button("Approve").handlers.get("click")!(); await flush();
    expect(calls.filter(c => c.startsWith("POST"))).toEqual(["POST /api/v1/approvals/a1/open", "POST /api/v1/approvals/a1/decide"]);
  });
  it.each([[409, { error: "x" }], [403, { error: "x" }], [200, { ...body, approvalId: "a2" }], [200, {}]])(
    "says there is none on %i and leaves the decision open", async (status, answer) => {
      const host = stubDom(); net(status, answer);
      mountInbox(host as any, cfg(), t).open(); await flush();
      const panel = host.children[0];
      panel.button("Check before deciding").handlers.get("click")!(); await flush();
      expect(said(panel)).toContain("No advice is available for this approval.");
      expect(panel.button("Check before deciding").disabled).toBe(false);
      expect(panel.button("Approve").disabled).toBe(false);
    });
  it("takes the question off the card when the server offers no advice for it, and leaves the decision open", async () => {
    vi.useFakeTimers();
    const host = stubDom(); net(404, { error: "x" });
    const inbox = mountInbox(host as any, cfg(), t); inbox.open(); await vi.advanceTimersByTimeAsync(0);
    const panel = host.children[0];
    const asks = () => panel.all().filter(e => e.textContent === "Check before deciding").length;
    panel.button("Check before deciding").handlers.get("click")!(); await vi.advanceTimersByTimeAsync(0);
    expect(said(panel)).toContain("No advice is available for this approval.");
    expect(asks()).toBe(0);
    expect(panel.button("Approve").disabled).toBe(false);
    await vi.advanceTimersByTimeAsync(30_000); // a poll draws the card again
    expect(asks()).toBe(0);
    inbox.open(); await vi.advanceTimersByTimeAsync(0);
    expect(asks()).toBe(1);
  });
  it("a failed decision also takes the readings off the screen, a running one included; a new one can be asked", async () => {
    const host = stubDom(); let release: (() => void) | undefined; let hold = false;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: any) => {
      if (url.includes("/advice")) { if (hold) await new Promise<void>(r => { release = r; }); return res(200, body); }
      if (url.includes("/runs")) return res(200, { runs: [], nextCursor: null });
      return init.method === "POST" ? res(500, { error: "x" }) : res(200, [A]);
    }));
    mountInbox(host as any, cfg(), t).open(); await flush();
    const panel = host.children[0];
    const ask = () => panel.button("Check before deciding").handlers.get("click")!();
    ask(); await flush();
    expect(said(panel)).toContain("The server would refuse");
    hold = true; ask(); await flush();
    panel.button("Reject").handlers.get("click")!(); await flush();
    release!(); await flush();
    expect(said(panel)).toContain(t("inbox.error"));
    expect(said(panel)).not.toContain("The server would refuse");
    hold = false; ask(); await flush();
    expect(said(panel)).toContain("The server would refuse");
  });
  it("carries the time of the reading, and no reading outlives a decision on another card", async () => {
    const host = stubDom(); const B = { ...A, id: "b1", description: "Other" }; let pending = [A, B];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: any) => {
      if (url.includes("/advice")) return res(200, body);
      if (url.includes("/runs")) return res(200, { runs: [], nextCursor: null });
      if (init.method === "POST") { pending = [A]; return res(200, {}); }
      return res(200, pending);
    }));
    mountInbox(host as any, cfg(), t).open(); await flush();
    const panel = host.children[0];
    panel.button("Check before deciding").handlers.get("click")!(); await flush();
    expect(said(panel)).toMatch(/\d{1,2}:\d{2}.* · The server would refuse/);
    panel.all().filter(e => e.tag === "button" && e.textContent === "Reject")[1].handlers.get("click")!(); await flush();
    expect(panel.button("Check before deciding")).toBeTruthy();
    expect(said(panel)).not.toContain("The server would refuse");
  });
  it("stays on the card over a poll, and goes when the card changes", async () => {
    vi.useFakeTimers();
    const host = stubDom(); let card: Record<string, unknown> = A;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.includes("/advice") ? res(200, body)
      : url.includes("/runs") ? res(200, { runs: [], nextCursor: null }) : res(200, [card])));
    mountInbox(host as any, cfg(), t).open(); await vi.advanceTimersByTimeAsync(0);
    const panel = host.children[0];
    panel.button("Check before deciding").handlers.get("click")!(); await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(said(panel)).toContain("monthly limit");
    card = { ...A, amountUsd: 2 };
    await vi.advanceTimersByTimeAsync(30_000);
    expect(said(panel)).not.toContain("monthly limit");
  });
});

describe("decider POST-stage fail-closed", () => {
  const A2 = { ...A };
  const mk = (post: (init: any) => Promise<any>) => vi.fn(async (_u: string, init: any) => init.method === "POST" ? post(init) : res(200, [A2]));
  it("network error -> not ok (offline)", async () => {
    const d = createDecider({ cfg: cfg(), fetchImpl: mk(async () => { throw new TypeError("x"); }), isOnline: () => true });
    expect(await d.decide(A2, "APPROVED")).toMatchObject({ ok: false, reason: "offline" });
  });
  it("5xx -> not ok (error), not settled", async () => {
    const d = createDecider({ cfg: cfg(), fetchImpl: mk(async () => res(503, { error: "down" })), isOnline: () => true });
    expect(await d.decide(A2, "APPROVED")).toMatchObject({ ok: false, reason: "error" });
    expect(d.isSettled("a1")).toBe(false);
  });
  it("unparseable 2xx body -> not ok (error)", async () => {
    const bad = { status: 200, ok: true, statusText: "200", headers: { get: () => null }, json: async () => { throw new SyntaxError("bad json"); } };
    const d = createDecider({ cfg: cfg(), fetchImpl: mk(async () => bad), isOnline: () => true });
    expect(await d.decide(A2, "APPROVED")).toMatchObject({ ok: false, reason: "error" });
  });
  it("hung request: timeout releases the id, nothing approved, retry possible", async () => {
    vi.useFakeTimers();
    const d = createDecider({ cfg: cfg(), fetchImpl: mk(() => new Promise(() => {})), isOnline: () => true, timeoutMs: 1000 });
    const p = d.decide(A2, "REJECTED");
    await vi.advanceTimersByTimeAsync(1300);
    expect(await p).toMatchObject({ ok: false, reason: "offline" });
    const again = d.decide(A2, "REJECTED"); // inflight cleared -> a new attempt is made
    await vi.advanceTimersByTimeAsync(1300);
    expect(await again).toMatchObject({ ok: false });
    expect(d.isSettled("a1")).toBe(false);
  });
  it("OTO-03: an outside control waits 40 seconds, every other decision 15", async () => {
    vi.useFakeTimers();
    const limit = vi.spyOn(AbortSignal, "timeout");
    const wait = async (a: typeof A2) => {
      const d = createDecider({ cfg: cfg(), fetchImpl: mk(() => new Promise(() => {})), isOnline: () => true });
      let done = false;
      void d.decide(a, "REJECTED").then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(39_000);
      const early = done;
      await vi.advanceTimersByTimeAsync(2_000);
      return [early, done, limit.mock.calls.at(-1)![0]];
    };
    expect(await wait(A2)).toEqual([true, true, 15_000]);
    expect(await wait({ ...A2, id: "x1", type: "EXTERNAL_CONTROL" })).toEqual([false, true, 40_000]);
    limit.mockRestore();
  });
});

describe("optional run cost observations", () => {
  const source = { model: "deepseek-chat", keySource: "byok-default", payer: "tenant" };
  const info = { version: "run-cost-source.v1", status: "observed", sources: [source] };

  async function rows(value: unknown, flag: string | null = "1") {
    const host = stubDom();
    vi.stubGlobal("localStorage", { getItem: (key: string) => key === "bv.flags.runCostSource" ? flag : null });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => res(200, url.includes("/runs")
      ? { runs: url.includes("bucket=done") ? [{ id: "job", costAttribution: value }, { id: "other" }] : [] }
      : [])));
    mountInbox(host as any, cfg(), t).open();
    await flush();
    return host.all().filter(el => el.tag === "small").map(el => [el.parent?.textContent, el.textContent]);
  }

  it("renders each recent observation on its own job without inferring missing facts", async () => {
    expect(await rows({ ...info, sources: [source,
      { model: "unknown", keySource: "byok-fallback", payer: "unknown" },
      { model: "gpt-4o", keySource: "unknown", payer: "unknown" },
    ] })).toEqual([
      ["job", "Recently observed · Model deepseek-chat · Key source Default BYOK · Payer responsibility Tenant"],
      ["job", "Recently observed · Model Unknown · Key source Fallback BYOK · Payer responsibility Unknown"],
      ["job", "Recently observed · Model gpt-4o · Key source Unknown · Payer responsibility Unknown"],
    ]);
  });

  it("names a turn paid with a member's own key", async () => {
    expect(await rows({ ...info, sources: [{ ...source, keySource: "member", payer: "member" }] })).toEqual([
      ["job", "Recently observed · Model deepseek-chat · Key source Member's own key · Payer responsibility Member"],
    ]);
  });

  it.each([{ keySource: "member" }, { payer: "member" }, { keySource: "member", payer: "unknown" }])(
    "hides a member turn that names another payer or key %#", async fields =>
      expect(await rows({ ...info, sources: [{ ...source, ...fields }] })).toEqual([]));

  it("defaults off", async () => expect(await rows(info, null)).toEqual([]));
  it.each([undefined, { ...info, version: "v2" }, { ...info, status: "unknown" },
    { ...info, sources: Array(17).fill(source) },
    ...[{ model: "sk-test-secret" }, { keySource: "unknown" }, { payer: "paid" },
      { token: "private" }, { keySource: "private" }].map(fields => ({ ...info, sources: [{ ...source, ...fields }] })),
  ])("hides absent or unsafe attribution %#", async value => expect(await rows(value)).toEqual([]));
});

const receipt = { id: "rc1", runId: "r1", outcome: "COMPLETED", resultStatus: "UNVERIFIED",
  contentHash: "a".repeat(64), createdAt: "2026-01-01T00:00:00Z", approvalIds: [], evidence: [] };
const missing = { status:"unavailable", source:null, value:null, reason:"no calls" };
const pack = { version:1, receipt, runId:"r1", packHash:"b".repeat(64), truncated:false,
  code:{ commits:missing, pullRequest:{...missing, reason:"yalnız dry-run: gerçek PR açılmadı"}, tests:missing, diff:missing, ci:missing } };
it("opens the matching server evidence and distinguishes unverified dry runs", async () => {
  const host = stubDom();
  vi.stubGlobal("fetch", async (url:string) => {
    if (url.endsWith("/runs/r1/receipt")) return res(200, receipt);
    if (url.endsWith("/runs/r1/evidence")) return res(200, pack);
    if (url.includes("bucket=done")) return res(200, {runs:[{id:"r1",state:"COMPLETED",resultStatus:"UNVERIFIED"}]});
    return res(200, []);
  });
  mountInbox(host as unknown as HTMLElement, cfg(), t).open();
  await flush();
  expect(host.all().some(e => e.textContent === "Unverified")).toBe(true);
  await host.button("Show server evidence").handlers.get("click")!();
  expect(host.all().some(e => e.textContent.includes("UNAVAILABLE · yalnız dry-run"))).toBe(true);
});
it("retains an in-flight evidence view across polling and drops it on a new attempt", async () => {
  vi.useFakeTimers();
  const host = stubDom();
  let attempt = 1;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  vi.stubGlobal("fetch", async (url:string) => {
    if (url.endsWith("/runs/r1")) { await pending; return res(200, { id: "r1" }); }
    if (url.endsWith("/runs/r1/receipt")) { await pending; return res(200, receipt); }
    if (url.endsWith("/runs/r1/evidence")) return res(200, pack);
    if (url.includes("bucket=done")) return res(200, {runs:[{id:"r1",state:"COMPLETED",resultStatus:"UNVERIFIED",startedAt:String(attempt)}]});
    return res(200, []);
  });
  mountInbox(host as unknown as HTMLElement, cfg(), t).open();
  await vi.advanceTimersByTimeAsync(29000);
  const spend = host.button(t("inbox.runSpend"));
  const read = spend.handlers.get("click")!();
  const click = host.button("Show server evidence").handlers.get("click")!();
  await vi.advanceTimersByTimeAsync(1500);
  release();
  await read;
  expect(host.button(t("inbox.runSpend"))).toBe(spend);
  expect(spend.parent!.children[1].textContent).toBe(t("receipt.failed"));
  await click;
  const visible = () => host.all().some(e => e.textContent.includes("yalnız dry-run"));
  expect(visible()).toBe(true);
  attempt++;
  await vi.advanceTimersByTimeAsync(30000);
  expect(visible()).toBe(false);
  expect(host.button(t("inbox.runSpend"))).not.toBe(spend);
});

it.each([true, false])("checks authorized run detail on demand (picker %s)", async picker => {
  const host = stubDom();
  const config = cfg();
  const models = [{ model: "m", microUsd: "17" }];
  const agent = { agentId: "a", calls: 1, microUsd: "17", models };
  const settled = { version: "job-agent-cost.v1", runId: "r", status: "matched",
    totalMicroUsd: "17", calls: 1, agents: [agent], models };
  const usage = { version: "run-receipts.v1", operation: "replace", runId: "r", session: null,
    status: "partial", pending: 1, cancelled: 0, revision: 3, settled };
  let receiptUsage: unknown;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.endsWith("/runs/r")) return res(200, { id: "r", costUsd: 44, receiptUsage });
    if (url.includes("/runs?")) return res(200, { runs: [{ id: "r" }] });
    return res(200, []);
  }));
  mountInbox(host as any, config, t, undefined, picker).open();
  await flush();
  const button = host.button(t("inbox.runSpend"));
  const read = async (data: unknown) => {
    receiptUsage = data;
    await button.handlers.get("click")!();
    return button.parent!.children[1].textContent;
  };
  for (const data of [usage, { ...usage, settled: { ...settled, tokens: null } }]) {
    expect(await read(data)).toBe("USD 0.000017\n• a  USD 0.000017\n    ↳ m  USD 0.000017");
  }
  for (const bad of [undefined, { ...usage, revision: 2, pending: 0 },
    { ...usage, settled: { ...settled, agents: [agent, agent] } }]) expect(await read(bad)).toBe(t("receipt.failed"));
  const pending = read(usage);
  config.token = "another";
  expect(await pending).toBe("");
});

it("appends coverage and match to the run receipt only with the RUN_RECEIPT_USAGE flag", async () => {
  const cov = { version: "run-receipt-coverage.v1", heldCalls: 1, pending: 0, unpricedCalls: 0, unpricedTokens: null,
    toolCharges: 0, outsideMicroUsd: "0", covered: true };
  const models = [{ model: "m", microUsd: "17" }];
  const agent = { agentId: "a", calls: 1, microUsd: "17", models };
  const settled = { version: "job-agent-cost.v1", runId: "r", status: "matched", totalMicroUsd: "17", calls: 1, agents: [agent], models };
  const receiptUsage = { version: "run-receipts.v1", operation: "replace", runId: "r", session: null, status: "partial",
    pending: 0, cancelled: 0, revision: 2, settled, coverage: cov, match: { version: "run-receipt-match.v1", status: "matched",
      settledMicroUsd: "17", runRecordedMicroUsd: "17", unassignedMicroUsd: "0", stepsOverRunMicroUsd: "0",
      agents: [{ agentId: "a", settledMicroUsd: "17", recordedMicroUsd: "17", outsideMicroUsd: "0", shortMicroUsd: "0", matched: true }] } };
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.endsWith("/runs/r")) return res(200, { id: "r", receiptUsage });
    if (url.includes("/runs?")) return res(200, { runs: [{ id: "r" }] });
    return res(200, []);
  }));
  const base = "USD 0.000017\n• a  USD 0.000017\n    ↳ m  USD 0.000017";
  for (const [flag, expected] of [[undefined, base], ["1", base + "\n" + t("receipt.coverage.covered") + "\n" + t("receipt.match.matched") + "\n• a · settled USD 0.000017 · recorded USD 0.000017"]] as const) {
    vi.stubGlobal("localStorage", { getItem: (k: string) => (k === "bv.flags.runReceiptUsage" ? flag ?? null : null) });
    const host = stubDom();
    mountInbox(host as any, cfg(), t, undefined, true).open();
    await flush();
    const button = host.button(t("inbox.runSpend"));
    await button.handlers.get("click")!();
    expect(button.parent!.children[1].textContent).toBe(expected);
  }
});

it("a paused run says what it waits for where its evidence is read", async () => {
  const host = stubDom();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.endsWith("/open")) return res(404, { error: "Not found" });
    if (url.endsWith("/runs/p1")) return res(200, { id: "p1", status: "PAUSED", waitingFor: { kind: "milestone", name: "Draft ready" } });
    if (url.includes("/runs/p1/")) return res(404, { error: "Not found" });
    if (url.includes("bucket=stuck")) return res(200, { runs: [{ id: "p1", status: "PAUSED" }], nextCursor: null });
    if (url.includes("/runs")) return res(200, { runs: [], nextCursor: null });
    return res(200, []);
  }));
  mountInbox(host as any, cfg(), t).open();
  await flush();
  const button = host.all().find(e => e.tag === "button" && e.textContent === t("inbox.evidence"))!;
  await button.handlers.get("click")!();
  await flush();
  expect(host.all().some(e => e.textContent.startsWith(t("inbox.waitsMilestone", { name: "" }).trim()) && e.textContent.includes("Draft ready"))).toBe(true);
});
