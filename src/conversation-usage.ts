// EK1-04 c: the desktop side of chat conversations (platform EK1-04 b, #813).
// Behind a local flag or VITE_BRAAVO_CHAT_CONVERSATIONS=1 in the build, both OFF: with it off nothing here runs and chat sends exactly
// the bodies it always did. The server issues the conversation id and owns the
// total; the desktop only echoes the id and shows what the server returns.

export const CHAT_CONVERSATIONS_FLAG_KEY = "bv.flags.chatConversations";

export interface FlagStorage { getItem(key: string): string | null }

/** Only the literal "1" turns it on. Missing or unreadable storage = off. */
export function isChatConversationsEnabled(storage?: FlagStorage): boolean {
  if (import.meta.env.VITE_BRAAVO_CHAT_CONVERSATIONS === "1") return true;
  try { return (storage ?? (globalThis.localStorage as FlagStorage | undefined))?.getItem(CHAT_CONVERSATIONS_FLAG_KEY) === "1"; } catch { return false; }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** POST /research/conversations → 201 {id}. Anything else is no usable id. */
export function parseConversationId(raw: unknown): string | null {
  if (!raw || typeof raw !== "object") return null;
  const id = (raw as { id?: unknown }).id;
  return typeof id === "string" && UUID.test(id) ? id : null;
}

/** POST /research/conversations/:id/close → {id, closed: true}. */
export function parseConversationClosed(raw: unknown, id: string): boolean {
  if (!raw || typeof raw !== "object") return false;
  const r = raw as { id?: unknown; closed?: unknown };
  return r.id === id && r.closed === true;
}

export type ConversationTotal =
  | { kind: "total"; usd: string; calls: number }
  | { kind: "unknown"; reason: "open" | "call-open" | "unreadable" };

/** micro USD digits → "$0.0123" without floats; at least two decimals, never rounded. */
export function microUsdToDollars(micro: string): string | null {
  if (!/^\d{1,20}$/.test(micro)) return null;
  const digits = micro.replace(/^0+(?=\d)/, "").padStart(7, "0");
  const whole = digits.slice(0, -6);
  let frac = digits.slice(-6).replace(/0+$/, "");
  if (frac.length < 2) frac = frac.padEnd(2, "0");
  return `$${whole}.${frac}`;
}

/**
 * conversation-usage.v1 exactly as the server returns it. Only a closed, final,
 * matched answer with a well-formed amount is a total; every other shape (open,
 * call-open, unreadable, malformed, a future version) is "unknown". Never zero.
 */
export function parseConversationUsage(raw: unknown, id: string): ConversationTotal {
  const unreadable: ConversationTotal = { kind: "unknown", reason: "unreadable" };
  if (!raw || typeof raw !== "object") return unreadable;
  const r = raw as Record<string, unknown>;
  if (r.version !== "conversation-usage.v1" || r.conversationId !== id) return unreadable;
  if (r.status === "unknown") {
    return { kind: "unknown", reason: r.reason === "open" || r.reason === "call-open" ? r.reason : "unreadable" };
  }
  if (r.status !== "matched" || r.closed !== true || r.final !== true || r.openCalls !== 0) return unreadable;
  if (typeof r.totalMicroUsd !== "string") return unreadable;
  const usd = microUsdToDollars(r.totalMicroUsd);
  if (usd === null) return unreadable;
  if (typeof r.calls !== "number" || !Number.isSafeInteger(r.calls) || r.calls < 0) return unreadable; // doubtful shape is unknown, never "0 calls"
  const calls = r.calls;
  return { kind: "total", usd, calls };
}

export type ConversationDisplay = { key: "chat.convTotal" | "chat.convUnknown" | "chat.convFailed"; vars?: { usd: string; calls: number } };
export function conversationDisplay(total: ConversationTotal | "failed"): ConversationDisplay {
  if (total === "failed") return { key: "chat.convFailed" };
  return total.kind === "total" ? { key: "chat.convTotal", vars: { usd: total.usd, calls: total.calls } } : { key: "chat.convUnknown" };
}

export interface ConversationApi {
  open(): Promise<unknown>;
  close(id: string): Promise<unknown>;
  usage(id: string): Promise<unknown>;
}

/** One question on the screen: the conversation its call went out with, if any, and whether an answer to it came. */
export interface ChatTurn { id: string | null; answered: boolean }

/** What the row under the newest answer says; null: there is no row. */
export type ConversationRow =
  | { kind: "open"; closing: boolean; failed: boolean }
  | { kind: "closed"; total: ConversationTotal; partial: boolean };

/** One open conversation at a time, in memory only, and the questions that stand on the screen beside it. */
export function createChatConversation(api: ConversationApi) {
  let current: string | null = null;
  let opening: Promise<string | null> | null = null;
  let closing: object | null = null;
  let failed = false;
  let result: { id: string; total: ConversationTotal } | null = null;
  let turns: ChatTurn[] = [];
  return {
    id: () => current,
    /**
     * A question now stands on the screen. Until its call carries a conversation id, no total holds it. `again`: the question
     * it repeats; it goes when its call belongs to the conversation that is still open, whose total holds whatever it cost.
     */
    begin(again?: ChatTurn): ChatTurn {
      failed = false; // what was said about an earlier close is over
      if (again && !again.answered && again.id !== null && again.id === current) turns = turns.filter(turn => turn !== again);
      const turn: ChatTurn = { id: null, answered: false };
      turns.push(turn);
      return turn;
    },
    /** The id to attach, opening one on the first chat call. Best effort: null sends the plain legacy body. */
    async ensure(): Promise<string | null> {
      if (closing) return null; // a close is in flight: this call goes out without an id rather than onto a closing conversation
      if (current) return current;
      const mine = opening ??= api.open().then(parseConversationId, () => null);
      const id = await mine;
      if (opening !== mine) return id; // another chat is on the screen, or this one was already taken
      opening = null;
      current = id;
      return id;
    },
    /** The server refuses this conversation: it cannot be used or closed any more. */
    drop(id: string): void { if (current === id) { current = null; failed = false; } },
    /** Another chat is on the screen. `older`: it already shows messages, which no total from here on holds. */
    reset(older = false): void {
      current = null; opening = null; closing = null; failed = false; result = null;
      turns = older ? [{ id: null, answered: true }] : [];
    },
    /** The one place that decides what is said about the total, and whether it holds every question on the screen. */
    row(): ConversationRow | null {
      if (current && (closing || turns.some(turn => turn.id === current && turn.answered))) return { kind: "open", closing: closing !== null, failed };
      const shown = result;
      return shown && { kind: "closed", total: shown.total, partial: turns.some(turn => turn.id !== shown.id || !turn.answered) };
    },
    /** Close, then read the usage. "failed" only when the close itself failed (retryable). */
    async closeAndTotal(): Promise<ConversationTotal | "failed"> {
      const id = current;
      if (!id || closing) return "failed";
      const mine = closing = {}; // until the total is read, or another chat is on the screen
      failed = false;
      const outcome = await (async (): Promise<ConversationTotal | "failed"> => {
        try { if (!parseConversationClosed(await api.close(id), id)) return "failed"; }
        catch (e) {
          // The server has no such conversation: trying again could only fail.
          return (e as { status?: unknown } | null)?.status === 404 ? { kind: "unknown", reason: "unreadable" } : "failed";
        }
        return api.usage(id).then(raw => parseConversationUsage(raw, id), (): ConversationTotal => ({ kind: "unknown", reason: "unreadable" }));
      })();
      if (closing !== mine) return outcome;
      closing = null;
      if (outcome === "failed") failed = true;
      else { current = null; result = { id, total: outcome }; }
      return outcome;
    },
  };
}
