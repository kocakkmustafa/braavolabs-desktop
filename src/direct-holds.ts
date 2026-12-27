// MAL-01: a direct call (the key stays on this computer) asks the server for
// room in the tenant and company budget before it leaves, and says afterwards
// what it used. Without this, a call here and a call elsewhere see the same free
// budget. Platform contract: modules/spend-cap/session-holds.md; the same rules
// as the CLI's docs/spend-holds.md. Sent: sizes, provider, model, company. Never
// sent: text, the key or an amount.
//
// While it is on it fails closed: no clear yes from the server, no call.
import { apiFetch, type RequestOpts } from "./client";
import type { Config } from "./config";
import { DirectApiError, type DirectChatResult, type DirectProvider } from "./direct";
import { modelQuestion } from "./model-text";
import { withinRequestBudget } from "./request-budget";

/** Build-time opt-in; the shipped default is OFF: nothing is asked, sent or changed. */
export const spendHoldsEnabled = () => import.meta.env.VITE_BRAAVO_MAL01_HOLDS === "1";

/** With a reservation every provider gets an output limit: without one the worst case has no bound. */
export const HELD_OUTPUT_TOKENS = 4096;
const RESERVE_LIMIT_MS = 10_000, CLOSE_LIMIT_MS = 4_000;

/** `code` names the text the person sees (spendHold.<code>). The call was not sent. */
export type HoldRefusal = "budget" | "company" | "unpriced" | "waiting" | "quota" | "unclear";
export class HoldRefused extends Error {
  constructor(readonly code: HoldRefusal) { super(code); this.name = "HoldRefused"; }
}
const REASONS: Record<string, HoldRefusal> = {
  budget: "budget", halted: "budget", "company-needed": "company", "unknown-scope": "company", unpriced: "unpriced",
  "budget-unreadable": "unpriced", "unknown-cost": "waiting", quota: "quota", "open-limit": "quota",
};
/** The provider refused before any output: nothing was billed. Every other failure may have been. */
const NOT_BILLED = new Set([400, 401, 403, 404, 410, 413, 422, 429]);
/** A 400 about the output limit can come after tokens were made: not certain, so not cancelled. */
const surelyFree = (error: unknown) => error instanceof DirectApiError && NOT_BILLED.has(error.status) &&
  !(error.status === 400 && /output limit was reached|could not finish/i.test(error.message));
/** Snapshots with the price of their alias in the server's table: OpenAI names them in its answers. */
const SNAPSHOTS: Record<string, string> = { "gpt-4o-mini-2024-07-18": "gpt-4o-mini" };
/** The model asked for, or a snapshot of it at the same price. Any other name may cost more (the server's rule, spend-policy.md). */
const samePrice = (asked: string, served?: string) => !served || served === asked || (Object.hasOwn(SNAPSHOTS, served) && SNAPSHOTS[served] === asked) || (asked.startsWith("claude-") && served.replace(/-\d{8}$/, "") === asked);

/** A server refusal of a paid chat call: the text here that fits it, or "own" when only its own sentence (refusal.ts) names the cause. */
const SERVER_CODES: Record<string, HoldRefusal | "own"> = {
  SPEND_COMPANY_NEEDED: "company", SPEND_STOPPED: "budget", SPEND_COST_WAITING: "waiting", SPEND_PRICE_UNKNOWN: "unpriced",
  SPEND_COMPANY_UNKNOWN: "own", SPEND_COMPANY_INACTIVE: "own", SPEND_HALTED: "own", SPEND_BUDGET_UNREADABLE: "own", SPEND_UNAVAILABLE: "own",
};
export const spendRefusal = (code: string | undefined): HoldRefusal | "own" | null =>
  code !== undefined && Object.hasOwn(SERVER_CODES, code) ? SERVER_CODES[code] : null;

export interface HeldCall {
  cfg: Config; companyId?: string; provider: DirectProvider; model: string; question: string;
  signal?: AbortSignal; fetchImpl?: RequestOpts["fetchImpl"]; wait?: (ms: number) => Promise<void>;
}

/** Reserve, send once, close. `send` gets the output limit it has to pass on. */
export async function withSpendHold(c: HeldCall, send: (maxOutputTokens: number) => Promise<DirectChatResult>): Promise<DirectChatResult> {
  const wait = c.wait ?? ((ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); }));
  const callId = `desktop.${crypto.randomUUID()}`;
  const provider = c.provider.toUpperCase();
  const { messages } = modelQuestion(c.question); // what directChat sends
  const hold = {
    version: "session-hold.v1", callId, sessionId: callId, ...(c.companyId ? { companyId: c.companyId } : {}), provider, model: c.model,
    inputBytes: new TextEncoder().encode(JSON.stringify(messages)).length, messageCount: messages.length, maxOutputTokens: HELD_OUTPUT_TOKENS,
  };
  const post = (path: string, body: unknown, timeoutMs: number, signal?: AbortSignal) => withinRequestBudget(
    s => apiFetch(path, { cfg: c.cfg, fetchImpl: c.fetchImpl, method: "POST", raw: true, body, signal: s }), { signal, timeoutMs },
  ) as Promise<{ status: number; body: any }>;

  let lost = false;
  /** The bookkeeping goes on when the person stops the call. After two tries the server's 24-hour sweep closes it. */
  const report = async (path: string, body: unknown) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await wait(500);
      try {
        const { status } = await post(path, body, CLOSE_LIMIT_MS);
        // 404 to a cancel: the reservation may still be on its way.
        if (status < 500 && status !== 429 && !(status === 404 && lost)) return;
      } catch { /* once more */ }
    }
  };
  const close = (action: "settle" | "cancel", body: object) => report(`/spend/session-holds/${callId}/${action}`, body);
  const cancel = () => close("cancel", { hold });

  let answer: { status: number; body: any } | undefined;
  // The same id twice is one reservation, so a lost answer may be asked for again.
  for (let attempt = 0; attempt < 2 && !c.signal?.aborted; attempt++) {
    if (attempt) await wait(250);
    try { answer = await post("/spend/session-holds", hold, RESERVE_LIMIT_MS, c.signal); } catch { answer = undefined; }
    if (answer && answer.status < 500) break;
    lost = true;
  }
  const reserved = answer?.status === 201 && answer.body?.status === "reserved";
  const notNeeded = answer?.status === 200 && answer.body?.status === "not-required";
  // A server without this route (switched off there) answers a plain 404, without a status.
  // After a lost answer it says nothing: that reservation may exist.
  const off = !lost && answer?.status === 404 && typeof answer.body?.status !== "string";
  if (c.signal?.aborted || !(reserved || notNeeded || off)) {
    if (lost || answer?.status === 201) await cancel();
    c.signal?.throwIfAborted();
    const reason = answer?.status === 404 ? answer.body?.status : answer?.status === 200 && answer.body?.status === "refused" ? answer.body.reason : undefined;
    throw new HoldRefused(typeof reason === "string" && Object.hasOwn(REASONS, reason) ? REASONS[reason] : "unclear");
  }
  lost = false;

  /** No budget yet: the call is still written down, unknown counts as unknown, so a budget set later this month knows it. */
  const record = (model: string, usage?: DirectChatResult["usage"]) => report("/spend/usage-reports", { version: "client-usage-report.v1", callId,
    route: "tenant-key", provider, model, inputTokens: usage?.inputTokens ?? null, outputTokens: usage?.outputTokens ?? null,
    reportedAt: new Date().toISOString(), scope: { companyId: c.companyId } });

  // From here on the bookkeeping runs beside the answer (`report` never throws): neither waits for it, and Stop cannot lose a paid answer to it.
  let result: DirectChatResult;
  try { result = await send(HELD_OUTPUT_TOKENS); }
  catch (error) {
    // Unknown cost (cut, timeout, 5xx): the reservation stays and the server counts it in full.
    if (surelyFree(error)) { if (reserved) void cancel(); }
    else if (notNeeded && c.companyId) void record(c.model);
    throw error;
  }
  const { usage } = result;
  // Another model answered: its price is not the reserved one, so the reservation stays too.
  const same = samePrice(c.model, result.servedModel);
  if (reserved) { if (usage && same) void close("settle", { hold, ...usage }); }
  else if (notNeeded && c.companyId) void record(same ? c.model : result.servedModel!, usage);
  return result;
}
