// EK1-06: connecting this computer. The server may want the eight digits it e-mails to the owner; the
// user types them here and native code sends them. Nothing here keeps, logs or signs the code.
type T = (key: string, vars?: Record<string, string | number>) => string;
export type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

export type ConnectProblem = "code" | "badCode" | "tooOften" | "notSent" | "busy" | "unreachable" | "unavailable" | "store" | "failed";
// The texts of src-tauri/src/computer_executor.rs, computer_executor/key.rs and computer_dispatch.rs; a test keeps them equal.
export const CONNECT_PROBLEMS: ReadonlyArray<readonly [string, ConnectProblem]> = [
  ["the server asks for the code from the e-mail", "code"],
  ["the code is wrong or has expired", "badCode"],
  ["too many codes were asked for", "tooOften"],
  ["the server did not send a code", "notSent"],
  ["another step is in progress on this computer", "busy"],
  ["the enrollment result is unknown", "unreachable"],
  ["no platform dispatch key is pinned in this build", "unavailable"],
  ["no safe credential store on this computer", "store"],
];
const problemOf = (e: unknown): ConnectProblem => {
  const words = String(e instanceof Error ? e.message : e);
  return CONNECT_PROBLEMS.find(([native]) => native === words)?.[1] ?? "failed";
};

/** The text of `NOT_CONNECTED` in computer_executor/key.rs: connecting is asked natively, by itself. */
export const NOT_CONNECTED = "this computer is not connected yet";
export const notConnected = (e: unknown) => String(e instanceof Error ? e.message : e) === NOT_CONNECTED;
/** Native refused because the server wants the code first. */
export const wantsCode = (e: unknown) => problemOf(e) === "code";

/** Hidden until the server wants a code. `connected`: the computer key counts from now on.
 *  `failed`: a try to connect ended without one, and may have made or removed a key all the same. */
export function createEnrollCode(d: { t: T; invoke: Invoke; now: () => number; connected: () => void; failed?: () => void }) {
  const { t } = d;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string) => {
    const n = document.createElement(tag);
    n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  let busy = false;
  let disposed = false;
  const button = (label: string, run: () => void, cls = "set-btn") => {
    const b = el("button", cls, label);
    b.type = "button";
    b.addEventListener("click", () => { if (!busy && !disposed) run(); });
    return b;
  };

  const root = el("div", "enroll-code");
  const entry = el("div", "enroll-code-entry");
  entry.setAttribute("role", "group");
  entry.setAttribute("aria-label", t("enroll.title"));
  const mail = button(t("enroll.send"), () => void send());
  const digits = el("input", "key-input");
  digits.type = "text"; digits.inputMode = "numeric"; digits.autocomplete = "one-time-code"; digits.maxLength = 8;
  digits.placeholder = t("enroll.label"); digits.setAttribute("aria-label", t("enroll.label"));
  const go = button(t("enroll.connect"), () => void submit(), "set-btn primary");
  digits.addEventListener("keydown", e => { if (e.key === "Enter" && !e.repeat && !busy && !disposed) void submit(); });
  const row = el("div", "cp-inline"); row.append(mail, digits, go);
  entry.append(el("p", "cp-hint", t("enroll.why")), row);
  entry.hidden = true;
  const status = el("p", "cp-sub"); status.setAttribute("role", "status");
  root.append(entry, status);

  const say = (text: string, error = false) => { status.textContent = text; status.className = error ? "cp-error" : "cp-sub"; };
  function lock(on: boolean) { busy = on; mail.disabled = digits.disabled = go.disabled = on; }

  /** The server wants the code: show where to ask for it and where to type it. */
  function ask() {
    entry.hidden = false;
    say(t("enroll.code"));
    mail.focus();
  }
  function reset() { entry.hidden = true; digits.value = ""; say(""); }

  async function send() {
    lock(true); say(t("enroll.working"));
    let problem: ConnectProblem | undefined;
    try { await d.invoke("computer_executor_code"); } catch (e) { problem = problemOf(e); }
    if (disposed) return;
    lock(false);
    if (problem) say(t(`enroll.${problem}`), true);
    else { say(t("enroll.sent")); digits.focus(); }
  }

  async function submit() {
    const code = digits.value.replace(/\s/g, "");
    if (!/^\d{8}$/.test(code)) { say(t("enroll.eight"), true); digits.focus(); return; }
    await connect(code);
  }

  /** Without a code: the first try, or again after a lost answer. */
  async function connect(code?: string): Promise<void> {
    if (busy || disposed) return;
    lock(true); say(t("enroll.working"));
    digits.value = ""; // it was for this one try
    let problem: ConnectProblem | undefined;
    let answer: unknown;
    try { answer = await d.invoke("computer_executor_connect", { ts: d.now(), ...(code ? { code } : {}) }); } catch (e) { problem = problemOf(e); }
    if (disposed) return;
    lock(false);
    if (problem) d.failed?.();
    if (answer === false) { say(entry.hidden ? "" : t("enroll.code")); return; } // the user said no in the native question
    if (problem === "code") { ask(); return; }
    if (problem) { say(t(`enroll.${problem}`), true); if (!entry.hidden) digits.focus(); return; }
    reset();
    say(t("enroll.done"));
    d.connected();
  }

  return { element: root, busy: () => busy, ask, reset, connect, dispose: () => { disposed = true; digits.value = ""; } };
}
