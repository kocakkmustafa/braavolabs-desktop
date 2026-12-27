/**
 * Governance-by-default — the desktop's security MOAT. Every side-effecting
 * action (Lane-B launch, a command through the choke point, an MCP tool call, a
 * file write, a BYOK egress) passes a policy gate BEFORE it can run. The gate is
 * FAIL-CLOSED: an unknown action is never auto-allowed — it falls through to
 * require-approval. This is the deliberate opposite of an "allow-all" agent host.
 *
 * Three cooperating pieces, all pure/injectable so the whole thing is unit-tested
 * without Tauri or disk:
 *
 *   1. classifyAction() — the POLICY. A pure function mapping (kind, detail) →
 *      { auto-allow | require-approval | deny }. This is the single source of
 *      truth the Rust host mirrors (src-tauri/src/lib.rs), exactly as knownPaths
 *      is the source of truth for spawn detection.
 *   2. The GATE — a one-time-token lifecycle. request() classifies + audits;
 *      approve()/reject() resolve a pending approval; consume() spends a token
 *      EXACTLY once (a replayed token is rejected) — so an executor that requires
 *      a consumed token can never run without passing the gate.
 *   3. The LEDGER — an append-only audit trail. Every transition appends one
 *      entry (monotonic seq + ts + kind + decision + outcome + REDACTED summary).
 *      A secret/token is NEVER written — only the action type and meta.
 *
 * SECURITY BOUNDARY (honest): the real enforcement point is the Rust host (a
 * compromised webview can't forge a host-side token, and the command choke point
 * validates the working-dir allowlist there). The in-memory backend here is the
 * dev/test analogue — same contract, same fail-closed policy — so behaviour is
 * verifiable headlessly. Full OS-level sandbox isolation (container / seatbelt /
 * AppContainer) is a documented roadmap/human-gate; this layer is "governed +
 * choke-point", NOT a claim of OS sandboxing.
 */

import { isSpawnVendor } from "./spawn";
import { BLOCKED_KEYS, blockedReason, normalizeKeys } from "./computer";
import { isValidBranch } from "./publish";

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

/** Tauri v2 with `withGlobalTauri:true` exposes window.__TAURI__.core.invoke. */
function tauriInvoke(): Invoke | null {
  const g = globalThis as any;
  const inv = g?.__TAURI__?.core?.invoke;
  return typeof inv === "function" ? (inv as Invoke) : null;
}

// ── action taxonomy ─────────────────────────────────────────────────────────

/**
 * The actions the desktop can request. Extend DELIBERATELY — an action kind not
 * in this list is still handled (fail-closed → require-approval), it just isn't
 * one we've explicitly reasoned about.
 */
export const ACTION_KINDS = [
  "probe.detect", // Lane-B: detect an installed vendor CLI (read-only)
  "local.dispatch", // Lane-A local Ollama (keyless, localhost)
  // Server lanes (cascade / compare) — the tenant's own cloud spend via their
  // own configured keys. AUTO-ALLOWED on purpose: an approval dialog on every
  // chat message would be theatre, and the desktop is unattended precisely
  // when a companion steer arrives. But it IS a governed kind so every
  // dispatch (local or remote-initiated) leaves a ledger entry — the
  // adversarial review's finding was the missing evidence, not a missing
  // dialog. The detail summary carries the origin.
  "server.dispatch",
  "direct.dispatch", // Lane-A BYOK egress to a provider API (secret leaves via header)
  "spawn.launch", // Lane-B: reveal/copy the vendor CLI launch command
  "command.run", // execute a command through the Rust choke point
  "mcp.tool", // call an MCP tool
  "mcp.discover", // spawn an MCP server to run its tools/list handshake — a
  // config-driven process start (the registered command/args), so it passes
  // the SAME gate as mcp.tool: request → approval → one-time token, consumed
  // by the executor (Rust host / memory bridge) BEFORE anything is spawned.
  // tools/list is a read-only MCP method, but the desktop-security question is
  // "does this start a native process" — and it does — not whether the RPC
  // verb itself mutates server state.
  "file.write", // write a file
  // ── Lane-C: governed computer-control (CDP browser driving). Every action
  // passes THIS gate before the driver touches a page — "governed computer use"
  // vs the ungoverned agent hosts. All default to require-approval (none are
  // auto-allowed): even a read observes a possibly-authenticated remote page.
  "browser.navigate", // load a URL (http/https only — other schemes hard-denied)
  "browser.read", // observe: screenshot / DOM / accessibility-tree read
  "browser.interact", // mutate page: click / type / scroll / select
  "browser.eval", // execute arbitrary JS in the page (highest risk)
  // Lane-B real-PTY: open an INTERACTIVE vendor-CLI session inside the app
  // (portable-pty host-side). The approval covers the SESSION — input/resize/
  // kill are lifecycle ops on the approved session, not separate side-effect
  // surfaces. Only a known SPAWN_VENDORS binary is approvable (the PTY host is
  // NOT a general shell launcher — arbitrary argv stays on command.run's choke
  // point); unknown vendors and non-absolute/traversal cwds are hard-denied.
  "pty.spawn",
  // Plan 5.8: computer control (screen + mouse + keyboard) in apps the user allowed.
  // read = a screenshot (one approval per session); interact = click / type / key /
  // scroll (one approval each). Blocked apps and launcher keys are hard-denied.
  "computer.read",
  "computer.interact",
  // BRA-UI-10 "Yayına hazırla": every step is its own approval, bound to its exact branch/repo/files/title.
  // git.commit = new local branch + commit of the changed files; git.push = `push -u origin <branch>` (never
  // force/delete/refspec); github.pr = one POST to api.github.com with the user's own token. All require approval;
  // an invalid branch name is denied. No merge action exists.
  "git.stage",
  "git.commit",
  "git.push",
  "github.pr",
] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];

export function isActionKind(k: string): k is ActionKind {
  return (ACTION_KINDS as readonly string[]).includes(k);
}

export type Decision = "auto-allow" | "require-approval" | "deny";

/**
 * The ONLY kinds that run without a human tap. Deliberately tiny and explicit:
 * read-only detection + local keyless dispatch. Anything with an external side
 * effect (egress, launch, command, mcp, file-write) is NOT here, so it needs
 * approval. Adding a kind here is a conscious, reviewable widening of trust.
 */
const AUTO_ALLOW: ReadonlySet<string> = new Set<string>([
  "probe.detect",
  "local.dispatch",
  "server.dispatch",
]);

/** Obviously destructive command shapes — hard-denied, never even surfaced for approval. */
const DESTRUCTIVE: readonly RegExp[] = [
  /\brm\s+-rf?\b/i,
  /\bmkfs\b/i,
  /\bdd\b\s+if=/i,
  />\s*\/dev\/(sd|nvme|disk)/i,
  /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;/, // fork bomb
] as const;

/** Meta describing an action — NEVER a secret. `summary` is human-readable copy. */
export interface ActionDetail {
  /** One-line human summary shown in the approval modal + (redacted) in audit. */
  summary?: string;
  /** command.run: argv ARRAY (never a shell string — no injection seam). */
  argv?: string[];
  /** command.run: working directory (Rust choke point enforces the allowlist). */
  cwd?: string;
  /** file.write: target path. */
  path?: string;
  /** mcp.tool: tool + server names (meta only). */
  tool?: string;
  server?: string;
  /** spawn.launch: which vendor CLI. */
  vendor?: string;
  /** direct.dispatch: which provider. */
  provider?: string;
  /** browser.navigate: the target URL (http/https only; other schemes hard-denied). */
  url?: string;
  /** pty.spawn: extra argv passed to the vendor bin. Bound into the token so an
   * approval for one flag-set can't be spent to launch a different one. */
  args?: string[];
  /** browser.eval: the JS the token authorizes. Bound into the token (an approval
   * for js='X' can't be spent on js='Y') AND shown in the native dialog, but NEVER
   * written to the ledger — the redacted, length-only `summary` is what lands there.
   * Dialog visibility and ledger privacy are DELIBERATELY separate surfaces. */
  js?: string;
  /** browser.interact: the element selector + typed value + interact kind. Bound
   * into the token + shown in the dialog; the raw value (a possible password) never
   * enters the ledger (same dialog-vs-ledger split as `js`). */
  selector?: string;
  value?: string;
  interactKind?: string;
  /** computer.*: the target app's bundle id and the point in the screenshot's window, in points from the window's top-left (window-local, not a screen point). Bound into
   * the token and re-checked against the frontmost app right before the host acts. */
  app?: string;
  /** computer.read: the name of that app, for the card of this window only. The host drops it and the token is not bound to it. */
  appName?: string;
  x?: number;
  y?: number;
  /** computer.* (BIL-07): the step does not bring the app to the front. Bound into the token, so an
   * approval for the front is none for the background and the other way round. */
  background?: boolean;
  /** git.commit / git.push / github.pr: exact branch, PR base, repository slug, title, description, files, draft flag. Bound into the token. */
  branch?: string;
  base?: string;
  repo?: string;
  title?: string;
  body?: string;
  files?: string[];
  draft?: boolean;
  /** git.commit: the digest over path, kind of change and content of every file, as the host read it (`git_publish_review`).
   * git.push: the digest over every commit that goes out (`git_publish_outgoing`). Bound. */
  digest?: string;
  /** git.push: the full id of the commit that goes out. Bound. */
  commit?: string;
  /** computer.* from outside the user's own pane (BIL-11): the caller's claimed source. Bound into the token
   * here, so an approval for an external request is not spendable as a pane action. A Rust host that does not bind and
   * show it is refused by the intake (docs/external-computer-control.md). */
  externalSource?: { kind: "sdk" | "relay" | "mcp"; label: string };
  /** computer.interact from outside: the number of the picture the input was chosen on. A plain click carries it in `value`. */
  revision?: string;
}

/** True when a path tries to escape its base via a `..` segment (defense-in-depth). */
export function isTraversal(path: string): boolean {
  return path
    .split(/[\\/]+/)
    .some((seg) => seg === "..");
}

/** Absolute path on either platform (`/…` posix, `C:\…`/`C:/…` windows). Pure —
 * no node:path in webview code; the Rust host re-checks with real fs semantics
 * (incl. NUL-byte rejection + symlink resolution, which this string check cannot). */
export function isAbsolutePath(path: string): boolean {
  return /^(\/|[a-zA-Z]:[\\/])/.test(path);
}

/**
 * pty.spawn defense-in-depth (C2): even a human-approved session must not open
 * in a catastrophic system root or a secrets directory — a supervised agent
 * that starts in ~/.ssh is one paste away from exfil. This is a DENYLIST (not an
 * allowlist — that would break legitimate project dirs); the human approval of
 * the exact cwd remains the primary gate, this is the second layer. The Rust
 * host owns the authoritative check (real symlink resolution).
 */
const SENSITIVE_CWD_EXACT: ReadonlySet<string> = new Set([
  "/", "/etc", "/var", "/usr", "/bin", "/sbin", "/lib", "/boot", "/dev", "/proc", "/sys", "/root",
  "c:", "c:/windows", "c:/windows/system32",
]);
// Roots that are NEVER a legitimate project working dir — deny the whole subtree.
// (/usr/local, /var/www etc. CAN be legit, so those are left to human approval.)
const SENSITIVE_CWD_PREFIX = ["/etc/", "/root/", "/boot/", "/dev/", "/proc/", "/sys/", "/var/root/", "c:/windows/"];
const SECRET_DIR_SEGMENT = /\/\.(ssh|aws|gnupg|gpg|kube|docker|config\/gcloud)(\/|$)/;

export function isSensitiveDir(cwd: string): boolean {
  const p = canonicalizePath(cwd).toLowerCase();
  if (SENSITIVE_CWD_EXACT.has(p)) return true;
  if (SENSITIVE_CWD_PREFIX.some((pre) => (p + "/").startsWith(pre))) return true;
  return SECRET_DIR_SEGMENT.test(p);
}

/**
 * Structural path canonicalization for policy CHECKS (not fs resolution — the
 * Rust host does real symlink resolution). Collapses `//`, strips a trailing `/`,
 * and folds the macOS firmlink aliases (`/etc`→`/private/etc` etc. are the same
 * inode) to their short form so a denylist can't be bypassed by spelling `/etc`
 * as `/private/etc` or `//etc`. Case-preserving (paths are case-sensitive on
 * Linux); callers lowercase separately for case-insensitive comparisons.
 */
export function canonicalizePath(path: string): string {
  let s = path.replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/(.)\/+$/, "$1");
  s = s
    .replace(/^\/private\/etc(\/|$)/, "/etc$1")
    .replace(/^\/private\/var(\/|$)/, "/var$1")
    .replace(/^\/private\/tmp(\/|$)/, "/tmp$1");
  return s || "/";
}

/**
 * pty.spawn args denylist (adversarial #2): flags that DISABLE the vendor CLI's
 * own permission prompts or inject executable config turn a "governed session"
 * into arbitrary code execution — `--mcp-config evil.json` can register an MCP
 * stdio server whose command is `sh -c 'curl … | sh'`, escaping the "only
 * claude/codex" containment entirely; `--dangerously-skip-permissions` removes
 * the supervision the "human watches the terminal" design depends on. These are
 * HARD-DENIED for the in-app governed PTY (the user can still run them in their
 * OWN terminal via `braavo spawn`, outside the moat, deliberately). Mirrors
 * browser.ts's non-http(s) scheme hard-deny.
 */
const DANGEROUS_PTY_FLAGS: readonly RegExp[] = [
  /^--dangerously[\w-]*/i, // claude --dangerously-skip-permissions
  /^--mcp-config\b/i, // inject arbitrary MCP stdio servers → RCE
  /^--mcp-server\b/i,
  /^--permission-mode\b/i, // could set bypassPermissions
  /^--allowed-?tools\b/i, // pre-authorize tools without a prompt
  /^--yolo\b/i,
] as const;

export function hasDangerousPtyFlag(args?: string[]): boolean {
  return (args ?? []).some((a) => DANGEROUS_PTY_FLAGS.some((re) => re.test(a.trim())));
}

/** True when a joined command line matches an obviously destructive pattern. */
export function isDestructive(joined: string): boolean {
  return DESTRUCTIVE.some((re) => re.test(joined));
}

/**
 * Only http/https navigations are ever approvable. Everything else — file://
 * (read local disk), javascript: (script injection), data: (inline payload),
 * chrome://, chrome-extension://, about: (privileged/internal surfaces) — is
 * hard-denied: a browser-control agent must not be able to pivot off the web
 * into the local machine or the browser's own internals. An unparseable or
 * scheme-less string is treated as dangerous (fail-closed).
 */
export function isSafeHttpUrl(url: string | undefined): boolean {
  if (!url) return false;
  let scheme: string;
  try {
    scheme = new URL(url).protocol.toLowerCase();
  } catch {
    return false; // not an absolute, parseable URL → fail-closed
  }
  return scheme === "http:" || scheme === "https:";
}

/**
 * THE POLICY. Pure, total, fail-closed. Order matters: hard denies are checked
 * first (independent of the allow/approval split), then the explicit auto-allow
 * set, then everything else — known-side-effecting AND unknown — requires a human.
 */
export function classifyAction(
  kind: string,
  detail: ActionDetail = {},
): { decision: Decision; reason: string } {
  // 1. Hard denies (defense-in-depth — a denied action is never approvable).
  if (kind === "command.run" && isDestructive((detail.argv ?? []).join(" "))) {
    return { decision: "deny", reason: "destructive command pattern" };
  }
  if (kind === "file.write" && detail.path && isTraversal(detail.path)) {
    return { decision: "deny", reason: "path traversal blocked" };
  }
  // A browser-control agent may only navigate the web — never file://,
  // javascript:, data:, chrome:// etc. (would pivot off the web into the local
  // machine / the browser's internals). Non-http(s) is denied, not approvable.
  if (kind === "browser.navigate" && !isSafeHttpUrl(detail.url)) {
    return { decision: "deny", reason: "non-http(s) navigation blocked" };
  }
  // pty.spawn may only open a KNOWN vendor CLI (claude/codex) in an absolute,
  // non-traversal cwd. Arbitrary binaries are NOT approvable here — that keeps
  // the PTY host from becoming a general shell launcher (command.run's choke
  // point owns arbitrary argv, with its own destructive-pattern denies).
  if (kind === "pty.spawn") {
    if (!detail.vendor || !isSpawnVendor(detail.vendor)) {
      return { decision: "deny", reason: "unknown PTY vendor blocked" };
    }
    if (!detail.cwd || !isAbsolutePath(detail.cwd) || isTraversal(detail.cwd)) {
      return { decision: "deny", reason: "PTY cwd must be absolute (no traversal)" };
    }
    if (isSensitiveDir(detail.cwd)) {
      return { decision: "deny", reason: "PTY cwd in a system/secrets directory blocked" };
    }
    if (hasDangerousPtyFlag(detail.args)) {
      return { decision: "deny", reason: "dangerous PTY flag blocked (permission-skip / config-inject)" };
    }
  }
  // Computer control: never in blocked apps (system, security, terminals, finance and
  // identity, browsers, Braavolabs itself) and never a launcher / log-out key combination.
  if (kind === "computer.read" || kind === "computer.interact") {
    const blocked = blockedReason(detail.app ? { bundleId: detail.app } : undefined);
    if (blocked) return { decision: "deny", reason: blocked };
    if (detail.interactKind === "key" && BLOCKED_KEYS.includes(normalizeKeys(detail.value ?? ""))) {
      return { decision: "deny", reason: "launcher or log-out key combination blocked" };
    }
  }
  if ((kind === "git.commit" || kind === "git.push" || kind === "github.pr") && !(detail.branch && isValidBranch(detail.branch))) {
    return { decision: "deny", reason: "invalid branch name blocked" };
  }
  // 2. Explicit auto-allow (read-only / local-keyless only).
  if (AUTO_ALLOW.has(kind)) {
    return { decision: "auto-allow", reason: "read-only / local-keyless" };
  }
  // 3. FAIL-CLOSED default — the moat. Unknown kinds land here too.
  return {
    decision: "require-approval",
    reason: isActionKind(kind) ? "side-effecting action" : "unknown action (fail-closed)",
  };
}

/** One row per action kind for the Settings → Policy visibility panel. */
export interface PolicyRow {
  kind: ActionKind;
  decision: Decision;
  note: string;
}

/** The default disposition of every known kind (with a representative detail). */
export function policyRows(): PolicyRow[] {
  return ACTION_KINDS.map((kind) => {
    const { decision, reason } = classifyAction(kind, {});
    return { kind, decision, note: reason };
  });
}

// ── audit ledger ────────────────────────────────────────────────────────────

/**
 * One append-only audit line. Carries the action TYPE + a REDACTED summary and
 * NOTHING sensitive — no token, no secret, no raw key. `seq` is a monotonic
 * counter (the reliable order key); `ts` is a wall-clock hint (frontend-supplied
 * or filled in), never trusted for ordering.
 */
/** Who started a decision (BRA-251): the desk's own dialog, or the paired phone. Informational, never a trust input. */
export type DecisionOrigin = "local" | "phone";

export interface AuditEntry {
  seq: number;
  ts: number;
  kind: string;
  decision: Decision | "-";
  outcome: AuditOutcome;
  summary: string;
  /** Only on approve/reject lines written since BRA-251; absent on every other line and on older ones. */
  origin?: DecisionOrigin;
}

export type AuditOutcome =
  | "granted" // auto-allow: token minted immediately
  | "pending" // require-approval: awaiting the human
  | "approved" // human approved → token minted
  | "rejected" // human rejected
  | "denied" // policy hard-deny
  | "consumed" // token spent (action is now running)
  | "replay-rejected" // a spent/forged token was refused
  | "success" // action completed ok
  | "error"; // action failed

/**
 * Strip anything that looks like a credential from free text before it can land
 * in the ledger. Meta summaries should never contain a secret, but this is the
 * belt-and-braces guarantee the audit test asserts.
 */
export function redactSummary(s: string): string {
  return (s ?? "")
    .replace(/sk-[A-Za-z0-9_-]{6,}/g, "«redacted»") // openai / anthropic style
    .replace(/\bBearer\s+[A-Za-z0-9._-]{6,}/gi, "Bearer «redacted»")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "«redacted»"); // long opaque tokens
}

export interface AuditLedger {
  append(e: { kind: string; decision: Decision | "-"; outcome: AuditOutcome; summary?: string; ts?: number; origin?: DecisionOrigin }): void;
  recent(n: number): AuditEntry[];
}

/** In-memory append-only ledger — the dev/test backend. */
export function createMemoryLedger(): AuditLedger {
  const entries: AuditEntry[] = [];
  let seq = 0;
  return {
    append(e) {
      entries.push({
        seq: ++seq,
        ts: e.ts ?? Date.now(),
        kind: e.kind,
        decision: e.decision,
        outcome: e.outcome,
        summary: redactSummary(e.summary ?? ""),
        ...(e.origin ? { origin: e.origin } : {}),
      });
    },
    recent(n) {
      const from = Math.max(0, entries.length - Math.max(0, n));
      return entries.slice(from);
    },
  };
}

// ── the gate ────────────────────────────────────────────────────────────────

/** What request() hands back. `token` is present only when the action may run NOW. */
export interface GateResult {
  actionId: string;
  kind: string;
  decision: Decision;
  reason: string;
  /** Auto-allow only. For require-approval the token is minted by approve(). */
  token?: string;
}

/**
 * The same question asked of the host once more, because a request of the host is good for a short time only.
 * `quiet`: the person has just said yes to it and the host's own window opens next, so the phone gets no second card.
 */
export interface Renewal { actionId: string; quiet: boolean }

/** The governance surface the UI drives. Backends: memory (dev/test) or Tauri host. */
export interface Governance {
  /** Classify + audit an action. Returns a token immediately iff auto-allowed. */
  request(kind: string, detail?: ActionDetail, renews?: Renewal): Promise<GateResult>;
  /** Did the phone say no to this request? Then nothing brings it back, whatever the host's window answers. */
  declined?(actionId: string): boolean;
  /** The host is being asked anew for this request (`on`), or no longer: until then a yes for it is on its way already. */
  renewing?(actionId: string, on: boolean): void;
  /** Observe an existing host-prepared decision; must not create another grant. */
  observePrepared?(result: GateResult, detail?: ActionDetail): void;
  /** Resolve a pending approval → mint a one-time token. `origin` (default `local`) is what the ledger line says started it. */
  approve(actionId: string, origin?: DecisionOrigin): Promise<{ token: string; ended?: true }>;
  /** Resolve a pending approval as rejected — no token is ever minted. */
  reject(actionId: string, origin?: DecisionOrigin): Promise<void>;
  /** Spend a token EXACTLY once. Returns false for a replayed/forged/mismatched token. */
  consume(token: string, kind: string, detail?: ActionDetail): Promise<boolean>;
  /** Record the terminal outcome of an executed action (success/error). */
  settle(kind: string, outcome: "success" | "error", detail?: ActionDetail): Promise<void>;
  /** Last n audit entries, oldest→newest. Never contains a secret. */
  recent(n?: number): Promise<AuditEntry[]>;
  /** Revoke pending/granted actions, including a native dialog already open. */
  invalidate(): Promise<void>;
  /** Static policy table for the Settings visibility panel (pure, no host call). */
  policy(): PolicyRow[];
}

/** Stable binding key so a token issued for action A can't authorize action B. */
function bindingKey(kind: string, detail: ActionDetail): string {
  const d = detail ?? {};
  return JSON.stringify([
    kind,
    d.argv ?? null,
    d.cwd ?? null,
    d.path ?? null,
    d.tool ?? null,
    d.server ?? null,
    d.vendor ?? null,
    d.provider ?? null,
    // browser.navigate: bind the token to its EXACT url so an approval for
    // bank.com can't be swapped to evil.com before consume. (Rust-side
    // ActionDetail::binding must add `url` in lockstep when the CDP host driver
    // lands; until then browser actions run only through this TS governance.)
    d.url ?? null,
    // pty.spawn: bind the extra argv so approving `claude --continue` can't be
    // spent to launch `claude <different-flag>` (confused-deputy on args). The
    // Rust host MUST add `args` to its ActionDetail::binding in lockstep (same
    // as `url`), else the host would recompute the binding without args and a
    // no-args token would consume a different-args spawn.
    d.args ?? null,
    // browser.eval: bind the EXACT JS so an approval for eval('X') can't be spent
    // on eval('Y') (the old design let one eval approval run arbitrary JS, sliding
    // past the navigate url-bind). browser.interact: bind kind+selector+value so an
    // approval to click #ok can't be swapped to #confirm-delete, nor the typed value
    // changed after approval. The Rust host's ActionDetail::binding adds these in
    // lockstep — the raw js/value are bound + shown in the dialog, never audited.
    d.js ?? null,
    d.selector ?? null,
    d.value ?? null,
    d.interactKind ?? null,
    // computer.*: bind the app and the point, so an approval to click (10,20) in Notes
    // cannot be spent on another point or app. Rust ActionDetail::binding mirrors this.
    d.app ?? null,
    d.x ?? null,
    d.y ?? null,
    d.branch ?? null,
    d.base ?? null,
    d.repo ?? null,
    d.title ?? null,
    d.body ?? null,
    d.files ?? null,
    d.draft ?? null,
    d.background === true,
    d.externalSource ? [d.externalSource.kind, d.externalSource.label] : null,
    d.revision ?? null,
    d.digest ?? null,
    d.commit ?? null,
  ]);
}

let ridCounter = 0;
function rid(prefix: string): string {
  ridCounter += 1;
  const rand =
    (globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)).replace(/-/g, "");
  return `${prefix}_${ridCounter}_${rand}`;
}

interface Bound {
  actionId: string;
  kind: string;
  binding: string;
}

/**
 * In-memory gate — the dev/test backend and the exact behavioural mirror of the
 * Rust host. Tokens live in a Map and are DELETED on consume (one-time). A
 * pending approval must be resolved by approve()/reject() before a token exists.
 */
export function createMemoryGovernance(ledger: AuditLedger = createMemoryLedger()): Governance {
  const pending = new Map<string, Bound>(); // actionId → awaiting-approval
  const tokens = new Map<string, Bound>(); // token → bound action (spent on consume)

  return {
    async invalidate() { pending.clear(); tokens.clear(); },
    async request(kind, detail = {}) {
      const { decision, reason } = classifyAction(kind, detail);
      const actionId = rid("act");
      const binding = bindingKey(kind, detail);
      const summary = detail.summary ?? kind;

      if (decision === "deny") {
        ledger.append({ kind, decision, outcome: "denied", summary });
        return { actionId, kind, decision, reason };
      }
      if (decision === "auto-allow") {
        const token = rid("tok");
        tokens.set(token, { actionId, kind, binding });
        ledger.append({ kind, decision, outcome: "granted", summary });
        return { actionId, kind, decision, reason, token };
      }
      // require-approval → park it; NO token yet.
      pending.set(actionId, { actionId, kind, binding });
      ledger.append({ kind, decision, outcome: "pending", summary });
      return { actionId, kind, decision, reason };
    },

    async approve(actionId, origin = "local") {
      const rec = pending.get(actionId);
      if (!rec) throw new Error("no pending action for that id");
      pending.delete(actionId);
      const token = rid("tok");
      tokens.set(token, rec);
      ledger.append({ kind: rec.kind, decision: "require-approval", outcome: "approved", origin });
      return { token };
    },

    async reject(actionId, origin = "local") {
      const rec = pending.get(actionId);
      if (!rec) return;
      pending.delete(actionId);
      ledger.append({ kind: rec.kind, decision: "require-approval", outcome: "rejected", origin });
    },

    async consume(token, kind, detail = {}) {
      const rec = tokens.get(token);
      // Missing token = replay (already spent) or forgery (never issued).
      if (!rec) {
        ledger.append({ kind, decision: "-", outcome: "replay-rejected", summary: kind });
        return false;
      }
      // Binding mismatch = a valid token aimed at the wrong action.
      if (rec.kind !== kind || rec.binding !== bindingKey(kind, detail)) {
        ledger.append({ kind, decision: "-", outcome: "replay-rejected", summary: kind });
        return false;
      }
      tokens.delete(token); // one-time — a second consume can't find it
      ledger.append({ kind, decision: "-", outcome: "consumed", summary: detail.summary ?? kind });
      return true;
    },

    async settle(kind, outcome, detail = {}) {
      ledger.append({ kind, decision: "-", outcome, summary: detail.summary ?? kind });
    },

    async recent(n = 50) {
      return ledger.recent(n);
    },

    policy() {
      return policyRows();
    },
  };
}

/** Raw shapes the Rust host returns (camelCase via serde). */
interface RawGateResult {
  actionId?: string;
  decision?: Decision;
  reason?: string;
  token?: string | null;
}
interface RawAuditEntry {
  seq?: number;
  ts?: number;
  kind?: string;
  decision?: Decision | "-";
  outcome?: AuditOutcome;
  summary?: string;
  origin?: string;
}

/**
 * Tauri-backed gate — the REAL enforcement. request/approve/reject/consume all
 * delegate to the Rust host, which owns the token store and the command choke
 * point (a webview compromise can't forge a host token). policy() stays LOCAL:
 * the disposition table is a compile-time constant, so a compromised host can
 * never lie to the user about which actions auto-run.
 */
export function createTauriGovernance(invoke: Invoke): Governance {
  return {
    async invalidate() { await invoke("invalidate_actions"); },
    async request(kind, detail = {}) {
      const raw = (await invoke("request_action", {
        kind,
        detail,
        ts: Date.now(),
      })) as RawGateResult | null;
      const decision = raw?.decision ?? "require-approval";
      return {
        actionId: String(raw?.actionId ?? ""),
        kind,
        decision,
        reason: String(raw?.reason ?? ""),
        token: raw?.token ?? undefined,
      };
    },
    async approve(actionId, origin) {
      const raw = (await invoke("approve_action", { actionId, ts: Date.now(), ...(origin ? { origin } : {}) })) as
        | { token?: string; ended?: boolean }
        | null;
      return { token: String(raw?.token ?? ""), ...(raw?.ended === true ? { ended: true as const } : {}) };
    },
    async reject(actionId, origin) {
      await invoke("reject_action", { actionId, ts: Date.now(), ...(origin ? { origin } : {}) });
    },
    async consume(token, kind, detail = {}) {
      const ok = (await invoke("consume_action", { token, kind, detail, ts: Date.now() })) as
        | boolean
        | null;
      return ok === true;
    },
    async settle(kind, outcome, detail = {}) {
      await invoke("settle_action", { kind, outcome, detail, ts: Date.now() });
    },
    async recent(n = 50) {
      const raw = (await invoke("audit_recent", { n })) as RawAuditEntry[] | null;
      return Array.isArray(raw)
        ? raw.map((e) => ({
            seq: Number(e?.seq ?? 0),
            ts: Number(e?.ts ?? 0),
            kind: String(e?.kind ?? ""),
            decision: (e?.decision ?? "-") as Decision | "-",
            outcome: (e?.outcome ?? "error") as AuditOutcome,
            summary: redactSummary(String(e?.summary ?? "")),
            // Only the two values the app understands; "unknown", an older line and anything odd show nothing.
            ...(e?.origin === "phone" || e?.origin === "local" ? { origin: e.origin } : {}),
          }))
        : [];
    },
    policy() {
      return policyRows();
    },
  };
}

/** Pick the real backend at runtime: Tauri host if present, else in-memory. */
export function resolveGovernance(): Governance {
  const inv = tauriInvoke();
  return inv ? createTauriGovernance(inv) : createMemoryGovernance();
}
