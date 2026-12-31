import { rememberHistoryIdentity, forgetHistoryIdentity } from "./sessions";
import { withinRequestBudget } from "./request-budget";
/**
 * Braavolabs API client — the shared CLI endpoint contract with a desktop URL boundary:
 * dependency-free `fetch`, a single transparent refresh-on-401, `ApiError` on
 * non-2xx, and `raw` mode for callers (login) that render their own banner.
 * Keeping the CLI endpoint contract means server-side changes only have to be
 * reasoned about once. `fetchImpl`/`save` stay injectable so the desktop's
 * whole network layer is unit-testable with fakes (no disk, no sockets, no
 * Tauri).
 *
 * Load-bearing endpoint contracts (server routers, confirmed against source):
 *   POST /auth/login          → { token, refreshToken, user, tenant }  (public)
 *   POST /auth/refresh        → same shape; OLD refresh token is rotated/revoked
 *   POST /auth/logout         → 200 { message }; auth-optional, revokes the server
 *                               refresh token via bearer OR the refresh-token body
 *   POST /research/compare    → { id, status:"PENDING" }  (async; poll GET /research/:id)
 *   GET  /research/:id        → full session row (PENDING→RUNNING→COMPLETED|FAILED)
 *   POST /research/cascade    → synchronous TenantCascadeResult (NO companyId in body)
 *   GET  /billing/savings     → tenant savings report (no companyId)
 *   GET  /memory?companyId=…  → company-scoped memory rows (right-inspector panel)
 */
import { type Config, saveConfig } from "./config";
import { createHostFetch, hostSignedOut, SEND_AGAIN } from "./host-api";
import type { InboxBucket, JobReceipt, JobRunRow } from "./jobTypes";
import { payOnce } from "./paid-once";
import { getLocale, makeT } from "./i18n";
import { parseCompareSelectionOptions, type CompareSelectionOptions, type ModelSelection } from "./compare-selection";

export class ApiError extends Error {
  status: number;
  /** Stable server code, when the answer carried one. */
  code?: string;
  /** The words are the server's own, not those of a proxy in front of it. */
  serverError?: boolean;
  /** The server has written this answer down under the id of the press. */
  replayed?: boolean;
  /** The words are this app's own (`explain` below), in the person's language. */
  translated?: boolean;
  /** The whole refusal, for a raw caller and for the reason in it (refusal.ts). */
  body?: object;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

// A temporary refresh HTTP failure remains retryable. Invalid rotation data or
// failed persistence must stop automatic reconnect before credentials are reused.
class TransientRefreshError extends ApiError {}
export class AuthenticationPersistenceError extends ApiError {}
export class AuthenticationProtocolError extends ApiError {}

/** Bind every credential-bearing request to the explicitly selected API origin.
 * HTTPS self-hosts are supported; plaintext is reserved for loopback fixtures.
 * Redirects are separately rejected at fetch so a 307 cannot forward passwords.
 */
export function apiRequestUrl(apiUrl: string, path: string): string {
  let base: URL;
  try { base = new URL(apiUrl); } catch { throw new ApiError(0, "Invalid API URL"); }
  // Must match the CSP connect-src loopback sources; CSP cannot express an IPv6
  // literal, so http://[::1] would be blocked by the webview after this check.
  const loopback = ["localhost", "127.0.0.1"].includes(base.hostname);
  if ((base.protocol !== "https:" && !(base.protocol === "http:" && loopback)) ||
      base.username || base.password || base.search || base.hash || apiUrl.includes("\\")) {
    throw new ApiError(0, "API requires HTTPS or loopback, without credentials, query or fragment");
  }
  const prefix = base.pathname.replace(/\/$/, "");
  const url = new URL(`${base.origin}${prefix}${path}`);
  if (!path.startsWith("/") || url.origin !== base.origin || !url.pathname.startsWith(`${prefix}/`)) {
    throw new ApiError(0, "Request must remain inside the selected API");
  }
  return url.href;
}

type FetchLike = (url: string, init?: any) => Promise<any>;

export interface RequestOpts {
  method?: string;
  body?: unknown;
  /** It costs money: the same press is paid once, also when its answer is lost (paid-once.ts). */
  paid?: boolean;
  auth?: boolean;
  raw?: boolean;
  /** Return a successful response without consuming its streaming body. */
  stream?: boolean;
  /** Cancel this request, including its replay after a shared refresh. */
  signal?: AbortSignal;
  /** Block new sends/replays while retaining an already sent response for cleanup. The host then replays
   * nothing by itself: this is asked right before every send. */
  dispatchSignal?: AbortSignal;
  cfg: Config;
  /** Persist cfg after a refresh; defaults to the registered secure backend. */
  save?: (c: Config) => void | Promise<void>;
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: FetchLike;
  /** Receives the FINAL response headers (after any refresh replay) of a successful request. */
  onHeaders?: (headers: any) => void;
}

export interface RawResult {
  status: number;
  statusText: string;
  body: any;
}

/** A logout/login transition must invalidate even an identical restored pair. */
export class SessionChangedError extends Error {
  constructor() {
    super("Session changed while the request was pending");
    this.name = "SessionChangedError";
  }
}
export interface SessionSnapshot {
  revision: number;
  apiUrl: string;
  token?: string;
  refreshToken?: string;
}
const sessions = new WeakMap<Config, SessionSnapshot>();
/** What the app does when the server says that the signed-in account was closed. `refused`: it said so when
 * the session was to be renewed, so there is nothing left to revoke. */
const closedAccountHandlers = new WeakMap<Config, (refused?: boolean) => void>();
export function onAccountClosed(cfg: Config, handler: (refused?: boolean) => void): void {
  closedAccountHandlers.set(cfg, handler);
}
/** What the app does when the server ended the session, on another device or by its age. */
const endedSessionHandlers = new WeakMap<Config, () => void>();
export function onSessionEnded(cfg: Config, handler: () => void): void {
  endedSessionHandlers.set(cfg, handler);
}
/** Once per session: the handler signs out, so later answers belong to an older owner. */
function leaveEndedSession(cfg: Config, owner: SessionSnapshot): void {
  if (owner.token || owner.refreshToken) endedSessionHandlers.get(cfg)?.();
  assertSession(cfg, owner);
}
const refreshes = new WeakMap<Config, { owner: SessionSnapshot; promise: Promise<string | undefined> }>();

function currentSession(cfg: Config): SessionSnapshot {
  let state = sessions.get(cfg);
  if (!state) {
    state = { revision: 0, apiUrl: cfg.apiUrl, token: cfg.token, refreshToken: cfg.refreshToken };
    sessions.set(cfg, state);
  } else if (state.apiUrl !== cfg.apiUrl || state.token !== cfg.token || state.refreshToken !== cfg.refreshToken) {
    state.revision++;
    state.apiUrl = cfg.apiUrl; state.token = cfg.token; state.refreshToken = cfg.refreshToken;
  }
  return state;
}
export function captureSession(cfg: Config): SessionSnapshot {
  return { ...currentSession(cfg) };
}
export function isCurrentSession(cfg: Config, owner: SessionSnapshot): boolean {
  const state = currentSession(cfg);
  return state.revision === owner.revision && state.apiUrl === owner.apiUrl;
}
export function invalidateSession(cfg: Config): void {
  currentSession(cfg).revision++;
}
function assertSession(cfg: Config, owner: SessionSnapshot): void {
  if (!isCurrentSession(cfg, owner)) throw new SessionChangedError();
}

/** One refresh per captured owner/pair. Rotation itself keeps that owner alive. */
async function refreshSession(
  cfg: Config,
  owner: SessionSnapshot,
  doFetch: FetchLike,
  save: (c: Config) => void | Promise<void>,
): Promise<string | undefined> {
  assertSession(cfg, owner);
  const pending = refreshes.get(cfg);
  if (pending && pending.owner.revision === owner.revision && pending.owner.apiUrl === owner.apiUrl) {
    // Rotation updates memory before async persistence finishes. Join that
    // flight before reusing its pair so a late 401 cannot bypass a failed save.
    const token = await pending.promise;
    assertSession(cfg, owner);
    return token === undefined ? undefined : cfg.token;
  }
  const current = currentSession(cfg);
  if (current.token !== owner.token || current.refreshToken !== owner.refreshToken) {
    return current.token; // A late 401 can reuse the already rotated pair.
  }
  if (!owner.refreshToken) return undefined;
  let flight = refreshes.get(cfg);
  if (!flight || flight.owner.revision !== owner.revision || flight.owner.apiUrl !== owner.apiUrl ||
      flight.owner.token !== owner.token || flight.owner.refreshToken !== owner.refreshToken) {
    const promise = (async () => {
      const r = await doFetch(apiRequestUrl(owner.apiUrl, "/auth/refresh"), {
        redirect: "error",
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken: owner.refreshToken }),
      });
      assertSession(cfg, owner);
      if (!r.ok) {
        if (r.status === 408 || r.status === 429 || (r.status >= 500 && r.status < 600)) {
          throw new TransientRefreshError(r.status, "Authentication refresh temporarily unavailable");
        }
        // A refused pair is dead: leave now, so it is not sent again.
        if (r.status === 400 || r.status === 401) leaveEndedSession(cfg, owner);
        if (r.status === 403 && (await r.json().catch(() => null))?.code === "ACCOUNT_CLOSED") {
          assertSession(cfg, owner);
          closedAccountHandlers.get(cfg)?.(true);
          assertSession(cfg, owner);
        }
        return undefined;
      }
      let d: { token?: string; refreshToken?: string };
      try { d = await r.json(); }
      catch (error) {
        assertSession(cfg, owner);
        if (error instanceof SyntaxError) throw new AuthenticationProtocolError(503, "Invalid authentication response");
        throw error; // A body-read network failure remains retryable.
      }
      assertSession(cfg, owner);
      if (typeof d?.token !== "string" || !d.token.trim() ||
          (d.refreshToken !== undefined && (typeof d.refreshToken !== "string" || !d.refreshToken.trim()))) {
        throw new AuthenticationProtocolError(503, "Invalid authentication response");
      }
      cfg.token = d.token;
      if (d.refreshToken !== undefined) cfg.refreshToken = d.refreshToken;
      // These writes are our own rotation, not a new account/session.
      current.token = cfg.token; current.refreshToken = cfg.refreshToken;
      try { await save(cfg); }
      catch { throw new AuthenticationPersistenceError(503, "Unable to persist refreshed session"); }
      finally { assertSession(cfg, owner); }
      return cfg.token;
    })();
    flight = { owner, promise };
    refreshes.set(cfg, flight);
    const cleanup = () => { if (refreshes.get(cfg) === flight) refreshes.delete(cfg); };
    void promise.then(cleanup, cleanup);
  }
  const token = await flight.promise;
  assertSession(cfg, owner);
  return token === undefined ? undefined : cfg.token;
}


/** Answers to a paid request that was sent before, in the person's language. */
const PAID_BEFORE: Record<string, string> = {
  REQUEST_RESULT_GONE: "paid.before", REQUEST_OUTCOME_UNKNOWN: "paid.before", REQUEST_RUNNING: "paid.running",
};

/**
 * JSON request against the configured API base. Bearer auth by default,
 * exactly one transparent refresh on 401 (never on `/auth/*` — guards the
 * refresh endpoint itself against an infinite loop), `raw` mode hands back
 * {status,body} so callers can branch on codes instead of catching.
 */
export async function apiFetch(path: string, opts: RequestOpts): Promise<any> {
  const { cfg, paid, ...single } = opts;
  if (paid) {
    // The yes to a cost limit is not what is asked for: the same start pressed again brings a newer one.
    const { costConsent: _yes, ...asked } = (opts.body ?? {}) as Record<string, unknown>;
    const send = (id: string) => apiFetch(`${path}?once=${id}`, { ...single, cfg, raw: false });
    const sent = payOnce(`${cfg.apiUrl}\n${path}\n${JSON.stringify(asked)}`, send, opts.signal);
    if (!opts.raw) return sent;
    // A raw caller reads refusals as results; the press has to see them as refusals first.
    return sent.then(body => ({ status: 200, statusText: "", body }), error => {
      if (error instanceof ApiError && error.body) return { status: error.status, statusText: error.message, body: error.body };
      throw error;
    });
  }
  const owner = captureSession(cfg);
  const authed = opts.auth !== false;
  const save = opts.save ?? saveConfig;
  const doFetch: FetchLike = opts.fetchImpl ?? (createHostFetch(owner.apiUrl) as FetchLike | null) ?? (globalThis.fetch as FetchLike);

  const req = (tok?: string) => {
    assertSession(cfg, owner);
    opts.dispatchSignal?.throwIfAborted();
    if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("Request aborted");
    return doFetch(apiRequestUrl(owner.apiUrl, path), {
      redirect: "error",
      method: opts.method ?? "GET",
      headers: {
        "Content-Type": "application/json",
        ...(opts.stream ? { Accept: "text/event-stream" } : {}),
        ...(tok ? { Authorization: `Bearer ${tok}` } : {}),
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.dispatchSignal ? { holdReplay: true } : {}),
    });
  };

  // Closed while signed in: end this session once, instead of an error on every screen.
  const leaveClosedAccount = (status: number, body: { code?: unknown } | null) => {
    if (!authed || status !== 403 || body?.code !== "ACCOUNT_CLOSED") return;
    closedAccountHandlers.get(cfg)?.();
    assertSession(cfg, owner);
  };

  // EK1-06: the server takes this only from a connected computer. Say how to connect it; asking again would not help.
  const explain = <B>(status: number, body: B): B => {
    const known = status === 409 ? PAID_BEFORE[String((body as { code?: unknown } | null)?.code)] : undefined;
    if (known) return { ...body, error: makeT(getLocale())(known) };
    if (status !== 403 || (body as { code?: unknown } | null)?.code !== "CALLER_IDENTITY_REQUIRED") return body;
    const t = makeT(getLocale());
    const words = t("caller.required", { page: t("settings.page.approvals"), title: t("callerGrants.title"), button: t("callerGrants.connect") });
    return { ...body, error: words, message: words };
  };

  let res = await req(authed ? owner.token : undefined);
  assertSession(cfg, owner);

  // Transparent single refresh on 401 (never on /auth/* to avoid loops).
  // Template writes are confirmed once for a particular tenant and revision.
  const libraryWrite = opts.method === "POST" && path.startsWith("/marketplace/templates/");
  const renewable = authed && !path.startsWith("/auth/");
  if (res.status === 401 && renewable && owner.refreshToken && !libraryWrite) {
    opts.dispatchSignal?.throwIfAborted();
    let token: string | undefined;
    try {
      token = await refreshSession(cfg, owner, doFetch, save);
    } catch (error) {
      assertSession(cfg, owner);
      if (opts.raw && error instanceof TransientRefreshError) {
        return { status: error.status, statusText: error.message, body: { error: error.message } } satisfies RawResult;
      }
      throw error;
    }
    if (token) res = await req(token);
    assertSession(cfg, owner);
  }
  // Under Tauri the host has renewed the sign-in and leaves the second send to this place, once.
  if (res.status === 401 && renewable && opts.dispatchSignal && res.headers?.get?.(SEND_AGAIN) === "1") {
    res = await req(owner.token);
    assertSession(cfg, owner);
  }
  // Under Tauri the host renews; it has dropped the pair when the server refused to.
  if (res.status === 401 && renewable && endedSessionHandlers.has(cfg) && await hostSignedOut()) {
    assertSession(cfg, owner);
    leaveEndedSession(cfg, owner);
  }

  if (opts.raw) {
    const body = explain(res.status, res.status === 204 ? null : await res.json().catch(() => ({})));
    assertSession(cfg, owner);
    leaveClosedAccount(res.status, body);
    return { status: res.status, statusText: res.statusText, body } satisfies RawResult;
  }

  if (!res.ok) {
    const got = ((await res.json().catch(() => null)) ?? {}) as { error?: string; message?: string; code?: unknown };
    const b = explain(res.status, got);
    assertSession(cfg, owner);
    leaveClosedAccount(res.status, b);
    const error = new ApiError(res.status, b.error ?? b.message ?? res.statusText, typeof b.code === "string" ? b.code : undefined);
    error.body = b;
    error.serverError = !!(b.error || b.message);
    error.translated = b !== got;
    error.replayed = (res.headers?.get?.("Idempotency-Replayed") ?? null) !== null;
    throw error;
  }
  if (opts.stream) return res;
  opts.onHeaders?.(res.headers);
  if (res.status === 204) return null;
  const body = await res.json();
  assertSession(cfg, owner);
  return body;
}

/** Like `apiFetch` but also returns the response headers (same errors: non-2xx throws ApiError). */
export async function apiFetchWithHeaders(
  path: string,
  opts: Omit<RequestOpts, "onHeaders" | "raw" | "stream">,
): Promise<{ body: any; headers: { get(name: string): string | null } }> {
  let seen: any;
  const body = await apiFetch(path, { ...opts, onHeaders: h => { seen = h; } });
  const get = (name: string): string | null =>
    typeof seen?.get === "function" ? (seen.get(name) ?? null) : null;
  return { body, headers: { get } };
}

// ── Jobs inbox contract (BRA-P0-04g; platform ADR-0003) ─────────────────────
type JobsOpts = { fetchImpl?: FetchLike; save?: (c: Config) => void | Promise<void>; signal?: AbortSignal; dispatchSignal?: AbortSignal };

/**
 * GET /runs?bucket=&cursor=&limit= — platform returns `{ runs, nextCursor }` (no X-Next-Cursor header).
 * A bare array + X-Next-Cursor header is accepted only for backward compatibility.
 */
export async function listRuns(
  cfg: Config,
  q: { bucket?: InboxBucket; cursor?: string; limit?: number } = {},
  o: JobsOpts = {},
): Promise<{ items: JobRunRow[]; nextCursor: string | null }> {
  const qs = new URLSearchParams();
  if (q.bucket) qs.set("bucket", q.bucket);
  if (q.cursor) qs.set("cursor", q.cursor);
  if (q.limit !== undefined) qs.set("limit", String(q.limit));
  const query = qs.toString();
  const { body, headers } = await apiFetchWithHeaders(`/runs${query ? `?${query}` : ""}`, { cfg, ...o });
  if (Array.isArray(body)) return { items: body, nextCursor: headers.get("X-Next-Cursor") };
  return {
    items: Array.isArray(body?.runs) ? body.runs : [],
    nextCursor: typeof body?.nextCursor === "string" ? body.nextCursor : headers.get("X-Next-Cursor"),
  };
}

/**
 * GET /approvals?groupBy=run&cursor= — with groupBy=run the platform returns
 * `{ groups, nextCursor }` in the body; flat lists return an array + X-Next-Cursor.
 */
export async function listApprovals(
  cfg: Config,
  q: { groupBy?: "run"; cursor?: string; limit?: number; status?: "REJECTED" } = {},
  o: JobsOpts = {},
): Promise<{ groups: any[]; items: any[]; nextCursor: string | null }> {
  const qs = new URLSearchParams();
  if (q.groupBy) qs.set("groupBy", q.groupBy);
  if (q.status) qs.set("status", q.status);
  if (q.cursor) qs.set("cursor", q.cursor);
  if (q.limit !== undefined) qs.set("limit", String(q.limit));
  const query = qs.toString();
  const { body, headers } = await apiFetchWithHeaders(`/approvals${query ? `?${query}` : ""}`, { cfg, ...o });
  if (Array.isArray(body)) return { groups: [], items: body, nextCursor: headers.get("X-Next-Cursor") };
  return {
    groups: Array.isArray(body?.groups) ? body.groups : [],
    items: [],
    nextCursor: typeof body?.nextCursor === "string" ? body.nextCursor : headers.get("X-Next-Cursor"),
  };
}

/**
 * POST /approvals/:id/decide — body `{ decision, reason?, note? }` (platform decideSchema, BRA-P0-04i).
 * The SEC-BRA-01 exact-action hash/nonce live server-side and are never sent by clients;
 * the platform verifies them when the grant is consumed. 409 = already decided / expired.
 */
export async function decideApproval(
  cfg: Config,
  id: string,
  body: { decision: "APPROVED" | "REJECTED"; reason?: string; note?: string; window?: string },
  o: JobsOpts = {},
): Promise<any> {
  return apiFetch(`/approvals/${encodeURIComponent(id)}/decide`, { cfg, method: "POST", body, ...o });
}

/** POST /approvals/:id/open (OTO-02): how the card stands now, and a short window for a yes. Decides nothing; 404 where the platform has no such step. */
export async function openApproval(cfg: Config, id: string, shown: string | undefined, o: JobsOpts = {}): Promise<unknown> {
  return apiFetch(`/approvals/${encodeURIComponent(id)}/open`, { cfg, method: "POST", body: shown ? { shown } : {}, ...o });
}

/** GET /approvals/:id/advice (ONY-07) — information about a waiting approval; 404 while the platform does not offer it. */
export async function getApprovalAdvice(cfg: Config, id: string, o: JobsOpts = {}): Promise<unknown> {
  return apiFetch(`/approvals/${encodeURIComponent(id)}/advice`, { cfg, ...o });
}

/** GET /runs/:id/receipt — 404 (run or receipt missing) throws ApiError. */
export async function getRunReceipt(cfg: Config, runId: string, o: JobsOpts = {}): Promise<JobReceipt> {
  const r = await apiFetch(`/runs/${encodeURIComponent(runId)}/receipt`, { cfg, ...o });
  const str = (v: unknown) => typeof v === "string";
  if (!r || typeof r !== "object" || !str(r.id) || !str(r.runId) || !str(r.outcome) || !str(r.contentHash) ||
      !str(r.createdAt) || !Array.isArray(r.evidence) || !Array.isArray(r.approvalIds)) {
    throw new ApiError(502, "Invalid receipt response");
  }
  return r as JobReceipt;
}

// ── typed command wrappers ──────────────────────────────────────────────────

export interface LoginResult {
  token: string;
  refreshToken: string;
  user?: { id?: string; email?: string; name?: string | null; role?: string };
  tenant?: { id?: string; name?: string; slug?: string; plan?: string };
}

/**
 * POST /auth/login — public (auth:false, so NO bearer header is sent). Use
 * `raw:true` at the call site if you want to render a specific banner for
 * 401 (bad creds) vs 429 (rate-limited / account lockout) instead of a toast.
 */
export async function login(
  cfg: Config,
  creds: { email: string; password: string },
  o: { fetchImpl?: FetchLike; save?: (c: Config) => void } = {},
): Promise<LoginResult> {
  return apiFetch("/auth/login", {
    method: "POST",
    body: creds,
    cfg,
    auth: false,
    fetchImpl: o.fetchImpl,
    save: o.save,
  });
}

/**
 * POST /auth/second-step: the code of a sign-in that answered SECOND_STEP_REQUIRED. The answer is that of login().
 * The host holds the handle of the open sign-in and adds it; it never comes here.
 */
export async function secondStep(
  cfg: Config,
  code: string,
  o: { signal?: AbortSignal; fetchImpl?: FetchLike; save?: (c: Config) => void } = {},
): Promise<LoginResult> {
  return apiFetch("/auth/second-step", {
    method: "POST",
    body: { code },
    cfg,
    auth: false,
    signal: o.signal,
    fetchImpl: o.fetchImpl,
    save: o.save,
  });
}

export interface CompareParams {
  selections?: ModelSelection[];
  companyId: string;
  query: string;
  maxCandidates?: number;
  maxTokensPerCandidate?: number;
  maxCostUsd?: number;
}

/** POST /research/compare — returns the async session stub { id, status }. */
export async function startCompare(
  cfg: Config,
  p: CompareParams,
  o: { fetchImpl?: FetchLike; save?: (c: Config) => void | Promise<void>; signal?: AbortSignal; retainAck?: () => boolean } = {},
): Promise<{ id: string; status: string }> {
  const body: Record<string, unknown> = { companyId: p.companyId, query: p.query };
  if (p.selections !== undefined) body.selections = p.selections;
  if (p.maxCandidates !== undefined) body.maxCandidates = p.maxCandidates;
  if (p.maxTokensPerCandidate !== undefined) body.maxTokensPerCandidate = p.maxTokensPerCandidate;
  if (p.maxCostUsd !== undefined) body.maxCostUsd = p.maxCostUsd;
  // Explicit selections must never degrade to an automatic compare on an older server.
  const path = p.selections === undefined ? "/research/compare" : "/research/compare/selected";
  // A global Stop may arrive after the POST left but before its job ID
  // came back. Keep just that response briefly, never a refresh replay.
  const response = new AbortController();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const abort = () => {
    if (o.retainAck?.()) deadline = setTimeout(() => response.abort(), 4000);
    else response.abort();
  };
  o.signal?.throwIfAborted();
  o.signal?.addEventListener("abort", abort, { once: true });
  try {
    return await withinRequestBudget(signal => apiFetch(path, {
      method: "POST", body, cfg, fetchImpl: o.fetchImpl, save: o.save, signal, dispatchSignal: o.signal, paid: true,
    }), { signal: response.signal });
  } finally {
    clearTimeout(deadline);
    o.signal?.removeEventListener("abort", abort);
  }
}

/** Verify rehydrated transcript ownership through the existing authenticated
 * profile route. Failure/offline leaves history volatile and does not block Local.
 * The decoded token alone is never trusted to open a persisted namespace. */
export async function verifyHistoryIdentity(cfg: Config, o: { fetchImpl?: FetchLike; save?: (c: Config) => void | Promise<void>; timeoutMs?: number } = {}): Promise<boolean> {
  const owner = captureSession(cfg);
  forgetHistoryIdentity(cfg);
  try {
    const profile = await withinRequestBudget(signal => apiFetch("/users/me", { cfg, signal, save: o.save, fetchImpl: o.fetchImpl }), { timeoutMs: o.timeoutMs ?? 5000 });
    if (!isCurrentSession(cfg, owner)) return false;
    return rememberHistoryIdentity(cfg, { user: { id: profile?.id }, tenant: { id: profile?.tenant?.id } }, profile?.email);
  } catch { return false; }
}

/** Company-scoped discovery; no inference or provider probe. */
export async function listCompareSelectionOptions(
  cfg: Config, companyId: string,
  o: { fetchImpl?: FetchLike; save?: (c: Config) => void } = {},
): Promise<CompareSelectionOptions> {
  const raw = await apiFetch(`/research/compare/options?companyId=${encodeURIComponent(companyId)}`, {
    cfg, fetchImpl: o.fetchImpl, save: o.save,
  });
  return parseCompareSelectionOptions(raw, companyId);
}

const TERMINAL_STATES = new Set(["COMPLETED", "FAILED", "CANCELLED"]);

/** GET /research/:id — the poll endpoint for both /research and /research/compare. */
export async function getSession(
  cfg: Config,
  id: string,
  o: { fetchImpl?: FetchLike; save?: (c: Config) => void | Promise<void>; signal?: AbortSignal } = {},
): Promise<any> {
  return apiFetch(`/research/${encodeURIComponent(id)}`, { cfg, fetchImpl: o.fetchImpl, save: o.save, signal: o.signal });
}

/** Soft-cancel prevents subsequent server rounds; in-flight provider work may finish. */
export async function cancelCompare(
  cfg: Config,
  id: string,
  o: { fetchImpl?: FetchLike; save?: (c: Config) => void | Promise<void>; signal?: AbortSignal } = {},
): Promise<{ success: true; status: "CANCELLED" | "COMPLETED" | "FAILED" }> {
  const result = await apiFetch(`/research/${encodeURIComponent(id)}/cancel`, {
    method: "POST", cfg, fetchImpl: o.fetchImpl, save: o.save, signal: o.signal,
  });
  if (result?.success !== true || !TERMINAL_STATES.has(result?.status)) {
    throw new ApiError(502, "Invalid research cancellation response");
  }
  return result;
}

/** Cancel the polling delay as well as an in-flight fetch. */
function waitForPoll(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (aborted = false) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (aborted) reject(signal?.reason ?? new Error("Request aborted"));
      else resolve();
    };
    const abort = () => finish(true);
    const timer = setTimeout(() => finish(), ms);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

/** Poll GET /research/:id until it reaches a terminal state (~5 min default). */
export async function pollCompare(
  cfg: Config,
  id: string,
  o: {
    fetchImpl?: FetchLike;
    save?: (c: Config) => void;
    intervalMs?: number;
    maxAttempts?: number;
    onTick?: (status: string, attempt: number) => void;
    signal?: AbortSignal;
    /** A replaced UI must stop polling even if the same account remains. */
    isCurrent?: () => boolean;
  } = {},
): Promise<any> {
  const owner = captureSession(cfg);
  const assertCurrent = () => {
    assertSession(cfg, owner);
    if (o.isCurrent && !o.isCurrent()) throw new SessionChangedError();
    if (o.signal?.aborted) throw o.signal.reason ?? new Error("Request aborted");
  };
  const interval = o.intervalMs ?? 2000;
  const maxAttempts = o.maxAttempts ?? 150; // ~5 min at 2s
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    assertCurrent();
    const session = await getSession(cfg, id, { fetchImpl: o.fetchImpl, save: o.save, signal: o.signal });
    assertCurrent();
    const status = String(session?.status ?? "");
    o.onTick?.(status, attempt);
    assertCurrent();
    if (TERMINAL_STATES.has(status)) return session;
    await waitForPoll(interval, o.signal);
  }
  throw new ApiError(408, `Timed out polling research session ${id}`);
}

export interface CascadeParams {
  prompt: string;
  confidenceThreshold?: number;
  secondOpinion?: boolean;
  budgetUsdCap?: number;
  /** EK1-04 c (flag OFF): a server-issued chat conversation id. */
  conversationId?: string;
  /** MAL-01 (flag OFF): the company whose budget the call counts against. */
  companyId?: string;
}

/**
 * POST /research/cascade — SYNCHRONOUS. A direct tenant-scoped prompt cascade
 * (tenant derived from JWT). Sends a companyId only when the person named one
 * (MAL-01, flag OFF): with a company budget the server must know the company.
 */
export async function cascade(
  cfg: Config,
  p: CascadeParams,
  o: { fetchImpl?: FetchLike; save?: (c: Config) => void | Promise<void>; signal?: AbortSignal } = {},
): Promise<any> {
  const body: Record<string, unknown> = { prompt: p.prompt };
  if (p.confidenceThreshold !== undefined) body.confidenceThreshold = p.confidenceThreshold;
  if (p.secondOpinion !== undefined) body.secondOpinion = p.secondOpinion;
  if (p.budgetUsdCap !== undefined) body.budgetUsdCap = p.budgetUsdCap;
  if (p.conversationId !== undefined) body.conversationId = p.conversationId;
  if (p.companyId !== undefined) body.companyId = p.companyId;
  return withinRequestBudget(signal => apiFetch("/research/cascade", { method: "POST", paid: true, body, cfg, fetchImpl: o.fetchImpl, save: o.save, signal }), o);
}

type ConvOpts = { fetchImpl?: FetchLike; save?: (c: Config) => void | Promise<void> };
/** POST /research/conversations (EK1-04 c, flag OFF) → 201 {id}; the server issues the id. */
export async function openChatConversation(cfg: Config, o: ConvOpts = {}): Promise<any> {
  return withinRequestBudget(signal => apiFetch("/research/conversations", { method: "POST", body: {}, cfg, fetchImpl: o.fetchImpl, save: o.save, signal }), { timeoutMs: 15000 });
}
/** POST /research/conversations/:id/close → {id, closed: true}; repeating it answers the same. */
export async function closeChatConversation(cfg: Config, id: string, o: ConvOpts = {}): Promise<any> {
  return withinRequestBudget(signal => apiFetch(`/research/conversations/${encodeURIComponent(id)}/close`, { method: "POST", body: {}, cfg, fetchImpl: o.fetchImpl, save: o.save, signal }), { timeoutMs: 15000 });
}
/** GET /research/conversations/:id/usage → conversation-usage.v1, parsed by conversation-usage.ts. */
export async function chatConversationUsage(cfg: Config, id: string, o: ConvOpts = {}): Promise<any> {
  return withinRequestBudget(signal => apiFetch(`/research/conversations/${encodeURIComponent(id)}/usage`, { cfg, fetchImpl: o.fetchImpl, save: o.save, signal }), { timeoutMs: 15000 });
}

/** POST /auth/logout — best-effort server-side refresh-token revocation. Sends
 * the refresh token in the body so the server can revoke even when the ACCESS
 * token has expired (the common idle-app sign-out): the endpoint is auth-optional
 * and falls back to the refresh token when the bearer is dead (audit #1 — without
 * the body the server 401s an expired bearer and the refresh token survives).
 * Raw so a failure (offline / already-expired) is swallowed by the caller; local
 * creds are cleared regardless. Server replies 200 { message }. */
export async function logout(
  cfg: Config,
  o: { fetchImpl?: FetchLike; save?: (c: Config) => void } = {},
): Promise<RawResult> {
  return apiFetch("/auth/logout", { method: "POST", body: { refreshToken: cfg.refreshToken }, cfg, raw: true, fetchImpl: o.fetchImpl, save: o.save });
}

/** GET /billing/savings?days=N — tenant-scoped, no companyId. */
export async function savings(
  cfg: Config,
  p: { days?: number } = {},
  o: { fetchImpl?: FetchLike; save?: (c: Config) => void } = {},
): Promise<any> {
  const q = p.days !== undefined ? `?days=${encodeURIComponent(String(p.days))}` : "";
  return apiFetch(`/billing/savings${q}`, { cfg, fetchImpl: o.fetchImpl, save: o.save });
}

/**
 * GET /api/v1/memory?companyId=…  — company-scoped memory rows for the
 * right-inspector "hafıza" panel. Requires an active company (there is NO
 * tenant-wide memory listing endpoint), same constraint /research already has.
 */
export async function listMemory(
  cfg: Config,
  p: { companyId: string; type?: string; status?: string },
  o: { fetchImpl?: FetchLike; save?: (c: Config) => void } = {},
): Promise<any> {
  const qs = new URLSearchParams({ companyId: p.companyId });
  if (p.type) qs.set("type", p.type);
  if (p.status) qs.set("status", p.status);
  return apiFetch(`/memory?${qs.toString()}`, { cfg, fetchImpl: o.fetchImpl, save: o.save });
}

// ── companies + always-on jobs (Company surface) ──────────────────────────

/** GET /companies — the tenant's companies with agent/pipeline counts. */
export async function listCompanies(
  cfg: Config,
  o: { fetchImpl?: FetchLike; save?: (c: Config) => void } = {},
): Promise<any> {
  return apiFetch("/companies", { cfg, fetchImpl: o.fetchImpl, save: o.save });
}

/**
 * GET /pipelines/scheduled — always-on jobs. The server joins each pipeline's
 * cron with the LIVE scheduler state, so `nextRunAt` is real (null when no
 * scheduler is registered) instead of something we guess client-side.
 */
export async function listScheduledPipelines(
  cfg: Config,
  o: { fetchImpl?: FetchLike; save?: (c: Config) => void } = {},
): Promise<any> {
  return apiFetch("/pipelines/scheduled", { cfg, fetchImpl: o.fetchImpl, save: o.save });
}

/** POST /companies/:id/pause — 404s when the company is not ACTIVE. */
export async function pauseCompany(
  cfg: Config,
  id: string,
  o: { fetchImpl?: FetchLike; save?: (c: Config) => void } = {},
): Promise<any> {
  return apiFetch(`/companies/${encodeURIComponent(id)}/pause`, {
    cfg,
    method: "POST",
    fetchImpl: o.fetchImpl,
    save: o.save,
  });
}

/** POST /companies/:id/resume — the inverse; 404s when not PAUSED. */
export async function resumeCompany(
  cfg: Config,
  id: string,
  o: { fetchImpl?: FetchLike; save?: (c: Config) => void } = {},
): Promise<any> {
  return apiFetch(`/companies/${encodeURIComponent(id)}/resume`, {
    cfg,
    method: "POST",
    fetchImpl: o.fetchImpl,
    save: o.save,
  });
}
