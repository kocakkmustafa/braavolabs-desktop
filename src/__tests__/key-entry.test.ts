import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { expect, it, vi } from "vitest";

const source = ts.createSourceFile("ui.ts", readFileSync(new URL("../ui.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const section = source.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === "renderKeysSection")!;
const start = source.text.indexOf("const setSettings =");
const settings = source.text.slice(start, source.text.indexOf('settingsBtn.addEventListener("click"', start));
const code = ts.transpileModule(section.getText(source) + "\n" + settings, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

class ElementStub {
  children: ElementStub[] = [];
  value = "";
  disabled = false;
  handlers = new Map<string, (event?: unknown) => void>();
  constructor(readonly tag: string, readonly cls: string, public textContent = "") {}
  setAttribute() {}
  append(...nodes: ElementStub[]) { this.children.push(...nodes); }
  set innerHTML(_value: string) { this.children = []; }
  addEventListener(name: string, handler: (event?: unknown) => void) { this.handlers.set(name, handler); }
  all(): ElementStub[] { return [this, ...this.children.flatMap(c => c.all())]; }
}

function fixture() {
  const vault = {
    add: vi.fn(async (_provider: string, _key: string) => {}),
    list: vi.fn(async (): Promise<{ provider: string; masked: string }[]> => []),
    remove: vi.fn(async (_provider: string) => {}),
  };
  const { keysSec, close } = runInNewContext(code + "\nconst keysSec = renderKeysSection(deps); ({keysSec, close: () => setSettings(false)})", {
    deps: { vault, t: (key: string) => key }, DIRECT_PROVIDERS: ["openai", "anthropic"],
    el: (tag: string, cls: string, text?: string) => new ElementStub(tag, cls, text),
    backdrop: { style: {} }, syncUpdateAnnouncements() {}, settingsOpen: true, releaseSettingsFocus: undefined,
  }) as { keysSec: ElementStub; close: () => void };
  const input = keysSec.all().find(n => n.tag === "input")!;
  const provider = keysSec.all().find(n => n.tag === "select")!;
  provider.value = "openai";
  const submit = keysSec.all().find(n => n.cls === "key-add-btn")!;
  const enter = () => input.handlers.get("keydown")!({ key: "Enter" });
  return { input, provider, submit, enter, vault, close, keysSec };
}

it("clears the input before the vault responds and rejects duplicate Enter", async () => {
  const { input, enter, submit, provider, vault } = fixture();
  let finish!: () => void;
  vault.add.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  input.value = "synthetic";
  enter();
  enter();
  expect(vault.add).toHaveBeenCalledExactlyOnceWith("openai", "synthetic");
  expect(input.value).toBe("");
  expect(provider.disabled).toBe(true);
  expect(submit.disabled).toBe(true);
  finish();
  await vi.waitFor(() => expect(submit.disabled).toBe(false));
  expect(input.disabled || provider.disabled).toBe(false);
});

it("discards an unsubmitted key when settings close", () => {
  const { input, close, vault } = fixture();
  input.value = "synthetic";
  close();
  expect(input.value).toBe("");
  expect(vault.add).not.toHaveBeenCalled();
});

it("allows a retry without displaying the vault error or retaining the submitted secret", async () => {
  const { input, enter, submit, vault, keysSec } = fixture();
  vault.add.mockRejectedValueOnce(new Error("synthetic"));
  input.value = "synthetic";
  enter();
  await vi.waitFor(() => expect(submit.disabled).toBe(false));
  expect(input.value).toBe("");
  const text = keysSec.all().map(n => n.textContent).join(" ");
  expect(text).toContain("keys.failed");
  expect(text).not.toContain("synthetic");
  input.value = "replacement";
  enter();
  expect(vault.add).toHaveBeenLastCalledWith("openai", "replacement");
});

it("does not let a stale remove button erase a replacement key", async () => {
  const { input, enter, submit, vault, keysSec } = fixture();
  vault.list.mockResolvedValue([{ provider: "openai", masked: "masked" }]);
  input.value = "first";
  enter();
  await vi.waitFor(() => expect(submit.disabled).toBe(false));
  const old = keysSec.all().find(n => n.cls === "key-remove")!;
  input.value = "replacement";
  enter();
  old.handlers.get("click")!();
  await vi.waitFor(() => expect(submit.disabled).toBe(false));
  old.handlers.get("click")!();
  expect(vault.remove).not.toHaveBeenCalled();
  keysSec.all().find(n => n.cls === "key-remove")!.handlers.get("click")!();
  expect(vault.remove).toHaveBeenCalledExactlyOnceWith("openai");
});
