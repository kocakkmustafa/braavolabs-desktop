/**
 * Host-side API transport (YENI-17). Under Tauri the identity token lives only
 * in Rust: every API call goes through `api_request` / `api_stream`, the host
 * attaches the bearer, refreshes on 401 and persists the rotated pair. This
 * module only builds a fetch-like adapter; it never sees a credential.
 *
 * Absolute URLs are turned back into base-relative paths here, and the host
 * re-validates them (relative-only, same API base, base locked while signed in).
 */
type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<any>;
type ChannelCtor = new <T>() => { onmessage: (m: T) => void };

/** The host renewed the sign-in and did not replay the request (`holdReplay`). No server can set it. */
export const SEND_AGAIN = "x-braavo-send-again";

interface Head { status: number; statusText: string; headers: Record<string, string> }
interface Full extends Head { body: string }

function tauriCore(): { invoke?: Invoke; Channel?: ChannelCtor } | null {
  const core = (globalThis as any)?.__TAURI__?.core;
  return core && typeof core.invoke === "function" ? core : null;
}

/** True when running inside the Tauri webview (credentials are host-held). */
export function hostHoldsCredentials(): boolean {
  return tauriCore() !== null;
}

/** The host says that no session is stored any more. An unreadable store or no host is not a "yes". */
export async function hostSignedOut(): Promise<boolean> {
  const invoke = tauriCore()?.invoke;
  if (!invoke) return false;
  try { return (await invoke("auth_session"))?.signedIn === false; } catch { return false; }
}

/** The person left the code question at sign-in: the host forgets what it held for it. */
export async function dropSecondStep(): Promise<void> {
  try { await tauriCore()?.invoke?.("second_step_drop"); } catch { /* it runs out by itself */ }
}

let counter = 0;
const newId = () => `r${Date.now().toString(36)}${(counter++).toString(36)}${Math.random().toString(36).slice(2, 8)}`;

function headerBag(h: Record<string, string>) {
  const lower = new Map(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));
  return { get: (name: string): string | null => lower.get(name.toLowerCase()) ?? null };
}

/** Base-relative path (+query) for an absolute URL inside `apiUrl`. */
export function relativeTo(apiUrl: string, url: string): string {
  const base = new URL(apiUrl);
  const u = new URL(url);
  const prefix = base.pathname.replace(/\/$/, "");
  if (u.origin !== base.origin || !u.pathname.startsWith(`${prefix}/`)) throw new Error("Request must remain inside the selected API");
  return `${u.pathname.slice(prefix.length)}${u.search}`;
}

export async function createLibraryFetch(apiUrl: string, core = tauriCore()) {
  if (!core?.invoke) return null;
  const epoch: unknown = await core.invoke("library_epoch");
  if (typeof epoch !== "string" || !/^\d{1,20}$/.test(epoch)) return null;
  return createHostFetch(apiUrl, { invoke: core.invoke }, epoch);
}

export function createHostFetch(apiUrl: string, core: { invoke: Invoke; Channel?: ChannelCtor } | null = tauriCore() as any, libraryEpoch?: string) {
  if (!core) return null;
  const { invoke, Channel } = core;
  return async (url: string, init: any = {}): Promise<any> => {
    const id = newId();
    const signal: AbortSignal | undefined = init.signal;
    if (signal?.aborted) throw signal.reason ?? new Error("Request aborted");
    const onAbort = () => { void invoke("api_cancel", { id }).catch(() => {}); };
    signal?.addEventListener("abort", onAbort, { once: true });
    const sse = init.headers?.Accept === "text/event-stream";
    const req = {
      ...(libraryEpoch === undefined ? {} : { libraryEpoch }),
      id, apiUrl, method: init.method ?? "GET", path: relativeTo(apiUrl, url),
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      auth: Boolean(init.headers?.Authorization),
      sse,
      ...(init.holdReplay ? { holdReplay: true } : {}),
    };
    const response = (head: Head, textBody: () => Promise<string>, stream?: ReadableStream<Uint8Array>) => ({
      ok: head.status >= 200 && head.status < 300,
      status: head.status,
      statusText: head.statusText,
      headers: headerBag(head.headers),
      ...(stream ? { body: stream } : {}),
      async text() { return textBody(); },
      async json() { return JSON.parse(await textBody()); },
    });
    try {
      if (sse && Channel) {
        const channel = new Channel<{ kind: "chunk" | "end" | "error"; text?: string; message?: string }>();
        const enc = new TextEncoder();
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        const stream = new ReadableStream<Uint8Array>({
          start(c) { controller = c; },
          cancel() { onAbort(); },
        });
        let done = false;
        channel.onmessage = (m) => {
          if (done) return;
          if (m.kind === "chunk") controller.enqueue(enc.encode(m.text ?? ""));
          else { done = true; signal?.removeEventListener("abort", onAbort); if (m.kind === "end") controller.close(); else controller.error(new Error(m.message ?? "stream failed")); }
        };
        const head: Head = await invoke("api_stream", { req, onEvent: channel });
        if (head.status < 200 || head.status >= 300) {
          // Error replies are small; surface them like a normal failed response.
          let text = ""; const dec = new TextDecoder();
          const r = stream.getReader();
          for (;;) { const { done: d, value } = await r.read().catch(() => ({ done: true, value: undefined })); if (d) break; text += dec.decode(value, { stream: true }); }
          return response(head, async () => text);
        }
        return response(head, async () => { const r = stream.getReader(); let t = ""; const dec = new TextDecoder(); for (;;) { const { done: d, value } = await r.read(); if (d) break; t += dec.decode(value, { stream: true }); } return t; }, stream);
      }
      const full: Full = await invoke("api_request", { req });
      signal?.removeEventListener("abort", onAbort);
      return response(full, async () => full.body);
    } catch (e) {
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) throw signal.reason ?? new Error("Request aborted");
      throw e instanceof Error ? e : new Error(String(e));
    }
  };
}
