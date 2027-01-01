/** EKP-12: what the team has approved for a company is read here. The server is made up; no live service. */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invalidateSession } from "../client";
import type { Config } from "../config";
import { LOCALES, makeT, MESSAGES } from "../i18n";
import { KINDS, mountTeamKnowledge, opened, sendable, SHOWN_AT_MOST, WRITE_AT_MOST } from "../team-knowledge";
import { startApp, stopApp } from "./fixtures/journey-app";
import { Element, installScreen, shown } from "./fixtures/journey-screen";

const t = makeT("en");
type Reply = { status: number; body: unknown };
const entry = (n: number, type = "SEMANTIC", content = `entry ${n}`) =>
  ({ id: `m${n}`, type, content, updatedAt: "2027-01-01T10:00:00.000Z" });

function server() {
  const s = {
    companies: [{ id: "c1", name: "Alpha" }, { id: "c2", name: "Beta" }] as unknown,
    options: {} as Record<string, unknown>,
    memory: [entry(1), entry(2, "PROCEDURAL", "<img src=x onerror=alert(1)>")] as unknown,
    calls: [] as { method: string; path: string; body?: any; signal?: AbortSignal }[],
    consent: { version: "memory-capture.v1", revision: null as string | null, state: "NONE", expiresAtMs: 0 },
    stored: { memoryId: "m9", status: "CANDIDATE" } as Record<string, unknown>,
    /** Answers the next request to this path instead; a promise holds it open. */
    instead: new Map<string, (() => Reply | Promise<Reply>)[]>(),
    once(path: string, ...answers: (() => Reply | Promise<Reply>)[]) { s.instead.set(path, answers); },
    fetchImpl: async (url: string, init: any = {}) => {
      const u = new URL(url);
      const path = u.pathname.replace("/api/v1", "");
      const sent = init.body ? JSON.parse(init.body) : undefined;
      s.calls.push({ method: init.method ?? "GET", path: path + u.search, body: sent, signal: init.signal });
      const instead = s.instead.get(path)?.shift();
      const companyId = u.searchParams.get("companyId");
      const r = instead ? await instead()
        : init.method === "POST" && path === "/memory/capture-consent"
          ? { status: 200, body: sent.action === "ACCEPT" ? { ...s.consent, state: "ACCEPT", revision: "00000000-0000-4000-8000-000000000001", expiresAtMs: 1 } : s.consent }
        : init.method === "POST" && path === "/memory" ? { status: 201, body: { type: sent.type, ...s.stored } }
        : path === "/companies" ? { status: 200, body: s.companies }
          : path === "/memory/options" ? { status: 200, body: { version: "memory-options.v1", companyId, read: true, ...s.options } }
            : path === "/memory" ? { status: 200, body: s.memory }
              : { status: 404, body: { error: "Not found" } };
      return { status: r.status, ok: r.status < 400, statusText: "", headers: new Headers(), json: async () => structuredClone(r.body) };
    },
    paths: () => s.calls.map(c => c.path),
  };
  return s;
}

beforeEach(() => { vi.useFakeTimers(); installScreen(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function fixture() {
  const api = server();
  const cfg = { apiUrl: "https://api.example.test/api/v1", token: "a.b.c" } as Config;
  const life = { current: true };
  const view = mountTeamKnowledge({ t, cfg, current: () => life.current, fetchImpl: api.fetchImpl as never });
  const root = view.root as unknown as Element;
  (document.body as unknown as Element).append(root);
  const settle = () => vi.advanceTimersByTimeAsync(0);
  const buttons = () => root.querySelectorAll("button").filter(shown);
  const press = async (label: string) => {
    const found = buttons().find(b => b.textContent === label);
    if (!found) throw new Error(`no button ${label}: ${buttons().map(b => b.textContent)}`);
    found.click();
    await settle();
  };
  const select = (label: string) => root.querySelectorAll("select").find(n => n.getAttribute("aria-label") === label)!;
  const choose = (label: string, value: string) => {
    const field = select(label);
    field.value = value;
    field.run({ type: "change", isTrusted: true });
  };
  const entries = () => root.querySelectorAll("article").map(a => a.querySelector("p")!.textContent);
  const status = () => root.querySelector('[role="status"]')!.textContent;
  /** What the form itself says, and what is said about a text that was left on its way. */
  const said = () => root.querySelector(".team-knowledge-write")?.querySelector('[role="status"]')!.textContent;
  const unsure = () => root.querySelectorAll('[role="status"]').filter(n => n.parentNode === root)[1]!.textContent;
  const open = async () => { await press(t("teamKnowledge.title")); await press(t("teamKnowledge.show")); };
  return { api, cfg, life, view, root, press, choose, select, entries, status, said, unsure, open, settle, buttons };
}

it("asks the server nothing until the person opens it", async () => {
  const f = fixture();
  await f.settle();
  expect(f.api.calls).toEqual([]);
  expect(f.buttons().map(b => b.textContent)).toEqual([t("teamKnowledge.title")]);
});

it("shows the approved entries of the chosen company as plain text, and only reads", async () => {
  const f = fixture();
  await f.press(t("teamKnowledge.title"));
  expect(f.select(t("panel.company")).children.map(o => o.textContent)).toEqual(["Alpha", "Beta"]);
  expect(f.entries()).toEqual([]);
  await f.press(t("teamKnowledge.show"));
  expect(f.entries()).toEqual(["entry 1", "<img src=x onerror=alert(1)>"]);
  expect(f.root.querySelectorAll("img")).toEqual([]);
  expect(f.root.querySelectorAll("small").map(n => n.textContent.split(" · ")[0])).toEqual([t("teamKnowledge.SEMANTIC"), t("teamKnowledge.PROCEDURAL")]);
  expect(f.api.paths()).toEqual(["/companies", "/memory/options?companyId=c1", "/memory?companyId=c1"]);
  expect(f.api.calls.every(c => c.method === "GET")).toBe(true);
});

it("asks for one kind only when one is chosen", async () => {
  const f = fixture();
  await f.press(t("teamKnowledge.title"));
  f.choose(t("panel.company"), "c2");
  f.choose(t("teamKnowledge.kind"), "PROCEDURAL");
  f.api.memory = [entry(2, "PROCEDURAL")];
  await f.press(t("teamKnowledge.show"));
  expect(f.api.paths().at(-1)).toBe("/memory?companyId=c2&type=PROCEDURAL");
});

it.each([
  ["the server keeps saved entries closed", { read: false }],
  ["the answer is about another company", { companyId: "c2" }],
  ["the answer is of another version", { version: "memory-options.v2" }],
])("reads no entry when %s", async (_name, options) => {
  const f = fixture();
  f.api.options = options;
  await f.open();
  expect(f.status()).toBe(t("teamKnowledge.closed"));
  expect(f.entries()).toEqual([]);
  expect(f.api.paths().some(p => p.startsWith("/memory?"))).toBe(false);
});

it("tells somebody outside the company nothing but that it is not available", async () => {
  const f = fixture();
  f.api.once("/memory/options", () => ({ status: 404, body: { error: "Memory item not found" } }));
  await f.open();
  expect(f.status()).toBe(t("teamKnowledge.closed"));
  expect(f.entries()).toEqual([]);
});

it("says so when the person is in no company", async () => {
  const f = fixture();
  f.api.companies = [];
  await f.press(t("teamKnowledge.title"));
  expect(f.status()).toBe(t("teamKnowledge.noCompany"));
  expect(f.root.querySelectorAll("select")).toEqual([]);
});

it.each([
  ["an entry without a text", [{ id: "m1", type: "SEMANTIC", updatedAt: "2027-01-01T10:00:00.000Z" }]],
  ["a kind it does not know", [entry(1, "OTHER")]],
  ["more entries than the server sends", Array.from({ length: SHOWN_AT_MOST + 1 }, (_, n) => entry(n))],
])("draws nothing from an answer with %s", async (_name, memory) => {
  const f = fixture();
  f.api.memory = memory;
  await f.open();
  expect(f.status()).toBe(t("teamKnowledge.failed"));
  expect(f.entries()).toEqual([]);
});

it("says that only the newest are listed when the list is full", async () => {
  const f = fixture();
  await f.open();
  const note = t("teamKnowledge.newest", { count: SHOWN_AT_MOST });
  expect(f.root.textContent).not.toContain(note);
  f.api.memory = Array.from({ length: SHOWN_AT_MOST }, (_, n) => entry(n));
  await f.press(t("teamKnowledge.show"));
  expect(f.entries()).toHaveLength(SHOWN_AT_MOST);
  expect(f.root.textContent).toContain(note);
});

it("says that nothing is approved yet when the list is empty", async () => {
  const f = fixture();
  f.api.memory = [];
  await f.open();
  expect(f.status()).toBe(t("teamKnowledge.none"));
});

it("takes the shown entries away when another company is chosen", async () => {
  const f = fixture();
  await f.open();
  f.choose(t("panel.company"), "c2");
  expect(f.entries()).toEqual([]);
});

/** A request the test answers when it likes. */
function held() {
  let answer!: (reply: Reply) => void;
  const promise = new Promise<Reply>(resolve => { answer = resolve; });
  return { wait: () => promise, answer };
}

it.each(["/memory/options", "/memory"])("does not draw a late answer of %s under another company", async path => {
  const f = fixture();
  await f.press(t("teamKnowledge.title"));
  const late = held();
  f.api.once(path, late.wait);
  await f.press(t("teamKnowledge.show"));
  f.choose(t("panel.company"), "c2");
  const before = f.api.calls.length;
  late.answer({ status: 200, body: path === "/memory" ? [entry(9)] : { version: "memory-options.v1", companyId: "c1", read: true } });
  await f.settle();
  expect(f.entries()).toEqual([]);
  expect(f.status()).toBe("");
  expect(f.api.calls).toHaveLength(before);
});

it.each([
  ["it is closed", (f: ReturnType<typeof fixture>) => f.press(t("panel.cancel"))],
  ["everything is stopped", (f: ReturnType<typeof fixture>) => f.view.abort()],
])("takes everything away when %s, also what arrives later", async (_name, end) => {
  const f = fixture();
  await f.open();
  const late = held();
  f.api.once("/memory", late.wait);
  await f.press(t("teamKnowledge.show"));
  await end(f);
  late.answer({ status: 200, body: [entry(9)] });
  await f.settle();
  expect(f.entries()).toEqual([]);
  expect(f.status()).toBe("");
  expect(f.root.querySelectorAll("select")).toEqual([]);
  expect(f.buttons().map(b => b.textContent)).toEqual([t("teamKnowledge.title")]);
});

it("draws nothing for a sign-in that has ended", async () => {
  const f = fixture();
  await f.press(t("teamKnowledge.title"));
  const late = held();
  f.api.once("/memory", late.wait);
  await f.press(t("teamKnowledge.show"));
  invalidateSession(f.cfg);
  late.answer({ status: 200, body: [entry(9)] });
  await f.settle();
  expect(f.entries()).toEqual([]);
});

it("asks nothing more once the screen is no longer the one it was made for", async () => {
  const f = fixture();
  await f.press(t("teamKnowledge.title"));
  f.life.current = false;
  const before = f.api.calls.length;
  await f.press(t("teamKnowledge.show"));
  expect(f.api.calls).toHaveLength(before);
  expect(f.root.querySelectorAll("select")).toEqual([]);
});

it.each([
  ["it was closed", (f: ReturnType<typeof fixture>) => f.press(t("panel.cancel"))],
  ["the screen has gone", async (f: ReturnType<typeof fixture>) => { f.life.current = false; }],
])("draws no company list that arrives after %s", async (_name, end) => {
  const f = fixture();
  const late = held();
  f.api.once("/companies", late.wait);
  await f.press(t("teamKnowledge.title"));
  await end(f);
  late.answer({ status: 200, body: f.api.companies });
  await f.settle();
  expect(f.root.querySelectorAll("select")).toEqual([]);
});

it("asks for no entry once the screen has gone while the server was asked what is open", async () => {
  const f = fixture();
  await f.press(t("teamKnowledge.title"));
  const late = held();
  f.api.once("/memory/options", late.wait);
  await f.press(t("teamKnowledge.show"));
  f.life.current = false;
  late.answer({ status: 200, body: { version: "memory-options.v1", companyId: "c1", read: true } });
  await f.settle();
  expect(f.api.paths().some(p => p.startsWith("/memory?"))).toBe(false);
});

it("asks nothing under another sign-in than the one it was opened with", async () => {
  const f = fixture();
  await f.press(t("teamKnowledge.title"));
  invalidateSession(f.cfg);
  const before = f.api.calls.length;
  await f.press(t("teamKnowledge.show"));
  expect(f.api.calls).toHaveLength(before);
});

it("opens again after it was closed", async () => {
  const f = fixture();
  await f.open();
  await f.press(t("panel.cancel"));
  await f.open();
  expect(f.entries()).toHaveLength(2);
});

it("does nothing for a press the person did not make, or on a button that has gone", async () => {
  const f = fixture();
  const title = f.buttons()[0]!;
  title.run({ type: "click", isTrusted: false });
  await f.settle();
  expect(f.api.calls).toEqual([]);
  await f.press(t("teamKnowledge.title"));
  const before = f.api.calls.length;
  title.click();
  await f.settle();
  expect(f.api.calls).toHaveLength(before);
});

const field = (f: ReturnType<typeof fixture>) => f.root.querySelector("textarea")!;
const type = (f: ReturnType<typeof fixture>, text: string) => {
  field(f).value = text;
  field(f).run({ type: "input", isTrusted: true });
};
/** Opens a company that may be written to and stands before the last press. */
async function asked(text = "Quotes go out on Monday.\n ") {
  const f = fixture();
  f.api.options = { capture: true };
  await f.open();
  type(f, text);
  await f.press(t("teamKnowledge.check"));
  return f;
}
const posts = (f: ReturnType<typeof fixture>) => f.api.calls.filter(c => c.method === "POST");

it("offers no writing where the server does not open it", async () => {
  const f = fixture();
  await f.open();
  expect(f.root.querySelectorAll("textarea")).toEqual([]);
});

it("offers writing where only writing is open, and reads nothing", async () => {
  const f = fixture();
  f.api.options = { read: false, capture: true };
  await f.open();
  expect(f.root.querySelectorAll("textarea")).toHaveLength(1);
  expect(f.status()).toBe("");
  expect(f.api.paths().some(p => p.startsWith("/memory?"))).toBe(false);
});

it("sends nothing before the yes, then keeps exactly the text that was shown, once", async () => {
  const f = await asked();
  expect(f.root.querySelector(".team-knowledge-text")!.textContent).toBe("Quotes go out on Monday.\n ");
  expect(posts(f)).toEqual([]);
  await f.press(t("teamKnowledge.save"));
  const scope = { version: "memory-capture.v1", companyId: "c1", origin: "manual", type: "SEMANTIC" };
  expect(posts(f).map(c => [c.path, c.body])).toEqual([
    ["/memory/capture-consent", { ...scope, action: "STATUS" }],
    ["/memory/capture-consent", { ...scope, action: "ACCEPT", confirmed: true, revision: null, candidate: { content: "Quotes go out on Monday.\n " } }],
    ["/memory", { companyId: "c1", type: "SEMANTIC", content: "Quotes go out on Monday.\n ", captureRevision: "00000000-0000-4000-8000-000000000001" }],
  ]);
  expect(f.said()).toBe(t("teamKnowledge.written"));
  expect(field(f).value).toBe("");
});

it("keeps the chosen kind, and the text on the way back", async () => {
  const f = fixture();
  f.api.options = { capture: true };
  await f.open();
  const kind = f.root.querySelector(".team-knowledge-write")!.querySelector("select")!;
  kind.value = "PROCEDURAL";
  type(f, "Read every number twice.");
  await f.press(t("teamKnowledge.check"));
  await f.press(t("teamKnowledge.back"));
  expect(field(f).value).toBe("Read every number twice.");
  await f.press(t("teamKnowledge.check"));
  await f.press(t("teamKnowledge.save"));
  expect(posts(f).at(-1)!.body.type).toBe("PROCEDURAL");
});

it("does not go on with a text it may not send", async () => {
  const f = fixture();
  f.api.options = { capture: true };
  await f.open();
  const check = () => f.root.querySelectorAll("button").find(b => b.textContent === t("teamKnowledge.check"))!;
  expect(check().disabled).toBe(true);
  type(f, "a\u202eb");
  expect(check().disabled).toBe(true);
  check().run({ type: "click", isTrusted: true });
  expect(f.root.querySelector(".team-knowledge-text")).toBeNull();
  type(f, "fine");
  expect(check().disabled).toBe(false);
  for (const no of ["", "  \n", "a\u0000", "\ud800", "x".repeat(WRITE_AT_MOST + 1)]) expect(sendable(no)).toBe(false);
  expect(sendable("x".repeat(WRITE_AT_MOST))).toBe(true);
});

it.each([
  ["the server does not take the yes", (f: ReturnType<typeof fixture>) => f.api.once("/memory/capture-consent",
    () => ({ status: 200, body: f.api.consent }), () => ({ status: 200, body: { ...f.api.consent, state: "REVOKE", revision: "00000000-0000-4000-8000-000000000002" } })), 2],
  ["the yes has no revision", (f: ReturnType<typeof fixture>) => f.api.once("/memory/capture-consent",
    () => ({ status: 200, body: f.api.consent }), () => ({ status: 200, body: { ...f.api.consent, state: "ACCEPT" } })), 2],
  ["the entry does not come back as waiting", (f: ReturnType<typeof fixture>) => { f.api.stored = { memoryId: "m9", status: "APPROVED" }; }, 3],
  ["another kind comes back", (f: ReturnType<typeof fixture>) => { f.api.stored = { memoryId: "m9", status: "CANDIDATE", type: "EPISODIC" }; }, 3],
])("says that it is not certain when %s, and keeps the text", async (_name, arrange, sent) => {
  const f = await asked("keep me");
  arrange(f);
  await f.press(t("teamKnowledge.save"));
  expect(f.said()).toBe(t("teamKnowledge.writeFailed"));
  expect(field(f).value).toBe("keep me");
  expect(posts(f)).toHaveLength(sent);
});

const closeButton = (f: ReturnType<typeof fixture>) => f.root.querySelectorAll("button").filter(b => b.textContent === t("panel.cancel")).at(-1)!;

it.each([
  ["another company is chosen", async (f: ReturnType<typeof fixture>) => f.choose(t("panel.company"), "c2")],
  ["the section is closed", async (f: ReturnType<typeof fixture>) => { closeButton(f).click(); }],
  ["everything is stopped", async (f: ReturnType<typeof fixture>) => f.view.abort()],
  ["the server stops opening writing", async (f: ReturnType<typeof fixture>) => { f.api.options = {}; await f.press(t("teamKnowledge.show")); }],
  ["the person is no longer in the company", async (f: ReturnType<typeof fixture>) => {
    f.api.once("/memory/options", () => ({ status: 404, body: {} }));
    await f.press(t("teamKnowledge.show"));
  }],
  ["it is shown again and then closed", async (f: ReturnType<typeof fixture>) => {
    f.api.once("/memory/options", held().wait);
    await f.press(t("teamKnowledge.show"));
    closeButton(f).click();
  }],
])("sends nothing further when %s on the way, and says that it is not certain", async (_name, leave) => {
  const f = await asked("keep me");
  const late = held();
  f.api.once("/memory/capture-consent", late.wait);
  await f.press(t("teamKnowledge.save"));
  expect(f.said()).toBe(t("teamKnowledge.saving"));
  await leave(f);
  late.answer({ status: 200, body: f.api.consent });
  await f.settle();
  expect(posts(f)).toHaveLength(1);
  expect(f.unsure()).toBe(t("teamKnowledge.writeFailed"));
});

it.each([
  ["it is shown again", async (f: ReturnType<typeof fixture>) => { await f.press(t("teamKnowledge.show")); }],
  ["it is shown twice", async (f: ReturnType<typeof fixture>) => { await f.press(t("teamKnowledge.show")); await f.press(t("teamKnowledge.show")); }],
  ["another kind is listed", async (f: ReturnType<typeof fixture>) => { f.choose(t("teamKnowledge.kind"), "EPISODIC"); await f.press(t("teamKnowledge.show")); }],
  ["the read fails", async (f: ReturnType<typeof fixture>) => { f.api.once("/memory/options", () => ({ status: 500, body: {} })); await f.press(t("teamKnowledge.show")); }],
  ["only writing is open by then", async (f: ReturnType<typeof fixture>) => { f.api.options = { capture: true, read: false }; await f.press(t("teamKnowledge.show")); }],
])("goes on keeping a text when %s meanwhile, and says how it ended", async (_name, meanwhile) => {
  const f = await asked("keep me");
  const late = held();
  f.api.once("/memory/capture-consent", late.wait);
  await f.press(t("teamKnowledge.save"));
  await meanwhile(f);
  expect(f.said()).toBe(t("teamKnowledge.saving"));
  late.answer({ status: 200, body: f.api.consent });
  await f.settle();
  expect(posts(f)).toHaveLength(3);
  expect(f.said()).toBe(t("teamKnowledge.written"));
  expect(f.unsure()).toBe("");
});

it("keeps a draft while the same company is read again, and not for another one", async () => {
  const f = fixture();
  f.api.options = { capture: true };
  await f.open();
  type(f, "draft");
  f.choose(t("teamKnowledge.kind"), "EPISODIC");
  await f.press(t("teamKnowledge.show"));
  expect(field(f).value).toBe("draft");
  f.choose(t("panel.company"), "c2");
  expect(f.root.querySelectorAll("textarea")).toEqual([]);
  await f.press(t("teamKnowledge.show"));
  expect(field(f).value).toBe("");
});

it("gives the two choices of a kind two names", async () => {
  const f = fixture();
  f.api.options = { capture: true };
  await f.open();
  const names = f.root.querySelectorAll("select").map(n => n.getAttribute("aria-label"));
  expect(new Set(names).size).toBe(names.length);
});

it("brings what it says about a text into view", async () => {
  const seen = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) {
    shownWords.push(this.textContent);
  });
  const shownWords: string[] = [];
  const f = await asked("keep me");
  f.api.once("/memory", () => ({ status: 500, body: {} }));
  await f.press(t("teamKnowledge.save"));
  expect(shownWords).toEqual([t("teamKnowledge.saving"), t("teamKnowledge.writeFailed")]);
  await f.press(t("teamKnowledge.check"));
  await f.press(t("teamKnowledge.save"));
  expect(shownWords.at(-1)).toBe(t("teamKnowledge.written"));
  seen.mockRestore();
});

it("sends once however often the last button is pressed", async () => {
  const f = await asked("keep me");
  const save = f.buttons().find(b => b.textContent === t("teamKnowledge.save"))!;
  save.click();
  save.click();
  await f.settle();
  expect(posts(f)).toHaveLength(3);
});

it("binds the next yes to what the server says now", async () => {
  const f = await asked("one");
  await f.press(t("teamKnowledge.save"));
  f.api.consent = { ...f.api.consent, state: "USED", revision: "00000000-0000-4000-8000-000000000007" };
  type(f, "two");
  await f.press(t("teamKnowledge.check"));
  await f.press(t("teamKnowledge.save"));
  expect(posts(f)[4]!.body.revision).toBe("00000000-0000-4000-8000-000000000007");
});

it.each([
  ["kept", 201],
  ["refused", 500],
])("says nothing on closing after a text was %s", async (_name, code) => {
  const f = await asked("one");
  if (code !== 201) f.api.once("/memory", () => ({ status: code, body: {} }));
  await f.press(t("teamKnowledge.save"));
  await f.press(t("panel.cancel"));
  expect(f.unsure()).toBe("");
  expect(f.status()).toBe("");
});

it.each([201, 500])("lets a late answer %s of a left text not end the watch over the next one", async code => {
  const f = await asked("one");
  const first = held();
  f.api.once("/memory", first.wait);
  await f.press(t("teamKnowledge.save"));
  f.choose(t("panel.company"), "c2");
  await f.press(t("teamKnowledge.show"));
  type(f, "two");
  await f.press(t("teamKnowledge.check"));
  f.api.once("/memory/capture-consent", held().wait);
  await f.press(t("teamKnowledge.save"));
  expect(f.unsure()).toBe("");
  first.answer({ status: code, body: { memoryId: "m9", type: "SEMANTIC", status: "CANDIDATE" } });
  await f.settle();
  await f.press(t("panel.cancel"));
  expect(f.unsure()).toBe(t("teamKnowledge.writeFailed"));
});

it("lets the keyboard into the exact text", async () => {
  const f = await asked("one");
  expect(f.root.querySelector(".team-knowledge-text")!.getAttribute("tabindex")).toBe("0");
});

it("ends a request that is on its way when the section is closed", async () => {
  const f = fixture();
  await f.press(t("teamKnowledge.title"));
  const late = held();
  f.api.once("/memory/options", late.wait);
  await f.press(t("teamKnowledge.show"));
  const signal = f.api.calls.at(-1)!.signal!;
  expect(signal.aborted).toBe(false);
  await f.press(t("panel.cancel"));
  expect(signal.aborted).toBe(true);
});

it("says nothing of a company list that fails after it was closed, and does not close the one opened since", async () => {
  const f = fixture();
  const late = held();
  f.api.once("/companies", late.wait);
  await f.press(t("teamKnowledge.title"));
  await f.press(t("panel.cancel"));
  await f.press(t("teamKnowledge.title"));
  late.answer({ status: 500, body: {} });
  await f.settle();
  expect(f.status()).toBe("");
  expect(f.root.querySelectorAll("select")).toHaveLength(2);
});

it("does not close on a press the person did not make", async () => {
  const f = fixture();
  await f.open();
  f.buttons().find(b => b.textContent === t("panel.cancel"))!.run({ type: "click", isTrusted: false });
  expect(f.entries()).toHaveLength(2);
});

it("lets the keyboard into a long entry", async () => {
  const f = fixture();
  await f.open();
  expect(f.root.querySelector("article")!.querySelector("p")!.getAttribute("tabindex")).toBe("0");
});

it("is not in a window nobody has signed in to", async () => {
  vi.useRealTimers();
  const a = await app(true, { token: "" });
  a.openSettings("connectors");
  expect(a.sections()).toEqual([]);
  stopApp();
});

it("asks the server nothing while everything is being stopped", async () => {
  vi.useRealTimers();
  let stopping = false;
  const waiting: (() => void)[] = [];
  const a = await app(true, { held: () => stopping ? new Promise<void>(done => waiting.push(done)) : undefined });
  a.openSettings("approvals");
  a.click(t("settings.killBtn"));
  stopping = true;
  a.click(t("kill.confirm"), await a.see(".kill-card"));
  a.openSettings("connectors");
  const before = a.hostCalls.length;
  a.click(t("teamKnowledge.title"), a.sections()[0]);
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(a.hostCalls.slice(before).filter(c => c.args?.req?.path === "/companies")).toEqual([]);
  expect(a.sections()[0]!.querySelectorAll("select")).toEqual([]);
  // Stop is let through to its end: the count of running stops belongs to the whole app.
  stopping = false;
  for (const done of waiting) done();
  await a.reads(t("kill.doneApprovals", { n: 0 }));
  stopApp();
});

it("is not in a window without the desktop host", async () => {
  vi.useRealTimers();
  vi.stubEnv("VITE_BRAAVO_EKP12_KNOWLEDGE", "1");
  const a = await startApp();
  a.openSettings("connectors");
  expect(a.all(".team-knowledge")).toEqual([]);
  stopApp();
});

it("gives up on a server that does not answer", async () => {
  // The time limit of a request does not follow the fake clock.
  vi.useRealTimers();
  const limit = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => AbortSignal.abort(new Error("timeout")));
  const api = server();
  const view = mountTeamKnowledge({ t, cfg: { apiUrl: "https://api.example.test/api/v1", token: "a.b.c" } as Config, current: () => true, fetchImpl: api.fetchImpl as never });
  const root = view.root as unknown as Element;
  (document.body as unknown as Element).append(root);
  root.querySelector("button")!.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(root.querySelector('[role="status"]')!.textContent).toBe(t("teamKnowledge.failed"));
  limit.mockRestore();
});

it("opens only for its own company and with an outright yes", () => {
  const yes = { version: "memory-options.v1", companyId: "c1", read: true };
  expect(opened(yes, "c1")).toEqual({ read: true, write: false });
  expect(opened({ ...yes, read: false, capture: true }, "c1")).toEqual({ read: false, write: true });
  for (const no of [null, undefined, "x", { ...yes, read: "true" }, { ...yes, read: undefined, capture: "true" }]) expect(opened(no, "c1")).toEqual({ read: false, write: false });
  expect(opened({ ...yes, capture: true }, "c2")).toEqual({ read: false, write: false });
});

const app = async (built: boolean, extra: { token?: string; held?: () => Promise<void> | undefined } = {}) => {
  if (built) vi.stubEnv("VITE_BRAAVO_EKP12_KNOWLEDGE", "1");
  // In the desktop app every request goes through the host.
  const answers: Record<string, unknown> = {
    "/companies": [{ id: "c1", name: "Alpha" }],
    "/memory/options": { version: "memory-options.v1", companyId: "c1", read: true },
    "/memory": [entry(1)],
  };
  const started = await startApp({
    token: extra.token,
    host: (cmd, args) => {
      if (cmd !== "api_request") return extra.held?.();
      const body = answers[String(args.req.path).split("?")[0]!];
      return { status: body ? 200 : 404, statusText: "", headers: {}, body: JSON.stringify(body ?? {}) };
    },
  });
  return { ...started, sections: () => started.all(".team-knowledge") };
};

it("is not in a build that does not ask for it", async () => {
  vi.useRealTimers();
  const a = await app(false);
  a.openSettings("connectors");
  expect(a.sections()).toEqual([]);
  stopApp();
});

const ends = {
  "the person signs out": async () => stopApp(),
  "everything is stopped": async (a: Awaited<ReturnType<typeof app>>) => {
    a.openSettings("approvals");
    a.click(t("settings.killBtn"));
    a.click(t("kill.confirm"), await a.see(".kill-card"));
    // Stop draws its result later: the screen has to be there for it.
    await a.reads(t("kill.doneApprovals", { n: 0 }));
  },
};

it.each(Object.entries(ends))("is part of the settings of a build that asks for it, and is emptied when %s", async (_name, end) => {
  vi.useRealTimers();
  const a = await app(true);
  a.openSettings("connectors");
  const [section] = a.sections();
  expect(a.calls.filter(c => c.path.startsWith("/memory"))).toEqual([]);
  expect(a.hostCalls.filter(c => String(c.args?.req?.path).startsWith("/memory"))).toEqual([]);
  a.click(t("teamKnowledge.title"), section);
  await vi.waitFor(() => a.click(t("teamKnowledge.show"), section));
  await vi.waitFor(() => expect(section!.textContent).toContain("entry 1"));
  await end(a);
  await vi.waitFor(() => expect(section!.textContent).not.toContain("entry 1"));
  stopApp();
});

it("has its words in every catalogue", () => {
  const keys = ["title", "intro", "kind", "all", "show", "none", "closed", "newest", "failed", "noCompany", "write", "writeHelp", "text", "check", "confirmText", "save", "saving", "written", "writeFailed", "back", "kindNew", ...KINDS].map(k => `teamKnowledge.${k}`);
  for (const locale of LOCALES)
    for (const key of keys) expect(MESSAGES[locale][key as keyof typeof MESSAGES.en], `${locale} ${key}`).toBeTruthy();
});

it("does not take a name another part of the app already uses", () => {
  for (const locale of LOCALES) {
    const source = readFileSync(new URL(`../locales/${locale}.json`, import.meta.url), "utf8");
    const names = [...source.matchAll(/^\s*"([^"]+)":/gm)].map(m => m[1]);
    expect(names.filter((name, n) => names.indexOf(name) !== n), locale).toEqual([]);
  }
});
