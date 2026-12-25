// EK1-06: the list of tools that may use models of this computer. A stand-in for the daemon; no Tauri, no network.
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DaemonReply } from "../daemon-client";
import { makeT } from "../i18n";
import { createLocalAccess, endAccessOnSignOut, payOwedEnd, unseen } from "../local-access";
import { mountLocalAccess } from "../local-access-view";

const t = makeT("en"); const ADDRESS = "http://127.0.0.1:47318";
class El {
  children: any[] = []; text = ""; value = ""; hidden = false; disabled = false; checked = false; type = ""; placeholder = ""; dir = "";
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
  fire(k: string) { if (this.disabled) return; for (const f of this.listeners[k] ?? []) f({}); }
  find(tag: string): El[] { return this.hidden ? [] : this.children.flatMap(c => c.hidden ? [] : [...(c.tag === tag ? [c] : []), ...c.find(tag)]); }
}

function daemon() {
  const access: any[] = []; const log: Array<{ method: string; path: string; body: any }> = []; const token = randomUUID();
  const answer: { next?: DaemonReply | "down"; hold?: Promise<void>; off?: boolean; list?: DaemonReply } = {};
  const request = vi.fn(async (method: string, path: string, body?: any): Promise<DaemonReply> => {
    log.push({ method, path, body });
    if (path === "/v1/companies") return { status: 200, body: { companies: [{ id: "co_1", name: "Acme" }] } };
    if (answer.off) return { status: 404, body: { error: "not found" } };
    if (method === "GET") return answer.list ?? { status: 200, body: { address: ADDRESS, access: [...access] } };
    await answer.hold;
    if (answer.next === "down") throw "daemon-not-running";
    if (answer.next) return answer.next;
    if (method === "POST") {
      const made = { id: `la_${access.length + 1}`, name: body.name, companyName: "Acme", models: body.models, limitUsd: body.limitUsd, spentUsd: 0, calls: 0, expiresAt: "2027-01-20T00:00:00.000Z", state: "live", endedWhy: null };
      access.push(made); return { status: 201, body: { access: made, token, address: ADDRESS } };
    }
    const hit = access.filter(a => a.state === "live" && (!path.includes("local-access/") || path.endsWith(`/${a.id}`)));
    for (const a of hit) { a.state = "ended"; a.endedWhy = path.includes("why=signed-out") ? "signed-out" : "taken-back"; }
    return { status: 200, body: { ended: hit.length } };
  });
  return { transport: { request } as never, access, log, token, answer, changes: () => log.filter(l => l.method !== "GET") };
}
const settle = async () => { for (let i = 0; i < 25; i++) await Promise.resolve(); };
let current: boolean; let copied: string[];
function mount(d: ReturnType<typeof daemon>) {
  const view = mountLocalAccess({ t, api: createLocalAccess(d.transport), current: () => current, copy: async v => { copied.push(v); },
    models: async () => ({ providers: [], local: { OLLAMA: ["llama3"] }, suggestions: { mid: { status: "ok", provider: "ANTHROPIC", model: "claude-sonnet-5-5" } } }) });
  const root = view.root as unknown as El;
  const press = (label: string) => { const b = root.find("button").filter(x => x.text === label).at(-1); if (!b) throw new Error(`no button ${label}`); b.fire("click"); };
  const field = (label: string) => root.find("input").find(x => x.attrs["aria-label"] === label)!;
  const fill = () => { field(t("localAccess.name")).value = "My editor"; root.find("input").filter(x => x.type === "checkbox")[0].checked = true; };
  return { ...view, el: root, press, field, fill };
}
beforeEach(() => { current = true; copied = []; vi.stubGlobal("document", { createElement: (tag: string) => new El(tag) }); });
afterEach(() => vi.unstubAllGlobals());

it("stays hidden while the switch of the daemon is off, and when no daemon runs", async () => {
  const d = daemon(); d.answer.off = true; const v = mount(d); v.open(); await settle(); expect(v.el.hidden).toBe(true);
  const down = mount({ ...d, transport: { request: async () => { throw "daemon-not-running"; } } as never }); down.open(); await settle(); expect(down.el.hidden).toBe(true);
});

it("gives access and shows the token once, until it is hidden or the page is left", async () => {
  const d = daemon(); const v = mount(d); v.open(); await settle();
  expect(v.el.textContent).toContain(t("localAccess.none")); expect(v.el.textContent).toContain(t("localAccess.cannot"));
  v.fill(); v.press(t("localAccess.give")); await settle();
  expect(d.changes()).toEqual([{ method: "POST", path: "/v1/local-access", body: { name: "My editor", models: ["ANTHROPIC/claude-sonnet-5-5"], limitUsd: 5, days: 30 } }]);
  expect(v.el.textContent).toContain(d.token); expect(v.el.textContent).toContain("My editor"); expect(v.el.textContent).toContain(`${ADDRESS}/v1`);
  v.press(t("localAccess.copy")); await settle(); expect(copied).toEqual([d.token]);
  v.press(t("localAccess.hide")); expect(v.el.textContent).not.toContain(d.token);
  v.field(t("localAccess.otherModel")).value = "groq/llama-3"; v.field(t("localAccess.name")).value = "B"; v.press(t("localAccess.give")); await settle();
  expect(d.changes()[1].body.models).toEqual(["GROQ/llama-3"]); expect(v.el.textContent).toContain(d.token);
  v.close(); expect(v.el.children).toEqual([]);
});

it("sends nothing without a name, a model or a sound limit", async () => {
  const d = daemon(); const v = mount(d); v.open(); await settle(); const give = () => v.press(t("localAccess.give"));
  give(); expect(v.el.textContent).toContain(t("localAccess.needName"));
  v.field(t("localAccess.name")).value = "x"; give(); v.field(t("localAccess.otherModel")).value = "no provider"; give();
  v.fill(); v.field(t("localAccess.otherModel")).value = "";
  for (const bad of ["", "0", "-1", "x"]) { v.field(t("localAccess.limit")).value = bad; give(); }
  v.field(t("localAccess.limit")).value = "5"; for (const bad of ["0", "91", "1.5"]) { v.field(t("localAccess.days")).value = bad; give(); }
  await settle(); expect(d.changes()).toEqual([]);
});

it("an access whose token nobody saw does not stay", async () => {
  const d = daemon(); let go!: () => void; d.answer.hold = new Promise(r => { go = r; });
  const v = mount(d); v.open(); await settle(); v.fill(); v.press(t("localAccess.give")); await settle();
  expect(v.el.textContent).toContain(t("localAccess.confirm"));
  v.close(); go(); await settle();
  expect(d.access[0].state).toBe("ended"); expect(v.el.textContent).not.toContain(d.token);
});

function store() {
  const kept = new Map<string, string>(); const storage = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) };
  vi.stubGlobal("localStorage", storage); return storage;
}
it("the page is left during the question and the taking back does not arrive: the next list says so until it has ended", async () => {
  const d = daemon(); store(); let go!: () => void; d.answer.hold = new Promise(r => { go = r; });
  const v = mount(d); v.open(); await settle(); v.fill(); v.press(t("localAccess.give")); await settle();
  v.close(); v.open(); await settle(); // the question still stands: nothing to say yet, and the mark stays
  expect(v.el.textContent).not.toContain(t("localAccess.unseen")); expect(unseen.names()).toEqual(["My editor"]); v.close();
  const request = (d.transport as any).request; const send = request.getMockImplementation();
  request.mockImplementation(async (m: string, p: string, b: any) => { if (m === "DELETE") throw "timeout"; return send(m, p, b); });
  go(); await settle(); expect(d.access[0].state).toBe("live");
  const next = mount(d); next.open(); await settle(); // also after a restart of the app
  expect(next.el.textContent).toContain(t("localAccess.unseen")); expect(next.el.textContent).not.toContain(d.token);
  request.mockImplementation(send); next.press(t("localAccess.takeBack")); next.el.find("button").find(b => b.className === "kill-btn")!.fire("click"); await settle();
  expect(d.access[0].state).toBe("ended"); expect(next.el.textContent).not.toContain(t("localAccess.unseen")); expect(unseen.names()).toEqual([]);
});

it("says nothing of an unseen token when it was shown, when the taking back arrived, or when the name was in use", async () => {
  const d = daemon(); store(); const v = mount(d); v.open(); await settle(); v.fill(); v.press(t("localAccess.give")); await settle();
  expect(v.el.textContent).toContain(d.token); expect(unseen.names()).toEqual([]);
  d.answer.next = { status: 409, body: { error: "x", code: "NAME_USED" } }; v.fill(); v.press(t("localAccess.give")); await settle();
  expect(v.el.textContent).toContain("My editor"); expect(v.el.textContent).not.toContain(t("localAccess.unseen")); expect(unseen.names()).toEqual([]);
  d.answer.next = undefined; let go!: () => void; d.answer.hold = new Promise(r => { go = r; });
  v.fill(); v.field(t("localAccess.name")).value = "B"; v.press(t("localAccess.give")); await settle(); v.close(); go(); await settle();
  expect(d.access[1].state).toBe("ended"); expect(unseen.names()).toEqual([]);
});

it("a sign-out that is not told yet comes before anything new: it never ends what the next person gave", async () => {
  const d = daemon(); const storage = store(); d.answer.next = "down"; await endAccessOnSignOut(d.transport, storage);
  const v = mount(d); v.open(); await settle(); v.fill(); v.press(t("localAccess.give")); await settle();
  expect(d.access).toEqual([]); expect(v.el.textContent).toContain(t("localAccess.error.UNREACHABLE")); expect(unseen.names()).toEqual([]);
  d.answer.next = undefined; v.fill(); v.press(t("localAccess.give")); await settle(); await payOwedEnd(d.transport, storage);
  expect(d.access.map(a => a.state)).toEqual(["live"]);
});

it("the mark outlives a reload while the question can still stand, and never falls on an access whose token was seen", async () => {
  const d = daemon(); store(); let go!: () => void; d.answer.hold = new Promise(r => { go = r; });
  const v = mount(d); v.open(); await settle(); v.fill(); v.press(t("localAccess.give")); await settle(); v.close();
  const next = mount(d); next.open(); await settle(); expect(unseen.names()).toEqual(["My editor"]); // a new page knows nothing of the first
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 230_000 }); try { next.press(t("scopeStop.reload")); await settle(); expect(unseen.names()).toEqual([]); } finally { vi.useRealTimers(); }
  go(); await settle(); d.answer.hold = undefined; next.press(t("scopeStop.reload")); await settle();
  next.fill(); next.field(t("localAccess.name")).value = "Seen"; next.press(t("localAccess.give")); await settle(); expect(next.el.textContent).toContain(d.token);
  d.answer.next = "down"; next.field(t("localAccess.name")).value = "seen"; next.fill(); next.field(t("localAccess.name")).value = "Seen"; next.press(t("localAccess.give")); await settle();
  expect(unseen.names()).toEqual([]); expect(next.el.textContent).not.toContain(t("localAccess.unseen"));
});

it("an address that is not open stays visible, and says when the token was not copied", async () => {
  const d = daemon(); d.answer.list = { status: 503, body: { error: "x", code: "CLOSED" } }; const v = mount(d); v.open(); await settle();
  expect(v.el.hidden).toBe(false); expect(v.el.textContent).toContain(t("localAccess.closed")); expect(v.el.textContent).toContain(t("localAccess.unknown")); expect(v.el.textContent).toContain(t("localAccess.takeBackAll"));
  d.answer.list = undefined; vi.stubGlobal("navigator", { clipboard: { writeText: async () => { throw new Error("no"); } } });
  const w = mountLocalAccess({ t, api: createLocalAccess(d.transport), current: () => true, models: async () => ({ providers: [], local: {}, suggestions: {} }) as never }); const root = w.root as unknown as El;
  w.open(); await settle(); root.find("input").find(x => x.attrs["aria-label"] === t("localAccess.name"))!.value = "A"; root.find("input").find(x => x.attrs["aria-label"] === t("localAccess.otherModel"))!.value = "GROQ/m";
  root.find("button").find(b => b.text === t("localAccess.give"))!.fire("click"); await settle(); root.find("button").find(b => b.text === t("localAccess.copy"))!.fire("click"); await settle();
  expect(root.textContent).toContain(t("localAccess.copyFailed"));
});

it("an answer that got lost leaves the same word at the access, and signing out clears it", async () => {
  const d = daemon(); const storage = store(); const v = mount(d); v.open(); await settle();
  const request = (d.transport as any).request; const send = request.getMockImplementation();
  request.mockImplementation(async (m: string, p: string, b: any) => { const r = await send(m, p, b); if (m === "POST") throw "timeout"; return r; });
  v.fill(); v.press(t("localAccess.give")); await settle();
  expect(v.el.textContent).toContain(t("localAccess.error.NO_ANSWER")); expect(v.el.textContent).toContain(t("localAccess.unseen"));
  await endAccessOnSignOut(d.transport, storage); expect(unseen.names()).toEqual([]);
});

it("takes one or all back only after a question, and says when the answer is not clear", async () => {
  const d = daemon(); const v = mount(d); v.open(); await settle();
  for (const name of ["A", "B"]) { v.fill(); v.field(t("localAccess.name")).value = name; v.press(t("localAccess.give")); await settle(); }
  const line = () => v.el.find("button").find(b => (b.attrs["aria-label"] ?? "").includes("A"))!;
  line().fire("click"); expect(v.el.textContent).toContain(t("localAccess.atOnce")); v.press(t("panel.cancel")); expect(d.changes()).toHaveLength(2);
  line().fire("click"); v.el.find("button").find(b => b.className === "kill-btn")!.fire("click"); await settle();
  expect(d.access.map(a => a.state)).toEqual(["ended", "live"]); expect(v.el.textContent).toContain(t("localAccess.takenBack"));
  d.answer.next = "down"; const last = v.el.find("button").find(b => (b.attrs["aria-label"] ?? "").includes("B"))!;
  last.fire("click"); v.el.find("button").find(b => b.className === "kill-btn")!.fire("click"); await settle();
  expect(v.el.textContent).toContain(t("localAccess.error.NOT_RUNNING")); expect(d.access[1].state).toBe("live");
});

it("says why nothing was given, in this language, and never calls an unreadable list empty", async () => {
  const d = daemon(); const v = mount(d); v.open(); await settle();
  for (const code of ["NOT_CONFIRMED", "NO_CONFIRMATION", "SEAT", "ROLE", "STOPPED"]) {
    d.answer.next = { status: 403, body: { error: "x", code } }; v.fill(); v.press(t("localAccess.give")); await settle();
    expect(v.el.textContent).toContain(t(`localAccess.error.${code}`)); expect(v.el.textContent).not.toContain(d.token);
  }
  d.answer.next = { status: 400, body: { error: "The price is not known", code: "INVALID" } }; v.fill(); v.press(t("localAccess.give")); await settle(); expect(v.el.textContent).toContain("The price is not known");
  d.answer.list = { status: 200, body: { access: [{ id: 1 }] } }; v.press(t("scopeStop.reload")); await settle();
  expect(v.el.textContent).toContain(t("localAccess.unknown")); expect(v.el.textContent).not.toContain(t("localAccess.none")); expect(v.el.textContent).toContain(t("localAccess.takeBackAll"));
});

it("signing out ends every access; a daemon that does not answer is told at the next start", async () => {
  const kept = new Map<string, string>(); const storage = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) };
  const d = daemon(); d.answer.next = "down"; await endAccessOnSignOut(d.transport, storage); expect(kept.size).toBe(1);
  d.answer.next = undefined; await payOwedEnd(d.transport, storage); expect(kept.size).toBe(0);
  expect(d.changes().map(c => c.path)).toEqual(["/v1/local-access?why=signed-out", "/v1/local-access?why=signed-out"]);
  d.answer.next = "down"; await endAccessOnSignOut(d.transport, storage); d.answer.next = undefined; vi.stubGlobal("localStorage", storage);
  await createLocalAccess(d.transport).list(); expect(kept.size).toBe(0); expect(d.log.at(-1)!.method).toBe("GET"); d.log.length = 2;
  await payOwedEnd(d.transport, storage); expect(d.changes()).toHaveLength(2); // nothing owed: nothing is asked
  d.answer.off = true; await endAccessOnSignOut(d.transport, storage); expect(kept.size).toBe(0);
  await expect(endAccessOnSignOut(null, storage)).resolves.toBeUndefined();
});
