import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { expect, it, vi } from "vitest";
import { isolated, ltr, ltrText } from "../bidi";
import { formatNumber, formatUsd, LOCALES, makeT } from "../i18n";
import { toCascadeView, toCompareView } from "../render";
import { chatUsage, chatUsageParts } from "../sessionUsage";

// The returns of the looks of 2026-12-24: what a person saw on the page, held in the page's own code and styles.
const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const text = readFileSync(new URL("../ui.ts", import.meta.url), "utf8");
const source = ts.createSourceFile("ui.ts", text, ts.ScriptTarget.Latest, true);
const names = ["kv", "scheduleLine", "usageLine", "renderCascadeInspector", "renderCompareInspector"];
class Node {
  children: Node[] = []; dir = ""; innerHTML = "";
  constructor(readonly tag: string, readonly cls = "", readonly text = "") {}
  append(...n: Node[]) { this.children.push(...n); }
  all(): Node[] { return [this, ...this.children.flatMap(c => c.all())]; }
}
const code = names.map(n => source.statements.find(s => ts.isFunctionDeclaration(s) && s.name?.text === n)!.getText(source)).join("\n");
const ui = runInNewContext(`${ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText};({${names.join(",")}})`, {
  el: (tag: string, cls?: string, t?: string) => new Node(tag, cls, t), ltr, chatUsageParts, getLocale: () => "en", formatNumber, formatUsd,
}) as Record<string, (...args: any[]) => Node>;

it("EK1-04: the inspector marks its unknown chat total, so that the row under the answer can take it away", () => {
  const t = makeT("en");
  const unknown = chatUsage("en");
  for (const [draw, view] of [[ui.renderCascadeInspector, toCascadeView({})], [ui.renderCompareInspector, toCompareView({ status: "COMPLETED", findings: { multiModel: {} } })]] as const) {
    const body = new Node("div"); draw(body, view, t);
    const lines = body.all().filter(n => n.text.includes(unknown));
    expect(lines.map(n => [n.cls, n.text])).toEqual([["company-sub chat-unknown", unknown]]);
  }
  const daemon = ui.usageLine({ inputTokens: 7, outputTokens: 2 });
  expect(daemon.all().map(n => n.text).join("")).toBe(chatUsage("en", { inputTokens: 7, outputTokens: 2 })); // read together: as before
  expect(daemon.children.map(n => n.cls)).toEqual(["", "chat-unknown"]);
  expect(text.match(/usage\.chatUnknown|chatUsageParts\(/g)).toHaveLength(1); // no other line of the page says it
});

it("EK1-04: a session total that is taken away after its time is not called unknown", async () => {
  vi.useFakeTimers();
  try {
    let listener = "";
    const visit = (n: ts.Node) => { if (ts.isCallExpression(n) && n.expression.getText(source) === "lookup.addEventListener") listener = n.arguments[1].getText(source); ts.forEachChild(n, visit); };
    visit(source);
    const say = makeT("en"), t = say;
    const output = { textContent: "", isConnected: true, replaceChildren(...n: { text: string }[]) { this.textContent = n.map(x => x.text).join("|"); } };
    const apiFetch = vi.fn(async (): Promise<{ status: number; body: unknown }> => ({ status: 200, body: { sessionId: "s_1" } }));
    const press = runInNewContext(`let clearLocation = () => {}; const surface = "company";(${ts.transpileModule(`(${listener})`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText.trim().replace(/;$/, "")})`, {
      anchor: { value: "run_1" }, cfg: {}, deps: {}, captureSession: () => ({ token: "x" }), isCurrentSession: () => true, usageId: () => true, output, t, apiFetch,
      sessionLines: (view: unknown) => [view && "sessionId" in (view as object) ? "Session total" : say("usage.sessionUnknown")], sessionUsage: (_: string, body: unknown) => body, shownSum: () => null,
      sessionReceiptExtras: () => [], executorLines: () => [], getLocale: () => "en", document: { hidden: false }, navigator: { onLine: true },
      el: (_: string, __: string, said: string) => ({ text: said }), AbortController, setInterval, clearInterval, Date,
    }) as () => Promise<void>;
    await press();
    expect(output.textContent).toBe("Session total");
    await vi.advanceTimersByTimeAsync(15_500);
    expect(output.textContent).toBe(say("usage.sessionExpired"));
    apiFetch.mockRejectedValueOnce(new Error("offline"));
    await press();
    expect(output.textContent).toBe(say("usage.sessionUnknown")); // never shown: that is still what is known
    apiFetch.mockResolvedValueOnce({ status: 200, body: {} }); // nothing in it to show
    await press(); await vi.advanceTimersByTimeAsync(15_500);
    expect(output.textContent).toBe(say("usage.sessionUnknown"));
  } finally { vi.useRealTimers(); }
  for (const locale of LOCALES.filter(l => l !== "en")) for (const key of ["usage.sessionExpired", "chat.convPartial"]) expect(makeT(locale)(key), `${locale} ${key}`).not.toBe(makeT("en")(key));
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
