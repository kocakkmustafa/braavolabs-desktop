// SOH-06: an agent keeps something only after the person who started the run has said yes. This is the wire side of
// the question, the same contract as on the web: GET /memory/options names what may be asked, POST
// /memory/capture-consent takes one answer. An unknown answer is no answer. Nothing here grants anything: the server
// asks for its own switch, role and membership again.
import type { FlagStorage } from "./run-cost-consent";

export const MEMORY_ASK_FLAG_KEY = "bv.flags.memoryAsk";
/** Only the literal "1" shows the question, in the build or on this computer. Missing or unreadable storage = off. */
export function memoryAskOn(storage?: FlagStorage): boolean {
  if (import.meta.env.VITE_BRAAVO_MEMORY_ASK === "1") return true;
  try { return (storage ?? globalThis.localStorage)?.getItem(MEMORY_ASK_FLAG_KEY) === "1"; }
  catch { return false; }
}

const VERSION = "memory-capture.v1";
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** Each has its words in the catalogues (`memoryAsk.what.*`); a question without words is not asked. */
export const ASKS = ["store_memory_SEMANTIC", "store_memory_EPISODIC", "store_memory_PROCEDURAL",
  "generate_brand_voice_SEMANTIC", "generate_icp_SEMANTIC", "handoff_EPISODIC"] as const;
export type AskName = (typeof ASKS)[number];
export interface Ask { name: AskName; origin: string; type: string }

const STATES = ["NONE", "ACCEPT", "REJECT", "REVOKE", "USED", "EXPIRED"] as const;
export interface Consent { revision: string | null; state: (typeof STATES)[number]; expiresAtMs: number }

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const text = (value: unknown) => typeof value === "string" ? value : "";

/** What may be asked for this company; null: nothing, now and later. */
export function parseMemoryAsks(raw: unknown, companyId: string): Ask[] | null {
  const from = record(raw);
  if (from?.version !== "memory-options.v1" || from.companyId !== companyId || from.capture !== true || !Array.isArray(from.asks)) return null;
  return from.asks.flatMap((ask: unknown) => {
    const { origin, type } = record(ask) ?? {};
    const name = ASKS.find(known => known === `${text(origin)}_${text(type)}`);
    return name ? [{ name, origin: text(origin), type: text(type) }] : [];
  });
}

export function parseConsent(raw: unknown): Consent {
  const from = record(raw);
  if (!from || Object.keys(from).sort().join() !== "expiresAtMs,revision,state,version" || from.version !== VERSION ||
      !STATES.includes(from.state as Consent["state"]) || !Number.isSafeInteger(from.expiresAtMs) ||
      (from.revision === null ? from.state !== "NONE" : !UUID.test(text(from.revision)))) throw new Error("Unexpected answer about consent");
  return { revision: from.revision as string | null, state: from.state as Consent["state"], expiresAtMs: from.expiresAtMs as number };
}

export type ConsentRequest = (body: object) => Promise<unknown>;
export interface ConsentScope { companyId: string; runId: string; ask: Ask }
const scoped = ({ companyId, runId, ask }: ConsentScope) => ({ version: VERSION, companyId, runId, origin: ask.origin, type: ask.type });

export const readConsent = async (request: ConsentRequest, scope: ConsentScope) =>
  parseConsent(await request({ ...scoped(scope), action: "STATUS" }));

/** The answer of the person to one question. It is bound to what they saw: if that has changed, the server refuses it. */
export async function answerConsent(request: ConsentRequest, scope: ConsentScope, seen: Consent, allow: boolean): Promise<Consent> {
  const action = allow ? "ACCEPT" : "REVOKE";
  const answer = parseConsent(await request({ ...scoped(scope), action, confirmed: true, revision: seen.revision }));
  if (answer.state !== action) throw new Error("Unexpected answer about consent");
  return answer;
}

const TOOLS = ["store_memory", "generate_brand_voice", "generate_icp"];
/** The server's own words when an agent had no yes (modules/memory/capture.ts there). */
const REFUSAL = "Memory capture requires current consent";
const rows = (value: unknown) => (Array.isArray(value) ? value : []).map(record).filter(row => row !== null);

/** `mark` is another one whenever a tool call has begun or ended; `refused`: an agent wanted to keep something and had no yes. */
export function runMemoryState(run: unknown) {
  const from = record(run) ?? {};
  const calls = rows(from.steps).flatMap(step => rows(step.toolCalls)).filter(call => TOOLS.includes(text(call.toolName)));
  return {
    companyId: text(from.companyId), runId: text(from.id), status: text(from.status),
    mark: [text(from.status), ...calls.map(call => `${text(call.id)}:${text(call.status)}`)].join(),
    refused: calls.some(call => call.status !== "COMPLETED" && text(call.error).includes(REFUSAL)),
  };
}
