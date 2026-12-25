import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeT } from "../i18n";
import { createUsageReports, typedMicros, usageReportsEnabled, usdOf } from "../usage-reports";
import { mountUsageReports } from "../usage-reports-view";

const cfg = () => ({ apiUrl: "https://braavolabs.com/api/v1", token: "tok", refreshToken: "r" }) as never;
const base = (callId: string, over: object = {}) => ({ callId, provider: "OPENAI", model: "new-model", inputTokens: "1200", outputTokens: "30",
  receivedAt: "2026-12-22T10:00:00.000Z", refusedAt: "2026-12-22T10:00:00.000Z", reportedBy: "user-7", costMicros: null, settledCostMicros: null, correctedCostMicros: null, ...over });

/** A small stand-in for the platform routes, with the same rules: settled once, corrections compare and set. */
function server(o: { role?: string; waiting?: number } = {}) {
  const log: { method: string; path: string; body: any }[] = [];
  const waiting: any[] = Array.from({ length: o.waiting ?? 3 }, (_, i) => base(`w${i}`, i === 1 ? { outputTokens: null } : {}));
  const known: any[] = [base("k0", { costMicros: "2500000" }), base("k1", { costMicros: "10", correctedCostMicros: "7" })];
  const refused = [base("r0", { reason: "open-unknown", storedSince: false }), base("r0", { reason: "token-cap", storedSince: true }), base("r1", { reason: "brand-new", storedSince: false })];
  const answer: { next?: { status: number; body: any } | "throw" } = {};
  const reply = (status: number, body: unknown) => ({ status, ok: status < 400, statusText: "", json: async () => body, headers: { get: () => null } });
  const fetchImpl = vi.fn(async (url: string, init: any): Promise<any> => {
    const u = new URL(url), path = u.pathname.replace("/api/v1", ""), after = u.searchParams.get("after");
    const body = init.body ? JSON.parse(init.body) : undefined;
    log.push({ method: init.method, path: path + u.search, body });
    if (path === "/users/me") return reply(200, { role: o.role ?? "ADMIN" });
    const forced = answer.next; answer.next = undefined;
    if (forced === "throw") throw new Error("offline");
    if (forced) return reply(forced.status, forced.body);
    if (path === "/spend/usage-reports/unknown-cost") {
      const from = after ? waiting.findIndex(r => r.callId === after) + 1 : 0, page = waiting.slice(from, from + 100);
      return reply(200, { reports: page, next: waiting.length > from + 100 ? page.at(-1)!.callId : null });
    }
    if (path === "/spend/usage-reports/known-cost") return reply(200, { reports: known, next: null });
    if (path === "/spend/usage-reports/refused") return reply(200, { reports: refused, next: null });
    if (path === "/spend/usage-reports/settlements") {
      const results = body.settlements.map((s: any) => {
        const r = waiting.find(w => w.callId === s.callId);
        if (!r) return { callId: s.callId, status: "unknown-report" };
        if (r.settledCostMicros !== null) return { callId: s.callId, status: r.settledCostMicros === s.costMicros ? "duplicate" : "conflict" };
        r.settledCostMicros = s.costMicros;
        return { callId: s.callId, status: "settled", costMicros: s.costMicros };
      });
      return reply(200, { version: "usage-report-settlement-results.v1", results, remaining: waiting.filter(w => w.settledCostMicros === null).length });
    }
    const m = path.match(/^\/spend\/usage-reports\/(\w+)\/correction$/);
    const r = [...known, ...waiting].find(k => k.callId === m?.[1]);
    if (r && (r.settledCostMicros ?? r.costMicros) === null) return reply(409, { status: "cost-unknown" });
    if (!r) return reply(404, { status: "unknown-report" });
    const now = r.correctedCostMicros ?? r.settledCostMicros ?? r.costMicros;
    if (now !== body.expectedCostMicros) return reply(409, { status: "conflict", costMicros: now });
    r.correctedCostMicros = body.costMicros;
    return reply(201, { status: "corrected", costMicros: body.costMicros });
  });
  return { fetchImpl, log, waiting, known, answer, posts: () => log.filter(l => l.method === "POST") };
}

class El {
  children: any[] = []; text = ""; value = ""; hidden = false; disabled = false; type = "";
  listeners: Record<string, ((e: any) => void)[]> = {}; attrs: Record<string, string> = {}; className = "";
  constructor(public tag: string) {}
  set textContent(v: string) { this.text = v; }
  get textContent(): string { return this.hidden ? "" : this.text + this.children.map(c => c.textContent).join(" "); }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  focus() { if (!this.disabled) (document as any).activeElement = this; }
  contains(n: any): boolean { return n === this || this.children.some(c => c.contains(n)); }
  append(...n: any[]) { this.children.push(...n); }
  replaceChildren(...n: any[]) { this.children = n; }
  addEventListener(k: string, f: (e: any) => void) { (this.listeners[k] ??= []).push(f); }
  fire(k: string, e: any = {}) { if (this.disabled) return; for (const f of this.listeners[k] ?? []) f(e); }
  find(tag: string): El[] { return this.children.flatMap(c => [...(c.tag === tag ? [c] : []), ...c.find(tag)]); }
}
beforeEach(() => vi.stubGlobal("document", { createElement: (t: string) => new El(t) }));
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
const settle = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); await new Promise(r => setTimeout(r, 0)); };

async function view(s = server(), current = () => true) {
  const v = mountUsageReports({ t: makeT("en"), cfg: cfg(), current, fetchImpl: s.fetchImpl as never });
  const root = v.root as unknown as El;
  v.open(); await settle();
  const buttons = (label: string) => root.find("button").filter(b => b.text === label);
  const amount = (call: string) => root.find("input").find(i => i.attrs["aria-label"]?.includes(` ${call} `))!;
  return { ...s, v, root, amount,
    list: async (name: string) => { const w = root.find("select")[0]; w.value = name; w.fire("change"); await settle(); },
    type: (call: string, value: string) => { const i = amount(call); i.value = value; i.fire("input"); },
    reason: (value: string) => { const i = root.find("input").find(x => x.attrs["aria-label"].startsWith("Reason"))!; i.value = value; i.fire("input"); },
    save: () => buttons("Save costs")[0].fire("click"),
    confirm: async () => { buttons("Save costs")[1].fire("click"); await settle(); },
    click: async (label: string) => { buttons(label)[0].fire("click"); await settle(); },
  };
}

it("a reason typed before the session ended elsewhere stands there again, and is read back", async () => {
  const v = mountUsageReports({ t: makeT("en"), cfg: cfg(), reason: "read from the bill", current: () => true, fetchImpl: server().fetchImpl as never });
  expect(v.typed()).toBe("read from the bill");
  v.open(); await settle();
  const reason = (v.root as unknown as El).find("input").find(i => i.attrs["aria-label"].startsWith("Reason"))!;
  expect(reason.value).toBe("read from the bill");
  reason.value = "changed"; expect(v.typed()).toBe("changed");
  v.close(); expect(v.typed()).toBe("");
});

it("ships OFF", () => {
  expect(usageReportsEnabled()).toBe(false);
  vi.stubEnv("VITE_BRAAVO_MAL01_REPORTS", "1");
  expect(usageReportsEnabled()).toBe(true);
});

it("reads amounts exactly; an empty field is not a zero", () => {
  expect(["", "  "].map(v => typedMicros(v))).toEqual(["empty", "empty"]);
  expect(["0", "0.01", "0,000001", "$1.5", "1000000", "12,34"].map(v => typedMicros(v))).toEqual(["0", "10000", "1", "1500000", "1000000000000", "12340000"].map(micros => ({ micros })));
  for (const bad of ["-1", "1e3", "1,234", "1,234.5", "0.0000001", "1000000.01", "abc", "$", "."]) expect(typedMicros(bad), bad).toBe("invalid");
  expect(["0", "1", "10000", "1500000", "1234567"].map(v => usdOf(v))).toEqual(["0.00", "0.000001", "0.01", "1.50", "1.234567"]);
});

it("uses the reader's notation, and refuses the form that could mean a thousand there", () => {
  expect(["1234567", "1234500000"].map(v => usdOf(v, "tr"))).toEqual(["1,234567", "1.234,50"]);
  expect(usdOf("1234500000", "en")).toBe("1,234.50");
  expect(usdOf("1500000", "ar")).toMatch(/^1[.,]50$/);
  for (const locale of ["tr", "de"]) {
    expect(typedMicros("1.234", locale)).toBe("invalid");
    expect(typedMicros("1,234", locale)).toEqual({ micros: "1234000" });
    expect(typedMicros("0.50", locale)).toEqual({ micros: "500000" });
  }
});

it("finds an old call that still waits behind pages of settled ones, and moves on to the new rows", async () => {
  const srv = server({ waiting: 303 });
  srv.waiting.forEach((r, i) => { if (i !== 250 && i !== 302) r.settledCostMicros = "5"; });
  const s = await view(srv);
  expect(s.root.textContent.match(/Cost unknown/g)).toHaveLength(1);
  expect(s.log.filter(l => l.method === "GET" && l.path.includes("unknown-cost"))).toHaveLength(3);
  const more = s.root.find("button").find(b => b.text === "Show more")!;
  more.focus(); await s.click("Show more");
  expect(more.hidden).toBe(true);
  expect((document as any).activeElement).toBe(s.amount("w300"));
});

it("closes when the account changes: a late answer writes nothing", async () => {
  let signedIn = true;
  const s = await view(server(), () => signedIn);
  s.reason("bill"); s.type("w0", "1"); s.save();
  const pending = s.confirm(); signedIn = false; await pending;
  expect(s.root.textContent).not.toContain("Saved");
  s.save(); await s.confirm();
  expect(s.posts()).toHaveLength(1);
});

it("a double click on the question sends once", async () => {
  const s = await view();
  s.reason("bill"); s.type("w0", "1"); s.save();
  await Promise.all([s.confirm(), s.confirm()]);
  expect(s.posts()).toHaveLength(1);
});

it("shows nothing to a member and asks nothing further", async () => {
  const s = await view(server({ role: "MEMBER" }));
  expect(s.root.hidden).toBe(true);
  expect(s.log.map(l => l.path)).toEqual(["/users/me"]);
});

it("shows an unknown cost as unknown, never as zero", async () => {
  const s = await view();
  const text = s.root.textContent;
  expect(text.match(/Cost unknown/g)).toHaveLength(3);
  expect(text).toContain("1,200 tokens in, 30 tokens out");
  expect(text).toContain("Token counts not reported");
  expect(text).toContain("Reported by user-7");
  expect(text).not.toMatch(/\$0/);
});

it("saves many costs in one request, only after the question, and says what is left", async () => {
  const s = await view();
  s.save(); expect(s.root.textContent).toContain("Enter the cost of at least one call.");
  s.type("w0", "0.25"); s.type("w2", "0"); s.save();
  expect(s.root.textContent).toContain("Enter a reason of at least three characters.");
  s.reason("provider bill"); s.save();
  expect(s.root.textContent).toContain("Save the cost of these calls: 2? Total $0.25.");
  expect(s.posts()).toEqual([]);
  await s.confirm();
  expect(s.posts().map(p => [p.path, p.body])).toEqual([["/spend/usage-reports/settlements", { version: "usage-report-settlements.v1", settlements: [
    { callId: "w0", costMicros: "250000", reason: "provider bill" }, { callId: "w2", costMicros: "0", reason: "provider bill" }] }]]);
  expect(s.root.textContent).toContain("Saved: 2 of 2. Still waiting: 1.");
  // A cost typed wrongly can be corrected on the same row, together with a new one.
  s.type("w0", "0.5");
  s.type("w1", "1"); s.save();
  expect(s.root.textContent).toContain("Save the cost of these calls: 1? Total $1.00. A saved cost counts against the budgets. Correct the cost of these calls: 1? New total $0.50.");
  await s.confirm();
  expect(s.root.textContent).toContain("Saved: 2 of 2. No call is waiting any more.");
  expect(s.posts().slice(1).map(p => p.path)).toEqual(["/spend/usage-reports/settlements", "/spend/usage-reports/w0/correction"]);
  expect(s.posts()[2].body).toMatchObject({ expectedCostMicros: "250000", costMicros: "500000" });
  expect(s.root.textContent).toContain("Cost: $0.50");
});

it("sends nothing when one amount is wrong, and a change after the question takes the question back", async () => {
  const s = await view();
  s.reason("bill"); s.type("w0", "1"); s.type("w1", "1,234"); s.save();
  expect(s.root.textContent).toContain("Enter an amount from 0 to 1000000 USD");
  s.type("w1", ""); s.save();
  expect(s.root.textContent).toContain("Total $1.00");
  s.type("w0", "100");
  expect(s.root.textContent).not.toContain("Total $1.00");
  await s.confirm();
  expect(s.posts()).toEqual([]);
});

it("names each entry's own answer; no clear answer is never 'saved'", async () => {
  const s = await view();
  s.waiting[0].settledCostMicros = "5"; s.waiting.splice(2, 1);
  s.reason("bill"); for (const c of ["w0", "w1", "w2"]) s.type(c, "1");
  s.save(); await s.confirm();
  const text = s.root.textContent;
  expect(text).toContain("Already saved with another cost.");
  expect(text).toContain("This call was not found.");
  expect(text).toContain("Saved: 1 of 3.");
  const t = await view();
  t.reason("bill"); t.type("w0", "1"); t.save();
  t.answer.next = { status: 500, body: {} }; await t.confirm();
  expect(t.root.textContent).toContain("Saved: 0 of 1.");
  expect(t.root.textContent).toContain("No clear answer.");
  t.save(); t.answer.next = "throw"; await t.confirm();
  expect(t.root.textContent).toContain("No clear answer from the server.");
  t.save(); t.answer.next = { status: 403, body: {} }; await t.confirm();
  expect(t.root.textContent).toContain("Only an administrator can save costs.");
});

it("corrects a known cost against the amount that was shown", async () => {
  const s = await view();
  await s.list("known");
  expect(s.root.textContent).toContain("Cost: $2.50");
  expect(s.root.textContent).toContain("Cost: $0.000007");
  s.reason("wrong count"); s.type("k0", "0.5"); s.save();
  expect(s.root.textContent).toContain("Correct the cost of these calls: 1? New total $0.50.");
  s.known[0].correctedCostMicros = "9000000"; // another administrator, meanwhile
  await s.confirm();
  expect(s.root.textContent).toContain("Cost: $9.00");
  expect(s.root.textContent).toContain("Someone else changed this cost");
  s.save(); await s.confirm();
  expect(s.posts().map(p => p.body)).toEqual([
    { version: "usage-report-correction.v1", expectedCostMicros: "2500000", costMicros: "500000", reason: "wrong count" },
    { version: "usage-report-correction.v1", expectedCostMicros: "9000000", costMicros: "500000", reason: "wrong count" }]);
  expect(s.root.textContent).toContain("Cost: $0.50");
});

it("lists what a cap turned away, read only, and also a reason it does not know", async () => {
  const s = await view();
  await s.list("refused");
  const text = s.root.textContent;
  expect(text).toContain("Not counted: too many calls of this person were waiting for a cost.");
  expect(text).toContain("Sent again later and counted.");
  expect(text).toMatch(/r1 Not counted\. /);
  expect(s.root.find("input").filter(i => i.attrs["aria-label"].startsWith("Real cost"))).toEqual([]);
  expect(text).not.toContain("Save costs");
});

it("reads the next page, keeps typed amounts, and saves at most a hundred at once", async () => {
  const s = await view(server({ waiting: 103 }));
  s.type("w0", "1");
  await s.click("Show more");
  expect(s.log.at(-1)!.path).toBe("/spend/usage-reports/unknown-cost?after=w99");
  expect(s.amount("w0").value).toBe("1");
  for (let i = 0; i < 103; i++) s.type(`w${i}`, "1");
  s.reason("bill"); s.save();
  expect(s.root.textContent).toContain("At most 100 calls can be saved at once.");
  expect(s.posts()).toEqual([]);
});

it("drops everything on close and ignores late answers", async () => {
  const s = await view();
  s.reason("bill"); s.type("w0", "1"); s.save();
  const pending = s.confirm(); s.v.close(); await pending;
  expect(s.root.hidden).toBe(true);
  expect(s.root.children).toEqual([]);
});

it("does not guess when a list is not what it should be", async () => {
  for (const reports of [undefined, [{}], [base("x y")], [base("ok", { costMicros: "-1" })]]) {
    const s = server(); s.answer.next = { status: 200, body: { reports, next: null } };
    await expect(createUsageReports({ cfg: cfg(), fetchImpl: s.fetchImpl as never }).load("waiting")).rejects.toThrow("Unexpected list");
  }
});
