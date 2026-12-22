// OFF. No renderer IPC, production issuer or substitute for the native gate.
import { z } from "zod";
import { browserActionToGate, type BrowserAction } from "./browser";

const id = z.string().regex(/^[a-zA-Z0-9_:-]{1,200}$/);
const binding = z.strictObject({
  decisionId: id,
  tenantId: id,
  userId: id,
  companyId: id,
  agentId: id,
  runId: id,
  planVersion: z.int().positive().max(2147483647),
  role: z.enum(["OWNER", "ADMIN", "MEMBER"]),
  authorizationRevision: id,
  policyRevision: id,
  actionHash: z.string().regex(/^v1:[a-f0-9]{64}$/),
  toolName: z.literal("browser.read"),
  origin: z
    .string()
    .max(512)
    .refine((value) => {
      if (!URL.canParse(value)) return false;
      const url = new URL(value);
      return (
        url.protocol === "https:" &&
        url.origin === value &&
        !value.includes("*")
      );
    }),
  expiresAt: z.int().positive().max(8640000000000000),
  // Screenshots may include embedded foreign content.
  what: z.enum(["dom", "url"]),
});
type Binding = Readonly<z.infer<typeof binding>>;
const current = z.tuple([binding.extend({ documentId: id })]);
type Target = Readonly<z.infer<typeof current>[0]>;
const request = z.strictObject({
  op: z.literal("read"),
  what: binding.shape.what,
});

/**
 * Trusted host only. Resolve exactly one active principal and top document
 * independently, never from a renderer URL or a caller-selected account.
 * checkAndRead must verify the exact action hash, current policy and DB grant
 * in the supervised operation, pin the document and its HTTPS origin at use,
 * exclude child frames, honor cancellation and audit. Never return a token.
 * revoke must authenticate the actor independently and persist revocation.
 */
export interface SiteReadHost {
  current(signal: AbortSignal): Promise<unknown>;
  checkAndRead(target: Target, signal: AbortSignal): Promise<string | null>;
  revoke(
    actor: Pick<Binding, "tenantId" | "userId" | "decisionId">,
  ): Promise<boolean>;
  /** Revoked on this computer, also before the last start. For the list only. */
  isRevoked?(
    actor: Pick<Binding, "tenantId" | "userId" | "decisionId">,
  ): boolean;
}

// Share cancellation across readers and retain failed revocations through expiry.
const confirmed = new WeakSet<AbortController>();
const decisions = new Map<
  string,
  { stop: AbortController; expiresAt: number }
>();
function decisionKey(scope: Binding) {
  return JSON.stringify([scope.tenantId, scope.userId, scope.decisionId]);
}

function cancellation(scope: Binding) {
  const now = Date.now();
  for (const [key, entry] of decisions) {
    if (entry.expiresAt <= now) {
      decisions.delete(key);
      entry.stop.abort();
    }
  }
  const key = decisionKey(scope);
  const entry = decisions.get(key);
  if (entry) {
    if (scope.expiresAt !== entry.expiresAt)
      throw new Error("Decision expiry changed");
    return entry.stop;
  }
  const stop = new AbortController();
  decisions.set(key, { stop, expiresAt: scope.expiresAt });
  return stop;
}

// Only wrap an already claimed decision. A binding alone grants nothing.
export function siteReader(claimed: unknown, host: SiteReadHost) {
  const scope: Binding = Object.freeze(binding.parse(claimed));
  const stop = cancellation(scope);
  const active = () => !stop.signal.aborted && Date.now() < scope.expiresAt;

  async function resolve() {
    const [target] = current.parse(await host.current(stop.signal));
    for (const key of Object.keys(scope) as (keyof Binding)[]) {
      if (target[key] !== scope[key]) return null;
    }
    return Object.freeze(target);
  }

  async function perform(action: BrowserAction): Promise<string | null> {
    try {
      const read = request.parse(action);
      if (
        !active() ||
        read.what !== scope.what ||
        browserActionToGate(read).kind !== scope.toolName
      )
        return null;
      const target = await resolve();
      if (!target || !active()) return null;
      const value = await host.checkAndRead(target, stop.signal);
      if (typeof value !== "string" || !active()) return null;
      if (read.what === "url") {
        const url = new URL(value);
        if (
          url.protocol !== "https:" ||
          url.origin !== scope.origin ||
          url.username ||
          url.password
        )
          return null;
      }
      const after = await resolve();
      return active() && after?.documentId === target.documentId ? value : null;
    } catch {
      return null;
    }
  }

  return {
    async read(action: BrowserAction): Promise<string | null> {
      if (!active()) return null;
      let cancel!: () => void;
      const aborted = new Promise<null>((resolve) => {
        cancel = () => resolve(null);
      });
      stop.signal.addEventListener("abort", cancel);
      try {
        const result = await Promise.race([perform(action), aborted]);
        return active() ? result : null;
      } finally {
        stop.signal.removeEventListener("abort", cancel);
      }
    },
    async revoke(): Promise<boolean> {
      stop.abort();
      const { tenantId, userId, decisionId } = scope;
      try {
        if ((await host.revoke({ tenantId, userId, decisionId })) !== true)
          return false;
        confirmed.add(stop);
        return true;
      } catch {
        return false;
      }
    },
  };
}

const context = binding.pick({
  tenantId: true,
  userId: true,
  companyId: true,
  agentId: true,
  runId: true,
  planVersion: true,
  role: true,
  authorizationRevision: true,
  policyRevision: true,
});
const inventory = z.strictObject({
  principals: z.tuple([context]),
  grants: z.array(binding),
});

// Display only. The trusted source must return an atomic, authenticated
// snapshot of currently valid decisions. Re-fetch after identity/policy changes.
// Keep distinct decisions visible so each can be revoked independently.
export async function listTrustedSites(
  source: { snapshot(): Promise<unknown> },
  host: SiteReadHost,
) {
  try {
    const {
      principals: [actor],
      grants,
    } = inventory.parse(await source.snapshot());
    const keys = Object.keys(actor) as (keyof typeof actor)[];
    const seen = new Set<string>();
    const sites = [];
    for (const grant of grants) {
      if (
        keys.some((key) => grant[key] !== actor[key]) ||
        seen.has(grant.decisionId)
      )
        return null;
      seen.add(grant.decisionId);
      if (grant.expiresAt <= Date.now()) continue;
      const stop = cancellation(grant);
      if (confirmed.has(stop)) continue;
      const { origin, what, expiresAt } = grant;
      sites.push({
        origin,
        what,
        expiresAt,
        revocationPending:
          stop.signal.aborted || host.isRevoked?.(grant) === true,
        revoke: siteReader(grant, host).revoke,
      });
    }
    return sites;
  } catch {
    return null;
  }
}
