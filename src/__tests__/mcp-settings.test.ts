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

const saved = { fixture: { command: "synthetic", args: [] } };
function fixture(listServers = vi.fn(async () => saved)) {
  const mcp = {
    capabilities: async () => ({ launchEnabled: false }),
    listServers, addServer: vi.fn(async () => {}), removeServer: vi.fn(async () => {}),
  };
  const render = runInNewContext(code + ";renderMcpSection", {
    parseArgsInput, ltr: (node: Stub) => node,
    el: (tag: string, cls: string, text?: string) => new Stub(tag, cls, text),
  });
  const root: Stub = render({ t: (key: string) => key, mcp });
  const [name, command, args] = root.all().filter(n => n.tag === "input");
  name.value = "fixture";
  command.value = "synthetic";
  args.value = "one two";
  const enter = () => args.handlers.get("keydown")!({ key: "Enter" });
  const find = (cls: string) => root.all().find(n => n.cls === cls)!;
  const text = () => root.all().map(n => n.textContent).join(" ");
  return { root, mcp, enter, find, text, name, command, args };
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
