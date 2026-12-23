import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSourcesPanel, outsidePrograms } from "../computer-sources";
import type { Translator } from "../i18n";

// The words themselves are checked by the i18n tests.
const t = ((key: string, params?: Record<string, unknown>) => (params ? `${key} ${Object.values(params).join(" ")}` : key)) as unknown as Translator;
/** Just enough of the page: the suite runs without a DOM. */
class NodeStub {
  children: NodeStub[] = [];
  attributes = new Map<string, string>();
  handlers = new Map<string, (e: unknown) => void>();
  disabled = false; className = ""; type = ""; placeholder = ""; dir = "";
  private own = ""; private typed?: string;
  constructor(readonly tag: string) {}
  get value(): string { return this.typed ?? (this.tag === "select" ? this.children[0]?.value : undefined) ?? ""; }
  set value(v: string) { this.typed = v; }
  get textContent(): string { return this.own + this.children.map(c => c.textContent).join("\n"); }
  set textContent(v: string) { this.own = v; this.children = []; }
  append(...nodes: NodeStub[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: NodeStub[]) { this.own = ""; this.children = nodes; }
  setAttribute(name: string, v: string) { this.attributes.set(name, v); }
  addEventListener(name: string, fn: (e: unknown) => void) { this.handlers.set(name, fn); }
  click() { if (!this.disabled) this.handlers.get("click")?.({}); }
  all(): NodeStub[] { return [this, ...this.children.flatMap(n => n.all())]; }
}
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const SDK = { id: "1", kind: "sdk", label: "Agent SDK" };

function setup(over: Record<string, (args?: Record<string, unknown>) => unknown> = {}) {
  const host: typeof over = {
    computer_external_sources: () => [SDK],
    computer_external_add: args => ({ source: { id: "2", ...args }, token: "bvx_secret", socket: "/home/ask.sock" }),
    computer_external_remove: () => undefined,
    ...over,
  };
  const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => host[cmd]?.(args));
  const copy = vi.fn(async () => undefined);
  const panel = createSourcesPanel({ t, invoke, copy, steps: false });
  const root = panel.element as unknown as NodeStub;
  const button = (label: string) => root.all().find(n => n.tag === "button" && (n.textContent === label || n.attributes.get("aria-label") === label))!;
  const name = root.all().find(n => n.tag === "input")!;
  return { panel, invoke, copy, button, name, text: () => root.textContent };
}
beforeEach(() => { vi.stubGlobal("document", { createElement: (tag: string) => new NodeStub(tag) }); });
afterEach(() => { vi.unstubAllGlobals(); });

describe("programs the user lets ask", () => {
  it("shows them, and nothing can be added before the list was read", async () => {
    const s = setup();
    expect(s.button("computer.outside.add").disabled).toBe(true);
    await s.panel.refresh();
    expect(s.text()).toContain("SDK · Agent SDK");
    expect(s.button("computer.outside.add").disabled).toBe(false);
  });

  it("a list that cannot be read is said, never shown as empty", async () => {
    const s = setup({ computer_external_sources: () => { throw new Error("broken"); } });
    await s.panel.refresh();
    expect(s.text()).toContain("computer.outside.listFailed");
    expect(s.text()).not.toContain("computer.outside.none");
    expect(s.button("computer.outside.add").disabled).toBe(true);
    expect(() => outsidePrograms(null)).toThrow();
  });

  it("shows a new key once and takes it off the page again", async () => {
    const s = setup();
    await s.panel.refresh();
    s.name.value = " My tool ";
    s.button("computer.outside.add").click();
    await flush();
    expect(s.invoke).toHaveBeenCalledWith("computer_external_add", { kind: "sdk", label: "My tool" });
    expect(s.text()).toContain("bvx_secret");
    expect(s.text()).toContain("SDK · My tool");
    s.button("computer.outside.copy: computer.outside.key").click();
    await flush();
    expect(s.copy).toHaveBeenCalledWith("bvx_secret");
    s.button("computer.outside.hide").click();
    expect(s.text()).not.toContain("bvx_secret");
    s.name.value = "Second";
    s.button("computer.outside.add").click();
    await flush();
    s.panel.dispose();
    expect(s.text()).not.toContain("bvx_secret");
  });

  it("says why a program could not be added", async () => {
    for (const [message, key] of [["invalid name", "badName"], ["name in use", "inUse"], ["too many outside programs", "full"], ["disk", "listFailed"]]) {
      const s = setup({ computer_external_add: () => { throw new Error(message); } });
      await s.panel.refresh();
      s.name.value = "x";
      s.button("computer.outside.add").click();
      await flush();
      expect(s.text()).toContain(`computer.outside.${key}`);
      expect(s.name.value).toBe("x");
    }
  });

  it("removes one, and keeps it on the list when that failed", async () => {
    const s = setup();
    await s.panel.refresh();
    s.button("computer.outside.removeNamed Agent SDK").click();
    await flush();
    expect(s.invoke).toHaveBeenCalledWith("computer_external_remove", { id: "1" });
    expect(s.text()).toContain("computer.outside.none");
    const f = setup({ computer_external_remove: () => { throw new Error("disk"); } });
    await f.panel.refresh();
    f.button("computer.outside.removeNamed Agent SDK").click();
    await flush();
    expect(f.text()).toContain("SDK · Agent SDK");
  });
});
