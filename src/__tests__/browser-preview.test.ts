import { afterEach, expect, it, vi } from "vitest";
import { createBrowserPane } from "../browser-pane";
import { makeT } from "../i18n";

class Stub {
  children: Stub[] = [];
  value = "";
  textContent = "";
  hidden = false;
  className = "";
  handlers = new Map<string, () => void>();
  setAttribute() {}
  addEventListener(event: string, handle: () => void) { this.handlers.set(event, handle); }
  append(...children: Stub[]) { this.children.push(...children); }
  replaceChildren() { this.children = []; }
  all(): Stub[] { return [this, ...this.children.flatMap(n => n.all())]; }
}
afterEach(() => vi.unstubAllGlobals());

async function fixture() {
  vi.stubGlobal("document", { createElement: () => new Stub() });
  const addToMessage = vi.fn();
  const dispatch = vi.fn(async (op: string) => ({ ok: true, value: op === "navigate" ? "https://first.invalid/" : "sample" }));
  const gate = vi.fn(async () => ({ ok: true as const, token: "fixture" }));
  const connect = vi.fn();
  const pane = createBrowserPane({
    t: makeT("en"), gate, addToMessage,
    invoke: async (cmd, args) => cmd === "browser_dispatch" ? dispatch((args?.action as { op: string }).op) : cmd === "browser_launch" ? { cdpUrl: "fixture", stopEpoch: "7" } : connect(args),
    parse: () => ({ title: "Example", body: { textContent: "sample" }, querySelectorAll: () => [] }) as unknown as Document,
  });
  const root = pane.element as unknown as Stub;
  const result = root.all().find(n => n.className === "bp-result")!;
  const input = root.all().find(n => n.className.includes("bp-url"))!;
  const add = () => result.all().find(n => n.textContent === "Add to message")!.handlers.get("click")!;
  await pane.open();
  return { pane, connect, input, result, add, addToMessage, dispatch, gate };
}

it("never labels a page with a typed but unvisited URL", async () => {
  const f = await fixture();
  f.input.value = "https://unvisited.invalid/";
  await f.pane.read();
  f.add()();
  expect(f.addToMessage.mock.calls[0][0]).not.toContain("unvisited.invalid");
});

it.each(["reconnect", "navigate", "failed read"])("retires previous page text and actions on %s", async action => {
  const f = await fixture();
  f.input.value = "https://first.invalid/";
  await f.pane.go();
  await f.pane.read();
  const old = f.add();
  if (action === "reconnect") await f.pane.open();
  if (action === "navigate") await f.pane.go();
  if (action === "failed read") {
    f.dispatch.mockRejectedValueOnce(new Error("offline"));
    await f.pane.read();
  }
  expect(f.result.hidden).toBe(true);
  expect(f.result.children).toHaveLength(0);
  old();
  expect(f.addToMessage).not.toHaveBeenCalled();
});

it("does not mix a pending navigation with another read", async () => {
  const f = await fixture();
  f.input.value = "https://first.invalid/";
  let finish!: () => void;
  f.gate.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ ok: true, token: "fixture" });
  }));
  const pending = f.pane.go();
  await f.pane.read();
  expect(f.gate).toHaveBeenCalledOnce();
  finish();
  await pending;
  await f.pane.read();
  f.add()();
  expect(f.input.value).toBe("https://first.invalid/");
  expect(f.addToMessage.mock.calls[0][0]).toContain('url=""');
});

it.each(["reset", "dispose"] as const)("retires pending approval on %s without dispatching", async method => {
  const f = await fixture();
  let finish!: () => void;
  f.gate.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ ok: true, token: "fixture" });
  }));
  const pending = f.pane.read();
  f.pane[method]();
  finish();
  await pending;
  expect(f.dispatch).not.toHaveBeenCalled();
  expect(f.result.hidden).toBe(true);
  await f.pane.open();
  await f.pane.read();
  expect(f.dispatch).toHaveBeenCalledTimes(method === "reset" ? 1 : 0);
});

it("does not attribute a DOM read to the last navigation after external browsing", async () => {
  const f = await fixture();
  f.input.value = "https://first.invalid/";
  await f.pane.go();
  f.dispatch.mockResolvedValueOnce({ ok: true, value: "<body>another document</body>" });
  await f.pane.read();
  f.add()();
  expect(f.addToMessage.mock.calls[0][0]).toContain('url=""');
});

it("ignores a late DOM response after Stop and reopen", async () => {
  const f = await fixture();
  let finish!: () => void;
  f.dispatch.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ ok: true, value: "old document" });
  }));
  const pending = f.pane.read();
  await vi.waitFor(() => expect(f.dispatch).toHaveBeenCalledOnce());
  f.pane.reset();
  await f.pane.open();
  finish();
  await pending;
  expect(f.result.hidden).toBe(true);
  expect(f.result.children).toHaveLength(0);
});

it("binds the queued connection to the native launch generation", async () => {
  const f = await fixture();
  expect(f.connect).toHaveBeenCalledWith(expect.objectContaining({ cdpUrl: "fixture", stopEpoch: "7" }));
});
