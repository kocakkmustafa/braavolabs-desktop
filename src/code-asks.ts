// KOD-02: the questions of a coding job that was started from the phone, on the Company screen of the computer it runs on.
// OFF: nothing is made and nothing is asked without its flag. With the flag the local daemon still decides: one without
// these jobs, or none at all, shows nothing. The phone has no way to answer here: only a press of a person is an answer.
import { errorFromHost, type CodeQuestion, type DaemonClient } from "./daemon-client";
import { getLocale, type Translator } from "./i18n";
import { hidden, reordered, visible, type Piece } from "./visible-text";

export const PHONE_CODE_FLAG_KEY = "bv.flags.phoneCode";
/** Only the literal "1" shows the questions, in the build or on this computer. Missing or unreadable storage = off. */
export function phoneCodeOn(): boolean {
  if (import.meta.env.VITE_BRAAVO_PHONE_CODE === "1") return true;
  try { return globalThis.localStorage?.getItem(PHONE_CODE_FLAG_KEY) === "1"; }
  catch { return false; }
}

const POLL_MS = 5_000;
/** No daemon, or one without these jobs: that changes seldom. Coming back to the window looks at once. */
const SLOW_POLL_MS = 60_000;
/** After buttons have moved, a press of the pointer was perhaps meant for another one. */
const SETTLE_MS = 800;
/** What stops something is never held back: every such button of the Company screen has this mark. */
const STOPS = ".cc-stop, .kill-btn";

/** A change with its line breaks and tabs as they are; every other character that shows nothing gets its mark. */
export function changeText(value: string): Piece[] {
  const out: Piece[] = [];
  let run = "";
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (char === "\n" || char === "\t" || !hidden(code)) { run += char; continue; }
    if (run) out.push({ text: run, mark: false });
    run = "";
    out.push({ text: `[U+${code.toString(16).toUpperCase().padStart(4, "0")}]`, mark: true });
  }
  if (run) out.push({ text: run, mark: false });
  return out;
}

/** How many lines a change adds and takes away, or null when not every line of it is there: a file too large for a
 * comparison comes as one line that names only its size. Each part says how many lines it has; they are counted. */
export function changeLines(diff: string): { added: number; removed: number } | null {
  const lines = diff.split("\n");
  let at = lines.findIndex(l => l.startsWith("@@")), added = 0, removed = 0;
  if (at < 0) return null;
  while (at < lines.length) {
    const head = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(lines[at++]!);
    if (!head) return null;
    let before = Number(head[1] ?? 1), after = Number(head[2] ?? 1);
    while (before > 0 || after > 0) {
      const sign = lines[at++]?.[0];
      if (sign === "-") { before--; removed++; }
      else if (sign === "+") { after--; added++; }
      else if (sign === " ") { before--; after--; }
      else break;
    }
    if (before || after) return null;
  }
  return { added, removed };
}

const make = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = "") => {
  const n = document.createElement(tag);
  n.className = cls;
  n.textContent = text;
  return n;
};
/** What a job wrote is shown as text and keeps its direction to itself. */
function exact<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, pieces: Piece[], dir: "ltr" | "auto" = "ltr") {
  const box = make(tag, cls);
  box.dir = dir;
  for (const piece of pieces) {
    const part = make(piece.mark ? "bdi" : "span", piece.mark ? "cc-mark" : "", piece.text);
    if (piece.mark) part.dir = "ltr";
    box.append(part);
  }
  return box;
}
const plain = (pieces: Piece[]) => pieces.map(p => p.text).join("");

export interface CodeAsksDeps {
  t: Translator;
  client: Pick<DaemonClient, "codeQuestions" | "answerCodeQuestion"> | null;
  /** The sign-in this screen belongs to is still there, and nothing is being stopped. */
  alive: () => boolean;
  /** Told when other questions wait than before. */
  changed?: () => void;
}
export interface CodeAsks {
  element: HTMLElement;
  /** Looks for questions only while its screen is open. */
  setActive(active: boolean): void;
  /** What waits now, one line for each question. */
  waiting(): string[];
  dispose(): void;
}

/** Null without the flag or outside the app: the screen is then what it always was. */
export function mountCodeAsks({ t, client, alive, changed }: CodeAsksDeps): CodeAsks | null {
  if (!client || !phoneCodeOn()) return null;
  let active = false;
  let visit = 0; // an answer that arrives on a later visit says nothing there
  let turn = 0; // only the newest look may be shown
  let sending = 0; // while an answer is on its way a look cannot tell why a question is gone
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled: ReturnType<typeof setTimeout> | undefined;
  let rows = new Map<string, ReturnType<typeof question>>();
  const answered = new Set<string>(); // never shown again, whatever a late look says
  const onlyNo = new Set<string>(); // an answer may have arrived or not: after it there is no yes from here

  const root = make("section", "cp-section cp-approvals code-asks");
  root.hidden = true;
  const title = make("h3", "", t("panel.codeTitle"));
  title.id = "code-asks-title";
  root.setAttribute("aria-labelledby", title.id);
  const count = make("div", "cp-sr"); count.setAttribute("role", "status");
  const note = make("p", "company-sub"); note.setAttribute("role", "status");
  note.tabIndex = -1; // where the keyboard goes when its question is gone
  const bad = make("p", "cp-error"); bad.setAttribute("role", "alert");
  const list = make("ul", "cp-plain");
  root.append(title, count, note, bad, list);

  /** What stands on this screen takes no press of the pointer until it has settled: a question moves it. */
  function moved() {
    document.addEventListener("click", shield, true);
    clearTimeout(settled);
    settled = setTimeout(calm, SETTLE_MS);
  }
  function calm() { clearTimeout(settled); document.removeEventListener("click", shield, true); }
  function shield(e: MouseEvent) {
    if (!e.isTrusted || !e.detail) return; // the keyboard moves with its button
    const target = e.target as Element;
    if (!root.parentElement?.contains(target) || target.closest(STOPS)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }
  /** Why a question is gone: perhaps by the answer from here that nobody heard back from. */
  const gone = (id: string) => t(onlyNo.has(id) ? "panel.codeLost" : "panel.codeGone");
  const holds = () => root.contains(document.activeElement);
  function say(line: HTMLElement, text: string) {
    if (line.textContent === text) return;
    line.textContent = text;
    moved();
  }

  function question(q: CodeQuestion) {
    const { ask } = q;
    const size = ask?.kind === "change" ? changeLines(ask.diff) : null;
    const whole = ask?.kind === "command" || !!size; // nobody says yes here to what is not shown in full
    const command = { command: `braavo code --phone-answer ${q.id}` };
    const text = (value: string, pieces: Piece[], cls = "") => {
      const box = exact("pre", `cp-md-pre mono code-ask-text${cls}`, pieces);
      row.append(box);
      // Letters of two directions: what is read is not the order that is typed.
      if (!reordered(value)) return [box];
      const typed = exact("pre", `cp-md-pre mono code-ask-text${cls} cc-order`, pieces);
      row.append(make("div", "company-sub", t("computer.work.reviewOrder")), typed);
      return [box, typed];
    };
    const path = ask?.kind === "change" ? visible(ask.path, true) : [];
    const name = [plain(visible(q.project, true)), plain(path)].filter(Boolean).join(" · ");
    const row = make("li", "code-ask");
    const head = make("div", "company-name");
    head.append(exact("bdi", "cp-badge mono", visible(q.project, true)));
    if (ask) head.append(make("span", "", t(ask.kind === "change" ? "panel.codeChange" : "panel.codeCommand")));
    row.append(head);
    if (ask?.kind === "change") {
      const where = make("div", "company-sub");
      where.append(exact("bdi", "mono", path));
      if (size) where.append(make("span", "", ` · ${t("panel.eventsLines", { added: String(size.added), removed: String(size.removed) })}`));
      row.append(where);
      for (const diff of text(ask.diff, changeText(ask.diff), " code-ask-diff")) {
        diff.tabIndex = 0; // it can be longer than its box, and the keyboard reads it too
        diff.setAttribute("role", "group");
        diff.setAttribute("aria-label", plain(path));
      }
      if (!size) row.append(make("div", "company-sub", t("panel.codePart", command)));
      if (ask.review) {
        const review = make("div", "company-sub", `${t("panel.codeReview")}: `);
        review.append(exact("bdi", "", visible(`${ask.review.verdict} · ${ask.review.reason}`), "auto"));
        row.append(review);
      }
    } else if (ask) {
      text(ask.command, visible(ask.command));
      row.append(make("div", "company-sub", t("panel.codeNoUndo")));
    } else row.append(make("div", "company-sub", t("panel.codeUnread", command)));
    const until = Date.parse(q.until ?? "");
    if (Number.isFinite(until)) row.append(make("div", "company-sub", t("panel.codeUntil", { time: new Intl.DateTimeFormat(getLocale(), { timeStyle: "short" }).format(until) })));

    let busy = false;
    const buttons = make("div", "cp-inline");
    const draw = () => { for (const b of buttons.children) b.setAttribute("aria-disabled", String(busy)); }; // not switched off: the keyboard would lose it
    async function answer(yes: boolean) {
      if (busy || !active || !alive() || (yes && (!whole || onlyNo.has(q.id)))) return;
      const here = visit;
      busy = true;
      sending++;
      turn++; // a look that is on its way was sent before this answer
      draw();
      let said: string;
      try {
        await client!.answerCodeQuestion(q.id, yes);
        answered.add(q.id);
        said = t(yes ? "panel.codeYes" : "panel.codeNo");
      } catch (error) {
        const { status, code } = errorFromHost(error);
        if (status === 404) { answered.add(q.id); said = gone(q.id); }
        else if (status >= 400 && status < 500) said = t(`panel.err.${code}`); // the request was refused: the question stands as before
        else {
          onlyNo.add(q.id);
          said = t("panel.codeUnsure");
        }
      }
      busy = false;
      sending--;
      if (active && here === visit) {
        const held = holds();
        if (onlyNo.has(q.id)) allow?.remove();
        draw();
        say(note, `${name} · ${said}`);
        show([...rows.values()].map(r => r.q));
        if (held && !holds()) note.focus({ preventScroll: true });
      }
      void look();
    }
    const button = (yes: boolean) => {
      const label = t(yes ? "panel.approvalsAllow" : "panel.approvalsReject");
      const b = make("button", "set-btn", label);
      b.type = "button";
      b.setAttribute("aria-label", `${label} · ${name}`);
      b.addEventListener("click", e => { if (e.isTrusted) void answer(yes); }); // only a press of a person is an answer
      buttons.append(b);
      return b;
    };
    const allow = whole && !onlyNo.has(q.id) ? button(true) : null;
    button(false);
    row.append(buttons);
    return { q, row, name, key: JSON.stringify(q) };
  }

  function show(questions: CodeQuestion[]) {
    const held = holds();
    const next: typeof rows = new Map();
    for (const q of questions) {
      if (answered.has(q.id)) continue;
      const old = rows.get(q.id);
      next.set(q.id, old?.key === JSON.stringify(q) ? old : question(q));
    }
    // What stays is not touched: its place in a long change and the keyboard stay as well.
    let other = false;
    for (const [id, old] of rows) {
      if (next.get(id) === old) continue;
      old.row.remove();
      other = true;
      if (!next.has(id) && !answered.has(id)) say(note, `${old.name} · ${gone(id)}`);
    }
    rows = next;
    for (const { row } of rows.values()) if (!row.parentElement) { list.append(row); other = true; }
    root.hidden = !rows.size && !note.textContent && !bad.textContent;
    if (!other) return;
    count.textContent = rows.size ? t("panel.approvalsPending", { count: rows.size }) : "";
    moved();
    if (held && !holds()) note.focus({ preventScroll: true }); // never the next button: nobody has read that question
    changed?.();
  }

  async function look(): Promise<void> {
    clearTimeout(timer);
    if (sending) return; // the answer looks when it is through
    const mine = ++turn;
    let wait = POLL_MS;
    if (active && alive() && !document.hidden) {
      let questions: CodeQuestion[] | null = null, fault = "";
      try { questions = await client!.codeQuestions(); }
      catch (error) {
        const e = errorFromHost(error);
        if (e.status === 404 || e.code === "not-running") { questions = []; wait = SLOW_POLL_MS; }
        else fault = t("panel.codeFailed"); // what stands here stays: the daemon says whether it still waits
      }
      if (!active || mine !== turn) return;
      say(bad, fault);
      show(questions ?? [...rows.values()].map(r => r.q));
    }
    if (active) timer = setTimeout(() => void look(), wait);
  }
  const back = () => { if (active) void look(); };
  globalThis.addEventListener?.("focus", back);
  document.addEventListener("visibilitychange", back);

  function setActive(on: boolean) {
    if (on === active) return;
    active = on;
    visit++;
    if (on) return void look();
    turn++;
    clearTimeout(timer);
    show([]);
    note.textContent = bad.textContent = "";
    root.hidden = true;
    calm(); // its screen is gone
  }
  return {
    element: root, setActive,
    waiting: () => [...rows.values()].map(r => r.name),
    dispose() {
      setActive(false);
      globalThis.removeEventListener?.("focus", back);
      document.removeEventListener("visibilitychange", back);
      root.remove();
    },
  };
}
