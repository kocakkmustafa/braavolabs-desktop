import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { spendHoldsEnabled } from "../direct-holds";

// MAL-01: what stands above the message field when the page opens is what a click on the same mode shows. The page's own code
// runs here, from the company field to the row it stands in; the nodes are stand-ins, without any state set by this test.
const text = readFileSync(new URL("../ui.ts", import.meta.url), "utf8");
const source = ts.createSourceFile("ui.ts", text, ts.ScriptTarget.Latest, true);
const page = source.statements.find((n): n is ts.FunctionDeclaration => ts.isFunctionDeclaration(n) && n.name?.text === "mountWorkspace")!.body!.statements;
const declares = (name: string) => (n: ts.Statement) => ts.isVariableStatement(n) && n.declarationList.declarations.some(d => d.name.getText(source) === name);
const from = page.findIndex(declares("companyInput")), to = page.findIndex(declares("ta"));
const code = ts.transpileModule(page.slice(from, to).map(n => n.getText(source)).join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

const MODES = ["cascade", "compare", "local", "direct", "daemon"] as const;
type Mode = (typeof MODES)[number];
class Node {
  children: Node[] = []; attributes: Record<string, string> = {}; style: Record<string, string> = {}; classes = new Set<string>();
  value = ""; textContent = ""; dir = ""; placeholder = ""; clicks: (() => void)[] = [];
  classList = { add: (c: string) => { this.classes.add(c); }, toggle: (c: string, on: boolean) => { if (on) this.classes.add(c); else this.classes.delete(c); } };
  append(...n: Node[]) { this.children.push(...n); }
  insertBefore() {}
  setAttribute(k: string, v: string) { this.attributes[k] = v; }
  addEventListener(type: string, run: () => void) { if (type === "click") this.clicks.push(run); }
}
/** A control of its own module: what the page told it last. */
const part = () => { const element = new Node(); const seen = { shown: undefined as boolean | undefined }; return { element, seen, invalidate() {}, show(on: boolean) { seen.shown = on; } }; };

function open(mode: Mode, budget: { build: boolean; signedIn: boolean }) {
  vi.stubEnv("VITE_BRAAVO_MAL01_HOLDS", budget.build ? "1" : "");
  const compare = part(), knowledge = part(), awake = part(), models = part();
  const ui = runInNewContext(`let mode=${JSON.stringify(mode)};\n${code}\n({ companyInput, localModelInput, directProviderSel, directModelInput, daemonModelSel, daemonModelInput, buttons: { cascade: cascadeBtn, compare: compareBtn, local: localBtn, direct: directBtn, daemon: daemonBtn } })`, {
    cfg: { token: budget.signedIn ? "session" : undefined }, t: (key: string) => key, el: () => new Node(), hint: new Node(), titlebar: new Node(), nowWrap: new Node(),
    spendHoldsEnabled, DIRECT_PROVIDERS: ["anthropic"], daemonModelOptions: [{}], workspaceDisposed: false, stopsRunning: 0, workspaceOwner: {}, isCurrentSession: () => true,
    createCompareControls: () => compare, createKnowledgeControls: () => knowledge, mountLocalAwake: () => awake, mountLocalModels: () => models,
    mountKeepAwake: () => null, tauriInvoke: undefined, tauriListen: undefined, connectDaemon: async () => {},
  }) as Record<string, Node> & { buttons: Record<Mode, Node> };
  const fields = ["companyInput", "localModelInput", "directProviderSel", "directModelInput", "daemonModelSel", "daemonModelInput"];
  return {
    click: (m: Mode) => { for (const run of ui.buttons[m].clicks) run(); },
    seen: () => ({
      fields: Object.fromEntries(fields.map(f => [f, ui[f].style.display])),
      parts: [compare.element.style.display, knowledge.seen.shown, awake.seen.shown, models.seen.shown],
      buttons: MODES.map(m => [m, ui.buttons[m].classes.has("active"), ui.buttons[m].attributes["aria-pressed"]]),
    }),
  };
}
afterEach(() => vi.unstubAllEnvs());

describe.each([
  { build: true, signedIn: true }, { build: true, signedIn: false }, { build: false, signedIn: true },
])("the page opens as a click leaves it (company budget $build, signed in $signedIn)", budget => {
  it.each(MODES)("%s", mode => {
    const opened = open(mode, budget), clicked = open(mode, budget);
    clicked.click(MODES.find(m => m !== mode)!); clicked.click(mode);
    expect(opened.seen()).toEqual(clicked.seen());
    const company = mode === "compare" || (budget.build && budget.signedIn && (mode === "cascade" || mode === "direct"));
    expect(opened.seen().fields.companyInput).toBe(company ? "block" : "none");
    expect(opened.seen().buttons).toEqual(MODES.map(m => [m, m === mode, String(m === mode)]));
  });
});
