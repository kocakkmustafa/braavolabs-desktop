import type { DaemonStopOutcome } from "./daemon-client";

/** How long a phone audit line may take before the stop moves on (the relay can be down; Stop must not wait for it). */
export const PHONE_AUDIT_TIMEOUT_MS = 1_500;
/** How long Stop waits for the daemon's own answer. Once the host allows the route (BRA-260) a stop that has to abort live runs can take tens of seconds; Stop must not hang on it. */
export const DAEMON_STOP_TIMEOUT_MS = 8_000;
/** The limit of each of the other calls of "Stop everything" (authority invalidation, phone teardown, browser disconnect). */
export const STOP_STEP_TIMEOUT_MS = 4_000;

/** Wait for a promise at most `ms`: its value, a rejection, or a timeout — never a throw and never an unbounded wait. */
export async function settleWithin<T>(p: Promise<T>, ms: number): Promise<{ ok: true; value: T } | { ok: false; reason: "error" | "timeout" }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p.then((value): { ok: true; value: T } => ({ ok: true, value }), (): { ok: false; reason: "error" } => ({ ok: false, reason: "error" })),
      new Promise<{ ok: false; reason: "timeout" }>(resolve => { timer = setTimeout(() => resolve({ ok: false, reason: "timeout" }), ms); }),
    ]);
  } finally { if (timer) clearTimeout(timer); }
}

/** The one-line phone audit text for a daemon step result. Warnings start with "WARNING" so the phone can show them apart. */
export function daemonStopAudit(outcome: DaemonStopOutcome): string {
  switch (outcome.kind) {
    case "stopped": return `stop: daemon stopped ${outcome.runs} run(s) and ${outcome.approvals} approval(s)`;
    case "unsupported": return "stop: daemon stop not supported by this build — background work may continue";
    case "not-running": return "stop: daemon not running";
    case "not-blocking": return `WARNING stop: ${outcome.message.replace(/\s+/g, " ").slice(0, 300)}`;
    case "unreachable": return "WARNING stop: daemon could not be reached — background work may continue";
    case "no-answer": return "WARNING stop: no answer from the daemon — it may have stopped anyway; check, and run ‘braavo company resume’ when you want work to start again";
  }
}

/** The dialog line for a daemon step result: a mark, a locale key, optional numeric params. */
export function daemonStopLine(outcome: DaemonStopOutcome): { mark: string; key: string; params?: Record<string, number>; hintKey?: string } {
  switch (outcome.kind) {
    // The daemon's gate stays closed after a stop until someone reopens it, so the success line says how.
    case "stopped": return { mark: "✓", key: "kill.doneDaemon", params: { n: outcome.runs + outcome.approvals }, hintKey: "kill.daemonResumeHint" };
    case "unsupported": return { mark: "—", key: "kill.daemonUnsupported" };
    case "not-running": return { mark: "—", key: "kill.daemonNotRunning" };
    case "not-blocking": return { mark: "!", key: "kill.daemonNotBlocking" };
    case "unreachable": return { mark: "!", key: "kill.daemonFailed" };
    // It may have closed the gate before the answer was lost, so the hint on how to reopen it belongs here too, worded as a maybe.
    case "no-answer": return { mark: "!", key: "kill.daemonNoAnswer", hintKey: "kill.daemonResumeHintMaybe" };
  }
}

/**
 * The daemon part of "Stop everything" (BRA-231 PR-3). Order is deliberate:
 * the phone hears about the stop BEFORE the daemon step (so it knows even when that step hangs or fails),
 * and again with the result — both before the companion relay is torn down by the caller.
 * Never throws and never waits on the phone longer than PHONE_AUDIT_TIMEOUT_MS.
 */
export async function stopDaemonWork(o: {
  approvals: number;
  /** The daemon client's `stop()`; null where there is no daemon client (outside the desktop shell). */
  stop: (() => Promise<DaemonStopOutcome>) | null;
  /** Sends one audit line to the phone; null / absent when no companion is live. */
  audit: ((text: string) => Promise<void>) | null;
}): Promise<DaemonStopOutcome> {
  const tell = async (text: string) => {
    if (!o.audit) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        o.audit(text.slice(0, 4000)),
        new Promise<void>(resolve => { timer = setTimeout(resolve, PHONE_AUDIT_TIMEOUT_MS); }),
      ]);
    } catch { /* the phone line is best effort */ }
    finally { if (timer) clearTimeout(timer); }
  };
  await tell(`stop: pressed on this computer — ${o.approvals} approval(s) rejected here; stopping the background daemon`);
  let outcome: DaemonStopOutcome;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    outcome = o.stop
      ? await Promise.race([
          o.stop(),
          new Promise<DaemonStopOutcome>(resolve => { timer = setTimeout(() => resolve({ kind: "no-answer" }), DAEMON_STOP_TIMEOUT_MS); }),
        ])
      : { kind: "unsupported" };
  } catch (error) { outcome = { kind: "unreachable", message: (error instanceof Error ? error.message : String(error)).slice(0, 300) }; }
  finally { if (timer) clearTimeout(timer); }
  await tell(daemonStopAudit(outcome));
  return outcome;
}
