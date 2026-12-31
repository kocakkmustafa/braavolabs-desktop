// BRA-491 BIL-11. Intake for computer-control requests that come from OUTSIDE the
// Braavolabs pane (an SDK, relay or MCP client). An external request is only a
// proposal: it passes the SAME local rules as a click the user makes in the pane
// (governedComputer: blocked apps, launcher keys, per-action approval token) and
// is never trusted more. OFF: the caller must pass `enabled` (src/computer-external-bridge.ts).
//
// What this adds on top of governedComputer:
//   - strict shape check, bounded sizes, no unknown fields;
//   - fresh (60 s) and one-shot request ids, so a captured request cannot be replayed;
//   - only the user's own live supervised session, only apps the user allowed;
//   - the screen-read grant of the local session is never spent on an external
//     request (each external screenshot asks), and an external request never
//     widens the local grant;
//   - every input names the program's own latest picture (`revision`); the host checks that the
//     screen still shows it right before the input;
//   - one external request in flight at a time, and it is over when the program hangs up;
//   - the source goes to the host in the gate detail and in the dispatch, so the native dialog can name it and an
//     external screenshot does not open the host's read grant. A host that does not say it does both is refused;
//   - the in-app approval summary and the audit line name the external source;
//   - the caller gets pixels only for a screenshot it asked for, nothing else;
//   - `step` starts a step the server offers this computer: the approval is then the signature of
//     the user's phone over exactly that step (docs/supervised-effects.md), never this request.
import { z } from "zod";
import type { GateFn } from "./browser";
import {
  blockedReason, computerActionToGate, governedComputer, type ComputerAction, type ComputerResult, type TargetApp,
} from "./computer";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const point = z.number().int().min(-100_000).max(100_000);
const REQUEST_TTL_MS = 60_000;
const SEEN_LIMIT = 512;
const FUTURE_SKEW_MS = 5_000;
const DECISION_TIMEOUT_MS = 120_000;
const COOLDOWN_MS = 10_000;

/** Why the caller's signal ended when it was this Mac and not the program. Any other end is a closed connection. */
export const CONTROL_STOPPED = "computer control stopped";
/** What a program reads while it has to wait: how its last request ended, in words that are true for every way there.
 * Not who decided it, nor whether the session was stopped, ran out, was taken over or could not be read. */
const WAIT = {
  no: "the last request was not allowed; wait",
  never: "the last request asked for something that is never allowed; wait",
  late: "the last request was not answered in time; wait",
  left: "the connection of the last request was closed; wait",
  stopped: "computer control just stopped; wait",
  notDone: "the last step was not done; wait",
  unknown: "it is not known whether the last step ran; wait",
} as const;

// The number of the program's own latest screenshot. The host refuses an input without it.
const revision = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const by = z.number().int().min(-5_000).max(5_000);
const pointer = <const T extends string>(op: T) => z.strictObject({ op: z.literal(op), x: point, y: point, revision });
const action = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("screenshot") }),
  pointer("click"),
  pointer("double_click"),
  pointer("right_click"),
  // The native dialog must show exactly what is typed: whole, on one line, nothing invisible. The host
  // refuses anything else too. A line end is a key of its own.
  z.strictObject({ op: z.literal("type"), text: z.string().min(1).max(3_000).regex(/^[^\p{C}\p{Z}\p{DI}\u2800]+(?: [^\p{C}\p{Z}\p{DI}\u2800]+)*$/u), revision }),
  z.strictObject({ op: z.literal("key"), keys: z.string().min(1).max(40).regex(/^[\x21-\x7e]+$/), revision }),
  z.strictObject({ op: z.literal("scroll"), x: point, y: point, dx: by, dy: by, revision }),
  z.strictObject({ op: z.literal("step"), runId: id, stepId: id }),
]);

// A label is shown to the user in the approval dialog: printable, short, no bidi or control characters.
// Nothing the audit log would redact as a key (a run of 32 or more, or `sk-`), so the log always names the source.
const label = z.string().min(1).max(48).regex(/^[A-Za-z0-9._:@/-]+(?: [A-Za-z0-9._:@/-]+)*$/)
  .refine(s => s.split(/[^A-Za-z0-9_-]+/).every(run => run.length < 32 && !run.startsWith("sk-")));

const envelope = {
  version: z.literal("external-computer.v1"),
  requestId: id,
  issuedAtMs: z.number().int().positive(),
  source: z.strictObject({ kind: z.enum(["sdk", "relay", "mcp"]), label }),
};
/** Which session is live and which apps it allows. Asks nobody and does nothing. */
const sessionRequest = z.strictObject({ ...envelope, action: z.strictObject({ op: z.literal("session") }) });
export const externalComputerRequest = z.strictObject({
  ...envelope,
  sessionId: id,
  app: z.strictObject({ bundleId: z.string().min(1).max(200).regex(/^[A-Za-z0-9._-]+$/) }),
  action,
});
export type ExternalComputerRequest = z.infer<typeof externalComputerRequest>;

export type ExternalSource = ExternalComputerRequest["source"];

export type ExternalRefusal =
  | "off" | "host-unready" | "malformed" | "stale" | "replayed" | "busy" | "no-session" | "wrong-session"
  | "app-not-allowed" | "blocked" | "denied"
  /** Something may have been sent. Look at the screen; never simply ask again. */
  | "unconfirmed";

export type ExternalOutcome =
  | { ok: true; requestId: string; result: ComputerResult }
  | { ok: true; requestId: string; session: { id: string; apps: string[] } }
  | { ok: false; requestId: string | null; code: ExternalRefusal; reason: string };

/** Like ComputerDriver, but never without a token and always with the source. */
export interface ExternalComputerDriver {
  dispatch(action: ComputerAction, app: TargetApp, sessionId: string, token: string, source: ExternalSource, revision?: string): Promise<ComputerResult>;
}

/** The host command for an already-gated external action: the same fields the gate bound, plus the source. */
export function externalComputerDriver(invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>): ExternalComputerDriver {
  return {
    async dispatch(action, app, sessionId, token, source, revision) {
      const { detail } = computerActionToGate(action, app, sessionId);
      // `supervised` makes the host keep the capture, so a later click can be checked against it.
      const input = { ...(action.op === "screenshot" ? { supervised: true } : {}), op: action.op, app: app.bundleId, sessionId, x: detail.x, y: detail.y, value: detail.value, externalSource: source, ...(revision ? { revision } : {}) };
      return (await invoke("computer_dispatch", { token, input, ts: Date.now() })) as ComputerResult;
    },
  };
}

export interface ExternalDeps {
  /** Feature flag. Default OFF at every call site until a later item wires it. */
  enabled: boolean;
  now: () => number;
  /** The user's live supervised session, or null. Never created by an external request. */
  session: () => { id: string; active: boolean; allowApps: readonly string[] } | null;
  /** The same gate the pane uses: classify, ask the user, hand back an unconsumed one-time token. */
  gate: (...args: [...Parameters<GateFn>, AbortSignal?]) => ReturnType<GateFn>;
  driver: ExternalComputerDriver;
  /** `externalSource` of the host's computer_status: true only when this host names the source in the native dialog,
   * binds it into the token and keeps external reads out of its read grant. Older hosts drop the field silently. */
  hostNamesSource: () => boolean;
  /** Audit line: the source and the reason or action type, never typed text or key values. */
  audit: (line: string) => void;
  /** Run one step the server offers this computer, approved by the phone's signature. Absent: not
   * switched on. `sent` says whether an input may have happened. */
  signedStep?: (step: ExternalStep, source: ExternalSource, signal: AbortSignal) => Promise<StepOutcome>;
}
export interface ExternalStep { runId: string; stepId: string; app: string }
export type StepOutcome = { ok: true } | { ok: false; sent: boolean; reason: string };

/** The host puts this before its reason when it is certain that no input began. */
export const NOTHING_SENT = "nothing was sent: ";

/** Every input from outside is done in front, where nothing reads back what the app made of it. The program is told
 * so, or it would take "ok" for "it worked". */
const SENT: ComputerResult = { ok: true, reaction: "not-checked" };

/** The picture an input was chosen on. A plain click carries it in its value, as in the pane. */
const pictureOf = (a: ExternalComputerRequest["action"]): string | undefined =>
  "revision" in a && a.op !== "click" ? String(a.revision) : undefined;

export function createExternalComputerIntake(deps: ExternalDeps) {
  // id -> expiry. Kept until the request could no longer be fresh; a full set refuses, never evicts.
  const seen = new Map<string, number>();
  let busy = false;
  const pauses = new Map<string, { until: number; why: string }>(); // by program: one that is refused does not hold up the others
  /** An end of the session or of the connection is the reason when there was one: a no or "not done" only followed from
   * it. That a step may have run is said in any case, because the program may not have got that answer. */
  const pause = (who: string, why: keyof typeof WAIT, gone: AbortSignal) => {
    const ended = !gone.aborted || why === "unknown" ? why : gone.reason === CONTROL_STOPPED ? "stopped" : "left";
    pauses.set(who, { until: deps.now() + COOLDOWN_MS, why: WAIT[ended] });
  };
  const goneBecause = (gone: AbortSignal) => gone.reason === CONTROL_STOPPED ? CONTROL_STOPPED : "the program is gone";

  const refuse = (requestId: string | null, code: ExternalRefusal, reason: string, source?: string): ExternalOutcome => {
    deps.audit(`external computer request refused: ${code}${source ? ` (${source})` : ""}`);
    return { ok: false, requestId, code, reason };
  };

  /** `gone` aborts when the program hung up or, with CONTROL_STOPPED, when the session ended: an approval that comes later does nothing. */
  return async function handle(raw: unknown, gone: AbortSignal = new AbortController().signal): Promise<ExternalOutcome> {
    if (!deps.enabled) return refuse(null, "off", "external computer control is off");
    const asked = sessionRequest.safeParse(raw);
    const parsed = asked.success ? asked : externalComputerRequest.safeParse(raw);
    if (!parsed.success) return refuse(null, "malformed", "request is not a valid external computer request");
    const req = parsed.data;
    const who = `${req.source.kind}:${req.source.label}`;
    const t = deps.now();
    if (!Number.isFinite(t) || req.issuedAtMs - t > FUTURE_SKEW_MS || t - req.issuedAtMs > REQUEST_TTL_MS) return refuse(req.requestId, "stale", "request is not fresh", who);
    for (const [k, exp] of seen) if (exp <= t) seen.delete(k);
    if (seen.has(req.requestId)) return refuse(req.requestId, "replayed", "request id was already used", who);
    // Consume the id before any await: a refusal below still burns it.
    if (seen.size >= SEEN_LIMIT) return refuse(req.requestId, "busy", "too many recent external requests", who);
    seen.set(req.requestId, req.issuedAtMs + REQUEST_TTL_MS + FUTURE_SKEW_MS);
    const local = deps.session();
    if (!("sessionId" in req)) {
      if (!local?.active) return refuse(req.requestId, "no-session", "the user has no live computer session", who);
      return { ok: true, requestId: req.requestId, session: { id: local.id, apps: [...local.allowApps] } };
    }
    const paused = pauses.get(who);
    if (paused && t < paused.until) return refuse(req.requestId, "busy", paused.why, who);
    if (busy) return refuse(req.requestId, "busy", "another external request is waiting for the user", who);

    if (!local?.active) return refuse(req.requestId, "no-session", "the user has no live computer session", who);
    if (local.id !== req.sessionId) return refuse(req.requestId, "wrong-session", "request is for another session", who);
    if (!local.allowApps.includes(req.app.bundleId)) return refuse(req.requestId, "app-not-allowed", "the user has not allowed this app", who);

    if (deps.hostNamesSource() !== true) return refuse(req.requestId, "host-unready", "this app version cannot show where the request comes from", who);

    if (gone.aborted) return refuse(req.requestId, "denied", goneBecause(gone), who);

    const app: TargetApp = { bundleId: req.app.bundleId };
    if (req.action.op === "step") {
      const blocked = blockedReason(app);
      if (blocked) pause(who, "never", gone);
      if (blocked) return refuse(req.requestId, "blocked", blocked, who);
      if (!deps.signedStep) return refuse(req.requestId, "off", "steps approved on the phone are off", who);
      busy = true;
      try {
        const out = await deps.signedStep({ runId: req.action.runId, stepId: req.action.stepId, app: app.bundleId }, { ...req.source }, gone);
        if (!out.ok) {
          pause(who, out.sent ? "unknown" : "notDone", gone); // the phone too is not asked again and again
          return refuse(req.requestId, out.sent ? "unconfirmed" : "denied", out.reason, who);
        }
        deps.audit(`external computer request sent: signed step in ${app.bundleId} (${who})`);
        return { ok: true, requestId: req.requestId, result: SENT };
      } catch {
        pause(who, "unknown", gone);
        return refuse(req.requestId, "unconfirmed", "it is not known whether the step ran", who);
      } finally {
        busy = false;
      }
    }

    const act = req.action as ComputerAction;
    const picture = pictureOf(req.action);
    // Never the local grant: an external screenshot always asks, and its approval is not kept.
    const session = { id: local.id, readGranted: false };
    const asking = new AbortController(); // takes the question off the screen when nobody waits for it any more
    const gate: GateFn = (kind, detail) => deps.gate(kind, { ...detail, externalSource: { ...req.source }, ...(picture ? { revision: picture } : {}), summary: `[external ${who}] ${detail.summary ?? kind}` }, asking.signal);

    // The timeout is for the user's answer only. A later answer was already reported as refused, so it must not act;
    // once the action started, its own result is reported, never "timed out".
    let waiting = true;
    let sent = false;
    let late = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const driver = {
      dispatch: async (a: ComputerAction, target: TargetApp, sessionId: string, token: string | null): Promise<ComputerResult> => {
        if (!token || !waiting) return { ok: false };
        waiting = false;
        clearTimeout(timer);
        sent = a.op !== "screenshot";
        return deps.driver.dispatch(a, target, sessionId, token, { ...req.source }, picture);
      },
    };

    busy = true;
    try {
      const over = new Promise<{ ok: false; reason: string }>(r => {
        const end = (reason: string) => { if (waiting) { waiting = false; asking.abort(); r({ ok: false, reason }); } };
        timer = setTimeout(() => { late = true; end("timed out waiting for the user"); }, DECISION_TIMEOUT_MS);
        gone.addEventListener("abort", () => end(goneBecause(gone)), { once: true });
      });
      const out = await Promise.race([governedComputer(act, app, session, gate, driver), over]).finally(() => clearTimeout(timer));
      if (!out.ok) {
        const blocked = /cannot be controlled|Braavo browser|finance or identity|never sent|needs the target app/.test(out.reason);
        pause(who, blocked ? "never" : late ? "late" : "no", gone);
        return refuse(req.requestId, blocked ? "blocked" : "denied", out.reason, who);
      }
      if (!out.result.ok) return refuse(req.requestId, "denied", "the action did not complete", who);
      deps.audit(`external computer request ${act.op === "screenshot" ? "ran" : "sent"}: ${act.op} in ${app.bundleId} (${who})`);
      const r = out.result;
      const result: ComputerResult = act.op === "screenshot"
        ? { ok: true, png: r.png, width: r.width, height: r.height, pointsWidth: r.pointsWidth, pointsHeight: r.pointsHeight, revision: r.revision }
        : SENT;
      return { ok: true, requestId: req.requestId, result };
    } catch (e) {
      // The host's own sentence tells the program what to do next, mostly to take a new screenshot.
      const why = String(e instanceof Error ? e.message : e);
      const nothing = !sent || why.startsWith(NOTHING_SENT);
      return refuse(req.requestId, nothing ? "denied" : "unconfirmed", why.replace(NOTHING_SENT, "").slice(0, 200) || "the request could not be completed", who);
    } finally {
      busy = false;
    }
  };
}
