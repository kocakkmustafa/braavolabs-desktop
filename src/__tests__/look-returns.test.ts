import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { expect, it } from "vitest";
import { isolated, ltr, ltrText } from "../bidi";
import { formatNumber, formatUsd, LOCALES, makeT } from "../i18n";
import { toCascadeView, toCompareView } from "../render";
import { chatUsage } from "../sessionUsage";

// The returns of the looks of 2026-12-24: what a person saw on the page, held in the page's own code and styles.
const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const text = readFileSync(new URL("../ui.ts", import.meta.url), "utf8");
const source = ts.createSourceFile("ui.ts", text, ts.ScriptTarget.Latest, true);
const names = ["kv", "scheduleLine", "renderCascadeInspector", "renderCompareInspector"];
class Node {
  children: Node[] = []; dir = ""; innerHTML = "";
  constructor(readonly tag: string, readonly cls = "", readonly text = "") {}
  append(...n: Node[]) { this.children.push(...n); }
  all(): Node[] { return [this, ...this.children.flatMap(c => c.all())]; }
}
const code = names.map(n => source.statements.find(s => ts.isFunctionDeclaration(s) && s.name?.text === n)!.getText(source)).join("\n");
const ui = runInNewContext(`${ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText};({${names.join(",")}})`, {
  el: (tag: string, cls?: string, t?: string) => new Node(tag, cls, t), ltr, chatUsage, getLocale: () => "en", formatNumber, formatUsd,
}) as Record<string, (...args: any[]) => Node>;

it("EK1-04: the inspector does not call the chat total unknown beside a chat that gives it", () => {
  const t = makeT("en");
  const unknown = chatUsage("en");
  for (const [draw, view] of [[ui.renderCascadeInspector, toCascadeView({})], [ui.renderCompareInspector, toCompareView({ status: "COMPLETED", findings: { multiModel: {} } })]] as const) {
    const said = (...rest: unknown[]) => { const body = new Node("div"); draw(body, view, t, ...rest); return body.all().map(n => n.text); };
    expect(said()).toContain(unknown); // the switch is off: as before
    expect(said(false)).not.toContain(unknown);
    expect(said(false).length).toBe(said().length - 1);
  }
  expect(text.match(/render(Cascade|Compare)Inspector\(inspectorBody, view, t, !scroll\.querySelector\("\.conv-row"\)\)/g)).toHaveLength(2);
});

it("a hidden element is hidden, whatever display its class sets", () => {
  expect(css).toMatch(/(^|\})\s*\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/);
  expect(css).not.toMatch(/display:\s*(?!none)[a-z-]+\s*!important/); // nothing may win against it
});

it("no panel puts fixed colours under buttons that follow the theme", () => {
  const inbox = readFileSync(new URL("../inbox-ui.ts", import.meta.url), "utf8");
  expect(inbox).not.toMatch(/(background|color):\s*#/);
  expect(inbox).toContain("background:var(--surface-card);color:var(--text-1)");
});

it("a schedule reads from left to right in a row that does not", () => {
  const line = ui.scheduleLine("0 9 * * *", "منذ");
  expect(line.dir).toBe("");
  expect(line.children.map(c => [c.dir, c.text])).toEqual([["ltr", "0 9 * * *"], ["", " · منذ"]]);
  expect(ui.scheduleLine(null, "x").children.map(c => c.text)).toEqual(["x"]);
  expect(ui.scheduleLine("0 9 * * *", "").children).toHaveLength(1);
  expect(ltrText("0 9 * * *")).toBe("⁦0 9 * * *⁩");
});

it("answers and messages run in their own direction", () => {
  const rule = /([^{}]*)\{\s*unicode-bidi:\s*plaintext;\s*text-align:\s*start;\s*\}/.exec(css)?.[1] ?? "";
  for (const cls of [".company-error", ".chip-list .chip", ".msg-user", ".msg-final", ".model-answer", ".st-text"]) expect(rule.split(",").map(s => s.trim())).toContain(cls);
  expect(isolated("no key.")).toBe("⁨no key.⁩");
  expect(isolated("a\u2069b\u202e")).toBe("\u2068ab\u2069"); // it cannot end the isolate itself
  const said = /const daemonErrorText = [\s\S]*?\n {2}\};/.exec(text)![0];
  expect(said.match(/detail: /g)).toHaveLength(4);
  expect(said.match(/detail: isolated\(/g)).toHaveLength(4);
});

it("a message put into a sentence is isolated in every sentence of the page", () => {
  const files = ["ui.ts", "browser-pane.ts", "scope-stop-view.ts"].map(f => readFileSync(new URL(`../${f}`, import.meta.url), "utf8"));
  const said = files.flatMap(f => [...f.matchAll(/t\("(browser\.failed|chat\.(?:voice|daemon)Failed|company\.loadFailed|scopeStop\.(?:why|refused))", \{ (?:detail|reason): ([^\n]*)/g)]);
  expect(new Set(said.map(m => m[1])).size).toBe(6);
  for (const m of said) expect(m[2]).toMatch(/^isolated\(/);
});

it("a small window keeps the message box: the columns are as high as the window and the empty chat scrolls", () => {
  const rule = (selector: string) => [...css.matchAll(/([^{}]*)\{([^{}]*)\}/g)].filter(m => m[1].trim() === selector).map(m => m[2]).join(";");
  expect(rule(".win .shell")).toMatch(/grid-template-rows:\s*minmax\(0, 1fr\)/);
  expect(rule(".chat-empty.show")).toMatch(/min-height:\s*0;\s*overflow-y:\s*auto/);
});

it("the way to one's own messages and the usage of a run are named in the person's language", () => {
  const en = makeT("en");
  for (const locale of LOCALES.filter(l => l !== "en")) for (const key of ["chat.myMessages", "usage.check", "usage.runId"]) {
    expect(makeT(locale)(key), `${locale} ${key}`).not.toBe(en(key));
  }
  expect(text).not.toMatch(/"(Check session usage|Run ID|Chat · My messages)"/);
});
