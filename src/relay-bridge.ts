/**
 * Desktop relay bridge — Companion channel Dilim 2a: the desktop-side client
 * CORE that bridges local governance (governance.ts) to the cloud relay
 * control plane (Dilim 1, sealed — braavolabs monorepo
 * `packages/api/src/modules/relay/*`, mirrored in relay-protocol.ts). A
 * governed local session registers itself with the relay, mirrors governed
 * events UP to a companion (mobile panel) that observes it, and receives
 * commands DOWN from that companion.
 *
 * Same shape as R6's browser.ts / pty.ts: a PURE, unit-tested core with the
 * real I/O INJECTED —
 *   1. RelayTransport — the wire (real: fetch+SSE, relay-transport.ts; fake:
 *      an in-memory stand-in the tests drive headlessly),
 *   2. BridgeHandlers — how an inbound ControlCommand becomes a LOCAL action
 *      (approve/reject → governance.approve/reject; steer → inject into the
 *      run loop; kill → terminate). RelayBridge only CALLS these; the actual
 *      wiring to governance/session lives outside this module (main.ts,
 *      headed — see the module-level note below).
 *
 * SAFETY (headed/kurucu-kapı note): once BridgeHandlers.onApprove/onReject
 * are wired to a REAL governance backend, a governed action's approval
 * dialog can be resolved from two places at once — the native in-app dialog
 * OR a companion `approve`/`reject` ControlCommand racing it. Only one can
 * win. That race is MODELED and TESTED here (see resolveApproval below) so
 * the wiring is safe when it lands, but the actual LIVE wiring of
 * companion-approve to a real governance gate is NOT done in this slice —
 * this slice activates observation (approval-request/audit/output mirror
 * UP) and the two safe commands (steer/kill); approve/reject dispatch is
 * coded and tested end-to-end against createMemoryGovernance, but plugging
 * BridgeHandlers into the app's real approval flow is a headed session.
 */
import {
  parseControlCommand,
  redactSessionEventInput,
  type ReceiptOutcome,
  type RelayCommand,
  type SessionEventInput,
  type SessionEventState,
  type SessionRegistration,
} from "./relay-protocol";
import { classifyRelayError, decideRelaySession } from "./relay-session";
import type { DecisionOrigin, Governance } from "./governance";

// ── injected transport ──────────────────────────────────────────────────

/**
 * The wire between this local session and the cloud relay. Real
 * implementation: relay-transport.ts (fetch + fetch-streamed SSE, runtime-
 * only, verified headed). Fake implementation: tests.
 */
export interface RelayTransport {
  /** Register this local session with the relay. Returns the server-minted id. */
  register(reg: SessionRegistration): Promise<{ sessionId: string }>;
  /** Post an already-gated, already-(client-side)-redacted event. */
  postEvent(sessionId: string, ev: SessionEventInput): Promise<void>;
  /**
   * Subscribe to inbound ControlCommands for this session. `onCmd` receives
   * an UNVALIDATED, already-JSON-parsed payload — RelayBridge re-validates
   * with ControlCommandSchema before dispatch (defense-in-depth independent
   * of whatever the transport already checked; a fake test transport can
   * push anything). Returns an unsubscribe function.
   */
  subscribeCommands(sessionId: string, onCmd: OnCommand, options?: SubscribeOptions): () => void;
}

/** Whether the phone that sent a message still counts, asked right before a message that had to wait is used. No answer is a no. */
export type StillAllowed = () => Promise<boolean>;
/** `stillAllowed` is given by a transport that knows the sender (the sealed one). It is never read from the payload. */
export type OnCommand = (raw: unknown, stillAllowed?: StillAllowed) => void;

/**
 * Why the SERVER stopped serving a command stream for good: `404` (session unknown/expired — relay
 * restart or eviction), `done` (the session ended server-side, e.g. after a phone `kill`) or `auth`
 * (401/403 that the transparent refresh could not fix), or `transient` (any other refusal that is not worth
 * a new session). The last two keep the session. Never raised for the caller's own unsubscribe.
 */
export type SessionGone = "404" | "done" | "auth" | "transient";

export interface SubscribeOptions {
  /** The stream is over for good (see SessionGone). */
  onGone?: (why: SessionGone) => void;
  onInterrupted?: () => void;
  /**
   * Resume cursor: only commands with a higher `seq` are delivered. Without it the relay replays its
   * whole buffer (≤ 250 commands, 1 h) — a resumed session must not re-run commands it already handled.
   */
  afterSeq?: number;
  /** The highest delivered command `seq`, recorded BEFORE the command handler runs (at-most-once). */
  onSeq?: (seq: number) => void;
}

export interface RelayBridgeOptions {
  onOutputDropped?: () => void;
  /** A mirror event was not confirmed or the command stream ended. No payload. */
  onContinuityGap?: () => void;
  /**
   * Long-running daemon mode (BRA-095): keep one relay session alive. When the server forgets or ends
   * the session the bridge registers a new one (at most one registration per 30 s; failed attempts back
   * off 30 s → ×2 → 300 s); auth failures keep the session and re-subscribe with the same backoff. Off
   * for `spawn --bridge`, where a server-ended session means the bridged child is over.
   */
  recover?: boolean;
  /** The current session id after every (re-)registration, `null` after stop(). The daemon persists it. */
  onSessionId?: (id: string | null) => void;
  /** The highest command `seq` delivered for the current session, so a resume can skip handled commands. */
  onCommandSeq?: (sessionId: string, seq: number) => void;
  /**
   * MOB-07 relay v2 (VITE_BRAAVO_RELAY_RECEIPTS=1): keep `commandId` / `turnId` on commands, never execute a `commandId` twice,
   * and post a receipt for each handling. Off: commands are handled exactly as before and no new event is posted.
   */
  receipts?: boolean;
  /** After every (re-)registration or resume, e.g. to push a fresh panel snapshot to the phone. */
  onRegistered?: () => void;
}

/** Minimum time between two registrations in `recover` mode: a relay that keeps ending fresh sessions cannot cause a storm. */
const MIN_REGISTER_GAP_MS = 30_000;
const RECOVER_BACKOFF_FIRST_S = 30;
const RECOVER_BACKOFF_MAX_S = 300;
/** Seen command ids kept for de-duplication (oldest forgotten first). */
const MAX_SEEN_COMMANDS = 500;
/** How long `stop()` waits for receipt / turn posts that are still on their way. */
const STOP_FLUSH_MS = 2_000;

// ── injected local handlers ─────────────────────────────────────────────

/**
 * Translates an inbound (already-validated) ControlCommand into a LOCAL
 * action. Provided by the app's wiring layer (main.ts), NOT implemented in
 * this module — RelayBridge only calls these. `onSteer` is synchronous
 * (injects a message into the run loop's input queue); the others are
 * async side effects. What a handler returns goes into the command's receipt.
 */
export interface BridgeHandlers {
  /** `turnId` is set only with receipts ON. */
  onSteer(message: string, opts?: { turnId?: string }): void | ReceiptOutcome;
  onApprove(actionId: string): Promise<void>;
  onReject(actionId: string): Promise<void>;
  onKill(): Promise<void | ReceiptOutcome>;
  /** The computer's current turn after a command was handled (goes into its receipt). */
  currentTurnId?(): string | null;
}

// ── the bridge ───────────────────────────────────────────────────────────

/**
 * One relay-bridged local session. `start()` registers + subscribes;
 * `emit*()` mirror governed activity UP (client-side redacted, then handed
 * to the transport); inbound commands are validated + dispatched to
 * `handlers`; `stop()` marks the session ended and unsubscribes.
 */
export class RelayBridge {
  private readonly transport: RelayTransport;
  private readonly handlers: BridgeHandlers;
  private sessionId: string | null = null;
  private unsubscribe: (() => void) | null = null;
  private generation = 0;
  private lastReg: SessionRegistration | null = null;
  /** True only while a recovery of the CURRENT generation is running or scheduled; start()/stop() reset it. */
  private recovering = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastRegisteredAt = 0;
  private commandSeq = 0;
  private authDelayS = 0;
  private attachedAt = 0;
  /** Backoff for sessions the server keeps ending right after they were registered (a `done` storm). */
  private rapidGoneS = 0;
  private readonly seen = new Map<string, Promise<{ outcome: ReceiptOutcome; turnId?: string } | null>>();
  private readonly pending = new Set<Promise<unknown>>();
  private turnNext: { turnId: string | null } | null = null;
  private turnLast: string | null | undefined;
  private turnSending = false;

  constructor(transport: RelayTransport, handlers: BridgeHandlers, private options: RelayBridgeOptions = {}) {
    this.transport = transport;
    this.handlers = handlers;
  }

  /** The relay-assigned session id, once started (null before `start()`). */
  getSessionId(): string | null {
    return this.sessionId;
  }

  /**
   * Register with the relay and start listening for inbound commands. With `resumeSessionId` (the id the
   * daemon persisted) no new session is registered: the stored one is subscribed again after
   * `resumeAfterSeq`, and if the server no longer knows it the `recover` path registers a fresh one (BRA-095).
   */
  async start(reg: SessionRegistration, startOptions: { resumeSessionId?: string | null; resumeAfterSeq?: number } = {}): Promise<{ sessionId: string; resumed: boolean }> {
    const generation = ++this.generation;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.sessionId = null;
    this.lastReg = reg;
    this.turnLast = undefined;
    this.recovering = false;
    this.clearTimer();
    const stored = startOptions.resumeSessionId ?? null;
    const resumed = decideRelaySession(stored, null) === "reuse";
    let sessionId: string;
    if (resumed) {
      sessionId = stored as string;
      this.commandSeq = Math.max(0, Math.floor(startOptions.resumeAfterSeq ?? 0));
    } else {
      ({ sessionId } = await this.transport.register(reg));
      if (generation === this.generation) {
        this.lastRegisteredAt = Date.now();
        this.commandSeq = 0;
        this.options.onSessionId?.(sessionId);
      }
    }
    if (generation !== this.generation) {
      // The child may exit while registration is in flight. Mirror its end
      // without reopening command delivery or replacing a newer session.
      if (!resumed) { try { await this.transport.postEvent(sessionId, { type: "status", state: "ended" }); } catch { /* best effort */ } }
      return { sessionId, resumed };
    }
    this.sessionId = sessionId;
    this.attach(sessionId, generation);
    this.notifyRegistered();
    return { sessionId, resumed };
  }

  /** Stop command delivery immediately, then mirror the captured session's end. */
  async stop(): Promise<void> {
    ++this.generation; // Also cancels a registration that has not returned yet.
    this.recovering = false;
    this.clearTimer();
    // The new generation already keeps every further command out. Session and subscription go after the last
    // receipts: a sealed session can only seal them while it is open.
    if (this.pending.size) {
      const generation = this.generation;
      await this.flush();
      if (generation !== this.generation) return;
    }
    const sessionId = this.sessionId;
    this.sessionId = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.options.onSessionId?.(null); // a cleanly ended session must never be resumed
    if (!sessionId) return;
    try { await this.transport.postEvent(sessionId, { type: "status", state: "ended" }); } catch { /* best effort mirror */ }
  }

  /** Counted before the work starts: a Stop's handler may end the bridge right away, and its receipt still has to go out. */
  private track(work: () => Promise<unknown>): void {
    let done!: () => void;
    const open = new Promise<void>((resolve) => { done = resolve; });
    this.pending.add(open);
    void work().catch(() => undefined).finally(() => { this.pending.delete(open); done(); });
  }

  /** Receipts and turn posts still on their way, bounded. */
  private async flush(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((resolve) => { timer = setTimeout(resolve, STOP_FLUSH_MS); });
    await Promise.race([(async () => { while (this.pending.size) await Promise.all([...this.pending]); })(), limit]);
    clearTimeout(timer);
  }

  private attach(sessionId: string, generation: number): void {
    const current = () => generation === this.generation && this.sessionId === sessionId;
    this.attachedAt = Date.now();
    this.unsubscribe = this.transport.subscribeCommands(
      sessionId,
      (raw) => { if (current()) this.dispatch(raw); },
      {
        afterSeq: this.commandSeq,
        onSeq: (seq) => {
          if (!current()) return;
          this.commandSeq = seq;
          this.authDelayS = 0; // the stream works again
          try { this.options.onCommandSeq?.(sessionId, seq); } catch { /* persistence must never break delivery */ }
        },
        onInterrupted: () => { if (current()) this.notifyGap(); },
        onGone: (why) => {
          if (current()) this.notifyGap();
          this.handleGone(sessionId, generation, why);
        },
      },
    );
  }

  private notifyGap(): void {
    try { this.options.onContinuityGap?.(); } catch { /* feedback must never interrupt the local session */ }
  }

  private notifyRegistered(): void {
    try { this.options.onRegistered?.(); } catch { /* a hook must never break the bridge */ }
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(delayMs: number, run: () => void): void {
    this.clearTimer();
    this.timer = setTimeout(() => { this.timer = null; run(); }, delayMs);
    this.timer.unref?.();
  }

  /** The server stopped serving `sessionId` (BRA-095): in daemon mode follow the shared decision table. */
  private handleGone(sessionId: string, generation: number, why: SessionGone): void {
    if (!this.options.recover) return;
    if (generation !== this.generation || this.sessionId !== sessionId) return;
    const action = decideRelaySession(sessionId, why === "404" || why === "done" ? "404" : why);
    if (action === "register") {
      // A session that was ended within 2 minutes of its registration counts as a storm: back off 30 → 60 → … → 300 s.
      const lived = Date.now() - this.lastRegisteredAt;
      this.rapidGoneS = lived < 120_000 ? Math.min(Math.max(RECOVER_BACKOFF_FIRST_S, this.rapidGoneS * 2), RECOVER_BACKOFF_MAX_S) : 0;
      void this.recover(generation, 0);
    } else if (action === "retry" && !this.timer) {
      // Keep the session, ask again later (never register for an auth problem or a transient refusal).
      if (Date.now() - this.attachedAt > 300_000) this.authDelayS = 0; // the stream was healthy for a while
      this.authDelayS = Math.min(this.authDelayS > 0 ? this.authDelayS * 2 : RECOVER_BACKOFF_FIRST_S, RECOVER_BACKOFF_MAX_S);
      this.schedule(this.authDelayS * 1000, () => {
        if (generation === this.generation && this.sessionId === sessionId) this.attach(sessionId, generation);
      });
    }
  }

  private async recover(generation: number, previousDelayS: number): Promise<void> {
    if (generation !== this.generation || this.recovering || !this.lastReg) return;
    this.recovering = true;
    this.clearTimer(); // a pending re-subscribe for the old session is obsolete (and must not block the next retry)
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.sessionId = null; // events posted meanwhile are dropped (best-effort mirror), not sent to a dead session
    this.lastRegisteredAt = Math.min(this.lastRegisteredAt, Date.now()); // a clock set back must not add to the wait
    const gapMs = Math.max(MIN_REGISTER_GAP_MS, this.rapidGoneS * 1000) - (Date.now() - this.lastRegisteredAt);
    if (gapMs > 0) { this.scheduleRecover(generation, gapMs, previousDelayS); return; }
    try {
      const { sessionId } = await this.transport.register(this.lastReg);
      if (generation !== this.generation) {
        // Stale recovery (the bridge was stopped or restarted meanwhile): end what it created, touch nothing else.
        try { await this.transport.postEvent(sessionId, { type: "status", state: "ended" }); } catch { /* best effort */ }
        return;
      }
      this.lastRegisteredAt = Date.now();
      this.sessionId = sessionId;
      this.commandSeq = 0;
      this.turnLast = undefined; // the new session was told no turn yet
      this.authDelayS = 0;
      this.recovering = false;
      this.options.onSessionId?.(sessionId);
      this.attach(sessionId, generation);
      this.notifyRegistered();
    } catch {
      if (generation !== this.generation) return;
      const delayS = Math.min(previousDelayS > 0 ? previousDelayS * 2 : RECOVER_BACKOFF_FIRST_S, RECOVER_BACKOFF_MAX_S);
      this.scheduleRecover(generation, delayS * 1000, delayS);
    }
  }

  private scheduleRecover(generation: number, delayMs: number, delayS: number): void {
    this.schedule(delayMs, () => { this.recovering = false; void this.recover(generation, delayS); });
  }

  // ── inbound: companion → local ─────────────────────────────────────────

  /**
   * Validate + dispatch ONE inbound payload. A malformed/unknown-`type`
   * payload is IGNORED, never thrown — a future command type this build
   * doesn't know about (or a corrupted frame) must not take the bridge
   * down. Fire-and-forget: dispatch itself is synchronous from the
   * transport's point of view (it does not block the next inbound message
   * on this one's handler finishing).
   */
  private dispatch(raw: unknown): void {
    const cmd = parseControlCommand(raw, this.options.receipts === true);
    if (!cmd) return;
    const { commandId } = cmd;
    if (commandId === undefined) { void this.runHandler(cmd); return; }
    this.track(() => this.receive(cmd, commandId));
  }

  /**
   * v2: one execution per `commandId`; each delivery of it gets the (stored) receipt. A Stop must never be lost, so only
   * an earlier Stop with the same id counts as its repeat, never another command that happens to carry that id.
   */
  private async receive(cmd: RelayCommand, commandId: string): Promise<void> {
    const key = `${cmd.type} ${commandId}`;
    let handled = this.seen.get(key) ?? (cmd.type === "kill" ? undefined : this.seen.get(`kill ${commandId}`));
    if (!handled) {
      handled = this.runHandler(cmd).then((outcome) => {
        if (!outcome) return null;
        const turnId = this.handlers.currentTurnId?.();
        return { outcome, ...(turnId ? { turnId } : {}) };
      });
      this.seen.set(key, handled);
      if (this.seen.size > MAX_SEEN_COMMANDS) this.seen.delete(this.seen.keys().next().value as string);
    }
    const receipt = await handled;
    if (receipt) await this.post({ type: "command-receipt", commandId, ...receipt });
  }

  /**
   * Run the ONE handler for this command, isolated in its own try/catch —
   * a handler throwing (or its promise rejecting) must never kill the
   * bridge / the command subscription. The command stream keeps delivering
   * regardless of any single handler's outcome.
   */
  private async runHandler(cmd: RelayCommand): Promise<ReceiptOutcome | void> {
    try {
      switch (cmd.type) {
        case "steer":
          return cmd.turnId ? this.handlers.onSteer(cmd.message, { turnId: cmd.turnId }) : this.handlers.onSteer(cmd.message);
        case "approve":
          await this.handlers.onApprove(cmd.actionId);
          break;
        case "reject":
          await this.handlers.onReject(cmd.actionId);
          break;
        case "kill":
          return await this.handlers.onKill();
      }
    } catch {
      // Swallowed by design — see the doc comment above. A failed handler
      // should surface through the app's own error/audit path, not by
      // crashing this dispatch loop.
    }
  }

  // ── outbound: local → companion ────────────────────────────────────────

  /**
   * Post an event, applying CLIENT-SIDE redaction first (defense-in-depth —
   * the relay server redacts again independently; a raw secret must not
   * even leave this process). A transport/network failure is swallowed:
   * the companion mirror is best-effort observability, and losing it must
   * never break the local session it's mirroring. No-ops before `start()`.
   */
  private async post(ev: SessionEventInput): Promise<void> {
    const sessionId = this.sessionId;
    if (!sessionId) return;
    const generation = this.generation;
    const redacted = redactSessionEventInput(ev);
    try {
      await this.transport.postEvent(sessionId, redacted);
    } catch (error) {
      if (generation === this.generation && sessionId === this.sessionId) this.notifyGap();
      // best-effort mirror — see doc comment above. A 404 means the relay forgot the session.
      if (classifyRelayError(error) === "404") this.handleGone(sessionId, generation, "404");
    }
  }

  /** Mirror a governance approval-request (governance.ts's require-approval
   * GateResult) up to the companion so it can approve/reject remotely. */
  emitApprovalRequest(actionId: string, kind: string, dialogText: string): Promise<void> {
    return this.post({ type: "approval-request", actionId, kind, dialogText });
  }

  /** Mirror a chunk of terminal/agent output (base64, bounded). */
  emitOutput(text: string): Promise<void> {
    return this.post({ type: "output", textB64: toBase64(text) });
  }

  /** Mirror a redacted audit-ledger line (governance.ts's AuditEntry summary). */
  emitAudit(summary: string): Promise<void> {
    return this.post({ type: "audit", summary });
  }

  /** Mirror a redacted agent-turn summary — never the raw transcript. */
  emitAgentTurn(summary: string): Promise<void> {
    return this.post({ type: "agent-turn", summary });
  }

  /**
   * v2: tell the phone the computer's current turn (`null`: none open). Only with receipts ON. Posted one at a time and
   * only the latest value is kept while one is on its way, so an older turn can never arrive after a newer one.
   */
  emitTurn(turnId: string | null): void {
    if (!this.options.receipts || !this.sessionId) return;
    this.turnNext = { turnId };
    if (this.turnSending) return;
    this.turnSending = true;
    this.track(async () => {
      try {
        while (this.turnNext) {
          const next = this.turnNext; this.turnNext = null;
          if (next.turnId === this.turnLast) continue;
          this.turnLast = next.turnId;
          await this.post({ type: "turn", turnId: next.turnId });
        }
      } finally { this.turnSending = false; }
    });
  }

  /** Mirror the session's lifecycle state. */
  setStatus(state: SessionEventState): Promise<void> {
    return this.post({ type: "status", state });
  }
}

function toBase64(s: string): string {
  const bytes = new TextEncoder().encode(s);
  if (typeof btoa === "function") {
    let binary = "";
    for (const b of bytes) binary += String.fromCharCode(b);
    return btoa(binary);
  }
  return Buffer.from(bytes).toString("base64");
}

// ── governance bridging (observation, safe direction active) ────────────

/**
 * Decorate a Governance so every require-approval gate result ALSO mirrors
 * an approval-request event to the companion, and every settle() ALSO
 * mirrors an audit line. Everything else (auto-allow, deny, approve,
 * reject, consume, recent, policy) passes straight through to `gov`
 * unchanged — this is an OBSERVATION layer, not a new decision surface.
 *
 * reject() is intentionally NOT overridden here, and approve() only COUNTS who is awaiting it (BRA-228: a
 * companion approve must not run while a locally started confirm is open); it never decides anything. When a
 * companion `approve`/`reject` ControlCommand arrives, RelayBridge calls
 * `handlers.onApprove`/`onReject` (see BridgeHandlers), and THAT wiring
 * (headed, out of this slice) is what calls `gov.approve`/`gov.reject` —
 * using the race-safe `resolveApproval`/`resolveRejection` helpers below.
 *
 * FIRE-AND-FORGET MIRROR (adversarial review P2-2): `request()`/`settle()`
 * do NOT await the relay emit — the companion mirror is observability, not
 * part of the LOCAL governance decision. A relay that is TCP-connected but
 * never answers (the AbortController timeout in relay-transport.ts only
 * fires after its own bound) must not freeze every governed action in the
 * app behind a network round-trip that has nothing to do with whether the
 * action itself may proceed. Both emits are wrapped in `.catch(() => {})`
 * on top of RelayBridge's own internal swallow (defense-in-depth against a
 * synchronous throw before that internal try/catch is reached) — a lost
 * mirror event is an acceptable, silent degradation; a frozen approval gate
 * is not.
 */
export function bridgeGovernance(gov: Governance, bridge: RelayBridge, now: () => number = Date.now): MirroringGovernance {
  // actionId → when it was mirrored (BRA-228: a companion decision may only touch a request THIS bridge showed, and only while it can still be approved).
  const mirrored = new Map<string, { at: number; reason: string }>();
  // A question asked of the host anew has a new id; the phone may still hold the card with the old one.
  const renewed = new Map<string, { to: string; quiet: boolean }>();
  const declined = new Set<string>(); // requests the phone said no to
  const trim = (c: Map<string, unknown> | Set<string>) => { if (c.size > 512) c.delete(c.keys().next().value!); };
  let generation = 0;
  const inFlight = new Set<string>(); // companion approves whose native confirm is open
  // approves (any caller: the desk's own click goes through deps.gov = this decorator) still awaiting governance. The
  // Rust host drops the pending record BEFORE it awaits the native confirm, so while a locally started confirm is
  // open a companion approve would throw "no pending action" and, once forgotten, leave a phone reject with nothing
  // to reach (Codex P2). Such an approve is "waiting" instead: the request stays answerable and a reject lands.
  const approving = new Map<string, number>();
  /** Questions for which the host is being asked anew right now: a yes is on its way already. */
  const renewing = new Set<string>();
  const observePrepared: NonNullable<Governance["observePrepared"]> = (result, detail) => {
    if (result.decision !== "require-approval" || mirrored.has(result.actionId)) return;
    mirrored.set(result.actionId, { at: now(), reason: result.reason });
    trim(mirrored);
    // Only action identity/kind and the existing sanitized summary are mirrored.
    // No renderer args/environment and no second governance request or grant.
    void bridge.emitApprovalRequest(result.actionId, result.kind, detail?.summary ?? `${result.kind} requires approval`).catch(() => {});
  };
  return {
    ...gov,
    /** Age in ms of a request this bridge mirrored, or null when it never mirrored it (or it was settled/forgotten). */
    mirroredAgeMs(actionId: string): number | null {
      const seen = mirrored.get(actionId);
      return seen === undefined ? null : Math.max(0, now() - seen.at);
    },
    /**
     * The request a card on the phone stands for now. A no reaches the question however often the host was asked anew.
     * A yes does so only where the phone was not given a newer card: that one is to be read first.
     */
    currentId(actionId: string, choice: "approve" | "reject"): string {
      let id = actionId;
      for (let next = renewed.get(id); next && (choice === "reject" || next.quiet); next = renewed.get(id)) id = next.to;
      return id;
    },
    declineMirrored(actionId: string): void { declined.add(actionId); trim(declined); },
    declined: actionId => declined.has(actionId),
    renewing(actionId, on) { if (on) renewing.add(actionId); else renewing.delete(actionId); },
    /** Stop treating a request as answerable from the companion (settled). */
    forgetMirrored(actionId: string): void { mirrored.delete(actionId); },
    claimApproval(actionId: string): boolean { if (inFlight.has(actionId) || approving.has(actionId) || renewing.has(actionId)) return false; inFlight.add(actionId); return true; },
    async approve(actionId: string, origin?: DecisionOrigin) {
      // The companion path claims `inFlight` first and then lands here too; a count keeps overlapping approves apart.
      approving.set(actionId, (approving.get(actionId) ?? 0) + 1);
      try {
        const grant = await gov.approve(actionId, origin);
        // The desk's own approve got its grant: the request is settled. Forget it so a LATE phone reply is refused with a
        // visible line instead of being answered as a fresh reject (#54 review D1). A companion approve holds `inFlight`
        // and settles the request itself in companionApprove, so it is left alone here; a failed approve forgets nothing.
        if (!inFlight.has(actionId)) mirrored.delete(actionId);
        return grant;
      } finally {
        const left = (approving.get(actionId) ?? 1) - 1;
        if (left <= 0) approving.delete(actionId); else approving.set(actionId, left);
      }
    },
    releaseApproval(actionId: string): void { inFlight.delete(actionId); },
    observePrepared(result, detail) {
      try { gov.observePrepared?.(result, detail); } catch { /* observation cannot block local authority */ }
      observePrepared(result, detail);
    },
    async invalidate() {
      generation++;
      mirrored.clear();
      renewed.clear();
      await gov.invalidate();
    },
    async request(kind, detail, renews) {
      const started = generation;
      const result = await gov.request(kind, detail);
      if (started !== generation) return result;
      if (renews && declined.has(renews.actionId)) {
        // The phone said no while the host was asked: no second card for it, and the no holds for the new request too.
        if (result.decision === "require-approval") {
          renewed.set(renews.actionId, { to: result.actionId, quiet: true }); trim(renewed);
          declined.add(result.actionId); trim(declined);
        }
        return result;
      }
      if (renews) {
        const before = mirrored.get(renews.actionId);
        // The phone shows this very question already. Another answer of the host is another question.
        const quiet = renews.quiet && before?.reason === result.reason;
        if (result.decision === "require-approval") {
          renewed.set(renews.actionId, { to: result.actionId, quiet });
          trim(renewed);
          if (quiet) { mirrored.set(result.actionId, { at: now(), reason: result.reason }); trim(mirrored); }
        }
        mirrored.delete(renews.actionId);
      }
      observePrepared(result, detail);
      return result;
    },
    async settle(kind, outcome, detail) {
      await gov.settle(kind, outcome, detail);
      const suffix = detail?.summary ? ` — ${detail.summary}` : "";
      void bridge.emitAudit(`${kind}: ${outcome}${suffix}`).catch(() => {});
    },
  };
}

// ── native-dialog vs companion-approve race (modeled + tested, not wired) ─

/**
 * Race-safe approval resolution. governance.ts's `approve()` is NOT
 * idempotent by itself: calling it on an actionId that is no longer
 * pending (already approved/rejected by whoever got there first) THROWS
 * ("no pending action for that id") rather than returning a safe no-op.
 * Once a companion `approve` command is wired to a live gate alongside the
 * app's own native approval dialog, BOTH can try to resolve the SAME
 * actionId — this wraps that race into "first resolver wins, the loser is
 * a safe no-op" instead of an unhandled throw.
 *
 * NOT wired to a live gate in this slice — this is the tested CORE
 * primitive a future headed session's BridgeHandlers.onApprove should call.
 */
export async function resolveApproval(
  gov: Governance,
  actionId: string,
  origin?: DecisionOrigin,
): Promise<{ resolved: true; token: string } | { resolved: false }> {
  try {
    const { token } = await gov.approve(actionId, origin);
    return { resolved: true, token };
  } catch {
    return { resolved: false };
  }
}

/**
 * reject()'s governance.ts backends are ALREADY a safe no-op on an
 * unknown/already-resolved actionId (`if (!rec) return;` — no throw). This
 * wrapper exists only so BridgeHandlers wiring can treat approve/reject
 * identically (both return without throwing, first-resolver-wins).
 */
export async function resolveRejection(gov: Governance, actionId: string, origin?: DecisionOrigin): Promise<void> {
  await gov.reject(actionId, origin);
}

// ── BRA-228: companion decisions bound to the request they answer ────────────

/** A governance gate that remembers which approvals it showed to the companion. */
export type MirroringGovernance = Governance & {
  mirroredAgeMs(actionId: string): number | null;
  forgetMirrored(actionId: string): void;
  currentId(actionId: string, choice: "approve" | "reject"): string;
  /** The phone said no to this request (see `Governance.declined`). */
  declineMirrored(actionId: string): void;
  /** One approve at a time per request: true if this call took the slot. */
  claimApproval(actionId: string): boolean;
  releaseApproval(actionId: string): void;
};

/**
 * How long one request of the host is good: its `APPROVAL_DIALOG_TIMEOUT` (120 s). The question in the app may stand
 * longer; before a yes acts, it then makes a new request (`gateForToken`).
 */
export const APPROVAL_LIFETIME_MS = 120_000;

/** What a waiting approval modal is told when the companion (or a timer) decides for it. */
export interface CompanionOutcome { approved: boolean; token?: string; expired?: boolean; notConfirmed?: boolean; phone?: PhoneYes }

/** What became of a yes from the phone to a question that waits. `waits`: the question stands again. */
export type PhoneYesResult = "approved" | "not-confirmed" | "waits" | "refused";
/** A yes from the phone on its way through the gate of the app. */
export interface PhoneYes {
  /** Is the companion that sent it still the live one? */
  owns(): boolean;
  tell(result: PhoneYesResult): void;
}

/** Settles an open question. `waits`: it stands until a person decides, and the gate itself asks the host. */
export type SettleApproval = ((o: CompanionOutcome) => void) & { waits?: boolean };

export interface CompanionDecisionEnv {
  gov: Governance;
  /** Age of a request this bridge mirrored (see `MirroringGovernance`), null = never mirrored / already settled. */
  ageMs(actionId: string): number | null;
  forget(actionId: string): void;
  /** The request a card on the phone stands for now (see `MirroringGovernance.currentId`). */
  current?(actionId: string, choice: "approve" | "reject"): string;
  /** Remember a no from the phone (see `Governance.declined`). */
  decline?(actionId: string): void;
  /** Mark an approve as in flight (its native confirm is open); false when one already is. */
  claim(actionId: string): boolean;
  release(actionId: string): void;
  /** Is this bridge still the live companion (not switched off / replaced)? */
  owns(): boolean;
  open: Map<string, SettleApproval>;
  /** A redacted line for the phone; failures are swallowed by the caller. */
  audit(text: string): void;
  t(key: string): string;
}

export type CompanionDecisionResult = "approved" | "rejected" | "refused" | "expired" | "not-confirmed" | "waiting";

/**
 * A companion `approve` (MOB-01, desktop). It never replaces the local approval: it only STARTS the
 * host's native confirm dialog for a request this bridge showed (the human still has to click Allow there —
 * "Phone approval alone is enough" is a D3 decision, signed and device-bound). Every refusal is told to the
 * phone, nothing is silent, and nothing ran unless the native dialog returned a token:
 * - unknown / already settled / replayed id → refused;
 * - a question that waits for a person takes the way of a yes at the desk (`gateForToken`): the host is asked anew when
 *   its request is too old, and a window that closed by itself is no answer: the question stands and the phone is told;
 * - any other request older than the host's approval lifetime → rejected as expired, no dialog opens;
 * - any other native dialog denied, dismissed or timed out (no token) → "not confirmed", the waiting modal is rejected;
 * - approved but nothing is waiting for the grant → refused (an unusable grant is never left dangling).
 */
export async function companionApprove(env: CompanionDecisionEnv, card: string): Promise<CompanionDecisionResult> {
  const actionId = env.current?.(card, "approve") ?? card;
  const age = env.ageMs(actionId);
  if (age === null) { env.audit(env.t("companion.refusedUnknown")); return "refused"; }
  // Idempotent: while a yes for it is on its way (a double tap, a re-delivered command, a click at the desk) another one
  // changes nothing, however old the request; it stays answerable, so that a phone reject still reaches it.
  if (!env.claim(actionId)) { env.audit(env.t("companion.waitingHere")); return "waiting"; }
  try {
    const question = env.open.get(actionId);
    if (question?.waits) {
      env.audit(env.t("companion.waitingHere"));
      const result = await new Promise<PhoneYesResult>(tell => question({ approved: true, phone: { owns: () => env.owns(), tell } }));
      env.forget(actionId);
      if (!env.owns()) return "refused";
      if (env.gov.declined?.(env.current?.(card, "reject") ?? card)) return "rejected"; // a no came while the window was open
      if (result === "approved") env.audit(env.t("companion.approvedHere"));
      else if (result === "waits") env.audit(env.t("companion.stillWaits"));
      else if (result === "not-confirmed") env.audit(env.t("companion.notConfirmed"));
      else env.audit(env.t("companion.refusedUnknown"));
      return result === "waits" ? "waiting" : result;
    }
    if (age >= APPROVAL_LIFETIME_MS) {
      env.forget(actionId);
      try { await env.gov.reject(actionId, "phone"); } catch { /* already gone */ } // the phone's approve is what ended it
      env.open.get(actionId)?.({ approved: false, expired: true });
      env.audit(env.t("companion.refusedExpired"));
      return "expired";
    }
    env.audit(env.t("companion.waitingHere"));
    const r = await resolveApproval(env.gov, actionId, "phone"); // BRA-251: the ledger line says the phone started it
    // The companion was switched off while the native confirm was open: the request is no longer ours to answer.
    if (!env.owns()) return "refused";
    // A reject (phone or local) settled it while the native confirm was open: nothing to hand out.
    if (env.ageMs(actionId) === null) return "rejected";
    env.forget(actionId);
    if (!r.resolved) { env.audit(env.t("companion.refusedUnknown")); return "refused"; }
    if (!r.token) {
      env.open.get(actionId)?.({ approved: false, notConfirmed: true });
      env.audit(env.t("companion.notConfirmed"));
      return "not-confirmed";
    }
    const settle = env.open.get(actionId);
    if (!settle) { env.audit(env.t("companion.noLocalRequest")); return "refused"; }
    settle({ approved: true, token: r.token });
    env.audit(env.t("companion.approvedHere"));
    return "approved";
  } finally { env.release(actionId); }
}

/** A companion `reject`: the safe direction, but still only for a request this bridge showed. */
export async function companionReject(env: CompanionDecisionEnv, card: string): Promise<CompanionDecisionResult> {
  const actionId = env.current?.(card, "reject") ?? card;
  if (env.ageMs(actionId) === null) { env.audit(env.t("companion.refusedUnknown")); return "refused"; }
  env.forget(actionId);
  env.decline?.(actionId);
  await resolveRejection(env.gov, actionId, "phone");
  env.open.get(actionId)?.({ approved: false });
  return "rejected";
}
