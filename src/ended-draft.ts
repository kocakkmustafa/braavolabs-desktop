/**
 * What the person was writing when their session ended elsewhere: given back once, and only to the account that wrote
 * it. A new language on the sign-in view loads the page again, so the text and the fact that the session ended also
 * stand in sessionStorage until the next workspace opens. Nothing of the sign-in itself is ever put here.
 */
import type { Attachment } from "./attachments";

export interface Draft {
  /** The label of the account's local history (sessions.ts). */
  owner: string;
  /** The chat box. */
  text: string;
  /** The reason typed at the reported calls. */
  usage: string;
  /** The reason typed for a stop on the server. */
  stop: string;
  /** Files that wait in the tray. In memory only: they do not outlive a new page. */
  files: readonly Attachment[];
}

const KEY = "bv.ended.v1";
let kept: Draft | null = null;
/** This page has opened a sign-in view or a workspace already; only the first one reads what an earlier page left. */
let started = false;

function forget(): void {
  try { globalThis.sessionStorage?.removeItem(KEY); } catch { /* nothing was stored either */ }
}
function store(draft: Draft | null): void {
  try { globalThis.sessionStorage?.setItem(KEY, JSON.stringify(draft && { ...draft, files: [] })); }
  catch { forget(); }
}
/** undefined: no session ended here. */
function stored(): Draft | null | undefined {
  try {
    const raw = globalThis.sessionStorage?.getItem(KEY);
    if (typeof raw !== "string") return undefined;
    const d = JSON.parse(raw);
    if (![d?.owner, d?.text, d?.usage, d?.stop].every((v) => typeof v === "string")) return null;
    return { owner: d.owner, text: d.text, usage: d.usage, stop: d.stop, files: [] };
  } catch { return undefined; }
}

/** The sign-in view opens. True: it says that the session ended elsewhere. */
export function sessionLeft(reason: "closed" | "ended" | undefined, draft: Draft | null): boolean {
  const before = started ? undefined : stored();
  started = true;
  if (!reason && before !== undefined) {
    kept = before;
    return true;
  }
  // Ended again before a workspace opened: what was kept is still waiting for its account.
  kept = reason === "ended" ? draft ?? kept ?? before ?? null : null;
  if (reason === "ended") store(kept); else forget();
  return reason === "ended";
}

/** A workspace opens: its account gets what it wrote, and nothing stays behind for anyone. */
export function takeBack(owner: string | null): Draft | null {
  const draft = started ? kept : stored() ?? null;
  started = true;
  kept = null;
  forget();
  return owner && draft?.owner === owner ? draft : null;
}
