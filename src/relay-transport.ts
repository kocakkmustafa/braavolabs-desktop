/**
 * Desktop relay transport. JSON register/postEvent and fetch-streamed SSE use
 * the same API origin, redirect and refresh controls in client.ts.
 *
 * Stream establishment uses apiFetch's credential-host, redirect and single
 * 401-refresh controls too. The subscription belongs to its captured session;
 * logout/account replacement and unsubscribe suppress subsequent commands.
 * Dropped streams reconnect with bounded backoff and the server's lastEventId
 * resume query. The subscription retains its delivered sequence cursor and
 * ignores replayed commands. A server done marker ends it permanently. This
 * does not guarantee phone delivery beyond the server's bounded replay buffer.
 */
import { apiFetch, ApiError, SessionChangedError, AuthenticationPersistenceError, AuthenticationProtocolError, captureSession, isCurrentSession } from "./client";
import type { Config } from "./config";
import type { RelayTransport, SessionGone, SubscribeOptions } from "./relay-bridge";
import { isSealedPayload } from "./relay-sealed-core";
import { parseControlCommand, type SessionEventInput, type SessionRegistration } from "./relay-protocol";

type FetchLike = (url: string, init?: any) => Promise<any>;

// A plain relay request (register/postEvent) must not hang forever — a
// TCP-connected but unresponsive relay would otherwise leave the promise
// pending indefinitely. Mirrored events are best effort; bounding the request
// frees the caller even when the relay does not respond.
const RELAY_REQUEST_TIMEOUT_MS = 10_000;

// A single SSE frame is tiny (a bounded ControlCommand). A malicious/hung
// relay that streams bytes WITHOUT a "\n\n" terminator would otherwise grow
// the receive buffer to OOM. Past this bound we drop the oversized partial
// frame (fail-closed) rather than killing the stream.
const MAX_SSE_BUFFER = 256 * 1024;
const RECONNECT_INITIAL_MS = 500;
const RECONNECT_MAX_MS = 10_000;

/** Backoff must be cancellable so a stopped bridge leaves no retry timer. */
function waitForReconnect(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return; }
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

function retryable(error: unknown): boolean {
  if (error instanceof SessionChangedError || error instanceof AuthenticationPersistenceError || error instanceof AuthenticationProtocolError) return false;
  if (error instanceof ApiError) {
    return error.status === 408 || error.status === 429 || (error.status >= 500 && error.status < 600);
  }
  return true; // Network/stream failure; ownership is checked before retry.
}

/** The server emits id:seq plus a session-bound command envelope. */
function parseCommandFrame(block: string, sessionId: string, receipts: boolean, sealed: boolean) {
  const payload = parseSseEvent(block);
  if (!payload || typeof payload !== "object") return null;
  const envelope = payload as { sessionId?: unknown; seq?: unknown; ts?: unknown };
  if (envelope.sessionId !== sessionId || typeof envelope.seq !== "number"
      || !Number.isSafeInteger(envelope.seq) || envelope.seq <= 0 || typeof envelope.ts !== "string") return null;
  let id = "";
  for (const line of block.split("\n")) {
    if (line.startsWith("id:")) id = line.slice(3).trim();
  }
  if (!/^\d+$/.test(id) || Number(id) !== envelope.seq) return null;
  // Sealed frames go on as they are; the sealed layer checks and opens them (relay-sealed-desktop.ts).
  if (sealed && isSealedPayload(payload)) return { command: payload as unknown, seq: envelope.seq };
  const command = parseControlCommand(payload, receipts);
  return command ? { command: command as unknown, seq: envelope.seq } : null;
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`relay ${label} timed out after ${ms}ms`)), ms);
    p.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

export interface RelayTransportOptions {
  cfg: Config;
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: FetchLike;
  /** Persist cfg after a refresh; defaults to apiFetch's own default (see client.ts). */
  save?: (c: Config) => void | Promise<void>;
  /** MOB-07 relay v2 (VITE_BRAAVO_RELAY_RECEIPTS=1): keep `commandId` / `turnId` on inbound commands. Default off. */
  receipts?: boolean;
  /** ONY-15: also ask for sealed frames and hand them on unopened. Default off. */
  sealed?: boolean;
}

// ── pure SSE framing (unit-tested independent of any real network) ──────

/**
 * Split accumulated stream text into complete `"\n\n"`-terminated SSE event
 * blocks plus the leftover partial tail (kept for the next chunk). Pure —
 * no I/O — so it is exercised directly in tests without a real stream.
 */
export function splitSseEvents(buffer: string): { events: string[]; rest: string } {
  const parts = buffer.replace(/\r\n/g, "\n").split("\n\n");
  const rest = parts.pop() ?? "";
  return { events: parts, rest };
}

/**
 * Parse one SSE event block into its JSON-decoded `data:` payload. Returns
 * null for a keepalive/comment-only block (`: keepalive …`), a `event: done`
 * marker with no data line, or malformed JSON — all of which the caller
 * ignores rather than treating as a command.
 */
export function parseSseEvent(block: string): unknown | null {
  // SSE spec: an event may carry MULTIPLE `data:` lines that are joined with
  // "\n" to form the payload (a naive parser that keeps only the last line
  // mis-parses a multi-line data field to null). Strip exactly one leading
  // space per line (spec), join, then JSON-decode.
  const dataLines: string[] = [];
  for (const line of block.split("\n")) {
    if (line.startsWith("data:")) dataLines.push(line.slice("data:".length).replace(/^ /, ""));
    // "id:"/"event:" lines and ": comment" keepalives are not needed by the
    // command-dispatch path in this slice — ignored on purpose.
  }
  if (dataLines.length === 0) return null;
  const data = dataLines.join("\n").trim();
  if (!data) return null;
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
}

// ── the real transport ────────────────────────────────────────────────

export function createRelayTransport(opts: RelayTransportOptions): RelayTransport {
  const { cfg } = opts;
  // Late mirrors and recovery attempts belong to the original account, even
  // when the workspace reuses its mutable Config after a new login.
  const owner = captureSession(cfg);
  const assertOwner = () => {
    if (!isCurrentSession(cfg, owner)) throw new SessionChangedError();
  };

  return {
    async register(reg: SessionRegistration) {
      assertOwner();
      const res = await withTimeout(
        apiFetch("/relay/sessions", {
          method: "POST",
          body: reg,
          cfg,
          fetchImpl: opts.fetchImpl,
          save: opts.save,
        }),
        RELAY_REQUEST_TIMEOUT_MS,
        "register",
      );
      if (typeof res?.sessionId !== "string" || !res.sessionId.trim()) {
        throw new ApiError(502, "Invalid relay registration response");
      }
      return { sessionId: res.sessionId };
    },

    async postEvent(sessionId: string, ev: SessionEventInput) {
      assertOwner();
      await withTimeout(
        apiFetch(`/relay/sessions/${encodeURIComponent(sessionId)}/events`, {
          method: "POST",
          body: ev,
          cfg,
          fetchImpl: opts.fetchImpl,
          save: opts.save,
        }),
        RELAY_REQUEST_TIMEOUT_MS,
        "postEvent",
      );
    },

    subscribeCommands(sessionId: string, onCmd: (raw: unknown) => void, subscribeOptions: SubscribeOptions = {}) {
      const { onGone, onSeq } = subscribeOptions;
      const controller = new AbortController();
      let stopped = false;
      // Why the SERVER ended this stream for good (never set by the caller's own unsubscribe): a 404
      // (session unknown/expired) or the `done` marker, or a refusal that keeps the session.
      let gone: SessionGone | null = null;
      const active = () => !stopped && isCurrentSession(cfg, owner);

      void (async () => {
        let lastSeq = Number.isSafeInteger(subscribeOptions.afterSeq) && (subscribeOptions.afterSeq as number) > 0 ? (subscribeOptions.afterSeq as number) : 0;
        let retryDelay = RECONNECT_INITIAL_MS;
        while (active()) {
          const connection = new AbortController();
          const abortConnection = () => connection.abort();
          controller.signal.addEventListener("abort", abortConnection, { once: true });
          let reader: any;
          try {
            const query = [...(lastSeq > 0 ? [`lastEventId=${lastSeq}`] : []), ...(opts.sealed ? ["include=sealed"] : [])].join("&");
            const cursor = query && `?${query}`;
            const res = await apiFetch(`/relay/sessions/${encodeURIComponent(sessionId)}/commands${cursor}`, {
              cfg, fetchImpl: opts.fetchImpl, save: opts.save,
              stream: true, signal: connection.signal,
            });
            if (!active()) break;
            const body = res?.body;
            if (!body || typeof body.getReader !== "function") { stopped = true; gone = "transient"; break; }
            reader = body.getReader();
            const decoder = new TextDecoder();
            let buffer = "";
            while (active()) {
              const { done, value } = await reader.read();
              if (done || !active()) break;
              buffer += decoder.decode(value, { stream: true });
              const { events, rest } = splitSseEvents(buffer);
              buffer = rest.length > MAX_SSE_BUFFER ? "" : rest;
              for (const block of events) {
                if (!active()) break;
                if (block.length > MAX_SSE_BUFFER) continue;
                if (block.split("\n").some(line => line.startsWith("event:") && line.slice(6).trim() === "done")) {
                  stopped = true;
                  gone = "done";
                  break;
                }
                const frame = parseCommandFrame(block, sessionId, opts.receipts === true, opts.sealed === true);
                if (!frame || frame.seq <= lastSeq) continue;
                // Record delivery before the callback: it may throw after
                // taking effect, which must not cause that command to replay.
                lastSeq = frame.seq;
                try { onSeq?.(frame.seq); } catch { /* persistence must never break delivery */ }
                retryDelay = RECONNECT_INITIAL_MS;
                try { onCmd(frame.command); } catch { /* isolate local callbacks */ }
              }
            }
          } catch (error) {
            if (!retryable(error)) {
              stopped = true;
              // Tell the bridge WHY the server side ended for good, so a client never goes silently deaf:
              // 404 = session gone; auth problems and other refusals keep the session and re-subscribe later.
              // A changed local session (logout, account switch) stays a deliberate stop.
              if (error instanceof SessionChangedError) { /* deliberate stop */ }
              else if (error instanceof ApiError && error.status === 404) gone = "404";
              else if (error instanceof AuthenticationProtocolError || error instanceof AuthenticationPersistenceError
                || (error instanceof ApiError && (error.status === 401 || error.status === 403))) gone = "auth";
              else gone = "transient"; // 400/409/410… and anything else non-retryable
            }
          } finally {
            controller.signal.removeEventListener("abort", abortConnection);
            connection.abort();
            try { await reader?.cancel?.(); } catch { /* already aborted/closed */ }
            try { reader?.releaseLock?.(); } catch { /* already released */ }
          }
          if (!active()) break;
          try { subscribeOptions.onInterrupted?.(); } catch { /* feedback cannot prevent reconnection */ }
          await waitForReconnect(retryDelay, controller.signal);
          retryDelay = Math.min(RECONNECT_MAX_MS, retryDelay * 2);
        }
        if (gone && !controller.signal.aborted) {
          try { onGone?.(gone); } catch { /* a recovery hook must never break the transport */ }
        }
      })();

      return () => {
        stopped = true;
        controller.abort();
      };
    },
  };
}
