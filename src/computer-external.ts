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
//   - the approval dialog and audit line name the external source, never typed text;
//   - the caller gets pixels only for a screenshot it asked for, nothing else.
import { z } from "zod";
import type { GateFn } from "./browser";
import {
  governedComputer, type ComputerAction, type ComputerDriver, type ComputerResult, type TargetApp,
} from "./computer";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const point = z.number().int().min(-100_000).max(100_000);
const MAX_TEXT = 500;
const REQUEST_TTL_MS = 60_000;
const SEEN_LIMIT = 512;

const action = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("screenshot") }),
  z.strictObject({ op: z.enum(["click", "double_click", "right_click"]), x: point, y: point, revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional() }),
  z.strictObject({ op: z.literal("type"), text: z.string().min(1).max(MAX_TEXT) }),
  z.strictObject({ op: z.literal("key"), keys: z.string().min(1).max(64) }),
  z.strictObject({ op: z.literal("scroll"), x: point, y: point, dx: z.number().int().min(-10_000).max(10_000), dy: z.number().int().min(-10_000).max(10_000) }),
]);

// A label is shown to the user in the approval dialog: printable, short, no bidi or control characters.
const label = z.string().min(1).max(48).regex(/^[\p{L}\p{N} ._:@/-]+$/u);

export const externalComputerRequest = z.strictObject({
  version: z.literal("external-computer.v1"),
  requestId: id,
  issuedAtMs: z.number().int().positive(),
  source: z.strictObject({ kind: z.enum(["sdk", "relay", "mcp"]), label }),
  sessionId: id,
  app: z.strictObject({ bundleId: z.string().min(1).max(200).regex(/^[A-Za-z0-9._-]+$/), name: z.string().max(80).optional() }),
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
  const seen = new Set<string>();
  let busy = false;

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
    if (!Number.isFinite(t) || Math.abs(t - req.issuedAtMs) > REQUEST_TTL_MS) return refuse(req.requestId, "stale", "request is not fresh", who);
    if (seen.has(req.requestId)) return refuse(req.requestId, "replayed", "request id was already used", who);
    // Consume the id before any await: a refusal below still burns it.
    if (seen.size >= SEEN_LIMIT) seen.delete(seen.values().next().value as string);
    seen.add(req.requestId);
    if (busy) return refuse(req.requestId, "busy", "another external request is waiting for the user", who);

    const local = deps.session();
    if (!local || !local.active) return refuse(req.requestId, "no-session", "the user has no live computer session", who);
    if (local.id !== req.sessionId) return refuse(req.requestId, "wrong-session", "request is for another session", who);
    if (!local.allowApps.includes(req.app.bundleId)) return refuse(req.requestId, "app-not-allowed", "the user has not allowed this app", who);

    const app: TargetApp = { bundleId: req.app.bundleId, ...(req.app.name ? { name: req.app.name } : {}) };
    const act = req.action as ComputerAction;
    // Never the local grant: an external screenshot always asks, and its approval is not kept.
    const session = { id: local.id, readGranted: false };
    const gate: GateFn = (kind, detail) => deps.gate(kind, { ...detail, summary: `[external ${who}] ${detail.summary ?? kind}` });

    busy = true;
    try {
      const out = await governedComputer(act, app, session, gate, deps.driver);
      if (!out.ok) {
        const blocked = /cannot be controlled|Braavo browser|finance or identity|never sent|needs the target app/.test(out.reason);
        return refuse(req.requestId, blocked ? "blocked" : "denied", out.reason, who);
      }
      deps.audit(`external computer request ran: ${act.op} in ${app.bundleId} (${who})`);
      const result: ComputerResult = { ...out.result };
      if (act.op !== "screenshot") delete result.png;
      return { ok: true, requestId: req.requestId, result };
    } catch {
      return refuse(req.requestId, "denied", "the request could not be completed", who);
    } finally {
      busy = false;
    }
  };
}
