/**
 * Computer control (plan 5.8) — the agent sees the screen and uses the mouse and keyboard,
 * under the same fail-closed gate as every other side effect (governance.ts).
 *
 * - Off by default. A session is started by the user and ends after 15 minutes, 50 actions
 *   or the Stop button, whichever comes first (enforced by the Rust host, computer.rs).
 * - Reading the screen (a screenshot) needs one approval per session.
 * - Every write — click, type, key, scroll — needs its own approval. The token is bound to
 *   the target app, the point and the text, so an approval for one click cannot be spent
 *   on another.
 * - Only apps the user allowed (~/.braavo/computer.json "allowApps", by bundle id) can be
 *   controlled. Some apps can never be: system settings, password and key stores, terminals
 *   and script runners, finance and identity apps, login and authentication prompts,
 *   Braavolabs itself (an agent must not approve its own actions) and web browsers — web
 *   pages go through the Braavo browser, whose URL policy blocks banking, payment and
 *   government sites.
 * - Right before every action the host checks the frontmost app again; when it is not the
 *   approved one, the action is cancelled. Typing into a password field is always refused.
 *
 * The lists here are mirrored in src-tauri/src/computer.rs (a test keeps them equal); the
 * host is the real enforcement point.
 */
import type { ActionDetail, ActionKind } from "./governance";
import type { GateFn } from "./browser";

export const SESSION_MAX_ACTIONS = 50;
export const SESSION_MAX_MINUTES = 15;

/** Apps that can never be controlled, by exact bundle id. */
export const BLOCKED_APPS: readonly string[] = [
  "com.apple.systempreferences", "com.apple.Settings", "com.apple.keychainaccess", "com.apple.Passwords",
  "com.apple.Terminal", "com.googlecode.iterm2", "dev.warp.Warp-Stable", "org.alacritty", "net.kovidgoyal.kitty",
  "com.mitchellh.ghostty", "com.github.wez.wezterm", "co.zeit.hyper", "com.apple.ScriptEditor2", "com.apple.Automator",
  "com.apple.shortcuts", "com.apple.AppStore", "com.apple.ActivityMonitor", "com.apple.DiskUtility", "com.apple.installer",
  "com.apple.MigrateAssistant", "com.apple.SecurityAgent", "com.apple.loginwindow", "com.apple.LocalAuthentication.UIAgent",
  "com.apple.coreautha", "com.apple.UserNotificationCenter", "com.apple.Passbook",
  "com.1password.1password", "com.agilebits.onepassword7", "com.bitwarden.desktop", "com.lastpass.LastPass",
  "com.dashlane.dashlanephonefinal", "org.keepassxc.keepassxc", "com.yubico.yubioath",
  "com.braavolabs.desktop",
];

/** Bundle-id prefixes of web browsers: web pages go through the Braavo browser instead. */
export const BROWSER_PREFIXES: readonly string[] = [
  "com.apple.Safari", "com.google.Chrome", "org.mozilla.firefox", "com.microsoft.edgemac", "com.brave.Browser",
  "company.thebrowser.", "com.operasoftware.", "com.vivaldi.", "org.chromium.", "app.zen-browser.",
];

/** Windows and Linux have no bundle ids: native names a program "win.<file>.<hash>" or "linux.<file>.<hash>".
 * Programs that are never controlled, by that file name without ".exe". Mirrored from computer_platform.rs. */
export const BLOCKED_PROGRAMS: readonly string[] = [
  "applicationframehost", "cmd", "conhost", "consent", "control", "credentialuibroker", "dllhost", "explorer", "lockapp", "logonui", "mmc",
  "msconfig", "mshta", "msiexec", "openconsole", "powershell", "powershell_ise", "pwsh", "regedit", "rundll32", "searchhost", "securityhealthsystray",
  "shellexperiencehost", "startmenuexperiencehost", "systemsettings", "taskmgr", "windowsterminal", "wscript", "cscript", "wt", "bash", "wsl", "java",
  "javaw", "node", "mintty", "git-bash", "conemu", "conemu64", "cmder", "putty", "kitty_portable", "mobaxterm", "securecrt", "ttermpro", "nu",
  "ubuntu", "debian", "regedt32", "mstsc", "vmconnect", "anydesk", "teamviewer", "rustdesk", "autohotkey", "autohotkey64", "autohotkey32",
  "autohotkeyu64", "procexp", "procexp64", "processhacker", "systeminformer", "rofi", "dmenu", "krunner", "xfce4-appfinder", "lxpolkit", "busybox",
  "remmina", "sh", "zsh", "fish", "dash", "xterm", "urxvt", "konsole", "gnome-terminal", "gnome-terminal-server", "ptyxis", "kgx", "gnome-console",
  "xfce4-terminal", "mate-terminal", "lxterminal", "qterminal", "terminator", "tilix", "guake", "yakuake", "foot", "st", "gnome-control-center",
  "gnome-shell", "plasmashell", "kwin_x11", "gnome-software", "plasma-discover", "synaptic", "seahorse", "kwalletmanager", "gnome-system-monitor",
  "plasma-systemmonitor", "gnome-disks", "gparted", "polkit-gnome-authentication-agent-1", "polkit-kde-authentication-agent-1", "pinentry",
  "pinentry-gtk-2", "pinentry-qt", "pinentry-gnome3", "gcr-prompter", "gjs", "gjs-console", "perl", "ruby", "alacritty", "kitty", "wezterm",
  "wezterm-gui", "ghostty", "hyper", "warp", "tabby", "1password", "bitwarden", "lastpass", "dashlane", "keepass", "keepassxc", "keeper",
  "keeperpasswordmanager", "nordpass", "enpass", "roboform", "protonpass", "proton_pass", "yubioath-desktop", "authenticator", "braavolabs",
  "braavolabs-desktop", "electron", "dotnet", "mono", "wine", "wine-preloader", "wine64", "wine64-preloader", "ssh", "sshd", "xpra", "sudo", "su",
  "pkexec", "tmux", "screen",
];
export const BROWSER_PROGRAMS: readonly string[] = [
  "chrome", "google-chrome", "chromium", "chromium-browser", "firefox", "firefox-bin", "firefox-esr", "msedge", "microsoft-edge", "iexplore", "brave",
  "brave-browser", "opera", "vivaldi", "vivaldi-bin", "zen", "zen-bin", "librewolf", "waterfox", "tor", "epiphany", "falkon", "arc", "browser",
  "yandex-browser", "duckduckgo", "floorp", "mullvadbrowser", "mullvad-browser", "seamonkey", "palemoon", "maxthon", "thorium", "thorium-browser",
];

/** Families whose names carry a version or a letter behind them ("python3.13t"). */
export const BLOCKED_FAMILIES: readonly string[] = ["python", "qemu-", "ld-linux", "ld-musl"];

/** "browser", "blocked", or null for a program that may be asked for. The version at the end of a name does not hide it. */
function programKind(id: string): "browser" | "blocked" | null {
  const file = /^(?:win|linux)\.(.+)$/.exec(id.toLowerCase())?.[1];
  if (!file) return null;
  const name = file.replace(/\.[^.]*$/, "").replace(/\.exe$/, "");
  const names = [name, name.replace(/[\d.-]+$/, "")];
  if (names.some(n => BROWSER_PROGRAMS.includes(n))) return "browser";
  return names.some(n => BLOCKED_PROGRAMS.includes(n)) || BLOCKED_FAMILIES.some(f => name.startsWith(f)) ? "blocked" : null;
}

/** Finance and identity apps by name or bundle id (English and Turkish words). */
export const FINANCE_IDENTITY = /bank|banka|wallet|cüzdan|cuzdan|crypto|kripto|coin|paypal|revolut|\bwise\b|ledger|trezor|exodus|kraken|robinhood|broker|borsa|trading|e-?devlet|\bgov\b|devlet|identity|kimlik|passport|pasaport|authenticator/i;

/** Key combinations that open launchers or end the session — never sent. */
export const BLOCKED_KEYS: readonly string[] = ["cmd+space", "ctrl+space", "cmd+alt+escape", "cmd+ctrl+q", "cmd+shift+q", "cmd+alt+shift+q", "cmd+ctrl+power", "cmd+alt+power"];

export interface TargetApp { bundleId: string; name?: string }

/** Why an app can never be controlled, or null. */
export function blockedReason(app: TargetApp | undefined): string | null {
  if (!app?.bundleId) return "computer control needs the target app";
  const id = app.bundleId;
  const program = programKind(id);
  if (program === "blocked" || BLOCKED_APPS.some(b => b.toLowerCase() === id.toLowerCase())) return `${app.name || id} cannot be controlled (system, security or Braavolabs itself)`;
  if (program === "browser" || BROWSER_PREFIXES.some(p => id.startsWith(p))) return "web pages are driven only through the Braavo browser, whose URL policy blocks banking, payment and government sites";
  if (FINANCE_IDENTITY.test(id) || FINANCE_IDENTITY.test(app.name ?? "")) return `${app.name || id} looks like a finance or identity app and cannot be controlled`;
  return null;
}

/** "Cmd+Shift+S" → "cmd+shift+s" with the modifiers in a fixed order. */
export function normalizeKeys(combo: string): string {
  const parts = combo.toLowerCase().split("+").map(p => p.trim()).filter(Boolean)
    .map(p => ({ command: "cmd", "⌘": "cmd", option: "alt", opt: "alt", "⌥": "alt", control: "ctrl", "⌃": "ctrl", "⇧": "shift", esc: "escape", enter: "return" } as Record<string, string>)[p] ?? p);
  const order = ["cmd", "ctrl", "alt", "shift"];
  const mods = order.filter(m => parts.includes(m));
  const rest = parts.filter(p => !order.includes(p));
  return [...mods, ...rest].join("+");
}

// ── action model ────────────────────────────────────────────────────────────

export type ComputerAction =
  | { op: "screenshot" }
  | { op: "click" | "double_click" | "right_click"; revision?: number; x: number; y: number }
  | { op: "type"; text: string }
  | { op: "key"; keys: string }
  | { op: "scroll"; x: number; y: number; dx: number; dy: number };

/**
 * An action → its governance kind and detail. The summary (audit ledger) never carries
 * typed text — only its length; the raw text is bound and shown in the native dialog.
 */
export function computerActionToGate(a: ComputerAction, app: TargetApp, sessionId: string, background = false): { kind: ActionKind; detail: ActionDetail } {
  const { kind, detail } = toGate(a, app, sessionId);
  // BIL-07: said in the token, the dialog and the log, and only when it is so.
  return { kind, detail: background ? { ...detail, background: true, summary: `${detail.summary} in the background` } : detail };
}
function toGate(a: ComputerAction, app: TargetApp, sessionId: string): { kind: ActionKind; detail: ActionDetail } {
  const who = app.name || app.bundleId;
  if (a.op === "screenshot") return { kind: "computer.read", detail: { app: app.bundleId, ...(app.name ? { appName: app.name } : {}), selector: sessionId, summary: `read the screen (session ${sessionId.slice(0, 8)})` } };
  const base = { selector: sessionId, app: app.bundleId, interactKind: a.op };
  switch (a.op) {
    case "click": case "double_click": case "right_click":
      return { kind: "computer.interact", detail: { ...base, ...(a.op === "click" && a.revision !== undefined ? { value: String(a.revision) } : {}), x: Math.round(a.x), y: Math.round(a.y), summary: `${a.op.replace("_", " ")} at ${Math.round(a.x)},${Math.round(a.y)} in ${who}` } };
    case "type":
      return { kind: "computer.interact", detail: { ...base, value: a.text, summary: `type ${a.text.length} chars in ${who}` } };
    case "key": {
      const keys = normalizeKeys(a.keys);
      return { kind: "computer.interact", detail: { ...base, value: keys, summary: `press ${keys} in ${who}` } };
    }
    case "scroll":
      return { kind: "computer.interact", detail: { ...base, x: Math.round(a.x), y: Math.round(a.y), value: `${Math.round(a.dx)},${Math.round(a.dy)}`, summary: `scroll ${Math.round(a.dx)},${Math.round(a.dy)} in ${who}` } };
  }
}

// ── driver + governed chokepoint ────────────────────────────────────────────

export interface ComputerResult { ok: boolean; pointsWidth?: number; pointsHeight?: number; revision?: number; png?: string; width?: number; height?: number; scale?: number; error?: string; /** Only for a program outside: the input was sent, no more is known. */ reaction?: "not-checked" }

export interface ComputerDriver {
  /** Run an already-gated action; the host spends the token (screenshots after the first use the session grant). */
  dispatch(action: ComputerAction, app: TargetApp, sessionId: string, token: string | null, background?: boolean): Promise<ComputerResult>;
}

/** BIL-07: what the host does without bringing the app to the front (`works_behind` in computer_focus.rs).
 * Everything else is refused there, so nobody is asked for it here. */
export const worksBehind = (op: string, keys?: string): boolean =>
  op === "key" ? keys === "cmd+a" : ["type", "screenshot", "look", "click", "scroll"].includes(op);
/** Native calls an input done when it was sent. Only in the background, and there not for a text, does it also read
 * the change back from the app (computer_act.rs, `reads_back` in computer_focus.rs). `look` is a click whose point is asked about first. */
export const readsBack = (op: string, background: boolean): boolean => background && ["click", "scroll", "key", "look"].includes(op);
export const NOT_BEHIND = "this step cannot be done in the background";
export const MENU_OPEN = "a menu of the app is open";
export const CHANGED = "preview changed";
/** Off macOS: the screen is locked, or something else has the input. */
export const LOCKED = "the screen is locked or in use by another session";
export const LAYOUT = "the keyboard layout changed during the check";
/** macOS no longer lets Braavolabs read or capture windows. */
export const NO_PERMISSION = "a permission of the system is gone; the action was cancelled";
/** Behind a colon stands which check it was (`CHANGED_…` in computer_review.rs). */
export const isChanged = (why: string): boolean => why === CHANGED || why.startsWith(`${CHANGED}: `);
export const NOT_FRONT = "the app did not come to the front; the action was cancelled";
export const COVERED = "another window covers that point; the action was cancelled";
/** Behind a colon stands which check it was (`COVERED_HIT` in computer_review.rs). */
export const isCovered = (why: string): boolean => why === COVERED || why.startsWith(`${COVERED}: `);
/** It was sent, and the app showed no change (`UNSEEN` in computer_act.rs). Never "done", and never "nothing was done". */
export const UNSEEN = "it was not seen whether this step changed anything";

/**
 * Every computer action goes through here. Screenshots ask once per session (the host keeps
 * the grant); every other action asks every time. A deny or a reject never reaches the driver.
 */
export async function governedComputer(
  action: ComputerAction, app: TargetApp, session: { id: string; readGranted: boolean; /** The way that read was approved for. */ readBehind?: boolean },
  gate: GateFn, driver: ComputerDriver, background = false,
): Promise<{ ok: true; result: ComputerResult } | { ok: false; reason: string }> {
  const blocked = blockedReason(app);
  if (blocked) return { ok: false, reason: blocked };
  if (action.op === "key" && BLOCKED_KEYS.includes(normalizeKeys(action.keys))) return { ok: false, reason: `${normalizeKeys(action.keys)} is never sent` };
  if (background && !worksBehind(action.op, action.op === "key" ? normalizeKeys(action.keys) : undefined)) return { ok: false, reason: NOT_BEHIND };
  if (action.op === "screenshot" && session.readGranted && !!session.readBehind === background) return { ok: true, result: await driver.dispatch(action, app, session.id, null, background) };
  const { kind, detail } = computerActionToGate(action, app, session.id, background);
  const g = await gate(kind, detail);
  if (!g.ok) return { ok: false, reason: g.reason };
  if (action.op === "screenshot") session.readGranted = false; // until it worked: when it fails, ask again
  const result = await driver.dispatch(action, app, session.id, g.token, background);
  if (action.op === "screenshot" && result.ok) {
    session.readGranted = true;
    session.readBehind = background || undefined;
  }
  return { ok: true, result };
}
