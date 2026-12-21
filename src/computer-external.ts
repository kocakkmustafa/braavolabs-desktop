// BRA-491 BIL-11. Intake for computer-control requests that come from OUTSIDE the
// Braavolabs pane (an SDK, relay or MCP client). An external request is only a
// proposal: it passes the SAME local rules as a click the user makes in the pane
// (governedComputer: blocked apps, launcher keys, per-action approval token) and
// is never trusted more. OFF: nothing in the renderer calls this yet, and the
// caller must pass `enabled`.
//
// What this adds on top of governedComputer:
//   - strict shape check, bounded sizes, no unknown fields;
//   - fresh (60 s) and one-shot request ids, so a captured request cannot be replayed;
//   - only the user's own live supervised session, only apps the user allowed;
//   - the screen-read grant of the local session is never spent on an external
//     request (each external screenshot asks), and an external request never
//     widens the local grant;
//   - one external request in flight at a time;
//   - the in-app approval summary and the audit line name the external source (the native dialog does not, see docs);
//   - the caller gets pixels only for a screenshot it asked for, nothing else.
import { z } from "zod";
import type { GateFn } from "./browser";
import {
  governedComputer, type ComputerAction, type ComputerDriver, type ComputerResult, type TargetApp,
} from "./computer";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const point = z.number().int().min(-100_000).max(100_000);
const REQUEST_TTL_MS = 60_000;
const SEEN_LIMIT = 512;
const FUTURE_SKEW_MS = 5_000;
const DECISION_TIMEOUT_MS = 120_000;
const COOLDOWN_MS = 10_000;

// Only what the pane itself offers: a screenshot, and a click on a numbered preview. type, key, scroll,
// double and right click have no host-side proof of a fresh preview yet, so they are not accepted.
const action = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("screenshot") }),
  z.strictObject({ op: z.literal("click"), x: point, y: point, revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER) }),
]);

// A label is shown to the user in the approval dialog: printable, short, no bidi or control characters.
const label = z.string().min(1).max(48).regex(/^[A-Za-z0-9._:@/-]+(?: [A-Za-z0-9._:@/-]+)*$/);

export const externalComputerRequest = z.strictObject({
  version: z.literal("external-computer.v1"),
  requestId: id,
  issuedAtMs: z.number().int().positive(),
  source: z.strictObject({ kind: z.enum(["sdk", "relay", "mcp"]), label }),
  sessionId: id,
  app: z.strictObject({ bundleId: z.string().min(1).max(200).regex(/^[A-Za-z0-9._-]+$/) }),
  action,
});
export type ExternalComputerRequest = z.infer<typeof externalComputerRequest>;

export type ExternalRefusal =
  | "off" | "malformed" | "stale" | "replayed" | "busy" | "no-session" | "wrong-session"
  | "app-not-allowed" | "blocked" | "denied";

export type ExternalOutcome =
  | { ok: true; requestId: string; result: ComputerResult }
  | { ok: false; requestId: string | null; code: ExternalRefusal; reason: string };

export interface ExternalDeps {
  /** Feature flag. Default OFF at every call site until a later item wires it. */
  enabled: boolean;
  now: () => number;
  /** The user's live supervised session, or null. Never created by an external request. */
  session: () => { id: string; active: boolean; allowApps: readonly string[] } | null;
  /** The same gate the pane uses: classify, ask the user, hand back an unconsumed one-time token. */
  gate: GateFn;
  driver: ComputerDriver;
  /** Audit line: the source and the reason or action type, never typed text or key values. */
  audit: (line: string) => void;
}

export function createExternalComputerIntake(deps: ExternalDeps) {
  // id -> expiry. Kept until the request could no longer be fresh; a full set refuses, never evicts.
  const seen = new Map<string, number>();
  let busy = false;
  let cooldownUntil = 0;

  const refuse = (requestId: string | null, code: ExternalRefusal, reason: string, source?: string): ExternalOutcome => {
    deps.audit(`external computer request refused: ${code}${source ? ` (${source})` : ""}`);
    return { ok: false, requestId, code, reason };
  };

  return async function handle(raw: unknown): Promise<ExternalOutcome> {
    if (!deps.enabled) return refuse(null, "off", "external computer control is off");
    const parsed = externalComputerRequest.safeParse(raw);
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
    if (t < cooldownUntil) return refuse(req.requestId, "busy", "the user just refused a request; wait", who);
    if (busy) return refuse(req.requestId, "busy", "another external request is waiting for the user", who);

    const local = deps.session();
    if (!local?.active) return refuse(req.requestId, "no-session", "the user has no live computer session", who);
    if (local.id !== req.sessionId) return refuse(req.requestId, "wrong-session", "request is for another session", who);
    if (!local.allowApps.includes(req.app.bundleId)) return refuse(req.requestId, "app-not-allowed", "the user has not allowed this app", who);

    const app: TargetApp = { bundleId: req.app.bundleId };
    const act = req.action as ComputerAction;
    // Never the local grant: an external screenshot always asks, and its approval is not kept.
    const session = { id: local.id, readGranted: false };
    const gate: GateFn = (kind, detail) => deps.gate(kind, { ...detail, summary: `[external ${who}] ${detail.summary ?? kind}` });

    busy = true;
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<{ ok: false; reason: string }>(r => { timer = setTimeout(() => r({ ok: false, reason: "timed out waiting for the user" }), DECISION_TIMEOUT_MS); });
      const out = await Promise.race([governedComputer(act, app, session, gate, deps.driver), timeout]).finally(() => clearTimeout(timer));
      if (!out.ok) {
        cooldownUntil = deps.now() + COOLDOWN_MS;
        const blocked = /cannot be controlled|Braavo browser|finance or identity|never sent|needs the target app/.test(out.reason);
        return refuse(req.requestId, blocked ? "blocked" : "denied", out.reason, who);
      }
      if (!out.result.ok) return refuse(req.requestId, "denied", "the action did not complete", who);
      deps.audit(`external computer request ran: ${act.op} in ${app.bundleId} (${who})`);
      const r = out.result;
      const result: ComputerResult = act.op === "screenshot"
        ? { ok: true, png: r.png, width: r.width, height: r.height, pointsWidth: r.pointsWidth, pointsHeight: r.pointsHeight, revision: r.revision }
        : { ok: true };
      return { ok: true, requestId: req.requestId, result };
    } catch {
      return refuse(req.requestId, "denied", "the request could not be completed", who);
    } finally {
      busy = false;
    }
  };
}
