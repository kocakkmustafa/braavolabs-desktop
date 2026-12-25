// EK2-03: the inbox as a person uses it, with the flag on. The bodies are the ones the platform route answers
// (packages/api/src/__tests__/db/ek2-03-whole-path.db.test.ts).
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../config";
import { makeT } from "../i18n";
import { createDecider } from "../inbox";
import { disposeActiveInbox, mountInbox } from "../inbox-ui";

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

const t = makeT("en");
const toolName = "mcp_demo-tool_read";
const A = { id: "ap1", runId: "r1", type: "SPEND", status: "PENDING", description: "Read data", amountUsd: null, metadata: { toolName } };
const current = {
  version: "ordered-card.v1", approvalId: A.id, toolName, state: "current", effect: "require-approval",
  baseline: "require-approval", restriction: "require-approval", authorizationRevision: "a".repeat(64), policyRevision: "12",
};
const changed = { version: "ordered-card.v1", approvalId: A.id, toolName, state: "changed", effect: "deny" };
const cfg = (): Config => ({ apiUrl: "https://braavolabs.com/api/v1", token: randomUUID(), refreshToken: randomUUID() });
const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, no-store" },
});

let flag: string | null;
beforeEach(() => {
  flag = "1";
  vi.stubGlobal("localStorage", { getItem: (key: string) => key === "bv.flags.orderedRules" ? flag : null });
});
afterEach(() => { disposeActiveInbox(); vi.unstubAllGlobals(); });

/** The platform: the pending list, the reading of the rules, and the decisions it was sent. */
function platform(rules: () => Response, o: { card?: object; decide?: () => Response } = {}) {
  const sent: string[] = [];
  let reads = 0;
  const fetchImpl = vi.fn(async (url: string, init: { method: string; body?: string }) => {
    if (url.endsWith("/open")) return answer({ error: "Not found" }, 404); // an older platform
    if (init.method === "POST") { sent.push(JSON.parse(init.body!).decision); return o.decide?.() ?? answer({}); }
    if (url.endsWith("/ordered")) { reads++; expect(url).toBe("https://braavolabs.com/api/v1/approvals/ap1/ordered"); return rules(); }
    if (url.includes("/runs")) return answer({ runs: [], nextCursor: null });
    return answer([o.card ?? A]);
  });
  return { fetchImpl, sent, reads: () => reads };
}
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise(r => setTimeout(r, 0)); };
async function open(p: ReturnType<typeof platform>) {
  vi.stubGlobal("fetch", p.fetchImpl);
  vi.stubGlobal("document", { createElement: (tag: string) => new El(tag) });
  const host = new El("div");
  mountInbox(host as never, cfg(), t).open();
  await settle();
  const panel = host.children[0];
  return {
    click: async (label: string) => { panel.button(label).handlers.get("click")!(); await settle(); },
    disabled: (label: string) => panel.button(label).disabled,
    says: () => panel.all().find(e => e.attrs.role === "status")!.textContent,
  };
}

describe("EK2-03 the inbox under ordered rules", () => {
  it("sends the approval when the rules still let the card ask", async () => {
    const p = platform(() => answer(current));
    const ui = await open(p);
    await ui.click("Approve");
    expect(p.reads()).toBe(2);
    expect(p.sent).toEqual(["APPROVED"]);
  });

  it.each([
    ["forbidden", { ...current, effect: "deny" }],
    ["forbidden by the floor", { ...current, effect: "deny", baseline: "deny", restriction: "deny" }],
    ["changed", changed],
  ])("%s: says so, sends no approval, and the card can still be rejected", async (_name, body) => {
    const p = platform(() => answer(body));
    const ui = await open(p);
    await ui.click("Approve");
    expect(p.sent).toEqual([]);
    expect(ui.says()).toBe(t("inbox.rules"));
    await ui.click("Reject");
    expect(p.sent).toEqual(["REJECTED"]);
  });

  it.each([
    ["the platform's switch is off", () => answer({ error: "Approval rules unavailable" }, 404)],
    ["the reading was overtaken", () => answer({ error: "Refresh approval rules" }, 409)],
    ["the verdict is weaker than the restriction", () => answer({ ...current, restriction: "deny" })],
    ["another card", () => answer({ ...current, approvalId: "ap2" })],
    ["another tool", () => answer({ ...current, toolName: "mcp_demo-tool_write" })],
    ["not readable", () => new Response("<html>", { headers: { "Content-Type": "text/html" } })],
  ])("%s: no approval, and the person can try again", async (_name, rules) => {
    let body = rules;
    const p = platform(() => body());
    const ui = await open(p);
    await ui.click("Approve");
    expect(p.sent).toEqual([]);
    expect(ui.says()).toBe(t("inbox.rulesUnread"));
    body = () => answer(current);
    await ui.click("Approve");
    expect(p.sent).toEqual(["APPROVED"]);
  });

  it("keeps the button when neither the rules nor the list can be read", async () => {
    let down = false;
    const p = platform(() => { down = true; return answer({ error: "x" }, 409); });
    const usual = p.fetchImpl.getMockImplementation()!;
    p.fetchImpl.mockImplementation(async (url, init) => {
      if (down && !url.endsWith("/ordered")) throw new TypeError("fetch failed");
      return usual(url, init);
    });
    const ui = await open(p);
    await ui.click("Approve");
    expect(ui.says()).toBe(t("inbox.rulesUnread"));
    expect(ui.disabled("Approve")).toBe(false);
  });

  it("a rejection given while the rules are read wins: the approval is never sent", async () => {
    const p = platform(() => answer(current));
    const usual = p.fetchImpl.getMockImplementation()!;
    let reached = () => {}, go = () => {};
    const reading = new Promise<void>(r => { reached = r; });
    const gate = new Promise<void>(r => { go = r; });
    p.fetchImpl.mockImplementation(async (url, init) => {
      if (url.endsWith("/ordered")) { reached(); await gate; }
      return usual(url, init);
    });
    const d = createDecider({ cfg: cfg(), fetchImpl: p.fetchImpl, isOnline: () => true });
    const yes = d.decide(A, "APPROVED");
    await reading;
    const no = d.decide(A, "REJECTED");
    const again = d.decide(A, "REJECTED");
    go();
    expect(await yes).toMatchObject({ ok: false, reason: "withdrawn" });
    expect((await Promise.all([no, again])).some(o => o.ok && o.decision === "REJECTED")).toBe(true);
    expect(p.sent).toEqual(["REJECTED"]);
  });

  it.each([[200, "", current], [500, t("inbox.error"), current], [200, "", changed], [500, t("inbox.error"), changed]])("in the panel, Reject during the check: only the rejection speaks %#", async (status, says, body) => {
    let go = () => {};
    const gate = new Promise<void>(r => { go = r; });
    const p = platform(() => answer(body), { decide: () => answer({}, status) });
    const usual = p.fetchImpl.getMockImplementation()!;
    p.fetchImpl.mockImplementation(async (url, init) => {
      if (url.endsWith("/ordered")) await gate;
      return usual(url, init);
    });
    const ui = await open(p);
    await ui.click("Approve");
    await ui.click("Reject");
    expect(p.sent).toEqual([]);
    go();
    await settle();
    expect(p.sent).toEqual(["REJECTED"]);
    expect(ui.says()).toBe(says);
    expect(ui.disabled("Approve")).toBe(false);
  });

  it("a waiting rejection is not sent under another sign-in", async () => {
    const config = cfg();
    let go = () => {};
    const gate = new Promise<void>(r => { go = r; });
    const p = platform(() => answer(current));
    const usual = p.fetchImpl.getMockImplementation()!;
    p.fetchImpl.mockImplementation(async (url, init) => { await gate; return usual(url, init); });
    const d = createDecider({ cfg: config, fetchImpl: p.fetchImpl, isOnline: () => true });
    const both = [d.decide(A, "APPROVED"), d.decide(A, "REJECTED")];
    config.token = randomUUID();
    go();
    for (const o of await Promise.all(both)) expect(o.ok).toBe(false);
    expect(p.sent).toEqual([]);
  });

  it("a rejection after the approval went out cannot take it back", async () => {
    let go = () => {};
    const gate = new Promise<void>(r => { go = r; });
    const p = platform(() => answer(current));
    const usual = p.fetchImpl.getMockImplementation()!;
    p.fetchImpl.mockImplementation(async (url, init) => {
      const out = await usual(url, init);
      if (url.endsWith("/decide")) await gate;
      return out;
    });
    const d = createDecider({ cfg: cfg(), fetchImpl: p.fetchImpl, isOnline: () => true });
    const yes = d.decide(A, "APPROVED");
    await vi.waitFor(() => expect(p.sent).toEqual(["APPROVED"]));
    const no = d.decide(A, "REJECTED");
    go();
    expect(await yes).toEqual({ ok: true, decision: "APPROVED" });
    expect(await no).toMatchObject({ ok: false, reason: "already" });
    expect(p.sent).toEqual(["APPROVED"]);
  });

  it("inside the app, over the host transport: only its headers, no Response object", async () => {
    const asked: string[] = [];
    vi.stubGlobal("__TAURI__", { core: { invoke: vi.fn(async (_cmd: string, args: { req: { method: string; path: string } }) => {
      const { method, path } = args.req;
      asked.push(`${method} ${path}`);
      const body = path.endsWith("/ordered") ? current : path.startsWith("/approvals?") ? [A] : {};
      return { status: path.endsWith("/open") ? 404 : 200, statusText: "OK", body: JSON.stringify(body),
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "private, no-store" } };
    }) } });
    const d = createDecider({ cfg: cfg(), isOnline: () => true });
    expect(await d.decide(A, "APPROVED")).toEqual({ ok: true, decision: "APPROVED" });
    expect(asked).toEqual(["GET /approvals?limit=100", "GET /approvals/ap1/ordered", "GET /approvals/ap1/ordered", "POST /approvals/ap1/open", "POST /approvals/ap1/decide"]);
  });

  it("a lost connection while the rules are read is offline, not a refusal", async () => {
    const p = platform(() => { throw new TypeError("fetch failed"); });
    const ui = await open(p);
    await ui.click("Approve");
    expect(p.sent).toEqual([]);
    expect(ui.says()).toBe(t("inbox.offline"));
  });

  it("an account switch while the rules are read sends nothing", async () => {
    const config = cfg();
    const p = platform(() => { config.token = randomUUID(); return answer(current); });
    const d = createDecider({ cfg: config, fetchImpl: p.fetchImpl, isOnline: () => true });
    expect(await d.decide(A, "APPROVED")).toMatchObject({ ok: false });
    expect(p.sent).toEqual([]);
  });

  it("asks nothing for a rejection, for another kind of card, or with the flag off", async () => {
    const decide = async (card: typeof A | (Omit<typeof A, "metadata"> & { metadata: null }), decision: "APPROVED" | "REJECTED") => {
      const p = platform(() => answer(changed), { card });
      const d = createDecider({ cfg: cfg(), fetchImpl: p.fetchImpl, isOnline: () => true });
      expect(await d.decide(card, decision)).toEqual({ ok: true, decision });
      expect(p.reads()).toBe(0);
      expect(p.sent).toEqual([decision]);
    };
    await decide(A, "REJECTED");
    await decide({ ...A, metadata: { toolName: "publish_post" } }, "APPROVED");
    await decide({ ...A, metadata: null }, "APPROVED");
    for (const off of [null, "", "0", "true"]) { flag = off; await decide(A, "APPROVED"); }
  });

  it("shows the platform's own refusal in words, with or without the flag", async () => {
    for (const on of ["1", null]) {
      flag = on;
      for (const [status, code, reason] of [[403, "ORDERED_RULES_REFUSED", "rules"], [503, "ORDERED_RULES_BUSY", "rulesUnread"], [403, "constructor", "error"]] as const) {
        const p = platform(() => answer(current), { decide: () => answer({ error: "x", code }, status) });
        const d = createDecider({ cfg: cfg(), fetchImpl: p.fetchImpl, isOnline: () => true });
        expect(await d.decide(A, "APPROVED")).toMatchObject({ ok: false, reason });
        expect(d.isSettled(A.id)).toBe(false);
      }
    }
  });
});
