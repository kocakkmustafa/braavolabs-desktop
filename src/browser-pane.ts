/**
 * The Braavo browser pane (plan 5.1): a Chromium with the app's own profile, driven over
 * the governed CDP host. Every navigate and read goes through `governedBrowser` (approval
 * gate + audit); the host re-checks the URL policy (~/.braavo/browser.json) and private
 * addresses before it spends the token. A page read here is untrusted: its text is shown
 * under an "untrusted" label and, when added to a message, fenced the same way the
 * daemon fences pages for agents.
 */
import { isolated } from "./bidi";
import { governedBrowser, type BrowserAction, type BrowserDriver, type BrowserResult, type GateFn } from "./browser";
import type { Translator } from "./i18n";

export type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

export const PAGE_TEXT_MAX = 20_000;
const BLOCKS = "p,div,li,dt,dd,tr,h1,h2,h3,h4,h5,h6,section,article,header,footer,nav,main,aside,blockquote,pre,table,ul,ol,figcaption";

/** Visible text of a page's HTML: no scripts, styles, templates or hidden elements (a common injection carrier). */
export function pageText(html: string, parse: (html: string) => Document = h => new DOMParser().parseFromString(h, "text/html")): { title: string; text: string } {
  const doc = parse(html);
  doc.querySelectorAll("script,style,noscript,template,svg,head,[hidden],[aria-hidden='true']").forEach(n => n.remove());
  doc.querySelectorAll<HTMLElement>("[style]").forEach(n => {
    if (/display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0/i.test(n.getAttribute("style") ?? "")) n.remove();
  });
  const title = parse(html).title.replace(/\s+/g, " ").trim().slice(0, 200);
  // A parsed document is never laid out, so innerText has no line breaks: mark block ends by hand.
  doc.querySelectorAll("br").forEach(n => n.replaceWith(doc.createTextNode("\n")));
  doc.querySelectorAll(BLOCKS).forEach(n => n.append(doc.createTextNode("\n")));
  const text = (doc.body?.textContent ?? "")
    .replace(/[​-‏‪-‮⁠-⁤﻿]/g, "")
    .split("\n").map(l => l.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
  return { title, text };
}

/** Same fence as the daemon's agent browser; a fake closing tag inside the page cannot end it. */
export function fenceUntrusted(url: string, title: string, text: string): string {
  const attr = (s: string) => s.replace(/[<>"&\n\r]/g, " ");
  const body = text.slice(0, PAGE_TEXT_MAX).replace(/<\/?\s*untrusted_web_content/gi, "[untrusted_web_content]");
  return `<untrusted_web_content url="${attr(url)}" title="${attr(title)}">\n${body}${text.length > PAGE_TEXT_MAX ? "\n… (cut)" : ""}\n</untrusted_web_content>`;
}

export function tauriBrowserDriver(invoke: Invoke): BrowserDriver {
  return {
    async dispatch(action: BrowserAction, token: string): Promise<BrowserResult> {
      return (await invoke("browser_dispatch", { token, action, ts: Date.now() })) as BrowserResult;
    },
  };
}

export interface BrowserPaneDeps {
  t: Translator;
  invoke: Invoke;
  gate: GateFn;
  stopping?: () => boolean;
  /** Put text into the chat composer (the user still sends it). */
  addToMessage(text: string): void;
  parse?: (html: string) => Document;
}

export function createBrowserPane(deps: BrowserPaneDeps) {
  const { t, invoke } = deps;
  const driver = tauriBrowserDriver(invoke);
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };

  const root = el("section", "bp-root");
  root.append(el("div", "rail-section-label", t("browser.title")), el("p", "cp-hint", t("browser.note")));
  root.append(el("p", "cp-hint", t("browser.sessionProfile")));
  const openBtn = el("button", "set-btn", t("browser.open"));
  const urlInput = el("input", "company-input bp-url") as HTMLInputElement;
  urlInput.type = "url"; urlInput.placeholder = "https://"; urlInput.setAttribute("aria-label", t("browser.url")); urlInput.dir = "ltr";
  const goBtn = el("button", "set-btn", t("browser.go"));
  const readBtn = el("button", "set-btn", t("browser.read"));
  const status = el("div", "cp-sub"); status.setAttribute("role", "status");
  const result = el("div", "bp-result"); result.hidden = true;
  const row = el("div", "cp-inline");
  row.append(openBtn, urlInput, goBtn, readBtn);
  root.append(row, status, result);

  let connected = false;
  let busy = false;
  let disposed = false;
  let revision = 0;
  const syncButtons = () => {
    openBtn.disabled = busy || disposed;
    goBtn.disabled = readBtn.disabled = busy || !connected || disposed;
  };
  syncButtons();
  const retire = () => {
    revision++;
    result.hidden = true;
    result.replaceChildren();
  };
  const reset = () => {
    retire();
    connected = false;
    busy = false;
    status.textContent = "";
    syncButtons();
  };
  const begin = () => {
    retire();
    busy = true;
    syncButtons();
    const started = revision;
    const current = () => started === revision;
    const guarded: BrowserDriver = {
      dispatch: (action, token) => current() ? driver.dispatch(action, token) : Promise.resolve({ ok: false }),
    };
    return { current, guarded, finish() { if (current()) { busy = false; syncButtons(); } } };
  };
  const say = (text: string, error = false) => { status.textContent = text; status.className = error ? "cp-error" : "cp-sub"; };
  const message = (e: unknown) => String(e instanceof Error ? e.message : e).slice(0, 300);

  const open = async () => {
    if (busy || disposed || deps.stopping?.()) return;
    const { current, finish } = begin();
    connected = false;
    say(t("browser.opening"));
    try {
      const { cdpUrl, stopEpoch } = await invoke("browser_launch", { ts: Date.now() }) as {
        cdpUrl: string;
        stopEpoch: string;
      };
      if (!current()) return;
      await invoke("browser_connect", { cdpUrl, stopEpoch, ts: Date.now() });
      if (!current()) return;
      connected = true; say(t("browser.connected"));
    } catch (e) { if (current()) say(t("browser.failed", { detail: isolated(message(e)) }), true); }
    finally { finish(); }
  };

  const go = async () => {
    const url = urlInput.value.trim();
    if (!connected || !url || busy || disposed || deps.stopping?.()) return;
    const { current, guarded, finish } = begin();
    say(t("browser.working"));
    try {
      const out = await governedBrowser({ op: "navigate", url }, deps.gate, guarded);
      if (!current()) return;
      if (!out.ok) { say(out.reason, true); return; }
      if (!out.result.ok) { say(t("browser.failed", { detail: isolated(out.result.error ?? "") }), true); return; }
      const currentUrl = typeof out.result.value === "string" ? out.result.value : url;
      if (urlInput.value.trim() === url) urlInput.value = currentUrl;
      say(t("browser.loaded", { url: currentUrl }));
    } catch (e) { if (current()) say(t("browser.failed", { detail: isolated(message(e)) }), true); }
    finally { finish(); }
  };

  const read = async () => {
    if (!connected || busy || disposed || deps.stopping?.()) return;
    const { current, guarded, finish } = begin();
    say(t("browser.working"));
    try {
      const out = await governedBrowser({ op: "read", what: "dom" }, deps.gate, guarded);
      if (!current()) return;
      if (!out.ok) { say(out.reason, true); return; }
      if (!out.result.ok || typeof out.result.value !== "string") { say(t("browser.failed", { detail: isolated(out.result.error ?? "") }), true); return; }
      const page = pageText(out.result.value, deps.parse);
      // DOM reads carry no verified URL. Chromium may have navigated independently.
      result.replaceChildren();
      const badge = el("span", "bp-untrusted mono", t("browser.untrusted"));
      const head = el("div", "cp-row-between");
      const add = el("button", "set-btn", t("browser.addToMessage"));
      add.addEventListener("click", () => {
        if (current()) deps.addToMessage(fenceUntrusted("", page.title, page.text));
      });
      head.append(el("div", "company-name", page.title), add);
      const body = el("pre", "bp-text");
      body.textContent = page.text.slice(0, 6_000) + (page.text.length > 6_000 ? "\n…" : "");
      result.append(badge, head, body);
      result.hidden = false;
      say(t("browser.readDone", { chars: String(page.text.length) }));
    } catch (e) { if (current()) say(t("browser.failed", { detail: isolated(message(e)) }), true); }
    finally { finish(); }
  };

  openBtn.addEventListener("click", () => void open());
  goBtn.addEventListener("click", () => void go());
  readBtn.addEventListener("click", () => void read());
  urlInput.addEventListener("keydown", e => { if (e.key === "Enter" && !e.isComposing) void go(); });
  return { element: root, open, go, read, reset, dispose() { disposed = true; reset(); } };
}
