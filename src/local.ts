import { withinRequestBudget, boundedJson } from "./request-budget";
import { getLocale, makeT } from "./i18n";
import { modelQuestion } from "./model-text";
/**
 * Lane-A local — talk directly to a local Ollama server from the webview. No
 * keys, no Braavolabs-server round-trip, works offline after the initial account sign-in and local model installation. A VERBATIM port of the
 * CLI's forge/local.ts, adapted only where the runtime differs: the base URL
 * override comes from `import.meta.env.VITE_OLLAMA_HOST` (there is no
 * `process.env` in a Tauri webview) or an explicit argument.
 *
 * Uses Ollama's native /api/tags to discover installed models and /api/chat
 * (stream:false) for one-shot completions. `fetchImpl` is injectable so tests
 * never touch a real network or a real Ollama daemon. The host is allow-listed
 * in the Tauri CSP (connect-src http://localhost:11434); pointing OLLAMA_HOST
 * elsewhere is a documented limitation (CSP is static).
 */

type FetchLike = (url: string, init?: any) => Promise<any>;

export const DEFAULT_OLLAMA_HOST = "http://localhost:11434";

/** Read the build-time override without assuming a Node `process` exists. */
function envHost(): string | undefined {
  try {
    return (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_OLLAMA_HOST;
  } catch {
    return undefined;
  }
}

/** Resolve the Ollama base URL: explicit arg > VITE_OLLAMA_HOST > default. */
export function resolveOllamaHost(explicit?: string): string {
  const raw = explicit ?? envHost() ?? DEFAULT_OLLAMA_HOST;
  return raw.replace(/\/+$/, "");
}

export class OllamaUnreachableError extends Error {
  host: string;
  constructor(host: string) {
    super("Ollama not reachable — is it running?");
    this.name = "OllamaUnreachableError";
    this.host = host;
  }
}

async function doFetch(fetchImpl: FetchLike, host: string, path: string, init?: any): Promise<any> {
  try {
    return await fetchImpl(`${host}${path}`, init);
  } catch (error) {
    if (init?.signal?.aborted) throw error;
    // Network-level failure (connection refused, DNS, CSP) — Ollama isn't up.
    throw new OllamaUnreachableError(host);
  }
}

export interface OllamaModel {
  name: string;
  remote_host?: unknown;
  remote_model?: unknown;
}

/** GET /api/tags — installed local models. */
export async function listOllamaModels(host: string, o: { fetchImpl?: FetchLike; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<string[]> {
  const fetchImpl = o.fetchImpl ?? (globalThis.fetch as FetchLike);
  return withinRequestBudget(async signal => {
  const res = await doFetch(fetchImpl, host, "/api/tags", { signal, redirect: "error", credentials: "omit" });
  if (!res.ok) throw new OllamaUnreachableError(host);
  const body = await boundedJson(res, signal).catch(() => null);
  signal.throwIfAborted();
  if (!Array.isArray(body?.models) || body.error != null) throw new OllamaUnreachableError(host);
  const models: OllamaModel[] = body.models;
  return models.filter(m => !m?.remote_host && !m?.remote_model)
    .map(m => m?.name).filter(name => typeof name === "string" && name.trim() && !/(^|[-:_.])cloud($|[-:_.])/i.test(name.trim()));
  }, o);
}

export interface OllamaChatResult {
  content: string;
  model: string;
}

/** POST /api/chat with stream:false — one-shot, non-streamed completion. */
export async function ollamaChat(
  host: string,
  model: string,
  question: string,
  o: { fetchImpl?: FetchLike; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<OllamaChatResult> {
  const fetchImpl = o.fetchImpl ?? (globalThis.fetch as FetchLike);
  const sent = modelQuestion(question);
  return withinRequestBudget(async signal => {
  const res = await doFetch(fetchImpl, host, "/api/chat", {
    signal,
    redirect: "error", credentials: "omit",
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      stream: false,
      messages: sent.messages,
    }),
  });
  if (!res.ok) {
    const body = await boundedJson(res, signal).catch(() => null);
    signal.throwIfAborted();
    throw new Error(typeof body?.error === "string" && body.error.trim() ? body.error : makeT(getLocale())("chat.localRequestFailed", { status: String(res.status) }));
  }
  // A 2xx response can still be partial or invalid. Parsing errors may quote
  // private output, so only send a localized message to the UI and history.
  const body = await boundedJson(res, signal).catch(() => null);
  signal.throwIfAborted();
  const content = body?.message?.content;
  if (typeof content !== "string" || !content.trim() || body.error != null ||
      (body.message?.role !== undefined && body.message.role !== "assistant") ||
      (body.done !== undefined && body.done !== true)) {
    throw new Error(makeT(getLocale())("chat.empty"));
  }
  return { content: sent.restore(content), model: typeof body.model === "string" && body.model.trim() ? body.model : model };
  }, o);
}

/**
 * Pick a model: explicit choice wins; otherwise the first installed model.
 * Throws (does not silently fall back to a hardcoded name) when neither is
 * available — we never guess what's installed.
 */
export async function resolveOllamaModel(
  host: string,
  explicit: string | undefined,
  o: { fetchImpl?: FetchLike; signal?: AbortSignal; timeoutMs?: number; verifyInstalled?: boolean } = {},
): Promise<string> {
  if (explicit && !o.verifyInstalled) return explicit;
  const models = await listOllamaModels(host, o);
  if (explicit) {
    const match = models.find(name => name === explicit || (!explicit.includes(":") && name === explicit + ":latest"));
    if (!match) throw new Error(makeT(getLocale())("models.empty"));
    return match;
  }
  if (!models.length) {
    throw new Error(makeT(getLocale())("chat.localNoModels", { command: "ollama pull <model>" }));
  }
  return models[0];
}
