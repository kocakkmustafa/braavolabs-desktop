import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { invalidateSession } from "../client";
import { makeT } from "../i18n";
import { createScopeStop, readLatches, scopeStopEnabled } from "../scope-stop";
import { mountScopeStop } from "../scope-stop-view";

const cfg = () => ({ apiUrl: "https://braavolabs.com/api/v1", token: "tok", refreshToken: "r" }) as never;
const T0 = "2026-12-23T08:00:00.000Z";

/** A small stand-in for the platform: one latch per scope, release clears it. */
function server() {
  const log: { method: string; path: string; body: any }[] = [];
  const latches: any[] = [];
  const answer: { list?: { status: number; body: any } | "throw"; change?: { status: number; body: any } | "throw"; lists?: number; hold?: Promise<void> } = {};
  const reply = (status: number, body: unknown) => ({ status, ok: status < 400, statusText: "", json: async () => body, headers: { get: () => null } });
  const names: Record<string, string> = { c1: "Acme", a1: "Ada" };
  const fetchImpl = vi.fn(async (url: string, init: any): Promise<any> => {
    const path = new URL(url).pathname.replace("/api/v1", "");
    const body = init.body ? JSON.parse(init.body) : undefined;
    log.push({ method: init.method, path, body });
    if (path === "/companies" || path.endsWith("/agents")) {
      if (answer.lists) return reply(answer.lists, { error: "down" });
      return reply(200, path === "/companies" ? [{ id: "c1", name: "Acme" }, { id: "c2", name: "" }] : path === "/companies/c1/agents" ? [{ id: "a1", name: "Ada" }] : []);
    }
    if (init.method === "GET") {
      if (answer.list === "throw") throw new Error("offline");
      return answer.list ? reply(answer.list.status, answer.list.body) : reply(200, { latches: [...latches] });
    }
    await answer.hold;
    if (answer.change === "throw") throw new Error("offline");
    if (answer.change) return reply(answer.change.status, answer.change.body);
    const targetId = body.id ?? "t1";
    if (path.endsWith("/release")) {
      const gone = latches.filter(l => l.targetId === targetId);
      for (const l of gone) latches.splice(latches.indexOf(l), 1);
      return reply(200, { success: true, scope: body.scope, released: gone.map(l => l.id) });
    }
    latches.push({ id: `l${log.length}`, scope: body.scope, targetId, targetName: names[targetId] ?? null, reason: body.reason ?? null, engagedBy: "u1", engagedByName: "Kim", engagedAt: T0 });
    return reply(200, { success: true, scope: body.scope, latchId: "l", stopped: ["r1", "r2"], ended: [], failed: [] });
  });
  return { fetchImpl, log, latches, answer, posts: () => log.filter(l => l.method === "POST") };
}

class El {
  children: any[] = []; text = ""; value = ""; hidden = false; disabled = false; type = ""; placeholder = ""; maxLength = 0;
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
  /** Only what is on screen. */
  find(tag: string): El[] { return this.hidden ? [] : this.children.flatMap(c => c.hidden ? [] : [...(c.tag === tag ? [c] : []), ...c.find(tag)]); }
}

beforeEach(() => vi.stubGlobal("document", { createElement: (t: string) => new El(t) }));
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); await new Promise(r => setTimeout(r, 0)); };
async function view(s = server(), c = cfg(), current = () => true) {
  const v = mountScopeStop({ t: makeT("en"), cfg: c, current, fetchImpl: s.fetchImpl as never });
  const root = v.root as unknown as El;
  v.open(); await settle();
  const button = (label: string, nth = 0) => root.find("button").filter(b => b.text === label)[nth];
  return {
    ...s, v, root, button,
    pick: async (value: string, nth = 0) => { const sel = root.find("select")[nth]; sel.value = value; sel.fire("change"); await settle(); },
    click: async (label: string, nth = 0) => { button(label, nth).fire("click"); await settle(); },
  };
}

it("is OFF in the shipped build and mounted only behind the flag", () => {
  expect(scopeStopEnabled()).toBe(false);
  vi.stubEnv("VITE_BRAAVO_ONY05_SCOPE_STOP", "1");
  expect(scopeStopEnabled()).toBe(true);
  const ui = readFileSync(new URL("../ui.ts", import.meta.url), "utf8");
  expect(ui).toContain("const scopeStop = cfg.token && scopeStopEnabled()");
  expect(ui).toContain("...(scopeStop ? [scopeStop.root] : [])");
  expect(ui).toContain('if (settingsOpen && currentPage === "approvals") scopeStop?.open(); else scopeStop?.close();');
});

it("a reason typed before the session ended elsewhere waits for the next stop question, and is read back", async () => {
  const v = mountScopeStop({ t: makeT("en"), cfg: cfg(), reason: "too many calls", current: () => true, fetchImpl: server().fetchImpl as never });
  const root = v.root as unknown as El;
  const press = async (label: string) => { root.find("button").find(b => b.text === label)!.fire("click"); await settle(); };
  expect(v.typed()).toBe("too many calls");
  v.open(); await settle(); v.close(); v.open(); await settle();
  expect(v.typed()).toBe("too many calls");
  await press("Stop");
  const reason = root.find("input").find(i => i.attrs["aria-label"].startsWith("Reason"))!;
  expect(reason.value).toBe("too many calls");
  reason.value = "changed"; expect(v.typed()).toBe("changed");
  await press("Cancel");
  expect(v.typed()).toBe("");
  expect((await view()).v.typed()).toBe("");
});

it("shows nothing while the server answers 404, also when it is switched off later", async () => {
  const s = server(); s.answer.list = { status: 404, body: { error: "Not found" } };
  const off = await view(s);
  expect(off.root.hidden).toBe(true);
  expect(s.log).toHaveLength(1);
  const x = await view();
  x.answer.list = { status: 404, body: {} };
  await x.click("Load again");
  expect(x.root.hidden).toBe(true);
});

it("shows what is stopped, by whom and since when", async () => {
  const s = server();
  s.latches.push({ id: "l1", scope: "company", targetId: "c1", targetName: "Acme", reason: "budget", engagedBy: "u1", engagedByName: "Kim", engagedAt: T0 },
    { id: "l2", scope: "tenant", targetId: "t1", targetName: null, reason: null, engagedBy: "u9", engagedByName: null, engagedAt: T0 });
  const x = await view(s);
  expect(x.root.textContent).toMatch(/Stopped: company Acme by Kim, since Dec 23, 2026.* Reason: \u2068budget\u2069/);
  expect(x.root.textContent).toMatch(/Stopped: the whole team by u9, since/);
  expect((await view()).root.textContent).toContain("No stop is on for your team");
});

it.each([["throw" as const], [{ status: 500, body: {} }], [{ status: 200, body: {} }], [{ status: 200, body: { latches: [{ id: "l1", scope: "galaxy" }] } }]])(
  "an unreadable list %j is unknown, and the stop stays usable", async (list) => {
    const s = server(); s.answer.list = list;
    const x = await view(s);
    expect(x.root.textContent).toContain("What is stopped is unknown");
    expect(x.root.textContent).not.toContain("No stop is on");
    await x.click("Stop"); await x.click("Stop", 1);
    expect(s.posts()).toEqual([{ method: "POST", path: "/governance/scope-stop", body: { scope: "tenant" } }]);
    expect(x.root.textContent).toContain("The stop is on. Runs cancelled: 2.");
    expect(x.root.textContent).toContain("What is stopped is unknown");
  });

it("asks first: names the scope in words and says when running work ends; Cancel sends nothing", async () => {
  const x = await view();
  await x.click("Stop");
  expect(x.root.textContent).toContain("Stop all work of the whole team, in every company?");
  expect(x.root.textContent).toContain("Running work ends at its next check.");
  expect((document as any).activeElement.text).toBe("Cancel");
  await x.click("Cancel");
  expect(x.root.textContent).not.toContain("in every company?");
  await x.pick("c1"); await x.click("Stop");
  expect(x.root.textContent).toContain("Stop all work of the company Acme?");
  await x.pick("a1", 1);
  expect(x.root.textContent).not.toContain("the company Acme?"); // another choice takes the question back
  await x.click("Stop");
  expect(x.root.textContent).toContain("Lock the agent Ada and stop every run that can use it?");
  expect(x.posts()).toEqual([]);
});

it("stops an agent with a reason, shows it and releases it again", async () => {
  const x = await view();
  await x.pick("c1"); await x.pick("a1", 1); await x.click("Stop");
  x.root.find("input")[0].value = "  wrong tool ";
  await x.click("Stop", 1);
  expect(x.posts()[0]).toEqual({ method: "POST", path: "/governance/scope-stop", body: { scope: "agent", id: "a1", reason: "wrong tool" } });
  expect(x.root.textContent).toContain("Locked: agent Ada");
  await x.click("Release");
  expect(x.root.textContent).toContain("Release the lock of the agent Ada?");
  expect(x.root.find("input")).toEqual([]);
  await x.click("Release", 1);
  expect(x.posts()[1]).toEqual({ method: "POST", path: "/governance/scope-stop/release", body: { scope: "agent", id: "a1" } });
  expect(x.root.textContent).toContain("Released.");
  expect(x.root.textContent).toContain("No stop is on");
});

it("shows a refusal in the server's words and an unclear answer as unclear", async () => {
  const s = server();
  s.latches.push({ id: "l1", scope: "tenant", targetId: "t1", targetName: null, reason: null, engagedBy: "u1", engagedByName: "Kim", engagedAt: T0 });
  const x = await view(s);
  s.answer.change = { status: 403, body: { error: "Insufficient permissions" } };
  await x.click("Release"); await x.click("Release", 1);
  expect(x.root.textContent).toContain("The server refused: \u2068Insufficient permissions\u2069");
  expect(x.root.textContent).toContain("Stopped: the whole team");
  s.answer.change = { status: 409, body: { error: "raw", code: "SCOPE_STOPPED", errorReason: { code: "STOPPED_BY_SUPPORT", params: {} } } };
  await x.click("Release"); await x.click("Release", 1);
  expect(x.root.textContent).toContain("The server refused: \u2068This work was stopped by support. Contact support to go on.\u2069");
  expect(x.root.textContent).not.toContain("raw");
  s.answer.change = { status: 422, body: { error: "raw", errorReason: { code: "ACTION_NOT_RUN", params: {} } } };
  await x.click("Release"); await x.click("Release", 1);
  expect(x.root.textContent).toContain("The server refused: \u2068This action was not run.\u2069raw");
  for (const change of ["throw" as const, { status: 502, body: {} }, { status: 200, body: { success: true, scope: "company", released: [] } }, { status: 200, body: {} }]) {
    s.answer.change = change;
    await x.click("Release"); await x.click("Release", 1);
    expect(x.root.textContent).toContain("may or may not have happened");
  }
  s.answer.change = { status: 200, body: { success: true, scope: "tenant", released: [] } };
  await x.click("Release"); await x.click("Release", 1);
  expect(x.root.textContent).toContain("Nothing was stopped here");
  s.answer.change = { status: 200, body: { success: false, scope: "tenant", latchId: "l", stopped: [], ended: [], failed: ["r1"] } };
  await x.click("Stop"); await x.click("Stop", 1);
  expect(x.root.textContent).toContain("Runs that could not be cancelled: 1.");
});

it("without the lists the whole team can still be stopped, and it says so", async () => {
  const s = server(); s.answer.lists = 500;
  const x = await view(s);
  expect(x.root.textContent).toContain("could not be listed");
  expect(x.root.find("option").map(o => o.text)).toEqual(["The whole team"]);
  await x.click("Stop"); await x.click("Stop", 1);
  expect(x.posts()[0].body).toEqual({ scope: "tenant" });
});

it("a server that hangs: after eight seconds the state is unknown and the team can be stopped; the late answer then counts", async () => {
  for (const [end, seen] of [[{ status: 404, body: {} }, ""], [{ status: 200, body: { latches: [] } }, "No stop is on"]] as const) {
    vi.useFakeTimers();
    try {
      const s = server(); let answer!: (v: unknown) => void;
      const slow = vi.fn((url: string, init: any): any => init.method === "GET" && url.endsWith("/scope-stop") && !answer ? new Promise(r => { answer = r; }) : s.fetchImpl(url, init));
      const v = mountScopeStop({ t: makeT("en"), cfg: cfg(), current: () => true, fetchImpl: slow as never });
      const root = v.root as unknown as El;
      v.open(); await vi.advanceTimersByTimeAsync(7_000);
      expect(root.hidden).toBe(true);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(root.textContent).toContain("What is stopped is unknown");
      expect(root.find("button").find(b => b.text === "Stop")!.disabled).toBe(false);
      answer({ status: end.status, ok: end.status < 400, statusText: "", json: async () => end.body, headers: { get: () => null } });
      await vi.advanceTimersByTimeAsync(0);
      expect(root.hidden).toBe(end.status === 404);
      expect(root.textContent).toContain(seen);
      v.close();
    } finally { vi.useRealTimers(); }
  }
});
it("Cancel gives the focus back to the button that asked", async () => {
  const s = server(); s.latches.push({ id: "l1", scope: "company", targetId: "c1", targetName: "Acme", reason: null, engagedBy: "u1", engagedByName: "Kim", engagedAt: T0 });
  const { root } = await view(s);
  for (const label of ["Release", "Stop"]) {
    const from = root.find("button").find(b => b.text === label)!;
    from.fire("click"); // no focus first: a mouse click does not give a button the focus in WebKit
    root.find("button").find(b => b.text === "Cancel")!.fire("click");
    expect((document as any).activeElement).toBe(from);
  }
});
it("a double click sends one stop; closing the page does not cut it, and its late answer draws nothing", async () => {
  const s = server(); let go!: () => void;
  s.answer.hold = new Promise(r => { go = r; });
  const x = await view(s);
  await x.click("Stop");
  const yes = x.button("Stop", 1);
  yes.fire("click"); yes.disabled = false; yes.fire("click"); await settle();
  expect(s.posts()).toHaveLength(1);
  expect(s.fetchImpl.mock.calls.at(-1)![1].signal?.aborted ?? false).toBe(false);
  x.v.close();
  expect(s.fetchImpl.mock.calls.at(-1)![1].signal?.aborted ?? false).toBe(false);
  go(); await settle();
  expect(x.root.hidden).toBe(true);
  expect(x.root.children).toEqual([]);
  expect(s.latches).toHaveLength(1);
  x.v.open(); await settle();
  expect(x.root.textContent).toContain("Stopped: the whole team");
});

it("after sign-out nothing is sent any more", async () => {
  const c = cfg(); const s = server(); let on = true;
  const x = await view(s, c, () => on);
  await x.click("Stop");
  on = false; invalidateSession(c);
  const before = s.log.length;
  await x.click("Stop", 1); await x.click("Load again");
  expect(s.log).toHaveLength(before);
});

it("reads only complete entries", () => {
  const good = { id: "l", scope: "tenant", targetId: "t", engagedBy: "u", engagedAt: T0 };
  expect(readLatches({ latches: [good] })).toEqual([{ ...good, targetName: null, reason: null, engagedByName: null }]);
  for (const bad of [null, [], {}, { latches: [good, null] }, { latches: [{ ...good, engagedAt: "soon" }] }, { latches: [{ ...good, targetId: 4 }] }]) {
    expect(() => readLatches(bad)).toThrow();
  }
});

it("a target id never leaves its place in the path", async () => {
  const s = server();
  await createScopeStop({ cfg: cfg(), fetchImpl: s.fetchImpl as never }).agents("../x?y");
  expect(s.fetchImpl.mock.calls[0][0]).toBe("https://braavolabs.com/api/v1/companies/..%2Fx%3Fy/agents");
});
