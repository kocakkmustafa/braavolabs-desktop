/**
 * Relay control-plane contract — Desktop-side MIRROR of the sealed Dilim 1
 * (braavolabs monorepo, `packages/api/src/modules/relay/protocol.ts`). The
 * Desktop app cannot import monorepo code (separate repo, separate deploy),
 * so this contract is duplicated deliberately and kept in lockstep — the
 * exact same discipline governance.ts already follows for the Rust host
 * mirror (see that file's header).
 *
 * Two message families, each a zod discriminated union on `type`:
 *
 *   SessionEvent    — this LOCAL session → companion (status/output/approvals/audit)
 *   ControlCommand  — companion → this LOCAL session (steer/approve/reject/kill)
 *
 * Naming note (same as the server contract): `SessionEvent`'s
 * "approval-request" variant carries its OWN `kind` field (the governed
 * action's kind, e.g. "browser.navigate" — a mirror of governance.ts's
 * ActionKind). To avoid colliding with that inner field, the union's OUTER
 * discriminant is named `type`.
 *
 * REDACTION RULE: this contract never intentionally carries a raw secret.
 * Free-text fields (dialogText / summary / decoded output / label / cwd) are
 * bounded AND passed through `redact()` — see redactSessionEventInput below.
 * The server (bus.ts) redacts again independently; this is DEFENSE IN DEPTH
 * so a raw secret never goes out over the wire from this process in the
 * first place, not a substitute for the server-side guarantee.
 *
 * EXCEPTION — structured/round-tripped identifiers: `approval-request`'s
 * `actionId`/`kind` and `approve`/`reject`'s `actionId` are NOT passed
 * through the general `redact()` (which would corrupt a UUID/hex-shaped id
 * and silently break the approve/reject round-trip). They get the narrower
 * `redactStructuredId()` instead — see its doc comment.
 *
 * SURFACE NOTE: `SessionRegistration.surface` is exactly "desktop"|"cli" — the same
 * two values the server accepts. "web" is a companion, never a local session: the
 * old three-value copy would have been rejected by the server's zod parse
 * (BRA-115). This Desktop app only ever registers as "desktop". The shared golden
 * vectors (`__tests__/fixtures/relay-contract.json`, from @braavo/core) pin this.
 */
import { z } from "zod";

// ─── Bounds ─────────────────────────────────────────────────────────────
// Mirrors the server contract's bounds exactly (protocol.ts) so a message
// this client builds can never be rejected by the server's own zod parse.
export const MAX_TEXT_LEN = 4000;
export const MAX_OUTPUT_B64_LEN = 200_000;
export const MAX_ACTION_ID_LEN = 200;
export const MAX_ACTION_KIND_LEN = 120;
export const MAX_LABEL_LEN = 200;
export const MAX_CWD_LEN = 1024;

// ─── Redaction ──────────────────────────────────────────────────────────
// Defense-in-depth BACKSTOP, NOT the primary guarantee. The primary
// guarantee is upstream discipline: `output` is bounded (MAX_OUTPUT_B64_LEN)
// and everything else here is already a short human summary, not a raw
// secret dump — this contract should never be HANDED a secret in the first
// place. `redact()` below is the last line of defense for the cases that
// discipline misses. Three simple, cheap patterns:
//   - `sk-...` style provider API key prefixes
//   - `Bearer <opaque>` authorization-header-shaped tokens
//   - long (>=32 char) opaque runs — alnum/[-_.] (JWT/hex-secret shaped) OR
//     standard base64 alphabet (+, /, = — adversarial review P2-1: the
//     char class used to OMIT +/=/ , so a standard-base64-encoded secret
//     containing those characters split into sub-32-char alnum runs at each
//     `+`/`/` and passed through unredacted; base64url's `-`/`_` were
//     already covered)
// This will over-redact some legitimate long identifiers (hashes, commit
// SHAs) — an acceptable false-positive rate for a mirrored, human-readable
// audit/approval feed where under-redaction is the far worse failure mode.
//
// KNOWN, ACCEPTED GAPS (this is a backstop, not a guarantee — do not try to
// "fix" these here, tighten the upstream discipline instead):
//   - a secret SHORTER than 32 chars is not caught by this pattern
//   - a secret split across multiple `emitOutput()` calls (i.e. dribbled a
//     few bytes at a time across separate chunks/events) is not caught —
//     redaction runs per-event, not across a stream
const SECRET_PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9_-]{10,}/g,
  /Bearer\s+[A-Za-z0-9._-]{10,}/gi,
  /(?<![A-Za-z0-9+\/=._-])[A-Za-z0-9+\/=._-]{32,}(?![A-Za-z0-9+\/=._-])/g,
];

export function redact(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, "«redacted»");
  }
  return out;
}

// Narrower pass for STRUCTURED IDENTIFIERS that must remain functional after
// redaction: `approval-request.actionId`/`.kind` and `approve`/`reject`
// commands' `actionId` round-trip — the companion echoes the exact actionId
// back to approve/reject the SAME governed action, and this local session
// matches it against governance's own pending-action table. Those ids are
// commonly UUID/hex-shaped (>=32 chars) and would be destroyed by the
// generic long-opaque-token rule in `redact()`, silently breaking the
// approval flow (worse than the redaction gap it would "fix"). So
// structured ids only pass through the sk-/Bearer patterns.
const STRUCTURED_ID_PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9_-]{10,}/g,
  /Bearer\s+[A-Za-z0-9._-]{10,}/gi,
];

export function redactStructuredId(text: string): string {
  let out = text;
  for (const pattern of STRUCTURED_ID_PATTERNS) {
    out = out.replace(pattern, "«redacted»");
  }
  return out;
}

// ─── SessionRegistration ────────────────────────────────────────────────
export const SURFACES = ["desktop", "cli"] as const;
export type Surface = (typeof SURFACES)[number];

export const SessionRegistrationSchema = z.object({
  surface: z.enum(SURFACES),
  label: z.string().trim().min(1).max(MAX_LABEL_LEN).optional(),
  cwd: z.string().trim().min(1).max(MAX_CWD_LEN).optional(),
});
export type SessionRegistration = z.infer<typeof SessionRegistrationSchema>;

// ─── SessionEvent (this LOCAL session → companion) ─────────────────────
// Governed-action approval mirror (governance.ts). `kind` here is the
// governed action's OWN kind (e.g. "browser.navigate"), unrelated to the
// outer union discriminant.
export const ApprovalRequestEventSchema = z.object({
  type: z.literal("approval-request"),
  actionId: z.string().trim().min(1).max(MAX_ACTION_ID_LEN),
  kind: z.string().trim().min(1).max(MAX_ACTION_KIND_LEN),
  dialogText: z.string().trim().min(1).max(MAX_TEXT_LEN),
});

// Redacted turn summary — never the raw transcript.
export const AgentTurnEventSchema = z.object({
  type: z.literal("agent-turn"),
  summary: z.string().trim().min(1).max(MAX_TEXT_LEN),
});

// Terminal/agent output, base64-encoded and bounded.
export const OutputEventSchema = z.object({
  type: z.literal("output"),
  textB64: z.string().min(1).max(MAX_OUTPUT_B64_LEN),
});

// Audit ledger line mirror — redacted summary, never raw ledger payload.
export const AuditEventSchema = z.object({
  type: z.literal("audit"),
  summary: z.string().trim().min(1).max(MAX_TEXT_LEN),
});

export const SESSION_STATES = ["running", "idle", "ended"] as const;
export type SessionEventState = (typeof SESSION_STATES)[number];

export const StatusEventSchema = z.object({
  type: z.literal("status"),
  state: z.enum(SESSION_STATES),
});

// Company panel snapshot from a local daemon (AI company, platform docs/ai-company/
// SIRKET-PANELI.tr.md §3): a bounded, typed picture of the org — never transcripts, prompts
// or keys. Companions opt in (`include=panel-snapshot` on poll/stream) so app versions that
// predate this type never receive it.
export const PANEL_SNAPSHOT = "panel-snapshot";
export const MAX_SNAPSHOT_AGENTS = 50;
export const MAX_SNAPSHOT_ROUTINES = 50;
const shortText = (max: number) => z.string().trim().min(1).max(max);
const structuredId = z.string().trim().min(1).max(MAX_ACTION_ID_LEN);
export const PanelSnapshotEventSchema = z.object({
  type: z.literal(PANEL_SNAPSHOT),
  company: z.object({ name: shortText(120) }),
  agents: z.array(z.object({
    id: structuredId,
    name: shortText(80),
    role: shortText(80),
    managerId: structuredId.nullable(),
    /** `PROVIDER/model`, or null while the agent still needs a key or local model. */
    model: z.string().trim().min(1).max(200).nullable(),
    effort: z.enum(["none", "low", "medium", "high", "max"]).nullable(),
    status: z.enum(["idle", "running", "waiting", "error", "paused"]),
    runsThisMonth: z.number().int().min(0).max(1_000_000),
  })).max(MAX_SNAPSHOT_AGENTS),
  routines: z.array(z.object({
    id: structuredId,
    name: shortText(120),
    agentId: structuredId,
    nextFireAt: z.string().datetime().nullable(),
    lastOutcome: z.string().trim().min(1).max(40).nullable(),
  })).max(MAX_SNAPSHOT_ROUTINES),
  month: z.object({ inputTokens: z.number().int().min(0), outputTokens: z.number().int().min(0) }),
});

export type PanelSnapshotEvent = z.infer<typeof PanelSnapshotEventSchema>;

export const SessionEventInputSchema = z.discriminatedUnion("type", [
  ApprovalRequestEventSchema,
  AgentTurnEventSchema,
  OutputEventSchema,
  AuditEventSchema,
  StatusEventSchema,
  PanelSnapshotEventSchema,
]);
// ─── Relay commands v2 (MOB-07; desktop side behind VITE_BRAAVO_RELAY_RECEIPTS=1, OFF by default) ───
// Deliberately NOT part of the unions above: those mirror the shared contract vectors and are what a switched-OFF side uses.
export const COMMAND_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
export const TURN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export type ReceiptOutcome =
  | "written" | "signalled" | "refused_stale_turn" | "refused_not_running" | "refused_busy" | "refused_invalid" | "write_failed" | "refused_not_taken"
  | "refused_redacted" | "refused_settings" | "refused_not_steerable" | "refused_program";
/** Ids only, never text. */
export type TurnEvent = { type: "turn"; turnId: string | null };
export type CommandReceiptEvent = { type: "command-receipt"; commandId: string; outcome: ReceiptOutcome; turnId?: string };

/** What this LOCAL session posts — no envelope yet (server assigns it). */
export type SessionEventInput = z.infer<typeof SessionEventInputSchema> | TurnEvent | CommandReceiptEvent;

/** What the companion receives — input + server-assigned envelope. This
 * client never has to construct one (the server does); the type exists for
 * completeness/documentation parity with the server contract. */
export type SessionEvent = SessionEventInput & {
  sessionId: string;
  seq: number;
  ts: string;
};

/**
 * Apply the redaction rule to a parsed SessionEventInput's free-text
 * fields BEFORE it is handed to the transport — the client-side half of
 * defense-in-depth (the server redacts again independently in bus.ts).
 * `output` is base64 — decoded, redacted, and re-encoded so the pattern
 * match runs against the actual text, not its base64 encoding. Malformed
 * base64 is treated conservatively (replaced wholesale) rather than left
 * un-redacted.
 */
export function redactSessionEventInput(ev: SessionEventInput): SessionEventInput {
  switch (ev.type) {
    case "approval-request":
      // actionId/kind: structured-id pass (round-trip safety, see
      // redactStructuredId doc). dialogText: full redaction (free text).
      return {
        ...ev,
        actionId: redactStructuredId(ev.actionId),
        kind: redactStructuredId(ev.kind),
        dialogText: redact(ev.dialogText),
      };
    case "agent-turn":
      return { ...ev, summary: redact(ev.summary) };
    case "audit":
      return { ...ev, summary: redact(ev.summary) };
    case "output": {
      let decoded: string;
      try {
        decoded = base64Decode(ev.textB64);
      } catch {
        return { ...ev, textB64: base64Encode("«unreadable output»") };
      }
      return { ...ev, textB64: base64Encode(redact(decoded)) };
    }
    case "status":
    case "turn":
    case "command-receipt":
      return ev; // no free text to redact (ids only)
    case "panel-snapshot":
      // Names are free text (full pass); ids round-trip (structured pass); enums need none.
      return {
        ...ev,
        company: { name: redact(ev.company.name) },
        agents: ev.agents.map(a => ({
          ...a, id: redactStructuredId(a.id), name: redact(a.name), role: redact(a.role),
          managerId: a.managerId === null ? null : redactStructuredId(a.managerId), model: a.model === null ? null : redact(a.model),
        })),
        routines: ev.routines.map(r => ({ ...r, id: redactStructuredId(r.id), name: redact(r.name), agentId: redactStructuredId(r.agentId) })),
      };
  }
}

// base64 helpers that work in BOTH the Vite/browser webview (no Buffer) and
// the Vitest/Node test runner (no atob/btoa without a shim) — governance.ts
// keeps webview code node-free; this mirrors that discipline rather than
// assuming either global is present.
function base64Encode(s: string): string {
  const bytes = new TextEncoder().encode(s);
  if (typeof btoa === "function") {
    let binary = "";
    for (const b of bytes) binary += String.fromCharCode(b);
    return btoa(binary);
  }
  return Buffer.from(bytes).toString("base64");
}

function base64Decode(b64: string): string {
  if (typeof atob === "function") {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }
  return Buffer.from(b64, "base64").toString("utf8");
}

// ─── ControlCommand (companion → this LOCAL session) ───────────────────
export const SteerCommandSchema = z.object({
  type: z.literal("steer"),
  message: z.string().trim().min(1).max(MAX_TEXT_LEN),
});
export const ApproveCommandSchema = z.object({
  type: z.literal("approve"),
  actionId: z.string().trim().min(1).max(MAX_ACTION_ID_LEN),
});
export const RejectCommandSchema = z.object({
  type: z.literal("reject"),
  actionId: z.string().trim().min(1).max(MAX_ACTION_ID_LEN),
});
export const KillCommandSchema = z.object({
  type: z.literal("kill"),
});

export const ControlCommandSchema = z.discriminatedUnion("type", [
  SteerCommandSchema,
  ApproveCommandSchema,
  RejectCommandSchema,
  KillCommandSchema,
]);
export type ControlCommand = z.infer<typeof ControlCommandSchema>;

/** A command as this computer handles it: with receipts ON, `steer` may name a command and a turn, `kill` a command. */
export type RelayCommand = ControlCommand & { commandId?: string; turnId?: string };

/**
 * Parse an inbound command. With `v2` false this is exactly `ControlCommandSchema` (the new fields are dropped as unknown
 * keys). With `v2` true a `steer` with a malformed `commandId` or `turnId` is ignored as a whole (dropping a bad turn id
 * would retarget the text); a `kill` is never refused for them, only a valid `commandId` is kept.
 */
export function parseControlCommand(raw: unknown, v2: boolean): RelayCommand | null {
  const parsed = ControlCommandSchema.safeParse(raw);
  if (!parsed.success) return null;
  const cmd: RelayCommand = { ...parsed.data };
  if (!v2 || (cmd.type !== "steer" && cmd.type !== "kill")) return cmd;
  const { commandId, turnId } = raw as { commandId?: unknown; turnId?: unknown };
  const commandOk = typeof commandId === "string" && COMMAND_ID_RE.test(commandId);
  if (cmd.type === "kill") return commandOk ? { ...cmd, commandId } : cmd;
  if (commandId !== undefined && !commandOk) return null;
  if (turnId !== undefined && !(typeof turnId === "string" && TURN_ID_RE.test(turnId))) return null;
  return { ...cmd, ...(commandOk ? { commandId } : {}), ...(typeof turnId === "string" ? { turnId } : {}) };
}

/** What this LOCAL session receives — command + server-assigned envelope. */
export type ControlCommandMessage = ControlCommand & {
  sessionId: string;
  seq: number;
  ts: string;
};

/**
 * Symmetric redaction pass for an INCOMING command — defense-in-depth for
 * whatever this session logs/mirrors locally from a companion command (the
 * server already redacts outbound in bus.ts; this is the client-side
 * backstop, same rationale as redactSessionEventInput above). `steer.message`
 * is free text → full redaction. `approve`/`reject`'s `actionId` is a
 * structured, round-tripped identifier (matched against governance's own
 * pending-action table) → structured-id pass only. `kill` carries no payload.
 */
export function redactControlCommand(cmd: ControlCommand): ControlCommand {
  if (cmd.type === "steer") {
    return { ...cmd, message: redact(cmd.message) };
  }
  if (cmd.type === "approve" || cmd.type === "reject") {
    return { ...cmd, actionId: redactStructuredId(cmd.actionId) };
  }
  return cmd;
}
