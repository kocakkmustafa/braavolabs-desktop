import { isAbsolutePath, isTraversal } from "./governance";
import { settleWithin, STOP_STEP_TIMEOUT_MS } from "./hard-stop";
import type { Translator } from "./i18n";
import { type GateFn, governedPtySpawn, MAX_RUNNING_SESSIONS, PtySessions, type TauriPtyDriver } from "./pty";
import { LISTED_SPECS, LISTED_TOOLS, SPAWN_VENDORS, type SpawnVendor, VENDOR_SPECS } from "./spawn";

type Command = "claude" | "codex" | "gemini";
export function inventoryRows(raw: unknown) {
  const data = raw as { agents?: unknown; partial?: unknown } | null;
  if (!Array.isArray(data?.agents) || data.agents.length > 768 || typeof data.partial !== "boolean") return null;
  const rows: { command: Command; name: string }[] = [];
  for (const entry of data.agents) {
    const { name, command } = entry ?? {};
    if (!["claude", "codex", "gemini"].includes(command) || typeof name !== "string" ||
        !/^[\p{L}\p{N}_][\p{L}\p{N}_-]{0,63}$/u.test(name) || /[A-Za-z0-9_-]{32}|(?:^|[^A-Za-z0-9_-])sk-[A-Za-z0-9_-]{6}/.test(name)) return null;
    rows.push({ command, name });
  }
  return { rows, partial: data.partial };
}

/** The screen of one session. */
export interface SessionTerminal {
  element: HTMLElement;
  /** Once, after `element` is on the page. */
  open(): void;
  write(bytes: Uint8Array): void;
  /** What the person types, and what the terminal itself answers to the program. */
  onInput(send: (data: string) => void): void;
  /** F6: out of the terminal, which keeps Tab and Escape for the program. */
  onLeave(leave: () => void): void;
  /** The program has ended: the text stays, nothing is typed any more. */
  end(): void;
  dispose(): void;
}

/** The host opens every session with this size (`pty_spawn`). */
export const SESSION_SIZE = { cols: 80, rows: 24 } as const;

/** xterm.js, loaded only when a session is opened. A link the program prints is text: nothing here opens it. */
export async function loadTerminal(): Promise<() => SessionTerminal> {
  const [{ Terminal }] = await Promise.all([import("@xterm/xterm"), import("@xterm/xterm/css/xterm.css")]);
  return () => {
    const term = new Terminal({ ...SESSION_SIZE, fontSize: 11, scrollback: 1000, linkHandler: { activate: () => {} } });
    const element = document.createElement("div");
    let leave = () => {};
    term.attachCustomKeyEventHandler((event) => {
      if (event.key !== "F6") return true;
      event.preventDefault();
      if (event.type === "keydown") leave();
      return false;
    });
    return {
      element,
      open: () => term.open(element),
      write: (bytes) => term.write(bytes),
      onInput: (send) => { term.onData(send); },
      onLeave: (fn) => { leave = fn; },
      end: () => { term.options.disableStdin = true; term.options.cursorBlink = false; },
      dispose: () => term.dispose(),
    };
  };
}

export interface SessionDeps {
  /** The question to the person. Gives the one-time token the host spends. */
  gate: GateFn;
  driver: TauriPtyDriver;
  /** The folder the field starts with. */
  folder(): string;
  terminal?: typeof loadTerminal;
}

/** The sessions this window opened, so that a reload of the page leaves none running unseen. */
const OPEN_KEY = "bv.pty.open";
const openIds = (): string[] => {
  try {
    const ids: unknown = JSON.parse(sessionStorage.getItem(OPEN_KEY) ?? "[]");
    return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
  } catch { return []; }
};
const keepIds = (ids: string[]) => { try { sessionStorage.setItem(OPEN_KEY, JSON.stringify(ids)); } catch { /* Stop everything still reaches them */ } };
/** Kept from the yes until the host names the session: a reload in between must not lose it. */
const STARTING = "starting";

/**
 * Once, when the page is loaded and before anything is asked: whatever the page before had open has no screen any more,
 * so it ends, with every switch off too. The host ends all its sessions, also one whose name never arrived here.
 */
export async function endLeftSessions(invoke: ((cmd: string) => Promise<unknown>) | undefined): Promise<void> {
  if (!invoke || !openIds().length) return;
  const done = await settleWithin(Promise.resolve().then(() => invoke("invalidate_actions")), STOP_STEP_TIMEOUT_MS);
  if (done.ok) keepIds([]); // else the next load tries again
}

const node = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] => {
  const made = document.createElement(tag);
  made.className = cls;
  made.textContent = text;
  return made;
};

/** Start and stop of the listed tools. `element` holds the folder, the list (`tools`) and the open sessions. */
function agentSessions(t: Translator, deps: SessionDeps, current: () => boolean) {
  const { driver } = deps;
  const sessions = new PtySessions();
  const shown = new Set<() => void>();
  const element = node("div", "agent-sessions");
  const label = node("label", "cp-field", t("panel.workerFolder"));
  const folder = node("input", "changes-path");
  folder.type = "text";
  folder.placeholder = t("changes.pathPlaceholder");
  folder.value = deps.folder();
  label.append(folder);
  const said = node("div", "laneb-gate-err");
  said.setAttribute("role", "status");
  const tools = node("div");
  const open = node("div", "agent-sessions-open");
  element.append(label, said, tools, open);
  let asking = false;

  const say = (text: string) => { said.textContent = text; if (text) said.scrollIntoView?.({ block: "nearest" }); };

  const show = (sessionId: string, command: string, cwd: string, screen: SessionTerminal) => {
    const block = node("div", "laneb-vendor");
    block.setAttribute("role", "group");
    block.setAttribute("aria-label", `${command} · ${cwd}`);
    const head = node("div", "laneb-head");
    const state = node("span", "laneb-badge on", t("publish.stateRun"));
    state.setAttribute("role", "status");
    const stop = node("button", "set-btn", t("chat.stop"));
    stop.type = "button";
    stop.setAttribute("aria-label", `${t("chat.stop")}: ${command}`);
    stop.append(node("kbd", "agent-key", "F6"));
    const name = node("bdi", "laneb-name mono", command);
    head.append(name, state, stop);
    const place = node("bdi", "laneb-version mono", cwd);
    const frame = node("div", "agent-terminal");
    frame.dir = "ltr";
    frame.append(screen.element);
    const fault = node("div", "laneb-gate-err");
    fault.setAttribute("role", "status");
    block.append(head, place, fault, frame);
    open.append(block);
    const close = () => { shown.delete(close); screen.dispose(); block.remove(); };
    shown.add(close);

    let over = false;
    stop.addEventListener("click", () => {
      if (over) { close(); return; }
      if (stop.getAttribute("aria-disabled") === "true") return;
      stop.setAttribute("aria-disabled", "true");
      void settleWithin(driver.kill(sessionId), STOP_STEP_TIMEOUT_MS).then((done) => {
        if (over) return;
        stop.removeAttribute("aria-disabled");
        if (done.ok) { sessions.noteKill(sessionId); end(null); return; }
        fault.textContent = t("kill.failedNative");
      });
    });
    const end = (code: number | null) => {
      if (over) return;
      over = true;
      sessions.noteExit(sessionId, code); // after a Stop it stays "killed"
      keepIds(openIds().filter((id) => id !== sessionId));
      const failed = code !== null && code !== 0;
      state.textContent = code === null ? t("computer.trail.stopped") : failed ? `${t("chat.statusDone")} · ${code}` : t("chat.statusDone");
      state.className = "laneb-badge off";
      fault.textContent = "";
      screen.end();
      stop.removeAttribute("aria-disabled");
      stop.textContent = t("kill.closeBtn");
      stop.setAttribute("aria-label", `${t("kill.closeBtn")}: ${command}`);
    };

    screen.open();
    screen.onLeave(() => stop.focus());
    screen.onInput((data) => {
      if (over) return;
      sessions.noteInput(sessionId, new TextEncoder().encode(data).length);
      void driver.write(sessionId, data).catch(() => {}); // the end of the session is told by its own event
    });
    driver.attach(sessionId, {
      output: (bytes) => { sessions.noteOutput(sessionId, bytes.length); screen.write(bytes); },
      exit: end,
    });
    block.scrollIntoView?.({ block: "nearest" });
  };

  const refusal = (reason: string, vendor: SpawnVendor): string => {
    if (/use your own API key/.test(reason)) return t("laneB.signIn.ownKey", { keys: VENDOR_SPECS[vendor].keyEnv.join(" / ") });
    if (/not found on PATH/.test(reason)) return t("laneB.notFound", { bin: VENDOR_SPECS[vendor].bin });
    if (/allowlist|cwd|directory/i.test(reason)) return t("gov.reason.folder");
    return reason;
  };

  const start = async (vendor: SpawnVendor, args: string[]) => {
    if (asking || !current()) return;
    say("");
    const cwd = folder.value.trim();
    if (!isAbsolutePath(cwd) || isTraversal(cwd)) { say(t("gov.reason.folder")); folder.focus(); return; }
    if (sessions.running().length >= MAX_RUNNING_SESSIONS) { say(t("panel.err.busy")); return; }
    asking = true;
    try {
      const terminal = await (deps.terminal ?? loadTerminal)(); // before the question: nothing runs without its screen
      if (!current()) return;
      keepIds([...openIds(), STARTING]);
      const outcome = await governedPtySpawn({ vendor, cwd, args }, deps.gate, driver, sessions);
      if (!outcome.ok) { if (current()) say(refusal(outcome.reason, vendor)); return; }
      keepIds([...openIds(), outcome.sessionId]);
      try {
        if (!current()) throw new Error("the page is gone");
        show(outcome.sessionId, [VENDOR_SPECS[vendor].bin, ...args].join(" "), cwd, terminal());
      } catch (error) {
        sessions.noteKill(outcome.sessionId);
        await driver.kill(outcome.sessionId);
        throw error;
      }
    } catch (error) {
      if (current()) say(`${t("toast.error")}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      asking = false;
      keepIds(openIds().filter((id) => id !== STARTING));
    }
  };

  return {
    element,
    tools,
    button(vendor: SpawnVendor, args: string[]) {
      const button = node("button", "set-btn", t("playbook.start"));
      button.type = "button";
      button.setAttribute("aria-label", `${t("playbook.start")}: ${[VENDOR_SPECS[vendor].bin, ...args].join(" ")}`);
      button.addEventListener("click", () => { void start(vendor, args); });
      return button;
    },
    dispose() {
      for (const close of [...shown]) close();
      driver.dispose();
    },
  };
}

/** What a person should know before the start, in the words of "Your CLIs". */
function signInNotes(t: Translator, vendor: SpawnVendor): HTMLElement[] {
  const spec = VENDOR_SPECS[vendor];
  const lines = spec.signIn === "subscription"
    ? [t("laneB.risk.subscription"), t("laneB.signIn.subscription")]
    : [t("laneB.signIn.ownKey", { keys: spec.keyEnv.join(" / ") })];
  return lines.map((line) => node("div", "laneb-signin", line));
}

export function agentInventory(t: Translator, invoke: (cmd: string) => Promise<unknown>, current: () => boolean, deps?: SessionDeps) {
  const host = document.createElement("div");
  host.className = "cp-field";
  const title = document.createElement("b");
  title.textContent = t("inventory.agents");
  const refresh = document.createElement("button");
  refresh.className = "set-btn";
  refresh.textContent = t("changes.refresh");
  const list = document.createElement("div");
  list.setAttribute("role", "status");
  host.append(title, refresh, list);
  let sessions: ReturnType<typeof agentSessions> | undefined;
  const line = (command: string, name?: string) => {
    const row = document.createElement("div");
    row.className = "company-row mono";
    if (name !== undefined) {
      const label = document.createElement("bdi");
      label.textContent = name;
      row.append(label);
    }
    row.append(command);
    return row;
  };
  /** By tool: claude and codex can be started, and claude as one of its agents. Codex knows no such choice. */
  const startable = (rows: { command: Command; name: string }[]) => {
    if (!deps) return;
    sessions ??= agentSessions(t, deps, current);
    if (!host.contains(sessions.element)) host.append(sessions.element);
    const { tools, button } = sessions;
    tools.replaceChildren();
    for (const vendor of SPAWN_VENDORS) {
      const head = line(vendor);
      head.append(button(vendor, []));
      tools.append(head, ...signInNotes(t, vendor));
      for (const { name } of rows.filter((row) => row.command === vendor)) {
        const row = line(vendor, name);
        if (vendor === "claude") row.append(button(vendor, ["--agent", name]));
        tools.append(row);
      }
    }
    for (const tool of LISTED_TOOLS) {
      const named = rows.filter((row) => row.command === tool);
      if (!named.length) continue;
      tools.append(line(LISTED_SPECS[tool].bin), node("div", "laneb-signin", t("laneB.notStartedHere", { page: t("surface.company") })),
        ...named.map(({ name }) => line(tool, name)));
    }
  };
  refresh.onclick = async () => {
    if (!current() || refresh.disabled) return;
    refresh.disabled = true;
    list.textContent = t("update.checking");
    try {
      const reply = await settleWithin(invoke("local_agent_inventory"), STOP_STEP_TIMEOUT_MS);
      if (!current()) return;
      const data = reply.ok && inventoryRows(reply.value);
      if (!data) { list.textContent = t("update.failed"); return; }
      list.textContent = data.partial ? t("inventory.partial") : data.rows.length ? "" : t("panel.noAgents");
      if (deps && (reply.value as { startable?: unknown }).startable === true) { startable(data.rows); return; }
      for (const { command, name } of data.rows) list.append(line(command, name));
    } catch { if (current()) list.textContent = t("update.failed"); }
    finally { refresh.disabled = false; }
  };
  return Object.assign(host, { dispose: () => sessions?.dispose() });
}
