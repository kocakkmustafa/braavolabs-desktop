// BIL-11: the way from the native listener (src-tauri/src/computer_external.rs) to the intake and
// back. OFF: the computer pane makes one only behind its flag (no barrier: that is the native build switch), and it listens only while the user's
// own session is live. Native authenticates the program and names it; nothing here does.
import { z } from "zod";
import { CONTROL_STOPPED, createExternalComputerIntake, type ExternalDeps, type ExternalOutcome } from "./computer-external";
import { tauriListen, type Listen } from "./computer-step-review";

export const REQUEST_EVENT = "computer-external-request";
export const GONE_EVENT = "computer-external-gone";
const callId = z.string().regex(/^[a-f0-9]{32}$/);
const requestEvent = z.object({ callId, request: z.unknown() });
const sessionOnly = z.object({ action: z.object({ op: z.literal("session") }) });
const goneEvent = z.object({ callId });

export interface ExternalBridgeDeps {
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  listen?: Listen;
  intake: Omit<ExternalDeps, "enabled">;
  /** Read the host's state again. The focus that comes back from a native dialog retires the pane's copy. */
  fresh: () => Promise<unknown>;
  /** Programs can ask now, or not; `failed` when they should but this Mac cannot serve them. */
  state?: (now: "open" | "closed" | "failed") => void;
  /** A request ended: the session's own count of actions may have moved. */
  after?: () => void;
}

export function createExternalBridge(deps: ExternalBridgeDeps) {
  const handle = createExternalComputerIntake({ ...deps.intake, enabled: true });
  const open = new Map<string, AbortController>();
  let wanted = false;
  let disposed = false;
  let quiet: Array<() => void> = [];
  let turn: Promise<void> = Promise.resolve();
  let is: "open" | "closed" | "failed" = "closed";
  const tell = (now: typeof is) => { is = now; if (!disposed) deps.state?.(now); };
  const endAll = () => { for (const c of open.values()) c.abort(CONTROL_STOPPED); open.clear(); };

  async function answer(raw: unknown): Promise<void> {
    const event = requestEvent.safeParse(raw);
    if (!event.success || !wanted || open.has(event.data.callId)) return; // native tells the program itself
    const gone = new AbortController();
    open.set(event.data.callId, gone);
    let outcome: ExternalOutcome = { ok: false, requestId: null, code: "denied", reason: "the request could not be completed" };
    // Asking which session is live must not redraw the pane under the user's hand.
    const asks = !sessionOnly.safeParse(event.data.request).success;
    try {
      if (asks || !deps.intake.session()) await deps.fresh().catch(() => undefined);
      outcome = await handle(event.data.request, gone.signal);
    } catch { /* the refusal above */ }
    open.delete(event.data.callId);
    await deps.invoke("computer_external_reply", { callId: event.data.callId, outcome }).catch(() => undefined);
    if (!disposed && asks) deps.after?.();
  }

  async function settle(): Promise<void> {
    if (wanted === (is === "open")) { if (is === "failed") tell("closed"); return; }
    if (!wanted) {
      for (const stop of quiet.splice(0)) stop();
      await deps.invoke("computer_external_listen", { on: false }).catch(() => undefined);
      tell("closed");
      return;
    }
    try {
      const listen = deps.listen ?? tauriListen;
      quiet.push(await listen(REQUEST_EVENT, ({ payload }) => void answer(payload)));
      quiet.push(await listen(GONE_EVENT, ({ payload }) => {
        const event = goneEvent.safeParse(payload);
        if (event.success) open.get(event.data.callId)?.abort();
      }));
      await deps.invoke("computer_external_listen", { on: true });
      tell("open");
    } catch {
      for (const stop of quiet.splice(0)) stop();
      tell("failed");
    }
  }

  /** The user's session is live, or it is not. */
  function update(live: boolean): Promise<void> {
    const next = live && !disposed;
    if (!next) endAll();
    if (wanted === next) return turn;
    wanted = next;
    turn = turn.then(settle, settle);
    return turn;
  }
  return { update, dispose: () => { const last = update(false); disposed = true; return last; } };
}
