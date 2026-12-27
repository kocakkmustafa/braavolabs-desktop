// BIL-02 c, d: one signed platform dispatch, turned into the ticket and the exact effect of one
// supervised turn. OFF: the pane runs it only behind its flag, and native refuses while no dispatch
// key is pinned. Everything here is a shape check. The authority is native: Rust claims, reads and
// verifies the server's work (src-tauri/src/computer_executor.rs, computer_dispatch.rs), checks
// every request against its own copy, and signs the settlement from what it saw itself.
import type { ExternalSource } from "./computer-external";
import { z } from "zod";
import { CHANGED, COVERED, LAYOUT, LOCKED, MENU_OPEN, NO_PERMISSION, NOT_BEHIND, NOT_FRONT, isCovered } from "./computer";
import type { Supervisor, Target, Ticket } from "./computer-handoff";
import { PICTURE_EVENT, REVIEW_EVENT, stepReview, tauriListen, type Listen, type StepReview } from "./computer-step-review";
import { waitingSteps } from "./computer-steps";
import { createNativeSupervisor, type Invoke, type NativeEffect } from "./computer-native";

/** A picture is good for one minute; native measures it itself. */
const PICTURE_MS = 60_000;
/** Where an agent wants to click, in points of the window in the picture. */
export interface ClickPoint { app: string; x: number; y: number }
const pointSchema = z.object({ app: z.string().min(1), x: z.number().int().nonnegative(), y: z.number().int().nonnegative() });

const ms = z.number().int().positive();
const workSchema = z.object({
  status: z.literal("unknown"),
  effectId: z.string().min(1),
  effectHash: z.string().regex(/^[a-f0-9]{64}$/),
  grant: z.object({ approvalId: z.string().min(1) }),
  assignmentId: z.string().min(1),
  computerId: z.string().min(1),
  step: z.object({
    input: z.strictObject({
      kind: z.literal("computer.effect"),
      v: z.literal(2),
      // Of the click's own approval. The others are approved by the grant itself.
      approvalId: z.string().min(1).nullable(),
      actionHash: z.string().min(1).nullable(),
      app: z.string().min(1),
      op: z.enum(["click", "type", "key", "scroll"]),
      x: z.number().int().nullable(),
      y: z.number().int().nullable(),
      value: z.string().nullable(),
      // Native compares it with the picture of its own preview; here it is only a shape.
      pngSha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
    }),
  }),
  proof: z.object({ version: z.literal(2), expiresAtMs: ms }),
});

/** Work native claimed, read and verified for this computer. A copy to drive the turn with. */
export interface Released {
  computerId: string;
  connectionId: string;
  /** What is left of the phone's grant. Native measures and enforces it itself. */
  startWithinMs: number;
  work: unknown;
}

/** The run step the user started on this computer, as it was shown. Native refuses signed work that is another. */
export interface StepRef { runId: string; stepId: string; app: string; op: string; step: string;
  /** BIL-07: without bringing the app to the front. The phone is asked for exactly that. */
  background?: true;
  /** BIL-11: the outside program that named it. It approves nothing. */
  externalSource?: ExternalSource }

/** Why nothing was released, for the user to read. "unknown": an earlier attempt of this effect began
 * here. In all others nothing happened on this computer. */
export type Refusal = "unknown" | "phone" | "off" | "expired" | "stopped" | "gone" | "unreachable" | "busy" | "refused"
  | "noPicture" | "noWindow" | "noField" | "password" | "tooLong" | "unshown" | "moved" | "keyboard" | "inputMethod"
  | "phonePicture" | "notBehind" | "menuOpen" | "covered" | "changed" | "noPermission" | "locked" | "layout" | "notFront" | "tookFocus" | "noLine" | "code" | "needsYes" | "notTaken" | "slow";
// The texts of src-tauri/src/computer_executor.rs, computer_executor/key.rs, computer_dispatch.rs, computer_review.rs and computer_look/; a test keeps them equal.
export const REFUSALS: ReadonlyArray<readonly [string, Refusal]> = [
  ["no platform dispatch key is pinned in this build", "off"],
  ["computer execution is not available on this server", "off"],
  ["no phone is connected to approve the step", "phone"],
  ["this effect was already attempted", "unknown"],
  ["nothing was released in time", "expired"],
  ["the dispatch expired", "expired"],
  ["stopped", "stopped"],
  ["this step is not offered to a computer", "gone"],
  ["the server refused the claim", "gone"],
  ["the assignment was lost", "gone"],
  ["the server did not answer", "unreachable"],
  ["the claim was not answered", "unreachable"],
  ["the server did not confirm the assignment", "unreachable"],
  ["the enrollment result is unknown", "unreachable"],
  ["another step is in progress on this computer", "busy"],
  ["there is no fresh picture of the app", "noPicture"],
  ["no window of the app is open on this computer", "noWindow"],
  ["the app does not say which field has the focus", "noField"],
  ["a password field has the focus", "password"],
  ["the names of the window and the field are too long to show", "tooLong"],
  ["what would be done could not be shown on this computer", "unshown"],
  ["the window or the field changed since the approval", "moved"],
  ["this keyboard has no key for the approved combination", "keyboard"],
  ["an input method is active, or macOS does not name the keyboard", "inputMethod"],
  ["the phone did not have the picture of this window", "phonePicture"],
  [NOT_BEHIND, "notBehind"],
  [MENU_OPEN, "menuOpen"],
  [COVERED, "covered"],
  [CHANGED, "changed"],
  [NO_PERMISSION, "noPermission"],
  [LOCKED, "locked"],
  [LAYOUT, "layout"],
  [NOT_FRONT, "notFront"],
  ["the app came to the front by itself, so background control stopped for this session", "tookFocus"],
  ["the step could not be written to the audit log", "noLine"],
  ["the server asks for the code from the e-mail", "code"],
  ["looks are off in this build", "off"],
  ["this look needs a yes on this computer first", "needsYes"],
  ["the server refused the answer", "notTaken"],
  ["this computer did not answer in time", "slow"],
];
export const refusalOf = (error: unknown): Refusal => {
  const message = String(error instanceof Error ? error.message : error);
  if (isCovered(message)) return "covered";
  return REFUSALS.find(([native]) => native === message)?.[1] ?? "refused";
};

/** The desktop executor client. It settles by itself: nothing here reports an outcome. */
export interface DispatchPort {
  /** Claim the step and wait for its released work. Null = nothing was released. A text, keys and a
   * scroll need `show`: it draws what the phone was asked, and what it did not draw is not done. */
  next(controlId: string, step: StepRef, signal: AbortSignal, refused?: (why: Refusal) => void, show?: (review: StepReview) => void): Promise<Released | null>;
  /** A click an agent asked for: ask the phone about its point on the picture just taken here, and wait
   * for the click step that follows a yes. `seen`: the phone has that picture; before that it cannot say
   * yes. Null = there is none, and nothing was done. */
  look(controlId: string, step: StepRef, signal: AbortSignal, refused?: (why: Refusal) => void, point?: (at: ClickPoint) => void, seen?: () => void): Promise<StepRef | null>;
  /** The user's Stop: drop released work, and end a yes to an agent's looks. An attempt that has begun is
   * still reported. */
  stop(): void;
  /** Only drop released work nobody will use, because the step ended by itself. */
  drop(): void;
}

/** Reads one run of the signed-in user (GET /runs/:id). */
export type ReadRun = (runId: string, signal: AbortSignal) => Promise<unknown>;
const endedRun = z.object({ id: z.string(), status: z.enum(["COMPLETED", "FAILED", "CANCELLED"]) });

export function nativeDispatchPort(invoke: Invoke, listen: Listen = tauriListen, readRun?: ReadRun): DispatchPort {
  const stop = () => { void invoke("computer_executor_stop").catch(() => undefined); };
  const drop = () => { void invoke("computer_executor_stop", { onlyStep: true }).catch(() => undefined); };
  const named = (step: StepRef) => ({ runId: step.runId, stepId: step.stepId, app: step.app, op: step.op, step: step.step, ...(step.background ? { background: true } : {}) });
  // BIL-11: with the source, native refuses the step unless this Mac asked about it first. Without it,
  // native refuses only while a program asks for a step of that run.
  const from = (step: StepRef) => (step.externalSource ? { externalSource: step.externalSource } : {});
  return {
    stop, drop,
    async look(controlId, step, signal, refused, point, seen) {
      if (signal.aborted) return null;
      const until = Date.now() + PICTURE_MS;
      // Only for the text on this screen: native itself waits for the picture.
      const quiet = await listen(PICTURE_EVENT, () => seen?.()).catch(() => () => undefined);
      if (signal.aborted) { quiet(); return null; }
      signal.addEventListener("abort", stop, { once: true });
      // The server ends the run of the click when the phone says no. Asked beside the list, so that a
      // slow or missing answer holds nothing up: then the wait ends with the picture, as without it.
      const reading = new AbortController();
      let asked = false, over = false;
      const askRun = () => {
        if (!readRun || asked) return;
        asked = true;
        readRun(step.runId, reading.signal).then(run => { over ||= endedRun.safeParse(run).data?.id === step.runId; })
          .catch(() => undefined).finally(() => { asked = false; });
      };
      try {
        const at = pointSchema.parse(await invoke("computer_executor_look", { controlId, step: named(step), ...from(step) }));
        if (signal.aborted) return null;
        point?.(at);
        while (!over && Date.now() < until) {
          askRun();
          // A list that did not come is asked for again; only the click of this very run ends the wait.
          const list = await invoke("computer_executor_offers").then(waitingSteps).catch(() => []);
          if (signal.aborted) return null;
          const click = list.find(s => s.runId === step.runId && s.stepId !== step.stepId && s.op === "click" && s.app === step.app);
          if (click) return { runId: click.runId, stepId: click.stepId, app: step.app, op: "click", step: click.step, ...(step.background ? { background: true } : {}), ...from(step) };
          await new Promise<void>(done => {
            const end = () => { clearTimeout(timer); signal.removeEventListener("abort", end); done(); };
            const timer = setTimeout(end, 1_000);
            signal.addEventListener("abort", end, { once: true });
          });
          if (signal.aborted) return null;
        }
        drop();
        refused?.("expired");
        return null;
      } catch (e) {
        if (signal.aborted) return null; // stopped natively already; a later step may hold the place now
        drop();
        refused?.(refusalOf(e));
        return null;
      } finally {
        signal.removeEventListener("abort", stop);
        reading.abort();
        quiet();
      }
    },
    async next(controlId, step, signal, refused, show) {
      if (signal.aborted) return null;
      const read = step.op !== "click";
      let shown = false;
      let quiet: () => void = () => undefined;
      if (read) {
        try {
          if (!show) throw new Error("nowhere to show it");
          quiet = await listen(REVIEW_EVENT, ({ payload }) => {
            const review = stepReview(payload);
            // Only what belongs to this step, and only once: a second one would replace what was read.
            if (shown || !review || review.app !== step.app || review.op !== step.op) return;
            try { show(review); shown = true; } catch { /* not on the screen: the work is dropped below */ }
          });
        } catch {
          refused?.("unshown"); // nothing was claimed yet
          return null;
        }
        if (signal.aborted) { quiet(); return null; }
      }
      signal.addEventListener("abort", stop, { once: true });
      try {
        const released = (await invoke("computer_executor_next", { controlId, step: named(step), ...from(step) })) as Released;
        // The user stopped, and nobody waits here any more. Work that came all the same holds the one place.
        if (signal.aborted) { drop(); return null; }
        if (!read || shown) return released;
        drop();
        refused?.("unshown");
        return null;
      } catch (e) {
        refused?.(refusalOf(e));
        return null; // refused, stopped or not answered: native did nothing on this computer
      } finally {
        signal.removeEventListener("abort", stop);
        quiet();
      }
    },
  };
}

export interface DispatchTicket extends Ticket {
  effectId: string;
  effect: NativeEffect;
}

export interface DispatchContext {
  controlId: string;
  bundleId: string;
  now: number;
  /** When native handed the work over. The windows run from then. */
  received: number;
}

/** Null = not a released, signed effect for this computer and app: do nothing. */
export function ticketFor(released: Released, at: DispatchContext): DispatchTicket | null {
  const parsed = workSchema.safeParse(released.work);
  if (!parsed.success) return null;
  const { effectId, effectHash, grant, computerId, step: { input }, proof } = parsed.data;
  // The approval this effect hangs on: the click's own, else the grant that shows exactly this effect.
  const click = input.op === "click";
  if (click !== (input.approvalId !== null) || click !== (input.actionHash !== null)) return null;
  const [approvalId, actionHash] = [input.approvalId ?? grant.approvalId, input.actionHash ?? `v1:${effectHash}`];
  if (computerId !== released.computerId || input.app !== at.bundleId) return null;
  const expiresAtMs = Math.min(proof.expiresAtMs, at.received + 60_000, at.received + released.startWithinMs);
  if (!(expiresAtMs > at.now)) return null;
  return {
    approvalId,
    original: { actionHash },
    step: {
      computerSessionId: at.controlId, bundleId: at.bundleId, assignment: { connectionId: released.connectionId },
      // Inside the turn: the pane refuses a ticket older than its turn. The age of a click's picture is checked natively.
      capturedAtMs: at.now, expiresAtMs,
    },
    effectId,
    effect: { op: input.op, x: input.x ?? undefined, y: input.y ?? undefined, value: input.value ?? undefined },
  };
}

/** The whole turn: one native check and at most one attempt. */
export function createDispatchTurn(deps: {
  released: Released; invoke: Invoke; controlId: string; bundleId: string; signal: AbortSignal; now: () => number;
  /** Native settled the attempt as failed or too late: it sent no input. Only for the text the user reads. */
  nothingSent?: (why: Refusal) => void;
}): Supervisor<DispatchTicket, Target> {
  const { released, controlId, bundleId, now } = deps;
  const { connectionId } = released;
  const received = now();
  const native = createNativeSupervisor<DispatchTicket, Target>({
    invoke: async (cmd, args) => {
      const out = await deps.invoke(cmd, args) as { approvalId?: unknown; applied?: unknown; outcome?: unknown; why?: unknown } | undefined;
      const mine = (args?.input as { approvalId?: unknown } | undefined)?.approvalId;
      if (cmd === "computer_effect_apply" && out?.applied === false && out.approvalId === mine && (out.outcome === "failed" || out.outcome === "denied")) deps.nothingSent?.(refusalOf(out.why));
      return out;
    },
    now, controlId, signal: deps.signal,
    effectFor: (ticket) => ticket.effect,
    // No claim of ours: arming fails unless native accepts the signed dispatch it holds.
    verifySpend: async (ticket, target) => ({
      confirmed: true, approvalId: ticket.approvalId, actionHash: ticket.original.actionHash, connectionId: target.connectionId,
    }),
  });
  return {
    ...native,
    async run(turn) {
      const ticket = ticketFor(released, { controlId, bundleId, now: now(), received });
      if (!ticket) return { applied: 0 };
      const target = { computerSessionId: controlId, bundleId, connectionId };
      if (!await turn.verifyLocal(ticket, target, turn.signal)) return { applied: 0 };
      return { applied: Number((await turn.dispatch(ticket, turn.signal)).applied) };
    },
  };
}
