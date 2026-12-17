import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { expect, it, vi } from "vitest";

const src = readFileSync(new URL("../ui.ts", import.meta.url), "utf8");
const at = src.indexOf("if (hunksEnabled &&");
const js = ts.transpileModule(src.slice(at, src.indexOf("tree.append(group)", at)).trim().slice(0, -1),
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

it.each(["approve", "deny", "stop", "switch", "off"])("binds a single selected range to the local grant (%s)", async mode => {
  const node = () => ({
    setAttribute() {}, children: [] as any[], onclick: async () => {}, disabled: false,
    append(...items: any[]) { this.children.push(...items); },
    contains(item: any) { return this.children.includes(item); },
    querySelectorAll() { return this.children; },
    replaceChildren() { this.children = []; },
  });
  const group = node();
  const invoke = vi.fn(async (_name: string, _args: unknown) => ({ snapshot: "hash", ranges: ["one", "two"] }));
  const ctx = {
    hunksEnabled: mode !== "off", v: { path: "a.txt" }, group, el: node, t: (k: string) => k,
    tauriInvoke: invoke, changesPathInput: { value: "/repo" }, changesBody: group, workspaceDisposed: false,
    cfg: {}, deps: {}, isCurrentSession: () => true, workspaceOwner: {}, stopEpoch: 0,
    gateForToken: vi.fn(async () => {
      if (mode === "stop") ctx.stopEpoch++;
      if (mode === "switch") ctx.changesPathInput.value = "/other";
      return { ok: mode !== "deny", token: "once" };
    }),
  };
  runInNewContext(js, ctx);
  if (mode === "off") { expect(group.children).toHaveLength(0); return; }
  await group.children[0].onclick();
  await group.children[1].children[1].onclick();
  expect(invoke).toHaveBeenCalledTimes(mode === "approve" ? 2 : 1);
  if (mode === "approve") expect(invoke).toHaveBeenLastCalledWith("git_stage_hunk", {
    token: "once", detail: expect.objectContaining({ cwd: "/repo", path: "a.txt", title: "1", body: "hash" }),
  });
});
