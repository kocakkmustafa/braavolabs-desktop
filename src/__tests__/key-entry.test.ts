import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { expect, it, vi } from "vitest";

const source = ts.createSourceFile("ui.ts", readFileSync(new URL("../ui.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const section = source.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === "renderKeysSection")!;
const start = source.text.indexOf("const setSettings =");
const settings = source.text.slice(start, source.text.indexOf('settingsBtn.addEventListener("click"', start));
function findSetup(node: ts.Node): ts.CallExpression | undefined {
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "mountSetup") return node;
  return ts.forEachChild(node, findSetup);
}
const setup = findSetup(source)!.getText(source);
const code = ts.transpileModule(section.getText(source) + "\n" + settings + "\nconst setupVault = () => " + setup, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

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
  const { keysSec, close, setupVault, dispose } = runInNewContext(code + "\nconst keysSec = renderKeysSection(deps); ({keysSec: keysSec.element, dispose: keysSec.dispose, setupVault: setupVault(), close: () => setSettings(false)})", { pairing: undefined, memberKeys: undefined,
    mountSetup: (options: { vault: typeof vault }) => options.vault, t: null, ownerPairingEnabled: false, tauriInvoke: null, containDialog: null,
    deps: { vault, t: (key: string) => key }, DIRECT_PROVIDERS: ["openai", "anthropic"],
    el: (tag: string, cls: string, text?: string) => new ElementStub(tag, cls, text),
    backdrop: { style: {} }, syncUpdateAnnouncements() {}, settingsOpen: true, releaseSettingsFocus: undefined,
  }) as { dispose: () => void; setupVault: Pick<typeof vault, "add" | "list">; keysSec: ElementStub; close: () => void };
  const input = keysSec.all().find(n => n.tag === "input")!;
  const provider = keysSec.all().find(n => n.tag === "select")!;
  provider.value = "openai";
  const submit = keysSec.all().find(n => n.cls === "key-add-btn")!;
  const enter = () => input.handlers.get("keydown")!({ key: "Enter" });
  return { input, provider, submit, enter, vault, close, keysSec, setupVault, dispose };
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

it("refreshes the masked settings list after setup and prevents overlapping writes", async () => {
  const { setupVault, submit, vault, keysSec } = fixture();
  let finish!: () => void;
  vault.add.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  const pending = setupVault.add("openai", "synthetic");
  expect(submit.disabled).toBe(true);
  vault.list.mockResolvedValue([{ provider: "openai", masked: "masked-only" }]);
  finish();
  await pending;
  await vi.waitFor(() => expect(keysSec.all().some(n => n.textContent === "masked-only")).toBe(true));
  expect(submit.disabled).toBe(false);
  expect(keysSec.all().map(n => n.textContent)).not.toContain("synthetic");
});

it("reports setup write failure to the wizard and releases settings", async () => {
  const { setupVault, submit, vault } = fixture();
  vault.add.mockRejectedValueOnce(new Error("synthetic"));
  await expect(setupVault.add("openai", "synthetic")).rejects.toThrow();
  expect(submit.disabled).toBe(false);
});

it("ignores delayed write completion after workspace disposal", async () => {
  const { enter, input, dispose, vault } = fixture();
  let finish!: () => void;
  vault.add.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  input.value = "synthetic";
  enter();
  dispose();
  finish();
  await new Promise(resolve => setTimeout(resolve, 0));
  input.value = "late";
  enter();
  expect(vault.list).toHaveBeenCalledOnce();
  expect(vault.add).toHaveBeenCalledOnce();
});

it.each([["", 0], ["existing", 0], ["", 1]] as const)("opens a local draft preserving text %s and files %i", (value, count) => {
  const ta = { value, focus: vi.fn(), dispatchEvent: vi.fn() };
  const localModelInput = { value: "" }, pickMode = vi.fn(), applySurface = vi.fn();
  const script = ts.transpileModule("const options = " + setup + '; options.onLocalChat("tiny:v1")',
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  runInNewContext(script, {
    mountSetup: (options: unknown) => options, ownerPairingEnabled: false, tauriInvoke: null, containDialog: null,
    deps: {}, keysSec: {}, DIRECT_PROVIDERS: [], t: (key: string) => key,
    workspaceDisposed: false, cfg: {}, workspaceOwner: {}, isCurrentSession: () => true,
    ta, Event, localModelInput, applySurface, pickMode, attachTray: { items: () => Array(count) },
  });
  expect(pickMode).toHaveBeenCalledExactlyOnceWith("local");
  expect(applySurface).toHaveBeenCalledExactlyOnceWith("chat");
  expect(localModelInput.value).toBe("tiny:v1");
  expect(ta.value).toBe(value || count ? value : "chat.suggest.c.prompt");
  expect(ta.focus).toHaveBeenCalledOnce();
});

it.each([[false, true], [true, false], [true, true]])("opens only phone settings when enabled=%s and current=%s", (enabled, current) => {
  const showPage = vi.fn(), setSettings = vi.fn(), focus = vi.fn();
  const script = ts.transpileModule("const options = " + setup + "; options.onPairPhone?.()",
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  runInNewContext(script, {
    mountSetup: (options: unknown) => options, ownerPairingEnabled: enabled, tauriInvoke: null, containDialog: null,
    deps: {}, keysSec: {}, DIRECT_PROVIDERS: [], t: null, workspaceDisposed: false, stopsRunning: 0,
    cfg: {}, workspaceOwner: {}, isCurrentSession: () => current, showPage, setSettings, compToggle: { focus },
  });
  if (enabled && current) {
    expect(showPage).toHaveBeenCalledExactlyOnceWith("companion");
    expect(setSettings).toHaveBeenCalledExactlyOnceWith(true);
    expect(focus).toHaveBeenCalledOnce();
  } else {
    expect(showPage).not.toHaveBeenCalled();
    expect(setSettings).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
  }
});
