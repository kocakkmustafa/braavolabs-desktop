// What a question for approval says, in the user's language. For the screen only: the summary that is
// signed, shown by the host and written to the audit log stays as it is. Built from the fields the token
// is bound to (but for the name of the app, see appOf), never from what an agent wrote about its own step. What is not known here is shown raw.
import type { ActionDetail } from "./governance";
import type { Translator } from "./i18n";
import { isSpawnVendor, VENDOR_SPECS } from "./spawn";
import { scrollWays, visible } from "./visible-text";

/** The reasons of `classifyAction` (governance.ts) and `classify` (src-tauri/src/lib.rs) a person can read. A test keeps them complete. */
const REASONS: Readonly<Record<string, string>> = {
  "side-effecting action": "sideEffect",
  "unknown action (fail-closed)": "unknown",
  "destructive command pattern": "destructive",
  "path traversal blocked": "traversal",
  "non-http(s) navigation blocked": "navigation",
  "unknown PTY vendor blocked": "program",
  "PTY cwd must be absolute (no traversal)": "folder",
  "PTY cwd in a system/secrets directory blocked": "folder",
  "dangerous PTY flag blocked (permission-skip / config-inject)": "flag",
  "launcher or log-out key combination blocked": "keys",
  "invalid branch name blocked": "branch",
};
export const reasonWords = (t: Translator, reason: string): string => (Object.hasOwn(REASONS, reason) ? t(`gov.reason.${REASONS[reason]}`) : reason);

/**
 * The name the summary gives the app: "<what> in <name>". The bundle id where it says none. The token is
 * bound to the bundle id, not to this name; the dialog of the system shows the bundle id.
 */
function appOf(detail: ActionDetail): string {
  const id = detail.app ?? "";
  if (!detail.interactKind) return detail.appName || id;
  const { value = "", x, y } = detail;
  const what = { type: `type ${value.length} chars`, key: `press ${value}`, scroll: `scroll ${value}` }[detail.interactKind] ?? `${detail.interactKind.replace("_", " ")} at ${x},${y}`;
  const from = detail.externalSource ? (detail.summary ?? "").replace(/^\[external [^\]]*\] /, "") : detail.summary ?? "";
  const said = detail.background ? from.replace(/ in the background$/, "") : from;
  return said.startsWith(`${what} in `) ? said.slice(what.length + 4) || id : id;
}

/** The app says its name itself: a sign nobody could see gets a mark, and the name stays on one line. */
const named = (detail: ActionDetail): string => visible(appOf(detail), true).map(p => p.text).join("");

/** The bundle id, to stand small beside words that call the app by its name. */
export const idBeside = (kind: string, detail: ActionDetail): string | null =>
  (kind === "computer.read" || kind === "computer.interact") && detail.app && named(detail) !== detail.app ? detail.app : null;

function computer(t: Translator, kind: string, detail: ActionDetail): string | null {
  const app = named(detail);
  if (kind === "computer.read") return t("gov.act.screen", { app });
  const at = `(${detail.x}, ${detail.y})`;
  switch (detail.interactKind) {
    case "click": return `${t("computer.work.click", { app })} ${at}`;
    case "double_click": return `${t("gov.act.doubleClick", { app })} ${at}`;
    case "right_click": return `${t("gov.act.rightClick", { app })} ${at}`;
    // Never the text itself: it can be a password.
    case "type": return `${t("computer.work.type", { app })} ${t("gov.act.chars", { n: (detail.value ?? "").length })}`;
    case "key": return `${t("computer.work.key", { app })} ${detail.value ?? ""}`;
    case "scroll": return `${t("computer.work.scroll", { app })} ${scrollWays(detail.value ?? "")?.map(w => t(`computer.work.${w.way}`, { n: w.by })).join(" · ") ?? detail.value ?? ""}`;
    default: return null;
  }
}

function browser(t: Translator, kind: string, detail: ActionDetail): string | null {
  const selector = detail.selector ?? "";
  if (kind === "browser.navigate") return t("gov.act.navigate", { url: detail.url ?? "" });
  if (kind === "browser.read") return t("gov.act.readPage");
  if (kind === "browser.eval") return `${t("gov.act.pageCode")} ${t("gov.act.chars", { n: (detail.js ?? "").length })}`;
  switch (detail.interactKind) {
    case "click": return t("gov.act.pageClick", { selector });
    case "type": return `${t("gov.act.pageType", { selector })} ${t("gov.act.chars", { n: (detail.value ?? "").length })}`;
    case "select": return t("gov.act.pageSelect", { selector });
    case "scroll": return t("gov.act.pageScroll", { selector });
    default: return null;
  }
}

export function actionWords(t: Translator, kind: string, detail: ActionDetail): string {
  let words: string | null = null;
  if (kind === "computer.read" || kind === "computer.interact") {
    words = computer(t, kind, detail);
    if (words && detail.background) words = `${words} ${t("computer.work.reviewBehind")}`;
    if (words && detail.externalSource) words = `${t("gov.act.outside", { name: `${detail.externalSource.kind} / ${detail.externalSource.label}` })} ${words}`;
  } else if (kind.startsWith("browser.")) words = browser(t, kind, detail);
  else if (kind === "pty.spawn" && detail.vendor && isSpawnVendor(detail.vendor)) words = t("gov.act.session", { command: [VENDOR_SPECS[detail.vendor].bin, ...(detail.args ?? [])].join(" "), folder: detail.cwd ?? "" });
  return words ?? detail.summary ?? "";
}
