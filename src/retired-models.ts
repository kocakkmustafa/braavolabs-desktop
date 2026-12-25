import type { DirectProvider } from "./direct";

/**
 * Model names that their provider has ended or will end soon (each provider's own model pages, read 2026-12-25), for
 * the three providers of a direct call. The same names as packages/api/src/lib/retired-models.ts of the platform. A
 * typed name is still sent, because the provider alone knows its last day; when the provider refuses it, the person
 * reads that the model is no longer offered and not a bare status.
 */
export const RETIRED_MODELS: Record<DirectProvider, readonly string[]> = {
  anthropic: [
    "claude-sonnet-4-5", "claude-sonnet-4", "claude-sonnet-4-0", "claude-opus-4-5", "claude-opus-4-1", "claude-opus-4",
    "claude-opus-4-0", "claude-3-7-sonnet", "claude-3-7-sonnet-latest", "claude-3-5-sonnet",
    "claude-3-5-sonnet-latest", "claude-3-5-haiku", "claude-3-5-haiku-latest", "claude-3-opus", "claude-3-opus-latest",
    "claude-3-sonnet", "claude-3-haiku", "claude-2.0", "claude-2.1",
  ],
  openai: ["gpt-4o", "gpt-4o-mini", "gpt-4-turbo", "o1", "o1-mini"],
  groq: ["llama-3.3-70b-versatile", "llama-3.1-8b-instant", "mixtral-8x7b-32768"],
};

/**
 * Chat models of the same pages that were never offered here, but can stand in a saved setting or in a provider's live
 * list. Names without their date: `isRetiredModel` also compares without it.
 */
export const ENDED_MODELS: Partial<Record<DirectProvider, readonly string[]>> = {
  openai: [
    "gpt-3.5-turbo", "gpt-3.5-turbo-0125", "gpt-3.5-turbo-1106", "gpt-3.5-turbo-16k", "gpt-4", "gpt-4-0613",
    "gpt-4-0314", "gpt-4-32k", "gpt-4-0125-preview", "gpt-4-1106-preview", "gpt-4-turbo-preview", "gpt-4.1",
    "gpt-4.1-mini", "gpt-4.1-nano", "gpt-4.5-preview", "chatgpt-4o-latest", "gpt-5", "gpt-5-mini", "gpt-5-nano",
    "gpt-5-pro", "gpt-5-chat-latest", "gpt-5-codex", "gpt-5.1", "gpt-5.1-chat-latest", "gpt-5.1-codex",
    "gpt-5.1-codex-max", "gpt-5.1-codex-mini", "gpt-5.2-chat-latest", "gpt-5.2-codex", "gpt-5.3-chat-latest",
    "gpt-5.3-codex", "gpt-5.4-nano", "o1-preview", "o1-pro", "o3", "o3-mini", "o3-pro", "o4-mini",
  ],
  groq: [
    "qwen/qwen3-32b", "qwen/qwen3.6-27b", "qwen-qwq-32b", "meta-llama/llama-4-scout-17b-16e-instruct",
    "meta-llama/llama-4-maverick-17b-128e-instruct", "moonshotai/kimi-k2-instruct", "moonshotai/kimi-k2-instruct-0905",
    "gemma2-9b-it", "deepseek-r1-distill-llama-70b", "llama3-70b-8192", "llama3-8b-8192", "mistral-saba-24b",
    "groq/compound", "groq/compound-mini",
  ],
};

/** The name without the date of its snapshot: `-20250929`, `-2024-08-06`, `-001`. */
const undated = (name: string): string => name.replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2}|00\d)$/, "");

export function isRetiredModel(provider: DirectProvider, model: string): boolean {
  const name = model.trim().toLowerCase();
  return [RETIRED_MODELS, ENDED_MODELS].some((list) => list[provider]?.some((n) => n === name || n === undated(name)) ?? false);
}

/**
 * Does this refusal say that the model itself is gone? A wrong address, a rule of the account or something the model
 * cannot do (tools) is another fault and must stay what it is.
 */
export const refusesTheModel = (status: number, body: string): boolean =>
  status === 410 || ((status === 404 || status === 400) && ((/model/i.test(body) && (
    /not[ _]?(?:exist|found|available)|no longer|decommission|deprecat|retired|invalid model|not a valid model|unknown model/i.test(body) ||
    (/model[^\n]{0,80}not supported/i.test(body) && !/tool|function/i.test(body)))) ||
    /no endpoints found for [^\s"]+(?:"|\s*$)/i.test(body)));
