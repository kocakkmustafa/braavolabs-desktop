// BIL-02 c: one signed platform dispatch, turned into the ticket and the exact effect of one
// supervised turn. OFF: the pane runs it only behind its flag and an installed port, and neither
// exists in the app. Everything here is a shape check. The authority is native: Rust verifies the
// server's signature over the untouched work answer (src-tauri/src/computer_dispatch.rs) and
// refuses it when it is foreign, expired, replayed or names another effect.
import { z } from "zod";
import type { Supervisor, Target, Ticket } from "./computer-handoff";
import { createNativeSupervisor, type Invoke, type NativeEffect } from "./computer-native";

const ms = z.number().int().positive();
const workSchema = z.object({
  status: z.literal("unknown"),
  effectId: z.string().min(1),
  assignmentId: z.string().min(1),
  computerId: z.string().min(1),
  step: z.object({
    input: z.strictObject({
      kind: z.literal("computer.effect"),
      approvalId: z.string().min(1),
      actionHash: z.string().min(1),
      app: z.string().min(1),
      op: z.enum(["click", "type", "key", "scroll"]),
      x: z.number().int().nullable(),
      y: z.number().int().nullable(),
      value: z.string().nullable(),
    }),
  }),
  proof: z.object({ expiresAtMs: ms }),
  grant: z.object({ startWithinMs: z.number().positive() }).optional(),
});

/** The desktop executor client: claims, signed reads and signed settlements. Not built yet. */
export interface DispatchPort {
  computerId: string;
  connectionId: string;
  /** One read of the work of this computer's own assignment. Null = nothing was released. */
  next(signal: AbortSignal): Promise<unknown>;
  /** Signed, once-only. Never called when it is not known whether the input happened. The port
   * keeps the outcome until the server confirms it (resend or read back): the turn does not wait. */
  settle(effectId: string, outcome: "succeeded" | "failed"): Promise<void>;
}

export interface DispatchTicket extends Ticket {
  effectId: string;
  effect: NativeEffect;
  /** The server's answer exactly as received; native verifies this, not our reading of it. */
  work: unknown;
}

export interface DispatchContext {
  controlId: string;
  bundleId: string;
  computerId: string;
  connectionId: string;
  /** Wall clock now, and how long ago the read was sent on a monotonic clock. */
  now: number;
  elapsedMs: number;
}

/** Null = not a released, signed effect for this computer and app: do nothing. */
export function ticketFor(work: unknown, at: DispatchContext): DispatchTicket | null {
  const parsed = workSchema.safeParse(work);
  if (!parsed.success) return null;
  const { effectId, computerId, step: { input }, proof, grant } = parsed.data;
  if (computerId !== at.computerId || input.app !== at.bundleId) return null;
  const expiresAtMs = Math.min(proof.expiresAtMs, at.now + 60_000, at.now + (grant?.startWithinMs ?? Infinity) - at.elapsedMs);
  if (!(expiresAtMs > at.now)) return null;
  return {
    approvalId: input.approvalId,
    original: { actionHash: input.actionHash },
    step: {
      computerSessionId: at.controlId, bundleId: at.bundleId, assignment: { connectionId: at.connectionId },
      // When this turn received the work. The age of a click's picture is checked natively.
      capturedAtMs: at.now, expiresAtMs,
    },
    effectId,
    effect: { op: input.op, x: input.x ?? undefined, y: input.y ?? undefined, value: input.value ?? undefined },
    work,
  };
}

/** The whole turn: one read, one native check, at most one attempt, at most one settlement. */
export function createDispatchTurn(deps: {
  port: DispatchPort; invoke: Invoke; controlId: string; bundleId: string; signal: AbortSignal;
  now: () => number; clock?: () => number;
}): Supervisor<DispatchTicket, Target> {
  const { port, controlId, bundleId, now } = deps;
  const clock = deps.clock ?? (() => performance.now());
  let effectId = "";
  const native = createNativeSupervisor<DispatchTicket, Target>({
    invoke: deps.invoke, now, controlId, signal: deps.signal,
    effectFor: (ticket) => ticket.effect,
    dispatchFor: (ticket) => ticket.work,
    // No claim of ours: arming fails unless native accepts the signed dispatch.
    verifySpend: async (ticket, target) => ({
      confirmed: true, approvalId: ticket.approvalId, actionHash: ticket.original.actionHash, connectionId: target.connectionId,
    }),
    settled: (outcome) => {
      // Uncertain stays unknown on the server: the owner decides, nobody repeats it.
      if (outcome === "uncertain") return;
      void (async () => port.settle(effectId, outcome === "applied" ? "succeeded" : "failed"))().catch(() => undefined);
    },
  });
  return {
    ...native,
    async run(turn) {
      const asked = clock();
      const work = await port.next(turn.signal);
      const ticket = ticketFor(work, { controlId, bundleId, computerId: port.computerId, connectionId: port.connectionId, now: now(), elapsedMs: clock() - asked });
      if (!ticket) return { applied: 0 };
      effectId = ticket.effectId;
      const target = { computerSessionId: controlId, bundleId, connectionId: port.connectionId };
      if (!await turn.verifyLocal(ticket, target, turn.signal)) return { applied: 0 };
      return { applied: Number((await turn.dispatch(ticket, turn.signal)).applied) };
    },
  };
}
