/** What a connected tool may cost, in the panel of the connector accounts. The server is made up; no live service. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { COST_STATES, SETTLED_MS } from "../connector-cost";
import { mountProfiles } from "../connector-profiles";
import { applyLocale, LOCALES, makeT, MESSAGES } from "../i18n";
import { Element, installScreen, shown } from "./fixtures/journey-screen";

const t = makeT("en");
type Reply = { status: number; body: unknown };
const c = (key: string, vars?: Record<string, string>) => t(`connectorCost.${key}`, vars);
const ok = (body: unknown): Reply => ({ status: 200, body });
const no = (status: number, code?: string): Reply => ({ status, body: { error: "words of the server", code } });
const one = (over: object = {}) =>
  ({ id: "c1", name: "Maps", profile: "default", accountRevision: "r1", state: "unmarked", limitUsd: null, closed: false, ...over });
const account = (over: object = {}) => ({
  id: "c1", profile: "default", accountRevision: "r1", connector: { slug: "maps", name: "Maps" },
  isEnabled: true, revokedAt: null, scopes: [], cachedToolsManifest: [], spendCapUsd: null, ...over,
});

/** A server as the real one answers: a mark is kept, and only for the account that was seen. */
function server() {
  const s = {
    role: "ADMIN",
    marks: { asked: false, connectors: [one()] } as any,
    installed: [account()] as unknown,
    calls: [] as { method: string; path: string; body?: any }[],
    instead: new Map<string, (() => Reply | Promise<Reply>)[]>(),
    /** Answers the next request instead; a promise holds it open. */
    once(what: string, ...answers: (() => Reply | Promise<Reply>)[]) { s.instead.set(what, answers); },
    answer(method: string, path: string, body: any): Reply {
      if (path === "/users/me") return ok({ role: s.role });
      if (path === "/marketplace/installed") return ok(s.installed);
      if (path === "/marketplace/free-marks") return ok(s.marks);
      const row = s.marks.connectors.find((r: any) => path === `/marketplace/free-marks/${r.id}`);
      if (method === "PUT" && row) {
        if (row.accountRevision !== body.accountRevision) return no(409, "CONNECTOR_CHANGED");
        row.state = body.markedFree ? "free" : "unmarked";
      }
      return ok({ success: true });
    },
    fetch: async (url: unknown, init: any = {}) => {
      const method = init.method ?? "GET", path = new URL(String(url)).pathname.replace("/api/v1", "");
      const body = init.body ? JSON.parse(init.body) : undefined;
      s.calls.push({ method, path, body });
      const r = await (s.instead.get(`${method} ${path}`)?.shift()?.() ?? s.answer(method, path, body));
      return new Response(JSON.stringify(r.body), { status: r.status, headers: { "Content-Type": "application/json" } });
    },
    of: (method: string) => s.calls.filter(x => x.method === method),
    reads: () => s.calls.filter(x => x.method === "GET" && x.path === "/marketplace/free-marks").length,
  };
  return s;
}

function held() {
  let answer!: (reply: Reply) => void;
  const promise = new Promise<Reply>(resolve => { answer = resolve; });
  return { wait: () => promise, answer };
}

beforeEach(() => {
  vi.useFakeTimers();
  installScreen();
  (Element.prototype as any).add = function (this: Element, option: Element) { this.append(option); };
  vi.stubGlobal("Option", class extends Element { constructor(text: string, value: string) { super("option"); this.textContent = text; this.value = value; } });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); delete (Element.prototype as any).add; applyLocale("en"); });

async function fixture(prepare: (s: ReturnType<typeof server>) => void = () => undefined) {
  const api = server();
  prepare(api);
  vi.stubGlobal("fetch", api.fetch);
  const life = { current: true };
  const view = mountProfiles({ apiUrl: "http://127.0.0.1:1/api/v1", token: "a.b.c" }, () => life.current);
  const root = view.root as unknown as Element;
  (document.body as unknown as Element).append(root);
  const wait = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  const toggle = async (open: boolean) => { root.open = open; root.run({ type: "toggle" }); await wait(20); await wait(SETTLED_MS); };
  const section = () => root.querySelector(".connector-cost");
  const rows = () => section()!.querySelectorAll("li");
  const names = (b: Element) => b.getAttribute("aria-label") ?? b.textContent;
  const buttons = () => section()!.querySelectorAll("button").filter(shown);
  const button = (label: string) => {
    const found = buttons().find(b => names(b) === label);
    if (!found) throw new Error(`no button ${label}: ${buttons().map(names)}`);
    return found;
  };
  const press = async (label: string, then = SETTLED_MS) => { const b = button(label); b.focus(); b.click(); await wait(); await wait(then); };
  const panel = (label: string) => root.querySelector("fieldset")!.querySelectorAll("button").find(b => b.textContent === label)!;
  await toggle(true);
  return {
    api, life, view, root, wait, toggle, section, rows, button, press, panel,
    labels: () => buttons().map(names),
    open: () => !!section() && shown(section()!),
    said: () => section()!.querySelector('[role="status"]')!.textContent,
    focused: () => document.activeElement as unknown as Element,
  };
}

/** Another reading of the account, asked for in the panel above. */
async function refresh(f: Awaited<ReturnType<typeof fixture>>) {
  const select = f.root.querySelector("select")!;
  select.value = "c1";
  select.run({ type: "change" });
  f.panel(t("profiles.refresh")).click();
  f.panel(`${t("profiles.refresh")} · maps / default`).click();
  await f.wait(20);
}

const MARK = `${c("mark")}: Maps`, YES = `${c("confirm")}: Maps`, UNMARK = `${c("unmark")}: Maps`, CANCEL = t("profiles.cancel");
const MAPS = "\u2068Maps\u2069";

it("shows nothing new on a server without it, and the accounts as before", async () => {
  const f = await fixture(s => s.once("GET /marketplace/free-marks", () => no(404)));
  expect(f.open()).toBe(false);
  expect(f.section()!.querySelectorAll("li")).toEqual([]);
  expect(f.root.querySelectorAll("select")).toHaveLength(1);
  expect(f.api.of("PUT")).toEqual([]);
  expect(f.api.calls.filter(x => x.path === "/marketplace/installed")).toHaveLength(1);
});

it("says for each connector what it may cost, and offers the mark only where it can be set", async () => {
  const f = await fixture(s => { s.marks = { asked: false, connectors: [
    one(), one({ id: "c2", name: "Mail", profile: "team", state: "free" }),
    one({ id: "c3", name: "Images", state: "limited", limitUsd: 12.5 }), one({ id: "c4", name: "Search", state: "billed", closed: true }),
  ] }; });
  expect(f.open()).toBe(true);
  expect(f.section()!.textContent).toContain(c("askedOff"));
  expect(f.section()!.textContent).not.toContain(c("askedOn"));
  expect(f.rows().map(r => [r.querySelector("strong")!.textContent, ...r.querySelectorAll("p").map(p => p.textContent), ...r.querySelectorAll("button").map(b => b.textContent)])).toEqual([
    ["Maps", c("unmarked"), c("mark")],
    ["Mail / team", c("free"), c("unmark")],
    ["Images", c("limited", { limit: "$12.50" })],
    ["Search", c("billed"), c("closed")],
  ]);
  expect(f.labels()).toEqual([MARK, `${c("unmark")}: Mail / team`]);
});

it("says what the mark does while the spending limit is on, and leaves the view where it is", async () => {
  const scrolled = vi.spyOn(Element.prototype, "scrollIntoView");
  const f = await fixture(s => { s.marks.asked = true; });
  expect(f.section()!.textContent).toContain(c("askedOn"));
  expect(scrolled).not.toHaveBeenCalled();
});

it("shows nothing while nothing is connected", async () => {
  expect((await fixture(s => { s.marks.connectors = []; })).open()).toBe(false);
});

it("shows somebody who is no administrator the limits, and no button", async () => {
  const f = await fixture(s => {
    s.role = "MEMBER";
    s.instead.set("GET /marketplace/free-marks", [() => no(403)]);
    s.installed = [
      account({ spendCapUsd: "4" }), account({ id: "c2", profile: "team" }), account({ id: "c3", connector: { slug: "mail" }, spendCapUsd: "0" }),
      account({ id: "c4", isEnabled: false }), account({ id: "c5", revokedAt: "2026-01-01T00:00:00Z" }),
    ];
  });
  expect(f.open()).toBe(true);
  expect(f.rows().map(r => [r.querySelector("strong")!.textContent, ...r.querySelectorAll("p").map(p => p.textContent)])).toEqual([
    ["Maps", c("limited", { limit: "$4.00" })], ["Maps / team", c("noLimit")], ["mail", c("noLimit")],
  ]);
  expect(f.said()).toBe(c("onlyAdmin"));
  expect(f.labels()).toEqual([]);
  for (const key of ["askedOn", "askedOff"]) expect(f.section()!.textContent).not.toContain(c(key));
});

it.each(["much", "-4", ""])("does not call a limit it cannot read (%s) no limit", async spendCapUsd => {
  const f = await fixture(s => { s.instead.set("GET /marketplace/free-marks", [() => no(403)]); s.installed = [account({ spendCapUsd })]; });
  expect(f.section()!.textContent).toContain(c("failed"));
  expect(f.section()!.textContent).not.toContain(c("noLimit"));
});

it("marks only at the second press, for the account that was seen, and reads again", async () => {
  const f = await fixture();
  await f.press(MARK);
  expect(f.api.of("PUT")).toEqual([]);
  expect(f.labels()).toEqual([CANCEL, YES]);
  const sure = f.rows()[0]!.querySelectorAll("p").find(p => p.textContent === c("sure"))!;
  for (const label of [CANCEL, YES]) expect(f.button(label).getAttribute("aria-describedby")).toBe(sure.id);
  expect(f.focused()).toBe(f.button(CANCEL));
  const before = f.api.reads();
  await f.press(YES);
  expect(f.api.of("PUT")).toEqual([{ method: "PUT", path: "/marketplace/free-marks/c1", body: { markedFree: true, accountRevision: "r1" } }]);
  expect(f.api.reads()).toBe(before + 1);
  expect(f.said()).toBe(c("marked", { name: MAPS }));
  expect(f.labels()).toEqual([UNMARK]);
  expect(f.focused()).toBe(f.button(UNMARK));
});

it("takes a mark away at the first press", async () => {
  const f = await fixture(s => { s.marks.connectors[0].state = "free"; });
  await f.press(UNMARK);
  expect(f.api.of("PUT").map(x => x.body)).toEqual([{ markedFree: false, accountRevision: "r1" }]);
  expect(f.said()).toBe(c("markGone", { name: MAPS }));
  expect(f.labels()).toEqual([MARK]);
});

it("asks again for a mark that was set and taken away, and says nothing old after an account was read", async () => {
  const f = await fixture();
  await f.press(MARK);
  await f.press(YES);
  await f.press(UNMARK);
  expect(f.labels()).toEqual([MARK]);
  await refresh(f);
  expect(f.said()).toBe("");
});

it("leaves everything as it was after Cancel", async () => {
  const f = await fixture();
  await f.press(MARK);
  await f.press(CANCEL);
  expect(f.api.of("PUT")).toEqual([]);
  expect(f.labels()).toEqual([MARK]);
  expect(f.focused()).toBe(f.button(MARK));
});

it("does not take a double press for the second one", async () => {
  const f = await fixture();
  await f.press(MARK, SETTLED_MS - 1);
  f.button(YES).click();
  await f.wait(1);
  expect(f.api.of("PUT")).toEqual([]);
  f.button(YES).click();
  await f.wait();
  expect(f.api.of("PUT")).toHaveLength(1);
});

it("takes a held Enter for one press, on whatever button the focus goes to", async () => {
  const f = await fixture();
  /** As a browser does: a key that is held sends more of them, and each one presses unless it is refused. */
  const enter = async (repeat: boolean) => {
    const event = { type: "keydown", key: "Enter", repeat, isTrusted: true, refused: false, preventDefault() { this.refused = true; } };
    for (let node: Element | null = f.focused(); node; node = node.parentNode) node.run(event);
    if (!event.refused) f.focused().click();
    await f.wait(SETTLED_MS);
  };
  await f.press(MARK);
  f.button(YES).focus();
  await enter(false);
  expect(f.focused()).toBe(f.button(UNMARK));
  await enter(true);
  expect(f.api.of("PUT")).toHaveLength(1);
  await enter(false);
  expect(f.api.of("PUT")).toHaveLength(2);
});

it("leaves the question of another connector open where it is", async () => {
  const f = await fixture(s => { s.marks.connectors.push(one({ id: "c2", name: "Mail" })); });
  await f.press(MARK);
  await f.press(`${c("mark")}: Mail`);
  expect(f.labels()).toEqual([CANCEL, YES, CANCEL, `${c("confirm")}: Mail`]);
  expect(f.focused()).toBe(f.rows()[1]!.querySelector("button"));
});

it("sends one change at a time and keeps the focus while it is saved", async () => {
  const f = await fixture(s => { s.marks.connectors[0].state = "free"; s.marks.connectors.push(one({ id: "c2", name: "Mail", state: "free" })); });
  const late = held();
  f.api.once("PUT /marketplace/free-marks/c1", late.wait);
  await f.press(UNMARK);
  expect(f.said()).toBe(c("saving"));
  expect(f.button(UNMARK).getAttribute("aria-disabled")).toBe("true");
  expect(f.focused()).toBe(f.button(UNMARK));
  f.button(UNMARK).click();
  f.button(`${c("unmark")}: Mail`).click();
  await f.wait();
  expect(f.api.of("PUT")).toHaveLength(1);
  late.answer(ok({ success: true }));
  await f.wait();
  expect(f.button(`${c("unmark")}: Mail`).getAttribute("aria-disabled")).toBe("false");
});

it.each([
  ["the account was changed", no(409, "CONNECTOR_CHANGED"), "changed"],
  ["the connector is gone", no(404), "changed"],
  ["it has a limit or a cost", no(409, "CONNECTOR_COSTS_MONEY"), "costs"],
  ["the server fails", no(500), "unconfirmed"],
  ["the server answers something else", ok({}), "unconfirmed"],
  ["the server answers nothing", ok(null), "unconfirmed"],
])("says why when %s, and shows what the server says now", async (_name, reply, key) => {
  const f = await fixture();
  await f.press(MARK);
  f.api.once("PUT /marketplace/free-marks/c1", () => reply);
  f.api.marks.connectors[0].state = "billed";
  const scrolled = vi.spyOn(Element.prototype, "scrollIntoView");
  await f.press(YES);
  expect(f.said()).toBe(c(key));
  expect(f.section()!.textContent).not.toContain("words of the server");
  expect(scrolled).toHaveBeenCalledTimes(1);
  expect(f.rows()[0]!.textContent).toContain(c("billed"));
  expect(f.labels()).toEqual([]);
  // Nothing to press is left there: the keyboard stays in the section.
  expect(f.focused().textContent).toBe(c("title"));
});

it("takes the buttons away from somebody who is no administrator any more", async () => {
  const f = await fixture();
  await f.press(MARK);
  f.api.once("PUT /marketplace/free-marks/c1", () => no(403));
  f.api.once("GET /marketplace/free-marks", () => no(403));
  await f.press(YES);
  expect(f.said()).toBe(c("onlyAdmin"));
  expect(f.labels()).toEqual([]);
});

it("goes away when the server switched it off in between", async () => {
  const f = await fixture();
  await f.press(MARK);
  f.api.once("PUT /marketplace/free-marks/c1", () => no(404));
  f.api.once("GET /marketplace/free-marks", () => no(404));
  await f.press(YES);
  expect(f.open()).toBe(false);
});

it.each([
  ["a failure", no(500)],
  ["no list", ok([])],
  ["an unknown state", ok({ asked: false, connectors: [one({ state: "cheap" })] })],
  ["an amount as text", ok({ asked: false, connectors: [one({ limitUsd: "1" })] })],
  ["an id that is a path", ok({ asked: false, connectors: [one({ id: "../x" })] })],
  ["no word about being used", ok({ asked: false, connectors: [one({ closed: undefined })] })],
])("says that it could not be read after %s, and reads again on request", async (_name, reply) => {
  const f = await fixture(s => s.once("GET /marketplace/free-marks", () => reply));
  expect(f.section()!.textContent).toContain(c("failed"));
  expect(f.labels()).toEqual([c("retry")]);
  expect(f.root.querySelectorAll("select")).toHaveLength(1);
  await f.press(c("retry"));
  expect(f.section()!.textContent).not.toContain(c("failed"));
  expect(f.labels()).toEqual([MARK]);
});

it("keeps what was done on the screen when only the reading after it fails", async () => {
  const f = await fixture();
  await f.press(MARK);
  f.api.once("GET /marketplace/free-marks", () => no(500));
  await f.press(YES);
  expect(f.said()).toBe(c("marked", { name: MAPS }));
  expect(f.labels()).toEqual([c("retry")]);
});

it("lets nothing be pressed while an account is changed, and reads again after it", async () => {
  const f = await fixture();
  const late = held();
  f.api.once("POST /marketplace/profiles/maps/refresh", late.wait);
  await refresh(f);
  expect(f.button(MARK).getAttribute("aria-disabled")).toBe("true");
  f.button(MARK).click();
  expect(f.labels()).toEqual([MARK]);
  f.api.marks.connectors[0].accountRevision = "r2";
  late.answer(ok({ success: true }));
  await f.wait(20);
  await f.wait(SETTLED_MS);
  await f.press(MARK);
  await f.press(YES);
  expect(f.api.of("PUT").map(x => x.body.accountRevision)).toEqual(["r2"]);
});

it("an account read meanwhile waits for the change that is on its way", async () => {
  const f = await fixture();
  await f.press(MARK);
  const late = held();
  f.api.once("PUT /marketplace/free-marks/c1", late.wait);
  await f.press(YES);
  const before = f.api.reads();
  await refresh(f);
  expect(f.api.reads()).toBe(before);
  f.api.marks.connectors[0].state = "free";
  late.answer(ok({ success: true }));
  await f.wait(20);
  expect(f.labels()).toEqual([UNMARK]);
  expect(f.said()).toBe(c("marked", { name: MAPS }));
});

it("lets nothing be pressed after a saved mark while an account is still being changed", async () => {
  const f = await fixture();
  await f.press(MARK);
  const mark = held(), change = held();
  f.api.once("PUT /marketplace/free-marks/c1", mark.wait);
  f.api.once("POST /marketplace/profiles/maps/refresh", change.wait);
  await f.press(YES);
  await refresh(f);
  f.api.marks.connectors[0].state = "free";
  mark.answer(ok({ success: true }));
  await f.wait(20);
  await f.wait(SETTLED_MS);
  expect(f.button(UNMARK).getAttribute("aria-disabled")).toBe("true");
  f.button(UNMARK).click();
  await f.wait();
  expect(f.api.of("PUT")).toHaveLength(1);
  change.answer(ok({ success: true }));
  await f.wait(20);
  await f.wait(SETTLED_MS);
  await f.press(UNMARK);
  expect(f.api.of("PUT")).toHaveLength(2);
});

it("draws nothing of an older read over a newer one", async () => {
  const f = await fixture();
  const late = held();
  f.api.once("GET /marketplace/free-marks", late.wait);
  await refresh(f);
  f.api.marks.connectors[0].state = "free";
  await refresh(f);
  expect(f.labels()).toEqual([UNMARK]);
  late.answer(ok({ asked: false, connectors: [one()] }));
  await f.wait(20);
  expect(f.labels()).toEqual([UNMARK]);
});

it.each([
  ["the panel is closed", (f: Awaited<ReturnType<typeof fixture>>) => f.toggle(false)],
  ["everything is stopped", async (f: Awaited<ReturnType<typeof fixture>>) => f.view.abort()],
])("is gone when %s, and is there once after it is opened again", async (_name, end) => {
  const f = await fixture();
  await end(f);
  expect(f.section()).toBeNull();
  await f.toggle(true);
  expect(f.root.querySelectorAll(".connector-cost")).toHaveLength(1);
  expect(f.labels()).toEqual([MARK]);
});

it("sends nothing once the screen is no longer the one it was made for", async () => {
  const f = await fixture();
  await f.press(MARK);
  f.life.current = false;
  f.button(YES).click();
  await f.wait();
  expect(f.api.of("PUT")).toEqual([]);
});

it("draws nothing that arrives after the screen has gone", async () => {
  const late = held();
  const f = await fixture(s => s.once("GET /marketplace/free-marks", late.wait));
  f.life.current = false;
  late.answer(ok({ asked: false, connectors: [one()] }));
  await f.wait(20);
  expect(f.open()).toBe(false);
});

it("shows a name as text, whatever is in it", async () => {
  const f = await fixture(s => { s.marks.connectors[0].name = "<img src=x onerror=alert(1)>"; });
  expect(f.rows()[0]!.querySelector("bdi")!.textContent).toBe("<img src=x onerror=alert(1)>");
});

it("sends the mark through the desktop host, bound to the sign-in of the panel", async () => {
  const asked: any[] = [];
  let epoch = "7";
  const f = await fixture(s => {
    vi.stubGlobal("__TAURI__", { core: { invoke: async (cmd: string, args: any) => {
      if (cmd === "library_epoch") return epoch;
      if (cmd !== "api_request") return undefined;
      asked.push(args.req);
      const r = s.answer(args.req.method, args.req.path, args.req.body);
      return { status: r.status, statusText: "", headers: {}, body: JSON.stringify(r.body) };
    } } });
  });
  await f.press(MARK);
  epoch = "8";
  await f.press(YES);
  expect(asked.find(r => r.method === "PUT")).toMatchObject({ path: "/marketplace/free-marks/c1", libraryEpoch: "7", body: { markedFree: true, accountRevision: "r1" } });
  expect(asked.every(r => r.libraryEpoch === "7")).toBe(true);
  expect(f.api.calls).toEqual([]);
});

it("has every text in every language, with the same blanks", () => {
  const keys = Object.keys(MESSAGES.en).filter(k => k.startsWith("connectorCost."));
  const blanks = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort();
  for (const state of COST_STATES) expect(keys).toContain(`connectorCost.${state}`);
  for (const locale of LOCALES) {
    for (const key of keys) {
      const text = MESSAGES[locale][key]!;
      expect(blanks(text), `${locale} ${key}`).toEqual(blanks(MESSAGES.en[key]!));
      if (locale !== "en") expect(text, `${locale} ${key}`).not.toBe(MESSAGES.en[key]);
    }
  }
});
