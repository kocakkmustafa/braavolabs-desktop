import type { DirectProvider } from "./direct";

/**
 * Model names that their provider has ended or will end soon (each provider's own model pages, read 2026-12-25), for
 * the three providers of a direct call. The same names as packages/api/src/lib/retired-models.ts of the platform. A
 * typed name is still sent, because the provider alone knows its last day; when the provider refuses it, the person
 * reads that the model is no longer offered and not a bare status.
 */
export const RETIRED_MODELS: Record<DirectProvider, readonly string[]> = {
  anthropic: [
    "claude-sonnet-4-5", "claude-sonnet-4-5-20250929", "claude-sonnet-4-20250514", "claude-sonnet-4-0",
    "claude-opus-4-5", "claude-opus-4-5-20251101", "claude-opus-4-1", "claude-opus-4-1-20250805",
    "claude-opus-4-20250514", "claude-opus-4-0", "claude-3-7-sonnet-20250219", "claude-3-5-sonnet-20241022",
    "claude-3-5-haiku-20241022", "claude-3-opus-20240229", "claude-3-haiku-20240307",
  ],
  openai: ["gpt-4o", "gpt-4o-mini", "gpt-4-turbo", "gpt-4", "gpt-3.5-turbo", "o1", "o1-mini"],
  groq: ["llama-3.3-70b-versatile", "llama-3.1-8b-instant", "mixtral-8x7b-32768"],
};

export const isRetiredModel = (provider: DirectProvider, model: string): boolean =>
  RETIRED_MODELS[provider].includes(model.trim().toLowerCase());

/**
 * Does this refusal say that the model itself is gone? A wrong address, a rule of the account or something the model
 * cannot do (tools) is another fault and must stay what it is.
 */
export const refusesTheModel = (status: number, body: string): boolean =>
  status === 410 || ((status === 404 || status === 400) && /model/i.test(body) && (
    /not[ _]?(?:exist|found|available)|no longer|decommission|deprecat|retired|invalid model|unknown model/i.test(body) ||
    (/model[^\n]{0,80}not supported/i.test(body) && !/tool|function/i.test(body))));
