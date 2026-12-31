import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { disposeActiveInbox, mountInbox } from "../inbox-ui";
import { makeT } from "../i18n";
import { modalShown } from "../palette";
import { chatLabels } from "../run-chat";
import type { Config } from "../config";

// The real focus helper of ui.ts on small nodes: focus, containment and order in the tree.
const source = ts.createSourceFile("ui.ts", readFileSync(new URL("../ui.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const fn = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "containDialog")!;
const code = ts.transpileModule(fn.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

type Key = { key: string; shiftKey: boolean; isComposing: boolean; prevented: boolean; stopped: boolean; preventDefault(): void; stopPropagation(): void; isTrusted?: boolean };
let doc: any;

class El {
  textContent = ""; className = ""; disabled = false; hidden = false; tabIndex = 0;
  style: Record<string, string> = {}; attrs: Record<string, string> = {}; children: El[] = []; parent: El | null = null;
  handlers = new Map<string, Set<(event?: any) => unknown>>();
  captures = new Map<string, Set<(event?: any) => unknown>>();
  constructor(readonly tag: string) { if (tag === "div" || tag === "h2" || tag === "span") this.tabIndex = -1; }
  get tagName() { return this.tag.toUpperCase(); }
  get isConnected(): boolean { return this === doc.body || !!this.parent?.isConnected; }
  append(...c: El[]) { for (const x of c) { x.parent = this; this.children.push(x); } }
  replaceChildren(...c: El[]) { for (const x of this.children) x.parent = null; this.children = []; this.append(...c); if (!doc.activeElement.isConnected) doc.activeElement = doc.body; }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  addEventListener(n: string, h: (event?: any) => unknown, capture = false) {
    const map = capture ? this.captures : this.handlers;
    (map.get(n) ?? map.set(n, new Set()).get(n)!).add(h);
  }
  removeEventListener(n: string, h: (event?: any) => unknown, capture = false) { (capture ? this.captures : this.handlers).get(n)?.delete(h); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(x => x !== this); this.parent = null; }
  all(): El[] { return [this, ...this.children.flatMap(c => c.all())]; }
  contains(other: El) { return this.all().includes(other); }
  compareDocumentPosition(other: El) { const order = doc.body.all(); return order.indexOf(other) > order.indexOf(this) ? 4 : 2; }
  querySelectorAll() { return this.all().slice(1).filter(n => ["button", "input", "textarea", "select"].includes(n.tag) && !n.disabled); }
  closest() { return null; }
  getClientRects() { return [1]; }
  querySelector(what: string) { return this.all().slice(1).find(n => what === "[role=dialog]" ? n.attrs.role === "dialog" : n.tag === what) ?? null; }
  dispatchEvent(event: any) { walk(this, event); }
  focus() { doc.activeElement = this; }
  press() { for (const h of this.handlers.get("click") ?? []) h(); }
  button(text: string) { return this.all().find(e => e.tag === "button" && e.textContent === text)!; }
}

/** As in a browser: the capturing listeners from the document down, then the others from the target up. */
function walk(target: El, event: any) {
  // The way of the event is fixed when it starts, also when a handler takes a node away.
  const way: El[] = [];
  for (let node: El | null = target; node; node = node.parent) way.push(node);
  let stopped = false;
  const stop = event.stopPropagation.bind(event);
  event.stopPropagation = () => { stopped = true; stop(); };
  const turns = [doc.firstKeys, ...way.map(n => n.captures.get("keydown")).reverse(), ...way.map(n => n.handlers.get("keydown")), doc.keys];
  for (const handlers of turns) {
    if (stopped) break;
    for (const h of [...handlers ?? []]) h(event);
  }
}

/** A key pressed by the person goes to the node with the keyboard. */
function press(key: string, more: Partial<Key> = {}): Key {
  const event: Key = { key, shiftKey: false, isComposing: false, prevented: false, stopped: false, isTrusted: true,
    preventDefault() { event.prevented = true; }, stopPropagation() { event.stopped = true; }, ...more };
  walk(doc.activeElement, event);
  return event;
}

const cfg = (): Config => ({ apiUrl: "http://127.0.0.1:18183/api/v1", token: "t", refreshToken: "r" });
const t = makeT("en");
const res = (body: unknown) => ({ status: 200, ok: true, statusText: "200", headers: { get: () => null }, json: async () => body });
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise(r => setTimeout(r, 0)); };

function setup(chatOnly = false, approvals: unknown[] = []) {
  const body = new El("body");
  doc = {
    body, activeElement: body, keys: new Set<(event: Key) => void>(), firstKeys: new Set<(event: Key) => void>(),
    createElement: (tag: string) => new El(tag),
    addEventListener(name: string, h: (event: Key) => void, capture?: boolean) { if (name === "keydown") (capture ? doc.firstKeys : doc.keys).add(h); },
    removeEventListener(name: string, h: (event: Key) => void, capture?: boolean) { if (name === "keydown") (capture ? doc.firstKeys : doc.keys).delete(h); },
  };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => res(url.includes("/runs") ? { runs: [], nextCursor: null } : approvals)));
  const host = new El("div"), opener = new El("button");
  body.append(opener, host);
  const contain = runInNewContext(`${code};containDialog`, { document: doc });
  const handle = mountInbox(host as any, cfg(), t, undefined, chatOnly, contain as never);
  const panel = host.all().find(e => e.className === "inbox-panel")!;
  const backdrop = () => host.all().find(e => e.className === "sheet-backdrop")!;
  const close = () => panel.button(t("inbox.close"));
  const open = async () => { opener.focus(); handle.open(); await flush(); };
  return { body, host, opener, handle, panel, backdrop, close, open };
}

afterEach(() => { disposeActiveInbox(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe.each([["inbox", false], ["my messages", true]])("%s dialog and the keyboard", (_name, chatOnly) => {
  it("takes the keyboard when it opens and is named as a modal dialog", async () => {
    const s = setup(chatOnly);
    await s.open();
    expect(doc.activeElement).toBe(s.close());
    expect(s.panel.attrs["aria-modal"]).toBe("true");
    expect(s.backdrop()).toBeDefined();
  });

  it("closes on Escape and gives the keyboard back", async () => {
    const s = setup(chatOnly);
    await s.open();
    expect(press("Escape", { isComposing: true }).prevented).toBe(false);
    expect(s.panel.style.display).toBe("block");
    press("Escape");
    expect(s.panel.style.display).toBe("none");
    expect(s.backdrop()).toBeUndefined();
    expect(doc.activeElement).toBe(s.opener);
  });

  it("holds Tab inside", async () => {
    const s = setup(chatOnly);
    await s.open();
    const event = press("Tab", { shiftKey: true });
    expect(event.prevented).toBe(true);
    expect(s.panel.contains(doc.activeElement)).toBe(true);
  });

  it("the Close button gives the keyboard back too, and a second opening takes it again", async () => {
    const s = setup(chatOnly);
    await s.open();
    s.close().press();
    expect(doc.activeElement).toBe(s.opener);
    expect(s.panel.handlers.get("keydown")?.size).toBe(0);
    await s.open();
    expect(doc.activeElement).toBe(s.close());
    expect(s.panel.handlers.get("keydown")?.size).toBe(1);
  });

  it("still answers Escape and Tab when the control with the keyboard was drawn away", async () => {
    const s = setup(chatOnly);
    await s.open();
    doc.activeElement = s.body;
    expect(press("Tab").prevented).toBe(true);
    expect(doc.activeElement).toBe(s.close());
    doc.activeElement = s.body;
    const event = press("Escape");
    expect(event.stopped).toBe(true);
    expect(s.panel.style.display).toBe("none");
  });

  it("leaves a key of an input method alone, also when no control has the keyboard", async () => {
    const s = setup(chatOnly);
    await s.open();
    doc.activeElement = s.body;
    expect(press("Escape", { isComposing: true }).prevented).toBe(false);
    expect(s.panel.style.display).toBe("block");
  });

  it("opened again while it is open, it holds the keyboard once", async () => {
    const s = setup(chatOnly);
    await s.open();
    s.handle.open(); await flush();
    expect(s.panel.handlers.get("keydown")?.size).toBe(1);
    expect(s.host.all().filter(e => e.className === "sheet-backdrop")).toHaveLength(1);
    press("Escape");
    expect(doc.activeElement).toBe(s.opener);
  });

  it("leaves the keys alone while it is closed and after it is gone", async () => {
    const s = setup(chatOnly);
    expect(press("Tab").prevented).toBe(false);
    await s.open();
    s.handle.dispose();
    expect(doc.keys.size + doc.firstKeys.size).toBe(0);
    expect(s.host.children).toHaveLength(0);
    expect(press("Escape").prevented).toBe(false);
  });
});

it("Tab goes on from a line that is read, not back to the top", async () => {
  const s = setup(false, [{ id: "a1", runId: "r1", type: "SPEND", status: "PENDING", description: "Send mail", amountUsd: 1 }]);
  await s.open();
  const question = s.panel.all().find(e => e.tag === "span")!;
  question.focus();
  // The browser itself goes to the next control below the line.
  expect(press("Tab").prevented).toBe(false);
  expect(doc.activeElement).toBe(question);
  expect(press("Tab", { shiftKey: true }).prevented).toBe(false);
});

it.each(["in the text", "on the Close button", "nowhere in the dialog"])("a message being written is there again after Escape, pressed %s", async (place) => {
  const s = setup(true);
  const replies = [{ runs: [{ id: "job" }] }, { messages: [{ id: "m", mine: true, role: "USER", content: "before", revision: 1 }] }];
  vi.stubGlobal("fetch", vi.fn(async () => res(replies.length > 1 ? replies.shift() : replies[0])));
  const click = async (label: string) => { s.panel.button(label).press(); await flush(); };
  await s.open();
  await click(t("chat.myMessages"));
  await click("v1 · before");
  const written = () => s.panel.querySelector("textarea") as (El & { value: string }) | null;
  const draft = written()!;
  draft.value = "half written";
  for (const h of draft.handlers.get("input")!) h();
  if (place === "in the text") draft.focus();
  else if (place === "on the Close button") s.close().focus();
  else doc.activeElement = s.body;
  press("Escape");
  expect(s.panel.style.display).toBe("none");
  expect(s.backdrop()).toBeUndefined();
  expect(doc.keys.size + doc.firstKeys.size).toBe(0);
  await s.open();
  expect(written()?.value).toBe("half written");
  // Close stays the way to drop it, as before.
  s.close().press();
  expect(written()).toBeNull();
});

const quote = { quote: { version: "run-cost-quote.v1", pipelineId: "p1", status: "verified", upperBoundUsd: "5.000000",
  taskBudgetUsd: "5.000000", enforcedBy: "provider-spend-cap", unverifiedReasons: [], quoteId: "a".repeat(64) }, consentRequired: true };
const playbook = { id: "p1", name: "Weekly", stepCount: 1, imported: false, cap: null, refusal: null };

describe.each([["inbox", false], ["my messages", true]])("what is opened inside %s takes Escape alone", (_name, chatOnly) => {
  it.each(["in the question", "on the Close button", "nowhere in the dialog"])("a cost question, pressed %s, then the list, then the dialog", async (place) => {
    vi.stubEnv("VITE_BRAAVO_EK108_PLAYBOOKS", "1");
    vi.stubGlobal("KeyboardEvent", class { key: string; isTrusted = false; constructor(readonly type: string, o: { key: string }) { this.key = o.key; } preventDefault() {} stopPropagation() {} });
    const s = setup(chatOnly);
    const sent: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: any) => {
      sent.push(`${init.method} ${new URL(url).pathname}`);
      return res(url.includes("/cost-quote") ? quote : url.includes("/playbooks") ? { items: [playbook], nextCursor: null }
        : url.includes("/runs") ? { runs: [], nextCursor: null } : []);
    }));
    await s.open();
    const click = async (label: string) => { s.panel.button(label).press(); await flush(); };
    await click(t("playbook.title"));
    await click(t("playbook.start"));
    const question = () => s.panel.querySelector("[role=dialog]");
    expect(question()).not.toBeNull();
    if (place === "in the question") question()!.focus();
    else if (place === "on the Close button") s.close().focus();
    else doc.activeElement = s.body;

    press("Escape"); await flush();
    expect(question()).toBeNull();
    expect(s.panel.style.display).toBe("block");
    expect(s.panel.button(t("playbook.start"))).toBeDefined();
    expect(sent.some(line => line.endsWith("/pipelines/p1/run"))).toBe(false);

    press("Escape");
    expect(s.panel.button(t("playbook.start"))).toBeUndefined();
    expect(s.panel.style.display).toBe("block");
    expect(s.panel.contains(doc.activeElement)).toBe(true);

    press("Escape");
    expect(s.panel.style.display).toBe("none");
  });

  it("messages with nothing written close first, the dialog second", async () => {
    const s = setup(chatOnly);
    const run = { id: "job" };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => res(url.includes("/chat") ? { messages: [] }
      : url.includes("/runs") ? { runs: url.includes("bucket=") && !url.includes("bucket=working") ? [] : [run], nextCursor: null } : [])));
    await s.open();
    s.panel.button(t("chat.myMessages")).press(); await flush();
    const messages = () => s.panel.all().filter(e => e.tag === "p");
    expect(messages().length).toBeGreaterThan(0);
    press("Escape");
    expect(messages()).toHaveLength(0);
    expect(s.panel.style.display).toBe("block");
    expect(s.panel.contains(doc.activeElement)).toBe(true);
    press("Escape");
    expect(s.panel.style.display).toBe("none");
  });
});

async function start(chatOnly: boolean) {
  vi.stubEnv("VITE_BRAAVO_EK108_PLAYBOOKS", "1");
  vi.stubGlobal("KeyboardEvent", class { key: string; isTrusted = false; constructor(readonly type: string, o: { key: string }) { this.key = o.key; } preventDefault() {} stopPropagation() {} });
  const s = setup(chatOnly);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => res(url.includes("/cost-quote") ? quote
    : url.includes("/playbooks") ? { items: [playbook], nextCursor: null }
    : url.includes("/chat") ? { messages: [{ id: "m", mine: true, role: "USER", content: "before", revision: 1 }] }
    : url.includes("/runs") ? { runs: url.includes("bucket=") && !url.includes("bucket=working") ? [] : [{ id: "job" }], nextCursor: null } : [])));
  await s.open();
  const click = async (label: string) => { s.panel.button(label).press(); await flush(); };
  const list = () => s.panel.button(t("playbook.start"));
  const messages = () => s.panel.button("v1 · before") ?? s.panel.querySelector("textarea");
  const shown = () => s.panel.style.display === "block";
  return { s, click, list, messages, shown, openList: () => click(t("playbook.title")), openMessages: () => click(t("chat.myMessages")) };
}

describe.each([["inbox", false], ["my messages", true]])("the order of Escape in %s", (_name, chatOnly) => {
  it("messages opened after the list end first", async () => {
    const d = await start(chatOnly);
    await d.openList(); await d.openMessages();
    press("Escape");
    expect(d.messages()).toBeFalsy();
    expect(d.list()).toBeDefined();
    press("Escape");
    expect(d.list()).toBeUndefined();
    expect(d.shown()).toBe(true);
    press("Escape");
    expect(d.shown()).toBe(false);
  });

  it("a list opened after the messages ends first", async () => {
    const d = await start(chatOnly);
    await d.openMessages(); await d.openList();
    press("Escape");
    expect(d.list()).toBeUndefined();
    expect(d.messages()).toBeTruthy();
    press("Escape");
    expect(d.messages()).toBeFalsy();
    expect(d.shown()).toBe(true);
  });

  it("a list asked for again after the messages ends first", async () => {
    const d = await start(chatOnly);
    await d.openList(); await d.openMessages(); await d.openList();
    press("Escape");
    expect(d.list()).toBeUndefined();
    expect(d.messages()).toBeTruthy();
  });

  it.each(["on the Close button", "nowhere in the dialog"])("messages opened after a cost question end before it, pressed %s", async (place) => {
    const d = await start(chatOnly);
    await d.openList();
    await d.click(t("playbook.start"));
    await d.openMessages();
    if (place === "on the Close button") d.s.close().focus(); else doc.activeElement = d.s.body;
    press("Escape"); await flush();
    expect(d.messages()).toBeFalsy();
    expect(d.s.panel.querySelector("[role=dialog]")).not.toBeNull();
    press("Escape"); await flush();
    expect(d.s.panel.querySelector("[role=dialog]")).toBeNull();
    expect(d.list()).toBeDefined();
  });

  it("a cost question asked for after the messages ends first", async () => {
    const d = await start(chatOnly);
    await d.openList(); await d.openMessages();
    await d.click(t("playbook.start"));
    d.s.close().focus();
    press("Escape"); await flush();
    expect(d.s.panel.querySelector("[role=dialog]")).toBeNull();
    expect(d.messages()).toBeTruthy();
  });

  it("with a message being written on top, the dialog only goes out of sight and the list stays", async () => {
    const d = await start(chatOnly);
    await d.openList(); await d.openMessages(); await d.click("v1 · before");
    press("Escape");
    expect(d.shown()).toBe(false);
    await d.s.open();
    expect(d.messages()).toBeTruthy();
    expect(d.list()).toBeDefined();
  });
});

describe.each([["inbox", false], ["my messages", true]])("%s hidden and shown again", (_name, chatOnly) => {
  /** A message being written is on top, Escape puts the dialog out of sight, and it is opened again. */
  async function hideAndShow(before: ("list" | "question")[]) {
    const d = await start(chatOnly);
    if (before.length) await d.openList();
    if (before.includes("question")) {
      doc.activeElement = d.s.body; // a press gives no focus in every web view
      await d.click(t("playbook.start"));
    }
    await d.openMessages(); await d.click("v1 · before");
    d.s.close().focus();
    press("Escape"); await flush();
    expect(d.shown()).toBe(false);
    await d.s.open();
    const question = () => d.s.panel.querySelector("[role=dialog]");
    // The question has a Cancel of its own; the one of the text comes after it.
    const dropText = () => d.s.panel.all().filter(e => e.tag === "button" && e.textContent === chatLabels("en").cancel).at(-1)?.press();
    const escapeAt = async (place: string) => {
      if (place === "nowhere in the dialog") doc.activeElement = d.s.body;
      else if (place === "in the question") question()?.focus();
      else d.s.close().focus();
      press("Escape"); await flush();
    };
    return { ...d, question, dropText, escapeAt };
  }
  const places = ["on the Close button", "nowhere in the dialog"];

  it.each([...places, "in the question"])("messages end before the older cost question, pressed %s", async (place) => {
    const d = await hideAndShow(["question"]);
    d.dropText();
    await d.escapeAt(place);
    expect(d.messages()).toBeFalsy();
    expect(d.question()).not.toBeNull();
    await d.escapeAt(place);
    expect(d.question()).toBeNull();
    expect(d.list()).toBeDefined();
    await d.escapeAt("on the Close button");
    expect(d.list()).toBeUndefined();
    expect(d.shown()).toBe(true);
  });

  it.each([...places, "in the question"])("the text still on top hides the dialog again and ends nothing, pressed %s", async (place) => {
    const d = await hideAndShow(["question"]);
    await d.escapeAt(place);
    expect(d.shown()).toBe(false);
    expect(d.question()).not.toBeNull();
    expect(d.messages()).toBeTruthy();
  });

  it.each(places)("messages end before the older list, pressed %s", async (place) => {
    const d = await hideAndShow(["list"]);
    d.dropText();
    await d.escapeAt(place);
    expect(d.messages()).toBeFalsy();
    expect(d.list()).toBeDefined();
    await d.escapeAt(place);
    expect(d.list()).toBeUndefined();
    expect(d.shown()).toBe(true);
  });

  it.each(places)("a list opened afterwards ends before the messages, pressed %s", async (place) => {
    const d = await hideAndShow([]);
    await d.openList();
    await d.escapeAt(place);
    expect(d.list()).toBeUndefined();
    expect(d.messages()).toBeTruthy();
    expect(d.shown()).toBe(true);
  });

  it.each([...places, "in the question"])("a cost question asked afterwards ends before the messages and the list, pressed %s", async (place) => {
    const d = await hideAndShow(["list"]);
    await d.click(t("playbook.start"));
    await d.escapeAt(place);
    expect(d.question()).toBeNull();
    expect(d.messages()).toBeTruthy();
    expect(d.list()).toBeDefined();
    expect(d.shown()).toBe(true);
  });
});

it("a question over the whole page takes an Escape from nowhere, the inbox behind it stays", async () => {
  const s = setup();
  await s.open();
  doc.querySelector = (what: string) => what === ".approve-overlay" ? new El("div") : null;
  doc.activeElement = s.body;
  press("Escape");
  expect(s.panel.style.display).toBe("block");
});

it("closing the list ends an open cost question and nothing else, also with the keyboard nowhere", async () => {
  const d = await start(false);
  await d.openList(); await d.openMessages();
  await d.click(t("playbook.start"));
  doc.activeElement = d.s.body;
  await d.click(t("playbook.title")); // the list is drawn anew: its question ends by a key sent by code
  expect(d.s.panel.querySelector("[role=dialog]")).toBeNull();
  expect(d.messages()).toBeTruthy();
  expect(d.shown()).toBe(true);
});

it("an open inbox keeps the palette shut, a closed one does not", async () => {
  const s = setup();
  const page = { querySelectorAll: () => s.host.all().filter(e => e.attrs["aria-modal"] === "true")
    .map(e => ({ getClientRects: () => ({ length: e.style.display === "none" ? 0 : 1 }) })) };
  await s.open();
  expect(modalShown(page)).toBe(true);
  press("Escape");
  expect(modalShown(page)).toBe(false);
});

it("the workspace gives the inbox the shared focus helper", () => {
  expect(source.text).toContain("mountInbox(root, cfg, t, deps.persist, chatOnly, containDialog)");
});
