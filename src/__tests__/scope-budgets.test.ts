import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { invalidateSession } from "../client";
import { makeT } from "../i18n";
import { createScopeBudgets, scopeBudgetsEnabled, storedLimit, typedLimit } from "../scope-budgets";
import { mountScopeBudgets } from "../scope-budgets-view";

const cfg = () => ({ apiUrl: "https://braavolabs.com/api/v1", token: "tok", refreshToken: "r" }) as never;

/** A small stand-in for the platform routes, with the same compare-and-set. */
function server(o: { role?: string; cut?: boolean } = {}) {
  const log: { method: string; path: string; body: any }[] = [];
  const store: Record<string, unknown> = { p1: 10, p2: undefined, a1: "25.50", a2: null, a3: "2000000" };
  const gone = new Set<string>();
  const answer: { next?: { status: number; body: any } | "throw" } = {};
  const reply = (status: number, body: unknown, cut = false) => ({
    status, ok: status < 400, statusText: "", json: async () => body,
    headers: { get: (n: string) => (cut && n === "X-Result-Truncated" ? "true" : null) },
  });
  const readable = (v: unknown) => storedLimit(v, "agent");
  const fetchImpl = vi.fn(async (url: string, init: any): Promise<any> => {
    const u = new URL(url), path = u.pathname.replace("/api/v1", "") + u.search;
    const body = init.body ? JSON.parse(init.body) : undefined;
    log.push({ method: init.method, path, body });
    if (path === "/users/me") return reply(200, { role: o.role ?? "ADMIN" });
    if (path === "/companies") return reply(200, [{ id: "c1", name: "One" }]);
    if (path === "/pipelines?companyId=c1") return reply(200, ["p1", "p2"].map(id => ({ id, name: `Project ${id}`, config: { monthlyBudgetUsd: store[id] } })), o.cut);
    if (path === "/companies/c1/agents") return reply(200, ["a1", "a2", "a3"].filter(id => !gone.has(id)).map(id => ({ id, name: `Agent ${id}`, monthlyBudgetUsd: store[id] })));
    const m = path.match(/^\/(pipelines|agents)\/(\w+)\/budget$/);
    if (!m || init.method !== "PATCH") return reply(404, {});
    const forced = answer.next; answer.next = undefined;
    if (forced === "throw") throw new Error("offline");
    if (forced) return reply(forced.status, forced.body);
    const now = readable(store[m[2]]);
    if ("expectedMonthlyBudgetUsd" in body && body.expectedMonthlyBudgetUsd !== now) {
      return reply(409, { error: "x", code: "BUDGET_CHANGED", details: { monthlyBudgetUsd: now === "unreadable" ? null : now, limitReadable: now !== "unreadable" } });
    }
    store[m[2]] = m[1] === "agents" && body.monthlyBudgetUsd !== null ? String(body.monthlyBudgetUsd) : body.monthlyBudgetUsd;
    return reply(200, { success: true, monthlyBudgetUsd: body.monthlyBudgetUsd });
  });
  return { fetchImpl, log, store, answer, gone, patches: () => log.filter(l => l.method === "PATCH") };
}

class El {
  children: any[] = []; text = ""; value = ""; hidden = false; disabled = false; label = ""; type = "";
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

/** Past the short pause that follows "changed by someone else". */
const later = () => { const at = Date.now() + 2000; vi.spyOn(Date, "now").mockReturnValue(at); };
const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); await new Promise(r => setTimeout(r, 0)); };
async function view(s = server(), c = cfg(), current = () => true) {
  const v = mountScopeBudgets({ t: makeT("en"), cfg: c, current, fetchImpl: s.fetchImpl as never });
  const root = v.root as unknown as El;
  v.open(); await settle();
  const button = (label: string, nth = 0) => root.find("button").filter(b => b.text === label)[nth];
  return {
    ...s, v, root, button,
    pick: (key: string) => { const i = root.find("select")[1]; i.value = key; i.fire("change"); },
    type: (text: string) => { root.find("input")[0].value = text; },
    click: async (label: string, nth = 0) => { button(label, nth).fire("click"); await settle(); },
  };
}

it("ships OFF", () => {
  expect(scopeBudgetsEnabled()).toBe(false);
  vi.stubEnv("VITE_BRAAVO_AJS03_BUDGETS", "1");
  expect(scopeBudgetsEnabled()).toBe(true);
});

it("reads stored limits without guessing", () => {
  expect([null, undefined, 0, 12.5, 1.1, 1_000_000].map(v => storedLimit(v, "project"))).toEqual([null, null, 0, 12.5, 1.1, 1_000_000]);
  expect(["0", "12.5", "12.50"].map(v => storedLimit(v, "agent"))).toEqual([0, 12.5, 12.5]);
  for (const bad of [-1, NaN, 1_000_001, 0.001, 1.234, true, {}, "12"]) expect(storedLimit(bad, "project")).toBe("unreadable");
  for (const bad of ["", "x", "-1", "1e3", "1000000.01"]) expect(storedLimit(bad, "agent")).toBe("unreadable");
});

it("an empty field is neither zero nor no limit", () => {
  expect(["", "  "].map(typedLimit)).toEqual(["empty", "empty"]);
  expect(["0", "25", "25,5", "$25.50"].map(typedLimit)).toEqual([0, 25, 25.5, 25.5]);
  expect(["-1", "1.234", "1,000", "1e3", "1000001", "$", "abc"].map(typedLimit)).toEqual(Array(7).fill("invalid"));
});

it("sends the limit that was seen, and leaves out one that cannot be compared", async () => {
  const s = server();
  const api = createScopeBudgets({ cfg: cfg(), fetchImpl: s.fetchImpl as never });
  expect(await api.save({ kind: "project", id: "p1" }, 20, 10)).toEqual({ kind: "saved", limit: 20 });
  expect(await api.save({ kind: "agent", id: "a2" }, 0, null)).toEqual({ kind: "saved", limit: 0 });
  expect(await api.save({ kind: "agent", id: "a3" }, 5, "unreadable")).toEqual({ kind: "saved", limit: 5 });
  expect(s.patches().map(p => [p.path, p.body])).toEqual([
    ["/pipelines/p1/budget", { monthlyBudgetUsd: 20, expectedMonthlyBudgetUsd: 10 }],
    ["/agents/a2/budget", { monthlyBudgetUsd: 0, expectedMonthlyBudgetUsd: null }],
    ["/agents/a3/budget", { monthlyBudgetUsd: 5 }],
  ]);
});

it("tells the answers of the server apart", async () => {
  const s = server();
  const api = createScopeBudgets({ cfg: cfg(), fetchImpl: s.fetchImpl as never });
  const ask = (status: number, body: any = {}) => { s.answer.next = { status, body }; return api.save({ kind: "agent", id: "a1" }, 1, 25.5); };
  expect(await api.save({ kind: "agent", id: "a1" }, 1, 3)).toEqual({ kind: "changed", limit: 25.5 });
  expect(await api.save({ kind: "agent", id: "a3" }, 1, 3)).toEqual({ kind: "changed", limit: "unreadable" });
  expect(await ask(409, { error: "retry" })).toEqual({ kind: "busy" });
  expect(await ask(409, { code: "BUDGET_CHANGED" })).toEqual({ kind: "unknown" });
  expect(await ask(403)).toEqual({ kind: "forbidden" });
  expect(await ask(404)).toEqual({ kind: "missing" });
  expect(await ask(400)).toEqual({ kind: "invalid" });
  expect(await ask(500)).toEqual({ kind: "unknown" });
  expect(await ask(200, { success: true, monthlyBudgetUsd: 2 })).toEqual({ kind: "unknown" });
});

it.each(["MEMBER", "VIEWER", ""])("shows nothing and lists nothing for role %j", async role => {
  const x = await view(server({ role }));
  expect(x.root.hidden).toBe(true);
  expect(x.root.children).toHaveLength(0);
  expect(x.log.map(l => l.path)).toEqual(["/users/me"]);
});

it("asks nothing before the page opens and forgets everything when it closes", async () => {
  const s = server();
  const v = mountScopeBudgets({ t: makeT("en"), cfg: cfg(), current: () => true, fetchImpl: s.fetchImpl as never });
  await settle();
  expect(s.log).toHaveLength(0);
  v.open(); v.open(); await settle();
  expect(s.log.filter(l => l.path === "/users/me")).toHaveLength(1);
  expect(v.root.hidden).toBe(false);
  v.close();
  expect(v.root.hidden).toBe(true);
  expect((v.root as unknown as El).children).toHaveLength(0);
});

it("an empty field sends nothing; zero is sent as zero", async () => {
  const x = await view();
  expect(x.root.textContent).toContain("Current limit: $10.00 per month");
  await x.click("Save");
  expect(x.root.textContent).toContain("Enter an amount.");
  expect(x.patches()).toHaveLength(0);
  x.type("0"); await x.click("Save");
  expect(x.patches().map(p => p.body)).toEqual([{ monthlyBudgetUsd: 0, expectedMonthlyBudgetUsd: 10 }]);
  expect(x.root.textContent).toContain("Limit 0: paid calls are off");
});

it("another administrator's change is shown and only a second click overwrites it", async () => {
  const x = await view();
  x.store.p1 = 7;
  x.type("50"); await x.click("Save");
  expect(x.store.p1).toBe(7);
  expect(x.root.textContent).toContain("Current limit: $7.00 per month");
  expect(x.root.textContent).toContain("changed by someone else");
  expect(x.root.find("input")[0].value).toBe("50");
  // A click or Enter that was already on its way does nothing.
  await x.click("Save");
  x.root.find("input")[0].fire("keydown", { key: "Enter", preventDefault() {} }); await settle();
  expect(x.store.p1).toBe(7);
  expect(x.patches()).toHaveLength(1);
  later(); await x.click("Save");
  expect(x.store.p1).toBe(50);
  expect(x.patches()[1].body.expectedMonthlyBudgetUsd).toBe(7);
});

it("removing a limit needs a second, separate click", async () => {
  const x = await view();
  x.pick("agent:a1");
  await x.click("Remove limit");
  expect(x.patches()).toHaveLength(0);
  expect(x.root.textContent).toContain("Remove the monthly limit of the agent Agent a1?");
  await x.click("Remove limit", 1);
  expect(x.patches().map(p => p.body)).toEqual([{ monthlyBudgetUsd: null, expectedMonthlyBudgetUsd: 25.5 }]);
  expect(x.root.textContent).toContain("No monthly limit");
  expect(x.button("Remove limit").disabled).toBe(true);
});

it("choosing another item drops the typed amount and the open question", async () => {
  const x = await view();
  x.type("50"); await x.click("Remove limit");
  x.pick("agent:a1");
  expect(x.root.find("input")[0].value).toBe("");
  expect(x.root.textContent).not.toContain("Remove the monthly limit of");
});

it("repairs an unreadable limit, but not one somebody repaired meanwhile", async () => {
  const x = await view();
  x.pick("agent:a3");
  expect(x.root.textContent).toContain("cannot be read");
  x.store.a3 = "9";
  x.type("5"); await x.click("Save");
  expect(x.patches()).toHaveLength(0);
  expect(x.root.textContent).toContain("Current limit: $9.00 per month");
  await x.click("Save");
  expect(x.patches()).toHaveLength(0);
  later(); await x.click("Save");
  expect(x.patches().map(p => p.body)).toEqual([{ monthlyBudgetUsd: 5, expectedMonthlyBudgetUsd: 9 }]);
});

it("a lost answer is not reported as saved, and the repeat cannot overwrite blindly", async () => {
  const x = await view();
  x.type("50"); x.answer.next = "throw"; await x.click("Save");
  expect(x.root.textContent).toContain("No clear answer");
  expect(x.root.textContent).not.toContain("Saved.");
  await x.click("Save");
  expect(x.patches()[1].body.expectedMonthlyBudgetUsd).toBe(10);
});

it("one write at a time, and a new session drops the late answer", async () => {
  const c = cfg();
  const x = await view(server(), c);
  x.type("50");
  x.button("Save").fire("click"); x.button("Save").fire("click");
  expect(x.patches()).toHaveLength(1);
  invalidateSession(c);
  await settle();
  expect(x.patches()).toHaveLength(1);
  expect(x.root.textContent).not.toContain("Saved.");
});

it("an amount typed for an item that is gone is not kept for the item selected instead", async () => {
  const x = await view();
  x.pick("agent:a3"); x.gone.add("a3");
  x.type("500"); await x.click("Save");
  expect(x.root.textContent).toContain("was not found");
  expect(x.root.find("select")[1].value).toBe("project:p1");
  expect(x.root.find("input")[0].value).toBe("");
  await x.click("Save");
  expect(x.patches()).toHaveLength(0);
});

it("closing (also by Stop everything) between the re-read and the write sends nothing, and the page opens again", async () => {
  const x = await view();
  x.pick("agent:a3"); x.type("5");
  x.button("Save").fire("click");
  x.v.close();
  await settle();
  expect(x.patches()).toHaveLength(0);
  expect(x.root.children).toHaveLength(0);
  x.v.open(); await settle();
  expect(x.root.hidden).toBe(false);
  expect(x.button("Save").disabled).toBe(false);
});

it("a held Enter or Space does not press a button again; Tab still moves on", async () => {
  const x = await view(), stopped = vi.fn();
  x.button("Save").fire("keydown", { key: "Enter", repeat: false, preventDefault: stopped });
  expect(stopped).not.toHaveBeenCalled();
  x.button("Save").fire("keydown", { key: "Tab", repeat: true, preventDefault: stopped });
  expect(stopped).not.toHaveBeenCalled();
  for (const key of ["Enter", " "]) x.button("Save").fire("keydown", { key, repeat: true, preventDefault: stopped });
  expect(stopped).toHaveBeenCalledTimes(2);
});

it("sends nothing while the workspace is stopping", async () => {
  let ok = true;
  const x = await view(server(), cfg(), () => ok);
  ok = false;
  x.type("5"); await x.click("Save");
  expect(x.patches()).toHaveLength(0);
});

it("repeating a save whose answer was lost says saved, not changed by someone else", async () => {
  const x = await view();
  x.type("50"); x.answer.next = "throw"; await x.click("Save");
  x.store.p1 = 50; // it had arrived
  await x.click("Save");
  expect(x.root.textContent).toContain("Saved.");
  expect(x.root.textContent).not.toContain("someone else");
});

it("a failed load leaves nothing to save on, and loading again works", async () => {
  const s = server(); let down = true;
  const f = s.fetchImpl.getMockImplementation()!;
  s.fetchImpl.mockImplementation(async (url, init) => { if (down && url.includes("/pipelines?")) throw new Error("offline"); return f(url, init); });
  const x = await view(s);
  expect(x.root.textContent).toContain("No clear answer");
  expect(x.button("Save").disabled).toBe(true);
  down = false; await x.click("Load again");
  expect(x.root.textContent).toContain("Current limit: $10.00");
});

it("when the companies cannot be read at first, loading again reads them", async () => {
  const s = server(); let down = true;
  const f = s.fetchImpl.getMockImplementation()!;
  s.fetchImpl.mockImplementation(async (url, init) => { if (down && url.endsWith("/companies")) throw new Error("offline"); return f(url, init); });
  const x = await view(s);
  expect(x.root.textContent).toContain("No clear answer");
  expect(x.button("Load again").disabled).toBe(false);
  await x.click("Load again"); // still down
  expect(x.root.textContent).toContain("No clear answer");
  down = false; await x.click("Load again");
  expect(x.root.find("select")[0].find("option").map(o => o.text)).toEqual(["One"]);
  expect(x.root.textContent).toContain("Current limit: $10.00");
  await x.click("Load again"); // from here on only the lists
  expect(x.log.filter(l => l.path === "/companies")).toHaveLength(1);
});

it("another company shows its own items, and a typed amount does not move there", async () => {
  const s = server(), f = s.fetchImpl.getMockImplementation()!;
  const answer = (body: unknown) => ({ status: 200, ok: true, statusText: "", json: async () => body, headers: { get: () => null } });
  s.fetchImpl.mockImplementation(async (url, init) =>
    url.endsWith("/companies") ? answer([{ id: "c1", name: "One" }, { id: "c2", name: "Two" }])
      : url.endsWith("/pipelines?companyId=c2") ? answer([{ id: "p9", name: "Other", config: { monthlyBudgetUsd: 3 } }])
        : url.endsWith("/companies/c2/agents") ? answer([]) : f(url, init));
  const x = await view(s), company = x.root.find("select")[0];
  x.type("50");
  company.value = "c2"; company.fire("change"); await settle();
  expect(x.root.find("select")[1].find("option").map(o => o.text)).toEqual(["Project: Other"]);
  expect(x.root.textContent).toContain("Current limit: $3.00 per month");
  expect(x.root.find("input")[0].value).toBe("");
});

it("Enter in the field saves once; a held Enter and one that ends a composition do not", async () => {
  const x = await view(), prevented = vi.fn();
  const press = async (e: object) => { x.root.find("input")[0].fire("keydown", { key: "Enter", preventDefault: prevented, ...e }); await settle(); };
  x.type("50");
  await press({ repeat: true }); await press({ isComposing: true }); await press({ key: "5" });
  expect(x.patches()).toHaveLength(0);
  await press({});
  expect(x.patches().map(p => [p.path, p.body])).toEqual([["/pipelines/p1/budget", { monthlyBudgetUsd: 50, expectedMonthlyBudgetUsd: 10 }]]);
  expect(prevented).toHaveBeenCalledOnce();
});

it("a project and an agent with the same name can be told apart, also in the question before removing", async () => {
  const s = server(), f = s.fetchImpl.getMockImplementation()!;
  s.fetchImpl.mockImplementation(async (url, init) => {
    const r = await f(url, init);
    return /\/pipelines\?|\/agents$/.test(url) ? { ...r, json: async () => (await r.json()).map((o: object) => ({ ...o, name: "Site" })) } : r;
  });
  const x = await view(s);
  expect([...new Set(x.root.find("option").map(o => o.text))]).toEqual(["One", "Project: Site", "Agent: Site"]);
  await x.click("Remove limit");
  expect(x.root.textContent).toContain("Remove the monthly limit of the project Site?");
  x.pick("agent:a1"); await x.click("Remove limit");
  expect(x.root.textContent).toContain("Remove the monthly limit of the agent Site?");
});

it("is open only while the Approvals page of the settings is shown (actual ui.ts code)", () => {
  const ui = readFileSync(new URL("../ui.ts", import.meta.url), "utf8");
  const at = ui.indexOf("const syncUpdateAnnouncements = () => {");
  const js = ts.transpileModule(ui.slice(at, ui.indexOf("const showPage =", at)), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const scopeBudgets = { open: vi.fn(), close: vi.fn() };
  const ctx: Record<string, unknown> = { scopeBudgets, hooks: { abort() {} }, settingsOpen: true, currentPage: "approvals",
    teamRoom: undefined, profiles: undefined, library: undefined, service: undefined, update: undefined, usageReports: undefined, callerGrants: undefined, scopeStop: undefined, localAccess: undefined };
  const sync = runInNewContext(js + ";syncUpdateAnnouncements", ctx) as () => void;
  sync();
  expect([scopeBudgets.open.mock.calls.length, scopeBudgets.close.mock.calls.length]).toEqual([1, 0]);
  ctx.currentPage = "about"; sync();
  expect([scopeBudgets.open.mock.calls.length, scopeBudgets.close.mock.calls.length]).toEqual([1, 1]);
  Object.assign(ctx, { currentPage: "approvals", settingsOpen: false }); sync();
  expect([scopeBudgets.open.mock.calls.length, scopeBudgets.close.mock.calls.length]).toEqual([1, 2]);
});

it("keeps the keyboard focus through a save and moves it to the remove question", async () => {
  const x = await view();
  const at = () => (document as any).activeElement as El;
  x.button("Save").focus(); x.type("50"); await x.click("Save");
  expect(at()).toBe(x.button("Save"));
  await x.click("Remove limit");
  expect(at()).toBe(x.button("Cancel"));
  x.button("Remove limit", 1).focus(); await x.click("Remove limit", 1);
  expect(at()).toBe(x.root.find("input")[0]);
});

it("Stop everything reaches the block, and it is mounted only behind the flag", () => {
  const ui = readFileSync(new URL("../ui.ts", import.meta.url), "utf8");
  // What Stop does with it is run for real in kill-everything-daemon.test.ts.
  expect(ui).toMatch(/for \(const abort of \[[^\]]*\bactiveBudgetAbort\b[^\]]*\]\)/);
  expect(ui).toContain("const scopeBudgets = cfg.token && scopeBudgetsEnabled()");
  expect(ui).toContain("activeBudgetAbort = scopeBudgets?.close;");
});

it("says when the list is cut", async () => {
  expect((await view(server({ cut: true }))).root.textContent).toContain("only the newest 100");
  expect((await view()).root.textContent).not.toContain("only the newest 100");
  // The native proxy drops the header: a full page is enough.
  const s = server(), f = s.fetchImpl.getMockImplementation()!;
  s.fetchImpl.mockImplementation(async (url, init) => {
    const r = await f(url, init);
    return url.includes("/pipelines?") ? { ...r, json: async () => Array.from({ length: 100 }, (_, i) => ({ id: "p" + i, name: "P" + i, config: null })) } : r;
  });
  const x = await view(s);
  expect(x.root.textContent).toContain("only the newest 100 projects");
  expect(x.root.textContent).not.toContain("100 companies");
});

it.each([["the header", 1, true], ["a full page without the header", 100, false]] as const)("says when the companies are cut: %s", async (_how, n, header) => {
  const s = server(), f = s.fetchImpl.getMockImplementation()!;
  s.fetchImpl.mockImplementation(async (url, init) => url.endsWith("/companies")
    ? { status: 200, ok: true, statusText: "", json: async () => Array.from({ length: n }, (_, i) => ({ id: "c" + (i + 1), name: "C" + i })),
      headers: { get: (k: string) => (header && k === "X-Result-Truncated" ? "true" : null) } }
    : f(url, init));
  const x = await view(s);
  expect(x.root.textContent).toContain("only the newest 100 companies");
  await x.click("Load again"); // the notice belongs to the company list and stays
  expect(x.root.textContent).toContain("only the newest 100 companies");
  expect(x.root.textContent).not.toContain("100 projects");
});
