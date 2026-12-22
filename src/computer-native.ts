// Native effect adapter for one platform #720 supervised turn (BIL-02). OFF: its one caller
// (computer-dispatch.ts) has no port in the app, and native refuses to arm while no platform
// dispatch key is pinned. Never expose to a model or to IPC. The renderer never decides an effect: it arms
// a one-use native permit after the signed spend verified, then asks native to apply it. Native
// repeats control, window, frame, focus and allow-list checks and returns the settlement that is
// matched against the phone approval.
import type { Proof, Receipt, Supervisor, Target, Ticket } from "./computer-handoff";

export type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

export interface NativeEffect {
  op: "click" | "type" | "key" | "scroll";
  x?: number;
  y?: number;
  /** Click: the preview revision. Type/key/scroll: the exact text, combo or dx,dy. */
  value?: string;
}

export interface NativeSupervisorDeps<T extends Ticket, C extends Target> {
  invoke: Invoke;
  now: () => number;
  /** Signed one-use spend and phone decision, verified by the trusted verifier. Null = refuse. */
  verifySpend(ticket: T, target: C, signal: AbortSignal): Promise<Proof | null>;
  /** The exact effect this ticket approved. Null = unsupported, refused. */
  effectFor(ticket: T): NativeEffect | null;
  /** The server's signed work answer for this ticket. Native verifies it before it arms. */
  dispatchFor?(ticket: T): unknown;
  /** What native says about the attempt, once. A lost or foreign answer is "uncertain". */
  settled?(outcome: "applied" | "failed" | "uncertain"): void;
  /** Native control id the pane holds for this turn. */
  controlId: string;
  signal: AbortSignal;
}

type Settlement = { approvalId?: unknown; actionHash?: unknown; applied?: unknown; outcome?: unknown };

export function createNativeSupervisor<T extends Ticket, C extends Target>(deps: NativeSupervisorDeps<T, C>): Omit<Supervisor<T, C>, "run"> {
  // The #720 caller supplies run(); this adapter owns only verification and the effect.
  const { invoke, now, controlId, signal } = deps;
  const request = (ticket: T, effect: NativeEffect, ttlMs?: number) => ({
    input: {
      approvalId: ticket.approvalId,
      actionHash: ticket.original.actionHash,
      controlId,
      app: ticket.step.bundleId,
      op: effect.op,
      x: effect.x,
      y: effect.y,
      value: effect.value,
      ...(ttlMs === undefined ? {} : { ttlMs, dispatch: deps.dispatchFor?.(ticket) }),
    },
  });
  let released = false;
  let armed: { approvalId: string; actionHash: string } | undefined;
  const disarm = () => {
    const id = armed;
    if (!id) return;
    armed = undefined;
    // Targeted: only this turn's permit, never one a later turn armed.
    void invoke("computer_effect_disarm", { approvalId: id.approvalId, actionHash: id.actionHash }).catch(() => undefined);
  };
  // Focus, Stop, expiry or handoff retire the turn: retire the native permit with it.
  signal.addEventListener("abort", disarm, { once: true });

  return {
    signal,
    async verifyLocal(ticket, target, active) {
      const effect = deps.effectFor(ticket);
      if (!effect || active.aborted || signal.aborted) return null;
      if ([effect.x, effect.y].some((n) => n !== undefined && !Number.isSafeInteger(n))) return null;
      const proof = await deps.verifySpend(ticket, target, active);
      if (
        proof?.confirmed !== true || active.aborted || signal.aborted ||
        proof.approvalId !== ticket.approvalId || proof.actionHash !== ticket.original.actionHash ||
        proof.connectionId !== ticket.step.assignment?.connectionId
      ) return null;
      const ttl = Math.floor(Math.min(60_000, ticket.step.expiresAtMs - now()));
      if (!(ttl >= 1)) return null;
      try {
        await invoke("computer_effect_arm", request(ticket, effect, ttl));
        armed = { approvalId: ticket.approvalId, actionHash: ticket.original.actionHash };
      } catch {
        return null;
      }
      if (released || active.aborted || signal.aborted) { disarm(); return null; }
      return proof;
    },
    release() { released = true; disarm(); },
    async apply(ticket, delivery): Promise<Receipt> {
      const effect = deps.effectFor(ticket);
      const none: Receipt = { applied: false, approvalId: ticket.approvalId, actionHash: ticket.original.actionHash };
      if (!effect || !armed || armed.approvalId !== ticket.approvalId || armed.actionHash !== ticket.original.actionHash || delivery.aborted || signal.aborted) return none;
      armed = undefined; // spent by this attempt, whatever happens
      let out: Settlement;
      try {
        out = (await invoke("computer_effect_apply", { ...request(ticket, effect), ts: now() })) as Settlement;
      } catch {
        // Native refuses before any input with a rejection; it can also be a lost reply.
        deps.settled?.("uncertain");
        return none;
      }
      // Settlement must name this exact approval and action; anything else is not a receipt.
      const matches = out?.approvalId === ticket.approvalId && out.actionHash === ticket.original.actionHash;
      deps.settled?.(matches && out.applied === true && out.outcome === "applied" ? "applied" : matches && out.applied === false && out.outcome === "failed" ? "failed" : "uncertain");
      return { ...none, applied: matches && out.applied === true && out.outcome === "applied" && !delivery.aborted };
    },
  };
}
