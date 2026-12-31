import { withinRequestBudget, boundedJson } from "./request-budget";
import { redactSummary } from "./governance";
import { modelQuestion, type ModelQuestion } from "./model-text";
import { isRetiredModel, refusesTheModel } from "./retired-models";
/**
 * Lane-A direct — single-shot BYOK completions straight to a provider's API,
 * bypassing the Braavolabs server entirely. A VERBATIM port of the CLI's
 * forge/direct.ts: the per-provider request shape (auth header, endpoint,
 * response envelope) is kept explicit rather than papered over, so the
 * differences stay auditable and unit-testable with an injected fetch.
 *
 * The API key is retrieved ONE-TIME from the OS-scoped key store at dispatch
 * (see keyvault.ts) and passed straight into the provider's own auth header; it
 * is never logged, echoed, or rendered to the DOM. The three provider hosts are
 * the only external origins added to the Tauri connect-src CSP.
 *
 * Scope (Lane-A v1): anthropic, openai, groq. Model defaults are deliberately
 * conservative, DATED API identifiers — NOT a claim of "latest". Override with
 * an explicit model; see README for how to pick a current one from each
 * provider's own docs.
 */

type FetchLike = (url: string, init?: any) => Promise<any>;

export const DIRECT_PROVIDERS = ["anthropic", "openai", "groq"] as const;
export type DirectProvider = (typeof DIRECT_PROVIDERS)[number];

export function isDirectProvider(p: string): p is DirectProvider {
  return (DIRECT_PROVIDERS as readonly string[]).includes(p);
}

/**
 * Documented defaults (as of writing) — pinned model IDs, not
 * "whatever is newest". Always overridable via an explicit model. None may stand in retired-models.ts (a test):
 * Groq ended llama-3.1-8b-instant on 2026-08-16 and names gpt-oss-20b in its place (console.groq.com/docs/deprecations).
 */
export const DIRECT_DEFAULT_MODEL: Record<DirectProvider, string> = {
  anthropic: "claude-sonnet-5-5",
  openai: "gpt-6-luna",
  groq: "openai/gpt-oss-20b",
};

export class DirectApiError extends Error {
  status: number;
  provider: DirectProvider;
  /** The provider refused a model that it no longer offers: this is its name. */
  retiredModel?: string;
  constructor(provider: DirectProvider, status: number, message: string, retiredModel?: string) {
    super(message);
    this.name = "DirectApiError";
    this.status = status;
    this.provider = provider;
    if (retiredModel) this.retiredModel = retiredModel;
  }
}

export interface DirectChatResult {
  content: string;
  model: string;
  provider: DirectProvider;
  /** Only when asked for (`maxOutputTokens`): what the provider counted, absent when it did not say. */
  usage?: { inputTokens: number; outputTokens: number };
  /** The model the provider says answered. */
  servedModel?: string;
  /** The provider stopped at the output limit: the answer is incomplete, and it was paid. */
  cut?: true;
}

interface ProviderSpec {
  url: string;
  headers: (apiKey: string) => Record<string, string>;
  body: (model: string, sent: ModelQuestion, maxOutputTokens?: number) => unknown;
  parse: (json: any) => string;
}

const SPECS: Record<DirectProvider, ProviderSpec> = {
  // Anthropic Messages API: key goes in x-api-key, NOT Authorization/Bearer.
  anthropic: {
    url: "https://api.anthropic.com/v1/messages",
    headers: (apiKey) => ({
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    }),
    body: (model, { system, question }, maxOutputTokens) => ({
      model,
      max_tokens: maxOutputTokens ?? 4096, // thinking is on by default on current models; 1024 could end before any text
      ...(system ? { system } : {}),
      messages: [{ role: "user", content: question }],
    }),
    parse: (json) => {
      const block = Array.isArray(json?.content) ? json.content.find((c: any) => c?.type === "text") : undefined;
      return String(block?.text ?? "");
    },
  },
  // OpenAI chat completions: Bearer auth.
  openai: {
    url: "https://api.openai.com/v1/chat/completions",
    headers: (apiKey) => ({
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    }),
    body: (model, { messages }, maxOutputTokens) => ({
      model,
      ...(maxOutputTokens ? { max_completion_tokens: maxOutputTokens } : {}),
      // GPT-6 thinks when nothing is said, and the output limit includes the thinking: an answer could end empty.
      ...(/^gpt-6-(sol|luna)(-\d{4}-\d{2}-\d{2})?$/.test(model) ? { reasoning_effort: "none" } : {}),
      messages,
    }),
    parse: (json) => String(json?.choices?.[0]?.message?.content ?? ""),
  },
  // Groq: OpenAI-compatible endpoint + auth shape.
  groq: {
    url: "https://api.groq.com/openai/v1/chat/completions",
    headers: (apiKey) => ({
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    }),
    body: (model, { messages }, maxOutputTokens) => ({
      model,
      ...(maxOutputTokens ? { max_completion_tokens: maxOutputTokens } : {}),
      messages,
    }),
    parse: (json) => String(json?.choices?.[0]?.message?.content ?? ""),
  },
};

/** Resolve the model for a provider: explicit override wins, else the dated default. */
export function resolveDirectModel(provider: DirectProvider, explicit?: string): string {
  const m = explicit?.trim();
  return m ? m : DIRECT_DEFAULT_MODEL[provider];
}

/** Anthropic says stop_reason, the two others finish_reason. */
const wasCut = (json: any): boolean =>
  ["max_tokens", "model_context_window_exceeded"].includes(json?.stop_reason) || json?.choices?.[0]?.finish_reason === "length";

/** Input and output tokens as the provider counted them; undefined unless both are there. */
function usageOf(json: any): DirectChatResult["usage"] {
  const u = json?.usage;
  // Anthropic counts cached input beside input_tokens.
  const input = u?.prompt_tokens ?? (u?.input_tokens === undefined ? undefined
    : u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0));
  const output = u?.completion_tokens ?? u?.output_tokens;
  // Neither a prompt nor an answer is empty: a zero means the provider did not count.
  return Number.isSafeInteger(input) && input > 0 && Number.isSafeInteger(output) && output > 0 ? { inputTokens: input, outputTokens: output } : undefined;
}

/** Single-shot completion straight to `provider` using a locally stored BYOK key. */
export async function directChat(
  provider: DirectProvider,
  apiKey: string,
  model: string,
  question: string,
  o: { fetchImpl?: FetchLike; signal?: AbortSignal; timeoutMs?: number; maxOutputTokens?: number } = {},
): Promise<DirectChatResult> {
  const fetchImpl = o.fetchImpl ?? (globalThis.fetch as FetchLike);
  const spec = SPECS[provider];
  const sent = modelQuestion(question);
  const maskExactKey = (text: unknown) => apiKey ? String(text).split(apiKey).join("[redacted]") : String(text);
  const safe = (text: unknown) => redactSummary(maskExactKey(text));
  try {
    return await withinRequestBudget(async signal => {
      const res = await fetchImpl(spec.url, {
        method: "POST", redirect: "error", headers: spec.headers(apiKey),
        body: JSON.stringify(spec.body(model, sent, o.maxOutputTokens)), signal,
      });
      // With a reservation the status of a refusal counts even when its body is no JSON (a proxy's page).
      // Not a 400: its text may say that tokens were made.
      const json = await boundedJson(res, signal).catch(error => {
        if (res.ok || res.status === 400 || !o.maxOutputTokens || signal.aborted) throw error;
        return undefined;
      });
      signal.throwIfAborted();
      if (!res.ok) {
        const reason = String(json?.error?.message ?? json?.error ?? res.statusText ?? `request failed (${res.status})`);
        const gone = isRetiredModel(provider, model) && refusesTheModel(res.status, `${json?.error?.type ?? ""} ${json?.error?.code ?? ""} ${reason}`);
        throw new DirectApiError(provider, res.status, safe(reason), gone ? model : undefined);
      }
      const usage = o.maxOutputTokens ? usageOf(json) : undefined;
      return { content: sent.restore(maskExactKey(spec.parse(json))), model, provider, ...(usage ? { usage } : {}), ...(wasCut(json) ? { cut: true as const } : {}),
        ...(o.maxOutputTokens && typeof json?.model === "string" && json.model ? { servedModel: json.model } : {}) };
    }, o);
  } catch (error) {
    if (error instanceof DirectApiError) throw error;
    if (error instanceof DOMException && ["AbortError", "TimeoutError"].includes(error.name)) throw error;
    // Fetch adapters can echo headers/keys too; sanitize every exception exit.
    throw new Error(safe(error instanceof Error ? error.message : error));
  }
}
