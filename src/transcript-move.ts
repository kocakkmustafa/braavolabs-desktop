// A move to a new computer (ILK-09): read the file "Export transcript" wrote, compare it with the local history and
// add the chats that are not here. Chats that are here are never changed or removed. Off unless switched on.
import type { FlagStorage } from "./run-cost-consent";
import { MAX_ENTRY_CHARS, MAX_SESSIONS, readSessionRow, recoveryIsDamaged, type ChatSession, type SessionStore } from "./sessions";

export const TRANSCRIPT_IMPORT_FLAG_KEY = "bv.flags.transcriptImport";
/** Only the literal "1" shows the controls, in the build or on this computer. Missing or unreadable storage = off. */
export function transcriptImportOn(storage?: FlagStorage): boolean {
  if (import.meta.env.VITE_BRAAVO_TRANSCRIPT_IMPORT === "1") return true;
  try { return (storage ?? globalThis.localStorage)?.getItem(TRANSCRIPT_IMPORT_FLAG_KEY) === "1"; }
  catch { return false; }
}

/** Above the largest export this app can write (every chat and entry full, every character escaped); a larger file
 * is not read at all. */
export const MAX_FILE_BYTES = 256 * 1024 * 1024;

export interface TranscriptFile { sessions: ChatSession[]; unreadable: number; damaged: boolean; shortened: boolean }

/** Null when the text is not a transcript export. The raw `recovery` copy of a damaged history is never read. */
export function readTranscriptExport(text: string): TranscriptFile | null {
  let parsed: any;
  try { parsed = JSON.parse(text); } catch { return null; }
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.sessions)) return null;
  const sessions: ChatSession[] = [], seen = new Set<string>();
  let unreadable = 0;
  for (const row of parsed.sessions) {
    const session = readSessionRow(row);
    if (!session || seen.has(session.id)) { unreadable++; continue; }
    seen.add(session.id);
    // A chat nothing was said in has nothing to bring.
    if (session.entries.length) sessions.push(session);
  }
  const raw = parsed.recovery !== undefined;
  const damaged = raw && recoveryIsDamaged(parsed.recovery);
  // A cut entry carries its mark; chats or entries that fell out show only as a raw copy of an undamaged history.
  const shortened = (raw && !damaged) || sessions.some((s) => s.entries.some((e) => e.text.length > MAX_ENTRY_CHARS));
  return { sessions, unreadable, damaged, shortened };
}

const content = (s: ChatSession) =>
  JSON.stringify([s.title, s.createdAt, s.updatedAt, s.entries.map((e) => [e.role, e.mode, e.text, e.at])]);

export function compareTranscript(file: readonly ChatSession[], store: SessionStore) {
  const missing: ChatSession[] = [];
  let same = 0, different = 0;
  for (const s of file) {
    const here = store.get(s.id);
    if (!here) missing.push(s);
    else if (content(here) === content(s)) same++;
    else different++;
  }
  return { file: file.length, same, different, missing };
}

export interface TranscriptMoveDeps {
  t: (key: string, vars?: Record<string, string | number>) => string;
  store: SessionStore;
  /** False once this window no longer shows the account the store belongs to. */
  current: () => boolean;
  daemonOnline: () => boolean;
  onAdded: () => void;
  storage?: FlagStorage;
}

/** Adds the controls to the "What can I recover?" block, whose text says what the app can and cannot do. */
export function mountTranscriptMove(details: HTMLElement, deps: TranscriptMoveDeps): void {
  if (!transcriptImportOn(deps.storage)) return;
  const { t, store } = deps;
  details.setAttribute("data-move", "");
  const limits = details.children[1];
  if (limits) limits.textContent = t("move.limits");
  const button = (label: string) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "set-btn";
    b.textContent = label;
    return b;
  };
  const choose = button(t("move.choose"));
  const input = document.createElement("input");
  input.type = "file";
  input.accept = ".json";
  input.style.display = "none";
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  const add = button("");
  add.style.display = "none";
  details.append(choose, input, status, add);

  let file: TranscriptFile | null = null;
  let version = 0;
  const report = (before: string[] = []) => {
    if (!file) return;
    const found = compareTranscript(file.sessions, store);
    const missing = found.missing.length;
    const lines = [...before, t("move.result", { file: found.file, same: found.same, different: found.different, missing })];
    if (file.unreadable) lines.push(t("move.unread", { n: file.unreadable }));
    if (file.damaged) lines.push(t("move.damaged"));
    if (file.shortened) lines.push(t("move.shortened"));
    if (deps.daemonOnline()) lines.push(t("move.daemon"));
    const offer = missing > 0 && store.canAdd();
    if (missing > 0 && !offer) lines.push(t("move.cannot"));
    status.textContent = lines.join(" ");
    add.textContent = t("move.add", { n: missing });
    // A press that hides the button must not leave the keyboard nowhere.
    if (!offer && document.activeElement === add) choose.focus();
    add.style.display = offer ? "" : "none";
    (offer ? add : status).scrollIntoView({ block: "nearest" });
  };

  choose.addEventListener("click", () => {
    // The same file chosen again must be read again.
    input.value = "";
    input.click();
  });
  input.addEventListener("change", () => {
    const chosen = input.files?.[0];
    if (!chosen) return;
    const mine = ++version;
    void (async () => {
      let read: TranscriptFile | null = null;
      try {
        if (chosen.size <= MAX_FILE_BYTES)
          read = readTranscriptExport(new TextDecoder("utf-8", { fatal: true }).decode(await chosen.arrayBuffer()));
      } catch { /* Unreadable bytes are not a transcript. */ }
      if (mine !== version || !deps.current()) return;
      file = read;
      if (read) { report(); return; }
      status.textContent = t("move.bad");
      add.style.display = "none";
    })();
  });
  add.addEventListener("click", () => {
    if (!file || !deps.current()) return;
    const result = store.addMissing(file.sessions);
    if (!result) { report([t("move.failed")]); return; }
    const lines = [t("move.added", { n: result.added })];
    if (result.noRoom) lines.push(t("move.noRoom", { n: result.noRoom, max: MAX_SESSIONS }));
    report(lines);
    if (result.added) deps.onAdded();
  });
}
