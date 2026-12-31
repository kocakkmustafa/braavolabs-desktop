/**
 * A small screen for the journey tests: enough of a DOM for the real app to mount in the node test
 * environment, and helpers that act as a person does (only what is shown and enabled can be used).
 * It does not lay out or paint: what only a real window shows is checked by a person.
 */
import { vi } from "vitest";

type Listener = (event: any) => void;

class Target {
  private listeners = new Map<string, Set<Listener>>();
  addEventListener(type: string, listener: Listener) {
    const set = this.listeners.get(type) ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, listener: Listener) { this.listeners.get(type)?.delete(listener); }
  run(event: any) {
    for (const listener of [...(this.listeners.get(event.type) ?? [])]) listener.call(this, event);
    (this as any)[`on${event.type}`]?.(event);
  }
  dispatchEvent(event: any) { emit(this, event.type, { key: event.key }); return true; }
}

function emit(target: any, type: string, extra: Record<string, unknown> = {}, bubbles = true) {
  let stopped = false;
  const event = {
    type, target, currentTarget: target, isTrusted: true, defaultPrevented: false, repeat: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { stopped = true; },
    stopImmediatePropagation() { stopped = true; },
    ...extra,
  };
  for (let node = target; node && !stopped; node = bubbles ? node.parentNode : null) {
    event.currentTarget = node;
    node.run(event);
  }
  return event;
}

class TextNode extends Target {
  parentNode: Element | null = null;
  constructor(public data: string) { super(); }
  get textContent() { return this.data; }
  set textContent(value: string) { this.data = value; }
  remove() { this.parentNode?.removeChild(this); }
}

type Child = Element | TextNode;

export class Element extends Target {
  parentNode: Element | null = null;
  childNodes: Child[] = [];
  attributes: Record<string, string> = {};
  style: any = { setProperty(name: string, value: string) { this[name] = value; }, removeProperty(name: string) { delete this[name]; } };
  dataset: Record<string, string> = {};
  type = "";
  placeholder = "";
  private chosen: string | undefined;
  checked = false;
  disabled = false;
  scrollTop = 0; scrollHeight = 0; scrollWidth = 0; clientHeight = 0; clientWidth = 0; offsetHeight = 0; offsetWidth = 0;
  selectionStart = 0; selectionEnd = 0;
  readonly validity = { valueMissing: false, typeMismatch: false };
  readonly tagName: string;

  constructor(tag: string) { super(); this.tagName = tag.toUpperCase(); }

  /** A select shows its first option until another is chosen. */
  get value(): string {
    if (this.tagName !== "SELECT") return this.chosen ?? "";
    const options = this.children.map((o) => o.value);
    return this.chosen !== undefined && options.includes(this.chosen) ? this.chosen : options[0] ?? "";
  }
  set value(value: string) { this.chosen = String(value); }
  get selectedOptions() { return this.children.filter((o) => o.value === this.value).slice(0, 1); }
  get className() { return this.attributes.class ?? ""; }
  set className(value: string) { this.attributes.class = value; }
  get id() { return this.attributes.id ?? ""; }
  set id(value: string) { this.attributes.id = value; }
  get hidden() { return "hidden" in this.attributes; }
  set hidden(value: boolean) { if (value) this.attributes.hidden = ""; else delete this.attributes.hidden; }
  get open() { return "open" in this.attributes; }
  set open(value: boolean) { if (value) this.attributes.open = ""; else delete this.attributes.open; }
  get tabIndex() { return Number(this.attributes.tabindex ?? 0); }
  set tabIndex(value: number) { this.attributes.tabindex = String(value); }
  get classList() {
    const read = () => this.className.split(/\s+/).filter(Boolean);
    const write = (names: string[]) => { this.className = names.join(" "); };
    return {
      contains: (name: string) => read().includes(name),
      add: (...names: string[]) => write([...new Set([...read(), ...names])]),
      remove: (...names: string[]) => write(read().filter((n) => !names.includes(n))),
      toggle: (name: string, force?: boolean) => {
        const on = force ?? !read().includes(name);
        write(on ? [...new Set([...read(), name])] : read().filter((n) => n !== name));
        return on;
      },
    };
  }

  setAttribute(name: string, value: unknown) {
    this.attributes[name] = String(value);
    if (name === "value") this.value = String(value);
    if (name === "disabled") this.disabled = true;
  }
  getAttribute(name: string) { return this.attributes[name] ?? null; }
  hasAttribute(name: string) { return name in this.attributes; }
  removeAttribute(name: string) { delete this.attributes[name]; if (name === "disabled") this.disabled = false; }
  toggleAttribute(name: string, force = !this.hasAttribute(name)) { if (force) this.setAttribute(name, ""); else this.removeAttribute(name); return force; }

  get children() { return this.childNodes.filter((n): n is Element => n instanceof Element); }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild(): Child | null { return this.childNodes.at(-1) ?? null; }
  get firstElementChild() { return this.children[0] ?? null; }
  get lastElementChild(): Element | null { return this.children.at(-1) ?? null; }
  get childElementCount() { return this.children.length; }
  get parentElement() { return this.parentNode; }
  get nextElementSibling() { const all = this.parentNode?.children ?? []; return all[all.indexOf(this) + 1] ?? null; }
  get previousElementSibling() { const all = this.parentNode?.children ?? []; return all[all.indexOf(this) - 1] ?? null; }
  get nextSibling() { const all = this.parentNode?.childNodes ?? []; return all[all.indexOf(this) + 1] ?? null; }

  private adopt(nodes: (Child | string)[]): Child[] {
    return nodes.map((n) => {
      const node = typeof n === "string" ? new TextNode(n) : n;
      node.remove();
      node.parentNode = this;
      return node;
    });
  }
  append(...nodes: (Child | string)[]) { this.childNodes.push(...this.adopt(nodes)); }
  appendChild(node: Child) { this.append(node); return node; }
  prepend(...nodes: (Child | string)[]) { this.childNodes.unshift(...this.adopt(nodes)); }
  insertBefore(node: Child, before: Child | null) {
    const [added] = this.adopt([node]);
    const at = before ? this.childNodes.indexOf(before) : -1;
    this.childNodes.splice(at < 0 ? this.childNodes.length : at, 0, added!);
    return node;
  }
  removeChild(node: Child) {
    // What leaves the page takes the keyboard with it.
    const d = (globalThis as any).document;
    if (d && node instanceof Element && node.contains(d.activeElement)) d.activeElement = d.body;
    this.childNodes.splice(this.childNodes.indexOf(node), 1);
    node.parentNode = null;
    return node;
  }
  replaceChildren(...nodes: (Child | string)[]) { for (const n of [...this.childNodes]) this.removeChild(n); this.append(...nodes); }
  remove() { this.parentNode?.removeChild(this); }
  replaceWith(...nodes: (Child | string)[]) {
    const parent = this.parentNode;
    if (!parent) return;
    const at = parent.childNodes.indexOf(this);
    const added = parent.adopt(nodes);
    parent.childNodes.splice(at, 1, ...added);
    this.parentNode = null;
  }
  before(...nodes: (Child | string)[]) { const p = this.parentNode; if (p) p.childNodes.splice(p.childNodes.indexOf(this), 0, ...p.adopt(nodes)); }
  after(...nodes: (Child | string)[]) { const p = this.parentNode; if (p) p.childNodes.splice(p.childNodes.indexOf(this) + 1, 0, ...p.adopt(nodes)); }
  insertAdjacentElement(where: string, node: Element) { if (where === "afterend") this.after(node); else if (where === "beforebegin") this.before(node); else if (where === "afterbegin") this.prepend(node); else this.append(node); return node; }

  get textContent(): string { return this.childNodes.map((n) => n.textContent).join(""); }
  set textContent(value: string) { this.replaceChildren(...(value === "" || value == null ? [] : [String(value)])); }
  get innerText() { return this.textContent; }
  set innerHTML(value: string) {
    if (value !== "") throw new Error("journey screen: markup strings are not supported");
    this.replaceChildren();
  }

  get isConnected(): boolean { return this.tagName === "HTML" || !!this.parentNode?.isConnected; }
  contains(node: unknown): boolean { for (let n = node as any; n; n = n.parentNode) if (n === this) return true; return false; }
  getClientRects() { return shown(this) ? [{}] : []; }
  getBoundingClientRect() { return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 }; }
  scrollIntoView() {}
  scrollTo() {}
  setSelectionRange(start: number, end: number) { this.selectionStart = start; this.selectionEnd = end; }
  select() {}
  focus() { (globalThis as any).document.activeElement = this; }
  blur() { const d = (globalThis as any).document; if (d.activeElement === this) d.activeElement = d.body; }
  click() { if (!this.disabled) emit(this, "click"); }
  setCustomValidity() {}
  checkValidity() { return true; }
  reportValidity() { return true; }

  matches(selector: string): boolean { return selector.split(",").some((s) => matchesPath(this, s.trim())); }
  closest(selector: string): Element | null { for (let n: Element | null = this; n; n = n.parentNode) if (n.matches(selector)) return n; return null; }
  descendants(): Element[] { return this.children.flatMap((c) => [c, ...c.descendants()]); }
  querySelectorAll(selector: string) { return this.descendants().filter((n) => n.matches(selector)); }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
}

const PART = /(\*|^[a-z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:=["']?([^"'\]]*)["']?)?\]|:not\(([^)]*)\)|:(disabled|checked|scope)/giy;

function matchesOne(node: Element, compound: string): boolean {
  PART.lastIndex = 0;
  while (PART.lastIndex < compound.length) {
    const m = PART.exec(compound);
    if (!m) throw new Error(`journey screen: unsupported selector ${compound}`);
    const [, tag, id, cls, attr, value, not, pseudo] = m;
    if (tag && tag !== "*" && node.tagName !== tag.toUpperCase()) return false;
    if (id && node.id !== id) return false;
    if (cls && !node.classList.contains(cls)) return false;
    if (attr) {
      const actual = attr.startsWith("data-") ? node.attributes[attr] ?? node.dataset[attr.slice(5)] : node.attributes[attr];
      if (actual === undefined || (value !== undefined && actual !== value)) return false;
    }
    if (not !== undefined) {
      const inner = PART.lastIndex;
      const hit = matchesOne(node, not);
      PART.lastIndex = inner;
      if (hit) return false;
    }
    if (pseudo === "disabled" && !node.disabled) return false;
    if (pseudo === "checked" && !node.checked) return false;
  }
  return true;
}

function matchesPath(node: Element, selector: string): boolean {
  const parts = selector.replace(/\s*>\s*/g, " >").split(/\s+/);
  const match = (n: Element, i: number): boolean => {
    const child = parts[i]!.startsWith(">");
    if (!matchesOne(n, parts[i]!.replace(/^>/, ""))) return false;
    if (i === 0) return true;
    for (let p = n.parentNode; p; p = child ? null : p.parentNode) if (match(p, i - 1)) return true;
    return false;
  };
  return match(node, parts.length - 1);
}

/** Whether a person could see the element: in the page, not hidden, not inside a closed fold. */
export function shown(node: Element): boolean {
  if (!node.isConnected) return false;
  for (let n: Element | null = node; n; n = n.parentNode) {
    if (n.hidden || n.style.display === "none") return false;
    const p: Element | null = n.parentNode;
    if (p?.tagName === "DETAILS" && !p.open && n.tagName !== "SUMMARY") return false;
  }
  return true;
}

function storage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
    removeItem: (k: string) => { map.delete(k); },
    clear: () => map.clear(),
    key: (i: number) => [...map.keys()][i] ?? null,
    get length() { return map.size; },
  };
}

/** Put a fresh screen into the globals. `vi.unstubAllGlobals()` takes it away again. */
export function installScreen() {
  const html = new Element("html");
  const body = new Element("body");
  const root = new Element("div");
  root.id = "app";
  html.append(body);
  body.append(root);
  const doc = Object.assign(new Target(), {
    documentElement: html,
    body,
    head: new Element("head"),
    activeElement: body as Element,
    hidden: false,
    visibilityState: "visible",
    createElement: (tag: string) => new Element(tag),
    createElementNS: (_ns: string, tag: string) => new Element(tag),
    createTextNode: (text: string) => new TextNode(text),
    hasFocus: () => true,
    contains: (n: unknown) => html.contains(n),
    querySelector: (s: string) => html.querySelector(s),
    querySelectorAll: (s: string) => html.querySelectorAll(s),
    getElementById: (id: string) => html.querySelector(`#${id}`),
  });
  const win = new Target();
  const localStorage = storage();
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("addEventListener", win.addEventListener.bind(win));
  vi.stubGlobal("removeEventListener", win.removeEventListener.bind(win));
  vi.stubGlobal("localStorage", localStorage);
  vi.stubGlobal("sessionStorage", storage());
  vi.stubGlobal("navigator", { onLine: true, language: "en-US", languages: ["en-US"], userAgent: "journey-test", platform: "test" });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("MutationObserver", class { observe() {} disconnect() {} takeRecords() { return []; } });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => setTimeout(run, 0));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));

  /** Every element with this tag or class that a person can see now. */
  const all = (selector: string) => html.querySelectorAll(selector).filter(shown);
  const text = () => {
    const read = (node: Element): string => node.childNodes
      .map((c) => (c instanceof TextNode ? c.data : shown(c) ? read(c) + "\n" : ""))
      .join("");
    return read(body);
  };
  /** The one shown button with this label (its text or accessible name). */
  const button = (label: string | RegExp, within: Element = body) => {
    const found = within.querySelectorAll("button").filter((b) => {
      const name = b.getAttribute("aria-label") ?? b.textContent;
      return shown(b) && (typeof label === "string" ? name === label || b.textContent === label : label.test(name));
    });
    if (found.length !== 1) throw new Error(`${found.length} shown buttons for ${label}`);
    return found[0]!;
  };
  const click = (target: Element | string | RegExp, within?: Element) => {
    const node = target instanceof Element ? target : button(target, within);
    if (!shown(node)) throw new Error(`not shown: ${node.textContent}`);
    if (node.disabled) throw new Error(`disabled: ${node.textContent}`);
    node.focus();
    node.click();
  };
  const type = (field: Element, value: string) => {
    if (!shown(field) || field.disabled) throw new Error("the field cannot be typed into");
    field.focus();
    field.value = value;
    emit(field, "input");
    emit(field, "change");
  };
  const press = (field: Element, key: string) => emit(field, "keydown", { key, shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, isComposing: false });
  /** A pointer goes down on the element; the returned release gives the click where the element still is. */
  const pointer = (node: Element) => {
    emit(node, "pointerdown");
    node.focus();
    return () => { emit(win, "pointerup"); if (shown(node)) node.click(); };
  };
  /** The window comes to the front. */
  const comeBack = () => { emit(win, "focus"); };
  return { root, body, all, text, button, click, type, press, pointer, comeBack, localStorage };
}

export type Screen = ReturnType<typeof installScreen>;
