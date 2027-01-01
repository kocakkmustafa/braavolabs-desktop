/**
 * Desktop jobs inbox core (BRA-P0-04i). Pure + injectable; no DOM, no Tauri.
 *
 * Decision (Project orchestration, binding):
 *  (a) The platform `approvals`/`decide` is the single source of truth. The desktop only
 *      shows + decides; it never creates a second approval record for the same action and
 *      never routes a platform approval through the local `governance` gate.
 *      SEC-BRA-01: the exact-action hash/nonce are server-side only (GET /approvals strips
 *      them; decide takes `{ decision, reason?, note? }`). The platform verifies them when the
 *      grant is consumed. The desktop adds a content guard: APPROVED is sent only if the
 *      approval, re-read just before sending, is still PENDING and its content fingerprint
 *      equals the one the user saw. Otherwise it is refused (nothing is sent).
 *  (b) Local `governance` approvals stay for desktop-only actions (computer control, local
 *      files). `isLocalGovernanceKind` is that set. Reporting receipts to the platform is
 *      out of scope (04i-b).
 *  (c) Offline: a platform approval cannot be approved. Fail-closed: no local approval,
 *      no request; the UI says "decide once online". A network failure while deciding is
 *      treated the same way.
 *  (d) Behind a flag, default OFF.
 *  (e) EK2-03, own flag, default OFF: before a connector card is approved, the platform's ordered rules for it are read. A rule
 *      that forbids the call, or one that cannot be read, sends no approval. Rejecting is always possible.
 *  (f) OTO-02: an approval waits until a person decides. The platform opens the card before a yes and gives a short window for it
 *      (`approval-open.ts`). The window lives in one press: it is not kept, and no yes is ever sent again by itself. A platform
 *      without this step answers 404 and everything goes as in (a).
 */

import { isWebhookTrigger, n8nReview, needsStopReason } from "./external-automation";
import { captureSession, isCurrentSession, ApiError, decideApproval, listApprovals, listRuns, openApproval } from "./client";
import { blockedKey, CHANGED, goneKey, isClosed, OPEN_AGAIN, parseOpened, reading, stillOpenKey, type OpenedApproval } from "./approval-open";
import type { Config } from "./config";
import { governOrderedTool, isOrderedRulesEnabled, readOrderedCard } from "./ordered-verdict";
import { contentCut, isOutside, noLongerWaits, notWaiting, onlyRefusable, settledElsewhere } from "./approval-reading";
import { INBOX_BUCKETS, type InboxBucket, type JobRunRow } from "./jobTypes";

// ── flag (default OFF; same `bv.*` localStorage convention as prefs.ts) ─────
export const INBOX_FLAG_KEY = "bv.flags.jobsInbox";

export interface FlagStorage { getItem(key: string): string | null }

/** Only the literal "1" enables the inbox. Missing/unreadable storage = off. */
export function isInboxEnabled(storage?: FlagStorage): boolean {
  try {
    const s = storage ?? (globalThis as { localStorage?: FlagStorage }).localStorage;
    return s?.getItem(INBOX_FLAG_KEY) === "1";
  } catch {
    return false;
  }
}

// ── local governance scope ──────────────────────────────────────────────────
/** Desktop-only actions that have no platform Approval counterpart. Everything else stays platform. */
export const LOCAL_GOVERNANCE_KINDS: ReadonlySet<string> = new Set([
  "computer.read",
  "computer.interact",
  "file.write",
]);
export function isLocalGovernanceKind(kind: string): boolean {
  return LOCAL_GOVERNANCE_KINDS.has(kind);
}

// ── approval snapshot + fingerprint ─────────────────────────────────────────
/** Row of GET /approvals (narrow projection, BRA-P0-04h). */
export interface PlatformApproval {
  id: string;
  runId: string;
  type?: string;
  status?: string;
  description?: string | null;
  amountUsd?: number | string | null;
  metadata?: { toolName?: string } | null;
  controlReview?: unknown;
  details?: unknown;
  artifact?: unknown;
  /** The agent's own words of a sandbox escape. */
  additionalText?: unknown;
  /** OTO-02: who asks from outside, and its words. Read by `approval-reading.ts` alone. */
  outsideAsk?: unknown;
  /** OTO-02: a site question that waits. It is allowed only on the computer or phone that asked. */
  siteQuestion?: { surface?: unknown; mine?: unknown } | null;
  /** The question is longer than what the server sent. */
  descriptionCut?: unknown;
  expiresAt?: string | null;
  createdAt?: string;
  /** Waits until a person decides. Absent on every other card and from an older platform. */
  openEnded?: boolean;
  /** Why an earlier yes no longer counts, so that the same question stands again. Read by `approval-reading.ts`. */
  askedAgain?: unknown;
  /** The value of the card as the platform showed it; goes back unchanged before a yes. */
  shown?: string;
}

function stable(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter(k => o[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${stable(o[k])}`).join(",")}}`;
}

/** What the user is deciding on. Any change to these fields changes the fingerprint. */
export function approvalFingerprint(a: PlatformApproval): string {
  return stable({
    id: a.id,
    runId: a.runId,
    type: a.type ?? null,
    status: a.status ?? null,
    description: a.description ?? null,
    amountUsd: a.amountUsd === undefined || a.amountUsd === null ? null : Number(a.amountUsd),
    toolName: a.metadata?.toolName ?? null,
    controlReview: a.controlReview ?? null,
    details: a.details ?? null,
    artifact: a.artifact ?? null,
    additionalText: a.additionalText ?? null,
    descriptionCut: a.descriptionCut ?? null,
    outsideAsk: a.outsideAsk ?? null,
  });
}

// ── decide ──────────────────────────────────────────────────────────────────
export type DecideOutcome =
  /** `handoff`: the yes is saved, but the run was not taken over; the server's text and reason. */
  | { ok: true; decision: "APPROVED" | "REJECTED"; handoff?: { error?: string; errorReason?: unknown } }
  | { ok: false; reason: "offline" | "changed" | "gone" | "already" | "rules" | "rulesUnread" | "withdrawn" | "reasonNeeded" | "answerNeeded" | "cut" | "onlyNo" | "takenBack" | "notWaiting" | "seat" | "error"; message?: string }
  /** Nothing was sent. `say`: the sentence that tells why; the list is read again. */
  | { ok: false; reason: "look"; say: string; message?: string };

type FetchLike = (url: string, init?: any) => Promise<any>;

export interface DecideDeps {
  cfg: Config;
  /** Injectable connectivity probe; default `navigator.onLine`. */
  isOnline?: () => boolean;
  fetchImpl?: FetchLike;
  save?: (c: Config) => void | Promise<void>;
  maxPages?: number;
  /** Injectable clock (ms) for the expiry check. */
  now?: () => number;
  /** Per-decision deadline (default 15 s, an outside control 40 s). On expiry nothing is approved and the id is released. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
// The platform asks the outside service twice (is it still so? then the action), up to 12 seconds each, before it answers.
const EXTERNAL_TIMEOUT_MS = 40_000;
const deadlineOf = (d: DecideDeps, a: PlatformApproval) =>
  d.timeoutMs ?? (a.type === "EXTERNAL_CONTROL" ? EXTERNAL_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);

function isNetworkFailure(e: unknown): boolean {
  const name = (e as { name?: string } | null)?.name;
  return e instanceof TypeError || name === "AbortError" || name === "TimeoutError";
}

/** Fail-closed: status must be exactly PENDING; expiresAt, if present, must parse and be in the future. */
function isOpenNow(a: PlatformApproval, nowMs: number): boolean {
  if (a.status !== "PENDING") return false;
  if (a.expiresAt === undefined || a.expiresAt === null) return true;
  const exp = Date.parse(a.expiresAt);
  return Number.isFinite(exp) && exp > nowMs;
}

const defaultOnline = (): boolean => {
  const n = (globalThis as { navigator?: { onLine?: boolean } }).navigator;
  return n?.onLine !== false;
};

/** Re-read the pending approval by id (paged). null = not pending any more. */
async function fetchPending(id: string, d: DecideDeps, signal?: AbortSignal): Promise<PlatformApproval | null> {
  let cursor: string | undefined;
  for (let page = 0; page < (d.maxPages ?? 5); page++) {
    const r = await listApprovals(d.cfg, { limit: 100, cursor }, { fetchImpl: d.fetchImpl, save: d.save, signal });
    const hit = r.items.find((a: PlatformApproval) => a.id === id);
    if (hit) return hit;
    if (!r.nextCursor) return null;
    cursor = r.nextCursor;
  }
  return null;
}

/** Why the platform closed a waiting card; null when it does not say. */
async function whyGone(id: string, d: DecideDeps, signal: AbortSignal): Promise<string | null> {
  try {
    const { items } = await listApprovals(d.cfg, { limit: 100, status: "REJECTED" }, { fetchImpl: d.fetchImpl, save: d.save, signal });
    const row = items.find((a: { id?: unknown }) => a?.id === id);
    return row ? goneKey(row) : null;
  } catch { return null; }
}

/** The card as it stands now. Null: this platform has no such step for it (older, switched off, another kind). */
async function opened(seen: PlatformApproval, d: DecideDeps, signal: AbortSignal): Promise<OpenedApproval | null> {
  let raw: unknown;
  try { raw = await openApproval(d.cfg, seen.id, seen.shown, { fetchImpl: d.fetchImpl, save: d.save, signal }); }
  catch (e) {
    if (e instanceof ApiError && e.status === 404) return null;
    throw e;
  }
  const card = parseOpened(raw, seen.id);
  if (!card) throw new ApiError(502, "Invalid approval card");
  return card;
}

/** The platform's own refusal of an approval (EK2-03). */
const RULES = new Map<string | undefined, "rules" | "rulesUnread">([["ORDERED_RULES_REFUSED", "rules"], ["ORDERED_RULES_BUSY", "rulesUnread"]]);

/** null = the ordered rules still let this connector card ask. A timeout, or a lost connection the webview can tell, is thrown on. */
async function orderedRefusal(a: PlatformApproval, toolName: string, d: DecideDeps, signal: AbortSignal): Promise<"rules" | "rulesUnread" | null> {
  try {
    const card = await readOrderedCard(d.cfg, { approvalId: a.id, toolName }, { fetchImpl: d.fetchImpl, signal });
    return governOrderedTool("require-approval", {}, card) === "require-approval" ? null : "rules";
  } catch (e) {
    if (isNetworkFailure(e)) throw e;
    return "rulesUnread";
  }
}

/**
 * One decision controller per app session: tracks in-flight and settled ids so the same
 * approval is decided at most once (no second record, no double POST). A rejection given while
 * an approval is still being checked wins: that approval is not sent.
 */
export function createDecider(d: DecideDeps) {
  type Running = { decision: "APPROVED" | "REJECTED"; taken: AbortController; outcome: Promise<DecideOutcome> };
  const inflight = new Map<string, Running>();
  const settled = new Map<string, "already" | "gone" | "takenBack">(); // and what a later decision is told
  const onlyNo = new Map<string, string>(); // OTO-02: cards the platform takes no yes for, and why

  async function run(seen: PlatformApproval, decision: "APPROVED" | "REJECTED", taken: AbortSignal, note?: string): Promise<DecideOutcome> {
    if (decision === "APPROVED" && contentCut(seen)) return { ok: false, reason: "cut" }; // nobody approves what is not here as a whole
    const online = d.isOnline ?? defaultOnline;
    if (!online()) return { ok: false, reason: "offline" }; // (c) fail-closed, no request
    const signal = AbortSignal.timeout(deadlineOf(d, seen));
    try {
      const external = decision === "APPROVED" && seen.type === "EXTERNAL_CONTROL";
      const controlReview = external ? n8nReview(seen) : null;
      if (external && !controlReview && !isWebhookTrigger(seen)) return { ok: false, reason: "changed" };
      const words = note?.trim();
      if (decision === "APPROVED" && seen.type === "INPUT" && !words) return { ok: false, reason: "answerNeeded" }; // the agent waits for words
      if (controlReview && needsStopReason(seen) && !words) return { ok: false, reason: "reasonNeeded" };
      const connectorTool = decision === "APPROVED" && isOrderedRulesEnabled() && seen.metadata?.toolName?.startsWith("mcp_")
        ? seen.metadata.toolName : null;
      const session = external || connectorTool ? captureSession(d.cfg) : null;
      const fingerprint = approvalFingerprint(seen), wasShown = seen.shown;
      let window: string | null = null;
      if (decision === "APPROVED") {
        const now = await fetchPending(seen.id, d, signal);
        if (!now || !isOpenNow(now, d.now?.() ?? Date.now())) {
          const say = !now && seen.openEnded ? await whyGone(seen.id, d, signal) : null;
          return say ? { ok: false, reason: "look", say } : { ok: false, reason: "gone" };
        }
        if (approvalFingerprint(now) !== fingerprint || approvalFingerprint(seen) !== fingerprint ||
            (session && !isCurrentSession(d.cfg, session))) return { ok: false, reason: "changed" };
        const refused = connectorTool ? await orderedRefusal(now, connectorTool, d, signal) : null;
        if (refused) return { ok: false, reason: refused };
        if (taken.aborted) return { ok: false, reason: "withdrawn" };
        const card = seen.type === "INPUT" ? null : await opened(seen, d, signal);
        if (card) {
          if (card.blocked) {
            onlyNo.set(seen.id, card.blocked);
            return { ok: false, reason: "look", say: blockedKey(card.blocked) };
          }
          if (card.changed || seen.shown !== wasShown || (wasShown ? card.shown !== wasShown : reading(card.card) !== reading(seen)) || contentCut(card.card))
            return { ok: false, reason: "look", say: CHANGED };
          if (!card.window) return { ok: false, reason: "look", say: OPEN_AGAIN };
          window = card.window;
        }
        if (taken.aborted) return { ok: false, reason: "withdrawn" };
        if (session && !isCurrentSession(d.cfg, session)) return { ok: false, reason: "changed" };
      }
      const answer = await decideApproval(
        d.cfg,
        seen.id,
        // The platform takes the words of a control decision as its reason, never as a note.
        { decision, ...(controlReview ? { controlReview, ...(words ? { reason: words } : {}) } : note ? { note } : {}), ...(window ? { window } : {}) },
        // A yes that has to go out once more, behind a renewed sign-in, is asked about again right before that.
        { fetchImpl: d.fetchImpl, save: d.save, signal, ...(decision === "APPROVED" ? { dispatchSignal: taken } : {}) },
      );
      settled.set(seen.id, "already");
      if (decision === "APPROVED" && answer?.claimFailed === true)
        return { ok: true, decision, handoff: { ...(typeof answer.error === "string" ? { error: answer.error } : {}), errorReason: answer.errorReason } };
      return { ok: true, decision };
    } catch (e) {
      if (e instanceof ApiError) {
        // Still open, and nothing was sent. The next yes comes from a press, never from here.
        const say = e.status === 409 ? stillOpenKey(e.code) : null;
        if (say) return { ok: false, reason: "look", say, message: e.message };
        // A refused yes can leave the question open (a changed target, a job that is not ready): the no stays possible.
        if (e.status === 409 && decision === "APPROVED" && isOutside(seen) && onlyRefusable(e.message)) return { ok: false, reason: "onlyNo", message: e.message };
        if (e.status === 409 && e.code === "APPROVAL_TAKEN_BACK") { settled.set(seen.id, "takenBack"); return { ok: false, reason: "takenBack", message: e.message }; }
        if (e.status === 409 && notWaiting(e.message, e.code)) return { ok: false, reason: "notWaiting", message: e.message };
        // The ask still waits, for example while its job is paused: nobody has decided it.
        if (e.status === 409 && !settledElsewhere(e.message)) return { ok: false, reason: "error", message: e.message };
        if (e.status === 409) {
          const reason = noLongerWaits(e.message) ? "gone" : "already";
          if (decision === "REJECTED") settled.set(seen.id, reason);
          return { ok: false, reason, message: e.message };
        }
        if (e.status === 404) return { ok: false, reason: "gone", message: e.message };
        // Nothing was decided: with a seat the same press goes through.
        if (e.status === 403 && e.code === "SEAT_REQUIRED") return { ok: false, reason: "seat", message: e.message };
        return { ok: false, reason: RULES.get(e.code) ?? "error", message: e.message };
      }
      // Network failure / timeout: never approve locally. Anything else (e.g. unparseable 2xx): unknown outcome.
      return isNetworkFailure(e) ? { ok: false, reason: "offline" } : { ok: false, reason: "error" };
    }
  }

  const decider = {
    isSettled: (id: string) => settled.has(id),
    /** The sentence that says why this card takes only a no; null while a yes is possible. */
    onlyNo: (id: string): string | null => { const why = onlyNo.get(id); return why === undefined ? null : blockedKey(why); },
    /** The inbox is opened again: what can change back is asked again. What is gone stays gone. */
    askAgain(): void { for (const [id, why] of onlyNo) if (!isClosed(why)) onlyNo.delete(id); },
    decide(seen: PlatformApproval, decision: "APPROVED" | "REJECTED", note?: string): Promise<DecideOutcome> {
      const told = settled.get(seen.id);
      if (told) return Promise.resolve({ ok: false, reason: told });
      const cur = inflight.get(seen.id);
      if (cur) {
        if (decision !== "REJECTED" || cur.decision !== "APPROVED") return cur.outcome;
        cur.taken.abort(); // too late when it is already sent: then the rejection answers "already"
        const session = captureSession(d.cfg); // it waits, so it belongs to the sign-in it was given in
        return cur.outcome.then(() => isCurrentSession(d.cfg, session) ? decider.decide(seen, decision, note) : { ok: false, reason: "changed" });
      }
      const ms = deadlineOf(d, seen);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<DecideOutcome>(r => { timer = setTimeout(() => r({ ok: false, reason: "offline" }), ms + 250); });
      const now: Running = { decision, taken: new AbortController(), outcome: deadline };
      now.outcome = Promise.race([run(seen, decision, now.taken.signal, note), deadline])
        .then((o): DecideOutcome => !o.ok && now.taken.signal.aborted ? { ok: false, reason: "withdrawn" } : o) // however it failed: the rejection speaks
        .finally(() => clearTimeout(timer)).finally(() => inflight.delete(seen.id));
      inflight.set(seen.id, now);
      return now.outcome;
    },
  };
  return decider;
}

// ── buckets + notification ──────────────────────────────────────────────────
/** `more`: the groups of which only the first runs are here. */
export type BucketMap = Record<InboxBucket, JobRunRow[]> & { more: Set<InboxBucket> };

export async function loadBuckets(
  cfg: Config,
  o: { fetchImpl?: FetchLike; save?: (c: Config) => void | Promise<void>; limit?: number; signal?: AbortSignal } = {},
): Promise<BucketMap> {
  const out = { more: new Set<InboxBucket>() } as BucketMap;
  await Promise.all(INBOX_BUCKETS.map(async b => {
    const page = await listRuns(cfg, { bucket: b, limit: o.limit ?? 25 }, { fetchImpl: o.fetchImpl, save: o.save, signal: o.signal });
    out[b] = page.items;
    if (page.nextCursor) out.more.add(b);
  }));
  return out;
}

/** Notifies each pending approval id exactly once, however many polls see it. */
export function createNotifier(notify: (a: PlatformApproval) => void) {
  const told = new Set<string>();
  return {
    feed(pending: PlatformApproval[]): number {
      let n = 0;
      for (const a of pending) {
        if (told.has(a.id)) continue;
        told.add(a.id);
        notify(a);
        n++;
      }
      return n;
    },
  };
}
