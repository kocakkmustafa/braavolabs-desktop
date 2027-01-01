import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_OLLAMA_HOST as host, ollamaChat } from "../local";
import { localModels, mountLocalModels } from "../local-models";
import { makeT } from "../i18n";

const table = vi.hoisted(() => [] as unknown[]);
vi.mock("../tool-call-table", () => ({ TOOL_CALL_TABLE: table }));
const model = "fixture:1.5b";
const ok = (data: unknown) => ({ ok: true, json: async () => data });
const options = (fetchImpl = vi.fn()) => ({ host, fetchImpl, signal: new AbortController().signal });
afterEach(() => { table.length = 0; vi.unstubAllGlobals(); });

it.each(["https://remote.invalid", "http://localhost:11434@remote.invalid", "http://localhost:8080", "http://localhost:11434/path"])("refuses %s without fetching", async url => {
  const o = options();
  await expect(localModels({ ...o, host: url }, model)).rejects.toThrow();
  expect(o.fetchImpl).not.toHaveBeenCalled();
});

it.each(["", "name", "registry.invalid/m:1", "model:cloud", "model:1-cloud", "../m:1", "a b:1", "m:1?x", "a:1\n"])("rejects unsafe or ambiguous tag %j", async tag => {
  const o = options();
  await expect(localModels(o, tag)).rejects.toThrow();
  expect(o.fetchImpl).not.toHaveBeenCalled();
});

it.each([{ status: "pulling" }, { status: "success", error: "private" }, null])("requires a final successful response", async data => {
  const o = options(vi.fn().mockResolvedValue(ok(data)));
  await expect(localModels(o, model)).rejects.toThrow();
  expect(o.fetchImpl).toHaveBeenCalledOnce();
});

it("does not report success without local readback or for a remote model", async () => {
  const o = options(vi.fn().mockResolvedValueOnce(ok({ status: "success" })).mockResolvedValueOnce(
    ok({ models: [{ name: model, remote_host: "elsewhere" }, { name: "other:latest" }] })));
  await expect(localModels(o, model)).rejects.toThrow("not installed");
});

class Node {
  children: Node[] = [];
  style = {};
  value = "";
  textContent = "";
  disabled = false;
  focus = vi.fn();
  handlers: Record<string, () => void> = {};
  constructor(public tag: string) {}
  setAttribute() {}
  append(...items: Node[]) { this.children.push(...items); }
  replaceChildren(...items: Node[]) { this.children = items; }
  addEventListener(event: string, fn: () => void) { this.handlers[event] = fn; }
  child(tag: string) { return this.children.find(n => n.tag === tag)!; }
}
const t = makeT("en");
function panel(fetchImpl = vi.fn(), current = () => true, memory?: () => Promise<unknown>) {
  vi.stubGlobal("localStorage", { getItem: (key: string) => key === "bv.flags.localModels" ? "1" : null });
  vi.stubGlobal("document", { createElement: (tag: string) => new Node(tag) });
  const input = new Node("input");
  const view = mountLocalModels(t, input as unknown as HTMLInputElement, current, fetchImpl, memory)!;
  view.show(true);
  return { view, root: view.element as unknown as Node, input };
}

it("stays disabled without opt-in", () => {
  vi.stubGlobal("localStorage", { getItem: () => null });
  expect(mountLocalModels(t, {} as HTMLInputElement, () => true)).toBeNull();
});

it("moves from an empty list through explicit download, verified selection and a keyless chat", async () => {
  const fetchImpl = vi.fn().mockResolvedValueOnce(ok({ models: [] })).mockResolvedValueOnce(ok({ status: "success" }))
    .mockResolvedValueOnce(ok({ models: [{ name: model }] })).mockResolvedValueOnce(ok({ model, message: { content: "hello" } }));
  const { root, input } = panel(fetchImpl);
  expect(fetchImpl).not.toHaveBeenCalled();
  root.child("button").handlers.click();
  await vi.waitFor(() => expect(root.child("input")).toBeDefined());
  expect(root.child("span").textContent).toContain(t("models.empty"));
  const tag = root.child("input"), button = root.child("button");
  expect(button.disabled).toBe(true);
  tag.value = model; tag.handlers.input();
  expect(button.disabled).toBe(false);
  expect(fetchImpl).toHaveBeenCalledOnce();
  button.handlers.click(); button.handlers.click();
  await vi.waitFor(() => expect(root.child("select")).toBeDefined());
  expect(fetchImpl).toHaveBeenCalledTimes(3);
  expect(fetchImpl.mock.calls[1]).toEqual([host + "/api/pull", expect.objectContaining({
    method: "POST", credentials: "omit", redirect: "error", body: JSON.stringify({ model, stream: false }),
  })]);
  expect(input.value).toBe("");
  const select = root.child("select"); select.value = model; select.handlers.change();
  expect(input.value).toBe(model);
  expect((await ollamaChat(host, input.value, "hi", { fetchImpl })).content).toBe("hello");
  expect(fetchImpl.mock.calls[3][0]).toBe(host + "/api/chat");
});

it.each(["cancel", "switch", "stop", "owner"])("ignores a late download after %s", async reason => {
  let current = true;
  let finish!: (value: ReturnType<typeof ok>) => void; const pending = new Promise<ReturnType<typeof ok>>(resolve => { finish = resolve; });
  const fetchImpl = vi.fn().mockResolvedValueOnce(ok({ models: [] })).mockReturnValueOnce(pending);
  const { view, root, input } = panel(fetchImpl, () => current);
  root.child("button").handlers.click();
  await vi.waitFor(() => expect(root.child("input")).toBeDefined());
  const tag = root.child("input"); tag.value = model; tag.handlers.input();
  root.child("button").handlers.click();
  if (reason === "owner") current = false;
  else if (reason === "stop") view.reset();
  else if (reason === "switch") view.show(false);
  else root.child("button").handlers.click();
  finish(ok({ status: "success" }));
  await new Promise(resolve => setImmediate(resolve));
  expect(input.value).toBe("");
  expect(root.child("select")).toBeUndefined();
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});

it("hides remote aliases without offering to overwrite them, even on an empty local list", async () => {
  const fetchImpl = vi.fn().mockResolvedValue(ok({ models: [{ name: model, remote_host: "remote.invalid" }] }));
  const { root } = panel(fetchImpl);
  root.child("button").handlers.click();
  await vi.waitFor(() => expect(root.child("input")).toBeDefined());
  expect(root.child("select")).toBeUndefined();
  const tag = root.child("input"); tag.value = model; tag.handlers.input();
  expect(root.child("button").disabled).toBe(true);
  root.child("button").handlers.click();
  expect(fetchImpl).toHaveBeenCalledOnce();
});

it("checks fit on explicit request only, without selecting a model", async () => {
  const fetchImpl = vi.fn().mockResolvedValueOnce(ok({ models: [{ name: model, size: 2 ** 30 }] }))
    .mockResolvedValueOnce(ok({ capabilities: ["completion", "tools"] }));
  const memory = vi.fn(async () => 2 ** 31);
  const { root, input } = panel(fetchImpl, () => true, memory);
  root.child("button").handlers.click();
  await vi.waitFor(() => expect(root.child("select")).toBeDefined());
  expect(memory).not.toHaveBeenCalled();
  await root.child("button").handlers.click();
  expect(root.child("span").textContent).toContain(model);
  expect(root.child("select").children[1].textContent).toContain("Tools declared");
  expect(input.value).toBe("");
  expect(fetchImpl.mock.calls[1][0]).toBe(host + "/api/show");
});

it.each([
  ["passed", "a".repeat(64), "a".repeat(64), 1],
  ["failed", "a".repeat(64), "a".repeat(64), 1],
  ["passed", "a".repeat(64), "b".repeat(64), 1],
  ["passed", "a".repeat(64), "a".repeat(64), 2],
] as const)("shows a run result (%s) only for the one installed model with the run digest", async (result, ran, digest, entries) => {
  table.push({ model, digest: ran, runtime: "0.0.0", testedOn: "2027-01-01", result });
  const entry = { name: model, size: 2 ** 30, digest };
  const fetchImpl = vi.fn().mockResolvedValueOnce(ok({ models: Array(entries).fill(entry) }))
    .mockResolvedValue(ok({ capabilities: ["completion", "tools"] }));
  const { root } = panel(fetchImpl, () => true, async () => 2 ** 31);
  root.child("button").handlers.click();
  await vi.waitFor(() => expect(root.child("select")).toBeDefined());
  await root.child("button").handlers.click();
  const text = root.child("select").children[1].textContent;
  expect(text).toContain("Tools declared");
  if (ran === digest && entries === 1) expect(text).toContain(t(`models.toolCalls.${result}`));
  else expect(text).not.toContain("tool-call test");
});
