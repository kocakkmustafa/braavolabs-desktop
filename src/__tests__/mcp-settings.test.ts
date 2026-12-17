import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { expect, it, vi } from "vitest";
import { parseArgsInput } from "../mcp";

const source = ts.createSourceFile("ui.ts", readFileSync(new URL("../ui.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const section = source.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === "renderMcpSection")!;
const code = ts.transpileModule(section.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

class Stub {
  children: Stub[] = [];
  style = {};
  value = "";
  disabled = false;
  handlers = new Map<string, (event?: unknown) => void>();
  constructor(readonly tag: string, readonly cls: string, public textContent = "") {}
  setAttribute() {}
  append(...nodes: Stub[]) { this.children.push(...nodes); }
  set innerHTML(_value: string) { this.children = []; }
  addEventListener(name: string, handler: (event?: unknown) => void) { this.handlers.set(name, handler); }
  all(): Stub[] { return [this, ...this.children.flatMap(c => c.all())]; }
  click() { this.handlers.get("click")!(); }
}

const saved = { fixture: { command: "synthetic", args: [] as string[] } };
function fixture(listServers = vi.fn(async () => saved)) {
  const gate = vi.fn(async () => ({ ok: true, token: "synthetic" }));
  const gov = { reject: vi.fn(async () => {}), settle: vi.fn(async () => {}) };
  const mcp = {
    capabilities: vi.fn(async () => ({ launchEnabled: true })),
    listTools: vi.fn(async () => [{ name: "fixture-tool" }]),
    prepareCall: vi.fn(async () => ({ actionId: "id", decision: "require-approval" })),
    executeCall: vi.fn(() => new Promise<void>(() => {})),
    listServers, addServer: vi.fn(async () => {}), removeServer: vi.fn(async () => {}),
  };
  const render = runInNewContext(code + ";renderMcpSection", {
    stopsRunning: 0, stopEpoch: 0, gateForToken: gate, formatNumber: String,
    parseToolArgs: () => ({ ok: true, value: {} }),
    parseArgsInput, ltr: (node: Stub) => node,
    el: (tag: string, cls: string, text?: string) => new Stub(tag, cls, text),
  });
  const root: Stub = render({ t: (key: string) => key, mcp, gov });
  const [name, command, args] = root.all().filter(n => n.tag === "input");
  name.value = "fixture";
  command.value = "synthetic";
  args.value = "one two";
  const enter = () => args.handlers.get("keydown")!({ key: "Enter" });
  const find = (cls: string) => root.all().find(n => n.cls === cls)!;
  const text = () => root.all().map(n => n.textContent).join(" ");
  return { root, gate, gov, mcp, enter, find, text, name, command, args };
}

it("serializes repeated Enter with server removal and ignores the replaced row", async () => {
  const f = fixture();
  await vi.waitFor(() => expect(f.find("key-remove")).toBeDefined());
  const old = f.find("key-remove");
  let finish!: () => void;
  f.mcp.addServer.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  f.enter(); f.enter(); old.click();
  expect(f.mcp.addServer).toHaveBeenCalledExactlyOnceWith("fixture", "synthetic", ["one", "two"]);
  expect(f.mcp.removeServer).not.toHaveBeenCalled();
  expect(f.name.disabled && f.command.disabled && f.args.disabled).toBe(true);
  finish();
  await vi.waitFor(() => expect(f.find("key-remove")).not.toBe(old));
  old.click();
  expect(f.mcp.removeServer).not.toHaveBeenCalled();
  expect(f.name.value).toBe("");
});

it("drops a delayed initial list response after saving", async () => {
  let finish!: (servers: typeof saved) => void;
  const list = vi.fn(async () => saved).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const f = fixture(list);
  f.enter();
  await vi.waitFor(() => expect(f.find("mcp-row")).toBeDefined());
  finish({ fixture: { command: "outdated", args: [] } });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(f.text()).not.toContain("outdated");
  expect(f.root.all().filter(n => n.cls === "mcp-row")).toHaveLength(1);
});

it("keeps the form after a failed save and reports a safe message", async () => {
  const f = fixture();
  f.mcp.addServer.mockRejectedValueOnce(new Error("private-detail"));
  f.enter();
  await vi.waitFor(() => expect(f.text()).toContain("mcp.writeFailed"));
  expect(f.text()).not.toContain("private-detail");
  expect(f.args.value).toBe("one two");
  expect(f.args.disabled).toBe(false);
  f.enter();
  await vi.waitFor(() => expect(f.args.value).toBe(""));
});

it("retries an unavailable list without repeating the write", async () => {
  const f = fixture();
  f.mcp.listServers.mockRejectedValueOnce(new Error("private-detail"));
  f.enter();
  await vi.waitFor(() => expect(f.text()).toContain("mcp.listFailed"));
  expect(f.text()).not.toContain("private-detail");
  f.root.all().find(n => n.textContent === "panel.retry")!.click();
  await vi.waitFor(() => expect(f.find("mcp-row")).toBeDefined());
  expect(f.mcp.addServer).toHaveBeenCalledOnce();
});

it("recovers from a failed removal without exposing the host message", async () => {
  const f = fixture();
  await vi.waitFor(() => expect(f.find("key-remove")).toBeDefined());
  f.mcp.removeServer.mockRejectedValueOnce(new Error("private-detail"));
  f.find("key-remove").click();
  await vi.waitFor(() => expect(f.text()).toContain("mcp.writeFailed"));
  expect(f.text()).not.toContain("private-detail");
  f.find("key-remove").click();
  expect(f.mcp.removeServer).toHaveBeenCalledTimes(2);
});

it.each(["capability", "prepare", "approval"])("retires an old tool form during delayed %s", async stage => {
  const f = fixture();
  await vi.waitFor(() => expect(f.find("mcp-row-info")).toBeDefined());
  f.find("mcp-row-info").click();
  await vi.waitFor(() => expect(f.find("mcp-call-btn")).toBeDefined());
  let finish!: () => void;
  const wait = new Promise<void>(resolve => { finish = resolve; });
  const delayed = vi.fn(async () => { await wait; });
  if (stage === "capability") f.mcp.capabilities.mockImplementationOnce(async () => {
    await delayed(); return { launchEnabled: true };
  });
  if (stage === "prepare") f.mcp.prepareCall.mockImplementationOnce(async () => {
    await delayed(); return { actionId: "id", decision: "require-approval" };
  });
  if (stage === "approval") f.gate.mockImplementationOnce(async () => {
    await delayed(); return { ok: true, token: "synthetic" };
  });
  f.find("mcp-call-btn").click();
  await vi.waitFor(() => expect(delayed).toHaveBeenCalledOnce());
  f.enter();
  expect(f.mcp.addServer).toHaveBeenCalledOnce();
  finish();
  await new Promise(resolve => setTimeout(resolve, 0));
  if (stage === "capability") expect(f.mcp.prepareCall).not.toHaveBeenCalled();
  if (stage === "prepare") expect(f.gov.reject).toHaveBeenCalledWith("id");
  expect(f.gate).toHaveBeenCalledTimes(stage === "approval" ? 2 : 1);
  expect(f.mcp.executeCall).not.toHaveBeenCalled();
});

it("keeps legacy launch arguments out of the inventory and discovery summary", async () => {
  const f = fixture(vi.fn(async () => ({ fixture: { command: "runner", args: ["--token", "SYNTHETIC_PRIVATE_ARG"] } })));
  await vi.waitFor(() => expect(f.text()).toContain("runner"));
  expect(f.text()).not.toContain("SYNTHETIC_PRIVATE_ARG");
  f.find("mcp-row-info").click();
  await vi.waitFor(() => expect(f.gate).toHaveBeenCalledOnce());
  expect(f.gate.mock.calls[0]?.at(2)).toEqual({ server: "fixture", summary: "gov.kindMcpDiscover" });
});
