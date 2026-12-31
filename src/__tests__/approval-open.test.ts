import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { LOCALES, makeT } from "../i18n";
import { disposeActiveInbox, mountInbox } from "../inbox-ui";
import { createDecider, type PlatformApproval } from "../inbox";
import type { Config } from "../config";

// OTO-02: an approval waits until a person decides. The whole way from the button to the requests.
class El {
  textContent = ""; disabled = false; style: Record<string, string> = {}; attrs: Record<string, string> = {};
  children: El[] = []; handlers = new Map<string, () => unknown>(); parent: El | null = null;
  constructor(readonly tag: string) {}
  append(...c: El[]) { for (const x of c) { x.parent = this; this.children.push(x); } }
  replaceChildren(...c: El[]) { this.children = []; this.append(...c); }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  addEventListener(n: string, h: () => unknown) { this.handlers.set(n, h); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(x => x !== this); this.parent = null; }
  all(): El[] { return [this, ...this.children.flatMap(c => c.all())]; }
}
const en = makeT("en");
const cfg = (): Config => ({ apiUrl: "http://127.0.0.1:18183/api/v1", token: randomUUID(), refreshToken: randomUUID() });
const res = (status: number, body: unknown) => ({ status, ok: status < 300, statusText: String(status), headers: { get: () => null }, json: async () => body });
const flush = async () => { for (let i = 0; i < 120; i++) await Promise.resolve(); };
const ONE = "a1".repeat(32), TWO = "b2".repeat(32);
const card = (over: object = {}): PlatformApproval => ({ id: "a1", runId: "r1", type: "SPEND", status: "PENDING", description: "Send mail", amountUsd: 1,
  createdAt: "2026-12-16T08:00:00.000Z", expiresAt: null, openEnded: true, shown: ONE, ...over });
const opening = (over: object = {}, on: object = card()) => ({ card: on, shown: ONE, changed: false, window: "w-1", until: "2026-12-25T13:05:00.000Z", ...over });

type Server = { list: object[]; rejected: object[]; open: () => [number, unknown]; decide: () => [number, unknown]; listing?: () => void };
function platform(over: Partial<Server> = {}) {
  const server: Server = { list: [card()], rejected: [], open: () => [200, opening()], decide: () => [200, {}], ...over };
  const posts: { op: string; body: any }[] = [], gets: string[] = [];
  const fetchImpl = vi.fn(async (url: string, init: any) => {
    if (init.method === "POST") {
      const op = url.split("/").pop()!;
      posts.push({ op, body: JSON.parse(init.body) });
      return res(...(op === "open" ? server.open() : server.decide()));
    }
    gets.push(url);
    if (url.includes("/runs")) return res(200, { runs: [], nextCursor: null });
    if (url.includes("status=REJECTED")) return res(200, server.rejected);
    return res(200, server.list);
  });
  return { server, posts, gets, fetchImpl, ops: () => posts.map(p => p.op) };
}
async function inbox(p: ReturnType<typeof platform>, t = en) {
  vi.stubGlobal("document", { createElement: (tag: string) => new El(tag) });
  vi.stubGlobal("fetch", p.fetchImpl);
  const host = new El("div"), handle = mountInbox(host as never, cfg(), t);
  handle.open();
  await flush();
  const button = (key: string) => host.all().find(e => e.tag === "button" && e.textContent === t(key));
  return { button, texts: () => host.all().map(e => e.textContent).filter(Boolean), says: () => host.all().find(e => e.attrs.role === "status")!.textContent,
    open: async () => { handle.open(); await flush(); },
    press: async (key: string) => { await button(key)!.handlers.get("click")!(); await flush(); } };
}
const decider = (p: ReturnType<typeof platform>, more: object = {}) => createDecider({ cfg: cfg(), isOnline: () => true, fetchImpl: p.fetchImpl, ...more });
beforeEach(() => { vi.stubGlobal("localStorage", { getItem: () => null }); });
afterEach(() => { disposeActiveInbox(); vi.unstubAllGlobals(); });

describe("a card that waits", () => {
  it.each(LOCALES)("%s: says since when, and an end only when the program set one", async locale => {
    const t = makeT(locale), ask = card({ id: "a2", type: "OUTSIDE_ASK", outsideAsk: { program: "Orders", platform: "N8N", text: "Send?" }, expiresAt: "2026-12-30T08:00:00.000Z" });
    const line = (key: string, iso: string) => t(`inbox.waiting.${key}`, { value: new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso)) });
    const ui = await inbox(platform({ list: [card(), ask] }), t);
    const since = line("since", "2026-12-16T08:00:00.000Z"), until = line("programUntil", "2026-12-30T08:00:00.000Z");
    expect(ui.texts().filter(x => x === since)).toHaveLength(2);
    expect(ui.texts().filter(x => x === until)).toHaveLength(1);
    expect(ui.texts().indexOf(until)).toBeLessThan(ui.texts().indexOf("Send?"));
    for (const key of ["changed", "openAgain", "noRoom", "run_over", "program_deadline", "goneOther", "not_yours", "onlyNo"]) {
      expect(t(`inbox.waiting.${key}`)).not.toBe(`inbox.waiting.${key}`);
      if (locale !== "en") expect(t(`inbox.waiting.${key}`)).not.toBe(en(`inbox.waiting.${key}`));
    }
  });
  it("a card of an older platform says nothing about time, as before", async () => {
    const ui = await inbox(platform({ list: [card({ openEnded: undefined, shown: undefined, expiresAt: "2027-01-01T00:00:00Z" })] }));
    expect(ui.texts().join("\n")).not.toMatch(/Waiting since|2027/);
  });
});

describe("a yes", () => {
  it("opens the card with the value on the screen, then carries the window once", async () => {
    const p = platform(), ui = await inbox(p);
    await ui.press("inbox.approve");
    expect(p.posts).toEqual([{ op: "open", body: { shown: ONE } }, { op: "decide", body: { decision: "APPROVED", window: "w-1" } }]);
    expect(ui.texts().join("\n")).not.toContain("w-1");
  });
  it("without the step on the platform it goes as it always did", async () => {
    for (const list of [[card({ openEnded: undefined, shown: undefined })], [card()]]) {
      const p = platform({ list, open: () => [404, { error: "Not found" }] });
      expect(await decider(p).decide(list[0]!, "APPROVED")).toEqual({ ok: true, decision: "APPROVED" });
      expect(p.posts.at(-1)).toEqual({ op: "decide", body: { decision: "APPROVED" } });
    }
  });
  it("what changed is shown, nothing is sent, and the next yes is for the new card", async () => {
    const p = platform(), ui = await inbox(p);
    const now = card({ description: "Send mail to everybody", shown: TWO });
    p.server.open = () => { p.server.list = [now]; return [200, opening({ shown: TWO, changed: true, window: null, until: null }, now)]; };
    await ui.press("inbox.approve");
    expect(p.ops()).toEqual(["open"]);
    expect(ui.says()).toBe(en("inbox.waiting.changed"));
    expect(ui.texts()).toContain("Send mail to everybody");
    p.server.open = () => [200, opening({ shown: TWO }, now)];
    await ui.press("inbox.approve");
    expect(p.posts.slice(1)).toEqual([{ op: "open", body: { shown: TWO } }, { op: "decide", body: { decision: "APPROVED", window: "w-1" } }]);
  });
  it("another value, another reading without a value, only the beginning, no window or an answer it cannot read: nothing is sent", async () => {
    const bare = card({ openEnded: undefined, shown: undefined });
    for (const [on, answer] of [[card(), opening({ shown: TWO })], [bare, opening({}, card({ description: "Other" }))], [card(), opening({}, card({ descriptionCut: true }))],
      [card(), opening({ window: null })], [card(), opening({}, card({ id: "a2" }))], [card(), opening({ blocked: 1 })], [card(), {}]] as const) {
      const p = platform({ list: [on], open: () => [200, answer] });
      expect(await decider(p).decide(on, "APPROVED")).toMatchObject({ ok: false });
      expect(p.ops()).toEqual(["open"]);
    }
    const same = platform({ list: [bare] });
    expect(await decider(same).decide(bare, "APPROVED")).toEqual({ ok: true, decision: "APPROVED" });
  });
  it.each([["APPROVAL_CHANGED", "changed"], ["APPROVAL_WINDOW_OVER", "openAgain"], ["APPROVAL_OPEN_AGAIN", "openAgain"], ["RUN_BUDGET_NO_ROOM", "noRoom"], ["RUN_BUDGET_UNREADABLE", "openAgain"]])(
    "%s: still open, nothing is sent again by itself, and both buttons stay", async (code, word) => {
      const p = platform({ decide: () => [409, { error: "x", code }] }), ui = await inbox(p);
      await ui.press("inbox.approve");
      expect(ui.says()).toBe(en(`inbox.waiting.${word}`));
      await ui.open();
      expect(p.ops()).toEqual(["open", "decide"]);
      expect(ui.button("inbox.approve")).toBeDefined();
      expect(ui.button("inbox.reject")).toBeDefined();
    });
  it.each(["run_over", "workspace_gone", "connection_gone", "step_gone", "takeover_gone", "plan_changed", "connection_changed", "asks_off", "not_yours", "other_device", "later_value"])(
    "%s: its own sentence, no yes any more, and the no works", async blocked => {
      const p = platform({ open: () => [200, opening({ blocked, window: null })] }), ui = await inbox(p);
      await ui.press("inbox.approve");
      const said = en(`inbox.waiting.${blocked === "later_value" ? "onlyNo" : blocked}`);
      expect(ui.says()).toBe(said);
      expect(ui.texts().filter(x => x === said)).toHaveLength(2);
      expect(ui.button("inbox.approve")).toBeUndefined();
      await ui.press("inbox.reject");
      expect(p.posts).toEqual([{ op: "open", body: { shown: ONE } }, { op: "decide", body: { decision: "REJECTED" } }]);
      await ui.open(); // asked again only where it can change back
      expect(!!ui.button("inbox.approve")).toBe(!(blocked === "run_over" || blocked.endsWith("_gone")));
    });
  // The words of the web app's card for the same question.
  const SITE_TITLES = { en: "Permission for a website", tr: "Bir web sitesi için izin", "es-419": "Permiso para un sitio web", "pt-BR": "Permissão para um site",
    de: "Erlaubnis für eine Website", fr: "Autorisation pour un site web", ja: "ウェブサイトの許可", ar: "إذن لموقع ويب", it: "Autorizzazione per un sito web",
    ko: "웹사이트 권한", id: "Izin untuk sebuah situs web", pl: "Zgoda dla strony internetowej", hi: "एक वेबसाइट के लिए अनुमति", "zh-Hans": "网站权限" };
  it.each(LOCALES)("%s: a site question has a title of its own, not the server's words", async locale => {
    const t = makeT(locale);
    const ui = await inbox(platform({ list: [card({ type: "SITE_PERMISSION", description: "Site permission", amountUsd: null, siteQuestion: { surface: "phone", mine: true } })] }), t);
    expect(ui.texts()).toContain(SITE_TITLES[locale]);
    expect(ui.texts()).not.toContain("Site permission");
  });
  it.each([[true, "other_device"], [false, "not_yours"]])("a site question (mine: %s) offers no yes here, says where, and can be refused", async (mine, word) => {
    const p = platform({ list: [card({ type: "SITE_PERMISSION", description: "Site permission", amountUsd: null, siteQuestion: { surface: "phone", mine } })] }), ui = await inbox(p);
    expect(ui.texts()).toEqual(expect.arrayContaining([en("inbox.site.title"), en(`inbox.waiting.${word}`)]));
    expect(ui.texts()).not.toContain(en("inbox.unknownKind"));
    expect(ui.button("inbox.approve")).toBeUndefined();
    await ui.press("inbox.reject");
    expect(p.posts).toEqual([{ op: "decide", body: { decision: "REJECTED" } }]);
  });
  it("a rejection given while the card is opened wins", async () => {
    let let_go = () => {};
    const gate = new Promise<void>(done => { let_go = done; });
    const p = platform(), held = vi.fn(async (url: string, init: any) => { const answer = await p.fetchImpl(url, init); if (url.endsWith("/open")) await gate; return answer; });
    const d = createDecider({ cfg: cfg(), isOnline: () => true, fetchImpl: held });
    const yes = d.decide(card(), "APPROVED");
    await flush();
    const no = d.decide(card(), "REJECTED");
    let_go();
    expect(await yes).toEqual({ ok: false, reason: "withdrawn" });
    expect(await no).toEqual({ ok: true, decision: "REJECTED" });
    expect(p.posts.map(x => x.body.decision ?? x.op)).toEqual(["open", "REJECTED"]);
  });
  it("a lost connection keeps no yes for later", async () => {
    const p = platform({ open: () => { throw new TypeError("offline"); } }), ui = await inbox(p);
    await ui.press("inbox.approve");
    expect(ui.says()).toBe(en("inbox.offline"));
    p.server.open = () => [200, opening()];
    await ui.open();
    expect(p.ops()).toEqual(["open"]);
  });
});

describe("what never opens a card", () => {
  it("a no and an answer go straight to the decision; an answer without room stays written", async () => {
    const ask = card({ type: "INPUT" }), p = platform({ list: [ask] });
    expect(await decider(p).decide(ask, "APPROVED", "The first")).toEqual({ ok: true, decision: "APPROVED" });
    expect(await decider(p).decide(card(), "REJECTED")).toEqual({ ok: true, decision: "REJECTED" });
    expect(p.posts).toEqual([{ op: "decide", body: { decision: "APPROVED", note: "The first" } }, { op: "decide", body: { decision: "REJECTED" } }]);
    p.server.decide = () => [409, { error: "x", code: "RUN_BUDGET_NO_ROOM" }];
    expect(await decider(p).decide(ask, "APPROVED", "The first")).toMatchObject({ reason: "look", say: "inbox.waiting.noRoom" });
  });
});

describe("a card the platform closed", () => {
  it.each([["run_over", "run_over"], ["program_deadline", "program_deadline"], ["later_value", "goneOther"]])("says why nobody has to decide it any more: %s", async (gone, word) => {
    const p = platform(), ui = await inbox(p);
    p.server.list = [];
    p.server.rejected = [card({ status: "REJECTED", decidedBy: null, gone })];
    await ui.press("inbox.approve");
    expect(ui.says()).toBe(en(`inbox.waiting.${word}`));
    expect(p.posts).toEqual([]);
  });
  it("a card a person decided, and one of an older platform, are told as before", async () => {
    const person = platform({ list: [], rejected: [card({ status: "REJECTED", decidedBy: "u1", gone: "run_over" })] });
    expect(await decider(person).decide(card(), "APPROVED")).toEqual({ ok: false, reason: "gone" });
    const old = platform({ list: [] });
    expect(await decider(old).decide(card({ openEnded: undefined }), "APPROVED")).toEqual({ ok: false, reason: "gone" });
    expect(old.gets.some(url => url.includes("status="))).toBe(false);
  });
});
