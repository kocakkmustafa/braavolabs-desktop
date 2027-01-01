/** KOD-02: what a coding job from the phone asks is shown and answered on this computer. The daemon is made up; no live service. */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { changeLines, changeText, mountCodeAsks, PHONE_CODE_FLAG_KEY, phoneCodeOn, type CodeAsksDeps } from "../code-asks";
import { createDaemonClient, toCodeQuestions, type DaemonReply, type DaemonTransport } from "../daemon-client";
import { applyLocale, LOCALES, makeT } from "../i18n";
import { startApp, stopApp } from "./fixtures/journey-app";
import { Element, installScreen, type Screen } from "./fixtures/journey-screen";

vi.mock("../company-panel/mount", () => ({ mountCompanyPanel: () => ({ setActive() {}, state: () => ({ approvals: [], tasks: [] }), subscribe: () => () => {}, discardReview() {}, unmount() {} }) }));

const t = makeT("en");
const NOW = 1_800_000_000_000;
const SETTLED = 800;
const DIFF = "--- a/package.json\n+++ b/package.json\n@@ -1,2 +1,2 @@\n-{}\n--- old\n+{\n+\t\"a\": 1 }";
const change = (id: string, path = "package.json", over = {}) => ({ id, project: "shop", askedAt: "", until: new Date(NOW + 600_000).toISOString(), question: { kind: "change", path, diff: DIFF, ...over } });
const command = (id: string, text = "npm test") => ({ id, project: "shop", askedAt: "", until: new Date(NOW + 600_000).toISOString(), question: { kind: "command", command: text } });
const A = "0a1b2c3d", B = "00000002";

/** The two routes as `braavo daemon` answers them: an answer takes the question out of the list. */
function daemon(...first: any[]) {
  const s = {
    questions: first as any[],
    calls: [] as { method: string; path: string; body: any }[],
    /** Answers the next request of this kind instead of the daemon; a promise holds it open. */
    instead: { GET: [] as (() => DaemonReply | Promise<DaemonReply>)[], POST: [] as (() => DaemonReply | Promise<DaemonReply>)[] },
    route(method: string, path: string, body: any): DaemonReply {
      if (method === "GET") return { status: 200, body: { questions: structuredClone(s.questions) } };
      const id = path.split("/").at(-1);
      if (!s.questions.some(q => q.id === id)) return { status: 404, body: { error: "gone" } };
      s.questions = s.questions.filter(q => q.id !== id);
      return { status: 200, body: { id, yes: body.yes } };
    },
    async request(method: "GET" | "POST", path: string, body: any) {
      s.calls.push({ method, path, body });
      const instead = s.instead[method].shift();
      return instead ? await instead() : s.route(method, path, body);
    },
    looks: () => s.calls.filter(c => c.method === "GET").length,
    answers: () => s.calls.filter(c => c.method === "POST").map(c => [c.path, c.body]),
  };
  return s;
}

let screen: Screen;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  screen = installScreen();
  screen.localStorage.setItem(PHONE_CODE_FLAG_KEY, "1");
  // As in a browser: what is taken out of the page loses the keyboard.
  const remove = Element.prototype.removeChild;
  vi.spyOn(Element.prototype, "removeChild").mockImplementation(function (this: Element, node) {
    if (node instanceof Element && node.contains(document.activeElement)) (document as { activeElement: unknown }).activeElement = document.body;
    return remove.call(this, node);
  });
});
afterEach(() => { vi.restoreAllMocks(); stopApp(); applyLocale("en"); vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const flush = () => vi.advanceTimersByTimeAsync(0);
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const clientOf = (s: ReturnType<typeof daemon>) => createDaemonClient({ request: s.request } as unknown as DaemonTransport);
async function asked(s: ReturnType<typeof daemon>, over: Partial<CodeAsksDeps> = {}) {
  const pane = new Element("div");
  screen.root.append(pane);
  const asks = mountCodeAsks({ t, client: clientOf(s), alive: () => true, ...over })!;
  pane.append(asks.element as never);
  asks.setActive(true);
  await flush();
  const rows = () => screen.all(".code-ask");
  const note = () => screen.all("p[role=status]").map(n => n.textContent).join("");
  /** A person who has read the question. */
  const press = async (name: string) => { await wait(SETTLED); screen.click(name); await flush(); };
  const allows = () => screen.all("button").filter(b => b.textContent === "Allow").length;
  return { pane, asks, rows, note, press, allows };
}
/** A press of the pointer as a browser sends it: the page sees it first and may hold it back. */
async function point(button: Element, detail = 1) {
  let held = false;
  const event = { type: "click", target: button, isTrusted: true, detail, preventDefault() {}, stopImmediatePropagation() { held = true; } };
  (document as unknown as { run(e: object): void }).run(event);
  if (!held) button.run(event);
  await flush();
  return !held;
}
const ALLOW = "Allow · shop · package.json", REJECT = "Reject · shop · package.json";
const post = (id: string, yes: boolean) => [`/v1/code-questions/${id}`, { yes }];

it("makes nothing and asks nothing without the flag or outside the app", async () => {
  const s = daemon(change(A));
  expect(mountCodeAsks({ t, client: null, alive: () => true })).toBeNull();
  for (const value of ["0", "true", " 1"]) { screen.localStorage.setItem(PHONE_CODE_FLAG_KEY, value); expect(phoneCodeOn()).toBe(false); }
  expect(mountCodeAsks({ t, client: clientOf(s), alive: () => true })).toBeNull();
  await flush();
  expect(s.calls).toEqual([]);
  vi.stubEnv("VITE_BRAAVO_PHONE_CODE", "1");
  expect(phoneCodeOn()).toBe(true);
  vi.unstubAllEnvs();
  vi.stubGlobal("localStorage", { getItem() { throw new Error("blocked"); } });
  expect(phoneCodeOn()).toBe(false);
});

it("shows a change whole and sends one yes", async () => {
  const s = daemon(change(A, "package.json", { review: { verdict: "risky", reason: "drops a table" } }));
  const { rows, note, press } = await asked(s);
  expect(rows()).toHaveLength(1);
  const text = screen.text();
  for (const line of ["Coding jobs from your phone", "shop", "Apply this change?", "+2 −2 lines", "The second model says", "risky · drops a table", t("panel.approvalsPending", { count: 1 })]) expect(text).toContain(line);
  expect(text).toMatch(/Waits until \d/);
  expect(screen.all(".code-ask-diff")[0]!.textContent).toBe(DIFF);
  let done!: (r: DaemonReply) => void;
  s.instead.POST.push(() => new Promise(r => { done = r; }));
  await press(ALLOW);
  screen.click(ALLOW); screen.click(REJECT); // while the first is on its way
  await flush();
  s.questions = [];
  done({ status: 200, body: {} });
  await flush();
  expect(s.answers()).toEqual([post(A, true)]);
  expect(rows()).toEqual([]);
  expect(note()).toBe("shop · package.json · Answered: yes.");
});

it("a rejection stays a rejection, whatever a late look says", async () => {
  const s = daemon(command(A, "rm -rf dist"), change(B));
  let late!: (r: DaemonReply) => void;
  const { rows, note, press } = await asked(s);
  expect(screen.text()).toContain("Run this command in the sandbox?");
  expect(screen.text()).toContain("File undo cannot reverse this command or its side effects.");
  expect(screen.text()).toContain("rm -rf dist");
  const old = { status: 200, body: { questions: structuredClone(s.questions) } };
  s.instead.GET.push(() => new Promise(r => { late = r; }));
  await wait(5_000);
  await press("Reject · shop");
  expect(note()).toBe("shop · Answered: no.");
  late(old);
  await flush();
  for (let i = 0; i < 3; i++) { s.instead.GET.push(() => old); await wait(5_000); }
  expect(rows()).toHaveLength(1);
  expect(screen.text()).not.toContain("rm -rf dist");
  expect(s.answers()).toEqual([post(A, false)]);
});

it.each([
  ["no daemon", () => { throw "daemon-not-running"; }],
  ["a daemon without these jobs", () => ({ status: 404, body: { error: "not found" } })],
])("with %s the screen is as before, and it is asked seldom", async (_name, answer) => {
  const s = daemon();
  s.instead.GET.push(answer, answer);
  const { asks } = await asked(s);
  expect(asks.element.hidden).toBe(true);
  expect(screen.text().trim()).toBe("");
  await wait(59_000);
  expect(s.looks()).toBe(1);
  await wait(1_000);
  expect(s.looks()).toBe(2);
  s.questions = [change(A)];
  await wait(60_000);
  expect(asks.element.hidden).toBe(false);
});

it("after an answer that may have been lost there is only a no", async () => {
  const s = daemon(change(A), change(B, "b.txt"));
  s.instead.POST.push(() => { throw "daemon-timeout"; }, () => ({ status: 503, body: {} }));
  const { rows, note, press, allows } = await asked(s);
  await press(ALLOW);
  expect(note()).toContain("It is not known whether your answer arrived.");
  expect(rows()).toHaveLength(2);
  expect(allows()).toBe(1);
  expect(() => screen.button(ALLOW)).toThrow();
  await press("Reject · shop · b.txt"); // a no that may be lost is not followed by a yes either
  expect(allows()).toBe(0);
  s.questions = s.questions.filter(q => q.id !== A); // the yes did arrive
  await press(REJECT);
  expect(note()).toBe(`shop · package.json · ${t("panel.codeLost")}`);
  await press("Reject · shop · b.txt");
  expect(note()).toBe("shop · b.txt · Answered: no.");
  expect(s.answers()).toEqual([post(A, true), post(B, false), post(A, false), post(B, false)]);
  expect(rows()).toEqual([]);
});

it("a question drawn again after a lost answer still takes no yes", async () => {
  const s = daemon(change(A));
  s.instead.POST.push(() => { throw "daemon-timeout"; });
  const { asks, press, allows } = await asked(s);
  await press(ALLOW);
  asks.setActive(false);
  asks.setActive(true);
  await flush();
  expect(screen.button(REJECT)).toBeTruthy();
  expect(allows()).toBe(0);
});

it("says when the question is gone, and when the daemon refused the request", async () => {
  const s = daemon(change(A), change(B, "b.txt"));
  s.instead.POST.push(() => ({ status: 401, body: {} }), () => ({ status: 404, body: {} }));
  const { rows, note, press } = await asked(s);
  await press(ALLOW);
  expect(note()).toBe(`shop · package.json · ${t("panel.err.unauthorized")}`);
  await press(ALLOW); // it still stands, with both answers
  expect(note()).toBe(`shop · package.json · ${t("panel.codeGone")}`);
  expect(rows()).toHaveLength(1); // the daemon still lists it, and it does not come back
  s.questions = [];
  await wait(5_000);
  expect(rows()).toEqual([]);
  expect(note()).toBe(`shop · b.txt · ${t("panel.codeGone")}`);
});

it("only a press of a person is an answer, and none while the sign-in is over or everything is being stopped", async () => {
  const s = daemon(change(A));
  let alive = true;
  const { press } = await asked(s, { alive: () => alive });
  for (const event of [{ isTrusted: false }, {}]) screen.button(ALLOW).run({ type: "click", ...event });
  alive = false;
  const looks = s.looks();
  await press(ALLOW);
  await press(REJECT);
  await wait(20_000);
  expect(s.answers()).toEqual([]);
  expect(s.looks()).toBe(looks);
});

it("what stands on the screen takes no press of the pointer while a question comes or goes", async () => {
  const s = daemon();
  const { pane } = await asked(s);
  const under = new Element("button"), stop = new Element("button"), outside = new Element("button");
  stop.className = "cc-stop";
  pane.append(under, stop);
  screen.root.append(outside);
  await wait(SETTLED);
  expect(await point(under)).toBe(true);
  for (const change_ of [
    async () => { s.questions = [change(A), change(B)]; await wait(5_000 - SETTLED); },
    async () => { await wait(SETTLED); screen.click(screen.all("button").find(b => b.textContent === "Reject")!); await flush(); },
  ]) {
    await change_();
    const mine = screen.all("button").filter(b => b.textContent === "Allow").at(-1)!;
    for (const held of [under, mine]) expect(await point(held)).toBe(false);
    expect(await point(under, 0)).toBe(true); // the keyboard moves with its button
    for (const free of [stop, outside]) expect(await point(free)).toBe(true);
    await wait(SETTLED - 100);
    expect(await point(under)).toBe(false);
    await wait(100);
    expect(await point(under)).toBe(true);
  }
  expect(s.answers()).toEqual([post(A, false)]);
});

it("the keyboard goes to what was said, never to the next question; what stays is not touched", async () => {
  const s = daemon(change(A), change(B, "b.txt"));
  const { rows, press } = await asked(s);
  const second = rows()[1];
  await press(ALLOW);
  expect(rows()).toEqual([second]);
  expect((document.activeElement as unknown as Element).textContent).toBe("shop · package.json · Answered: yes.");
  screen.button("Allow · shop · b.txt").focus();
  s.questions.push(change("00000003", "c.txt"));
  await wait(5_000);
  expect((document.activeElement as unknown as Element).getAttribute("aria-label")).toBe("Allow · shop · b.txt");
  s.questions = [change("00000003", "c.txt")];
  await wait(5_000);
  expect((document.activeElement as unknown as Element).textContent).toBe(`shop · b.txt · ${t("panel.codeGone")}`);
  // Another content under the same id is another question.
  s.questions = [change("00000003", "d.txt")];
  await wait(5_000);
  expect(rows()).toHaveLength(1);
  expect(screen.button("Allow · shop · d.txt")).toBeTruthy();
  // A lost yes takes its own button away: the keyboard is not lost with it.
  s.instead.POST.push(() => { throw "daemon-timeout"; });
  await press("Allow · shop · d.txt");
  expect(document.activeElement).toBe(screen.all("p[role=status]")[0]);
  expect((document.activeElement as unknown as Element).textContent).toContain("It is not known");
});

it("only the newest look counts, and none that was sent before an answer", async () => {
  const s = daemon(change(A));
  const { rows, note } = await asked(s);
  const held: ((r: DaemonReply) => void)[] = [];
  const hold = () => new Promise<DaemonReply>(r => { held.push(r); });
  const back = () => (document as unknown as { run(e: object): void }).run({ type: "visibilitychange" });
  s.instead.GET.push(hold, hold);
  back(); back();
  await flush();
  held[1]!({ status: 200, body: { questions: [change(A), change(B, "b.txt")] } });
  await flush();
  held[0]!({ status: 200, body: { questions: [] } });
  await flush();
  expect(rows()).toHaveLength(2);
  s.questions.push(change(B, "b.txt"));
  await wait(SETTLED);
  s.instead.GET.push(hold);
  s.instead.POST.push(hold);
  back();
  screen.click(ALLOW);
  await flush();
  held[2]!({ status: 200, body: { questions: [change(B, "b.txt")] } }); // the daemon has the answer already
  await flush();
  expect(rows()).toHaveLength(2);
  expect(note()).toBe("");
  s.questions.shift();
  held[3]!({ status: 200, body: {} });
  await flush();
  expect(note()).toBe("shop · package.json · Answered: yes.");
  expect(rows()).toHaveLength(1);
});

it("leaving the screen takes everything away, and an answer that comes later says nothing there", async () => {
  const s = daemon(change(A), change(B, "b.txt"));
  const { asks, note, press, rows } = await asked(s);
  let done!: (r: DaemonReply) => void;
  s.instead.POST.push(() => new Promise(r => { done = r; }));
  await press(ALLOW);
  const looks = s.looks();
  await wait(20_000);
  expect(s.looks()).toBe(looks); // no look while an answer is on its way
  asks.setActive(false);
  expect(asks.element.hidden).toBe(true);
  expect(asks.waiting()).toEqual([]);
  asks.setActive(true);
  await flush();
  done({ status: 200, body: {} });
  await flush();
  expect(note()).toBe("");
  expect(rows()).toHaveLength(1);
  s.instead.POST.push(() => new Promise(r => { done = r; }));
  await press("Allow · shop · b.txt");
  asks.setActive(false);
  done({ status: 200, body: {} });
  await flush();
  expect(vi.getTimerCount()).toBe(0);
  asks.setActive(true);
  await flush();
  asks.setActive(false);
  expect(vi.getTimerCount()).toBe(0);
  const last = s.looks();
  await wait(120_000);
  expect(s.looks()).toBe(last);
  asks.dispose();
  expect(asks.element.isConnected).toBe(false);
});

it("nothing is asked while the window is hidden; coming back looks at once", async () => {
  const s = daemon();
  const listens = vi.spyOn(globalThis, "addEventListener");
  await asked(s);
  const focus = listens.mock.calls.find(([type]) => type === "focus")![1] as () => void;
  (document as { hidden: boolean }).hidden = true;
  await wait(30_000);
  focus();
  await flush();
  expect(s.looks()).toBe(1);
  (document as { hidden: boolean }).hidden = false;
  (document as unknown as { run(e: object): void }).run({ type: "visibilitychange" });
  await flush();
  expect(s.looks()).toBe(2);
  s.questions = [change(A)];
  focus();
  await flush();
  expect(screen.all(".code-ask")).toHaveLength(1);
});

it("a look that fails is said, and what stands there stays", async () => {
  const s = daemon(change(A));
  const { rows } = await asked(s);
  for (const fault of [() => ({ status: 500, body: {} }), () => ({ status: 200, body: {} }), () => { throw "daemon-timeout"; }]) {
    s.instead.GET.push(fault);
    await wait(5_000);
    expect(screen.all("[role=alert]")[0]!.textContent).toBe(t("panel.codeFailed"));
    expect(rows()).toHaveLength(1);
    await wait(5_000);
    expect(screen.all("[role=alert]")[0]!.textContent).toBe("");
  }
});

it("every character that shows nothing has its mark, and a text that runs both ways is shown in its own order too", async () => {
  expect(changeText("+\ta\u202e\u200bb\r\n")).toEqual([
    { text: "+\ta", mark: false }, { text: "[U+202E]", mark: true }, { text: "[U+200B]", mark: true }, { text: "b", mark: false }, { text: "[U+000D]", mark: true }, { text: "\n", mark: false }]);
  const s = daemon(change(A, "a\u202e.txt", { diff: "@@ -1,1 +1,1 @@\n-x\n+\u05d0 1\u202e", review: { verdict: "risky", reason: "r\u2066" } }), command(B, "echo \u05d0 1\u200b"));
  await asked(s);
  const text = screen.text();
  for (const sign of ["\u202e", "\u2066", "\u200b"]) expect(text).not.toContain(sign);
  for (const mark of ["[U+202E]", "[U+2066]", "[U+200B]"]) expect(text).toContain(mark);
  expect(screen.all(".cc-order").map(n => n.textContent)).toEqual(["@@ -1,1 +1,1 @@\n-x\n+\u05d0 1[U+202E]", "echo \u05d0 1[U+200B]"]);
  expect(screen.all(".code-ask-diff").map(n => n.getAttribute("tabindex"))).toEqual(["0", "0"]); // the keyboard can scroll both
  expect(screen.all(".code-ask-text").every(n => (n as unknown as HTMLElement).dir === "ltr")).toBe(true);
});

it("says what may have become of an answer nobody heard back from, also when its question goes", async () => {
  const lost = `shop · package.json · ${t("panel.codeLost")}`;
  // It arrived, and the list works right after.
  let s = daemon(change(A));
  s.instead.POST.push(() => { s.questions = []; throw "daemon-timeout"; });
  let at = await asked(s);
  await at.press(ALLOW);
  expect(at.rows()).toEqual([]);
  expect(at.note()).toBe(lost);
  at.asks.dispose();
  // The question goes only at a later look.
  s = daemon(change(A));
  s.instead.POST.push(() => { throw "daemon-timeout"; });
  at = await asked(s);
  await at.press(ALLOW);
  expect(at.note()).toBe(`shop · package.json · ${t("panel.codeUnsure")}`);
  s.questions = [change(A, "x.txt")]; // the same question with something else in it takes no yes either
  await wait(5_000);
  expect(at.rows()).toHaveLength(1);
  expect(at.allows()).toBe(0);
  s.questions = [];
  await wait(5_000);
  expect(at.note()).toBe(`shop · x.txt · ${t("panel.codeLost")}`);
});

it("a change of which not every line is there takes only a no", async () => {
  const head = "--- a/a\n+++ b/a\n";
  const large = `${head}@@ file too large for an inline diff (6000 \u2192 6001 lines) @@`;
  const s = daemon(change(A, "package.json", { diff: large }));
  const { press, allows } = await asked(s);
  expect(allows()).toBe(0);
  const text = screen.text();
  expect(text).toContain("(6000 \u2192 6001 lines)");
  expect(text).toContain(t("panel.codePart", { command: "braavo code --phone-answer 0a1b2c3d" }));
  expect(text).not.toContain(t("panel.eventsLines", { added: "0", removed: "0" }));
  await press(REJECT);
  expect(s.answers()).toEqual([post(A, false)]);

  expect(changeLines(DIFF)).toEqual({ added: 2, removed: 2 });
  expect(changeLines(`${head}@@ -1 +1 @@\n-a\n+b\n@@ -9,1 +9,2 @@\n @@ x\n+c`)).toEqual({ added: 2, removed: 1 });
  expect(changeLines("--- /dev/null\n+++ b/a\n@@ -0,0 +1,1 @@\n+")).toEqual({ added: 1, removed: 0 });
  for (const part of ["", "+x", "@@ -1,1 +1,2 @@\n a", "@@ -1,2 +1,1 @@\n a", "@@ -1,1 +1,1 @@\n a\n+b", "@@ -1,1 +1,1 @@\n-a\n-b\n+c", "@@ -1,1 +1,1 @@\n-a\n?b", "@@ -1,1 +1,1 @@\n a\n@@ 90 more lines @@", "@@ -1,0 +1,1 @@\n a"])
    expect(changeLines(head + part), part).toBeNull();
});

it("every button of the Company screen that stops something has the mark that lets it through", () => {
  const marked: [string, string][] = [
    ["company-panel/CompanyPanel.tsx", "stopWorker(task)"], ["company-panel/CompanyPanel.tsx", '"CANCELLED")}'], ["company-panel/CompanyPanel.tsx", 'busy || agent.status === "running"'],
    ["ui.ts", 't("company.pause")'], ["computer-pane.ts", 't("computer.stop")'], ["computer-pane.ts", '"computer.take"'], ["computer-work.ts", 't("computer.work.cancel")'],
    ["computer-trial.ts", 'button("computer.trial.stop"'], ["site-permissions-pane.ts", 't("sites.cancel")'], ["site-permissions-pane.ts", 't("sites.end")'], ["site-permissions-pane.ts", 't("sites.ownEnd")'],
  ];
  for (const [file, what] of marked) {
    const lines = readFileSync(new URL(`../${file}`, import.meta.url), "utf8").split("\n").filter(l => l.includes(what) && /button/.test(l));
    expect(lines.length, what).toBeGreaterThan(0);
    for (const line of lines) expect(line, what).toContain("cc-stop");
  }
});

it("nobody says yes to a question that cannot be read whole", async () => {
  const s = daemon({ ...change(A), question: { kind: "login", text: "x" } });
  const { press, allows } = await asked(s);
  expect(allows()).toBe(0);
  expect(screen.text()).toContain("braavo code --phone-answer 0a1b2c3d");
  await press("Reject · shop");
  expect(s.answers()).toEqual([post(A, false)]);

  const one = (q: any) => toCodeQuestions({ questions: [q] });
  const ask = (question: any) => one({ ...change(A), question })[0]!.ask;
  expect(one(change(A))).toEqual([{ id: A, project: "shop", until: change(A).until, ask: { kind: "change", path: "package.json", diff: DIFF, review: null } }]);
  for (const question of [null, {}, { kind: "change", path: "a" }, { kind: "change", path: "a", diff: "" }, { kind: "change", path: "", diff: "x" }, { kind: "change", diff: "x" },
    { kind: "change", path: "a", diff: "x", review: null }, { kind: "change", path: "a", diff: "x", review: { verdict: 1, reason: "r" } }, { kind: "change", path: "a", diff: "x", review: { verdict: "risky" } },
    { kind: "command" }, { kind: "command", command: "" }, { kind: "command", command: ["rm"] }]) expect(ask(question)).toBeNull();
  expect(one({ ...change(A), project: 5 })[0]).toMatchObject({ project: "?", ask: null });
  for (const id of ["../stop", "0A1B2C3D", "0a1b2c3", 7]) expect(one({ ...change(A), id })).toEqual([]);
  for (const raw of [null, {}, { questions: {} }]) expect(() => toCodeQuestions(raw)).toThrow("unreadable");
});

it.each(LOCALES)("has all its words in %s", async locale => {
  applyLocale(locale);
  const s = daemon(change(A, "package.json", { review: { verdict: "risky", reason: "r" } }), change("00000004", "b", { diff: "@@ x @@" }), command(B), { ...change("00000003"), question: {} });
  await asked(s, { t: makeT(locale) });
  expect(screen.text()).not.toMatch(/panel\.|computer\.|\{\w+\}/);
  expect(screen.all(".code-ask")).toHaveLength(4);
});

it("stands on the Company screen of the app and under Now, and goes with it", async () => {
  vi.useRealTimers();
  const s = daemon(change(A));
  const host = (cmd: string, args: any) => cmd === "daemon_request" && args.path.startsWith("/v1/code-questions") ? s.request(args.method, args.path, args.body)
    : cmd === "daemon_request" ? { status: 404, body: {} } : cmd === "daemon_status" ? { running: false } : null;
  for (const flags of [[], [PHONE_CODE_FLAG_KEY]]) {
    const app = await startApp({ host, channel: true, flags });
    expect(s.calls).toEqual([]); // nothing before its screen is open
    app.click(app.t("surface.company"));
    if (!flags.length) { await new Promise(r => setTimeout(r, 20)); expect(s.calls).toEqual([]); stopApp(); continue; }
    await app.see(".code-ask");
    app.click(app.t("now.button"));
    expect(app.all(".now-row").map(n => n.textContent).join()).toContain("shop · package.json");
    s.questions.push(change(B, "b.txt")); // what comes while Now is open stands there too
    (document as unknown as { run(e: object): void }).run({ type: "visibilitychange" });
    await vi.waitFor(() => expect(app.all(".now-row").map(n => n.textContent).join()).toContain("shop · b.txt"));
    app.click(app.t("surface.chat"));
    expect(app.all(".code-ask")).toEqual([]);
    app.click(app.t("surface.company"));
    await app.see(".code-ask");
    const section = app.all(".code-asks")[0]!, ends = vi.spyOn(document, "removeEventListener");
    const listening = (document as unknown as { listeners: Map<string, Set<() => void>> }).listeners.get("visibilitychange")!;
    expect([...listening].some(f => f.name === "back")).toBe(true);
    stopApp();
    expect(ends.mock.calls.some(([type, f]) => type === "visibilitychange" && (f as () => void).name === "back")).toBe(true);
    expect(section.isConnected).toBe(false);
  }
});
