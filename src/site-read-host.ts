// BRA-475 BIL-03. OFF. Native SiteReadHost for site-read.ts: binds the server's
// scoped permission to one pinned local document and applies revocation at once.
// The ports are injected: the authenticated server transport (platform
// /api/v1/site-permissions/v1, site-permissions-client.ts), and the pinned-document reader,
// the durable revocation store and the audit sink of site-read-native.ts. No
// token. A decision id must never be reused by the server: a local revocation is
// kept for good.
import type { SiteReadHost } from "./site-read";

type Target = Parameters<SiteReadHost["checkAndRead"]>[0];
type Actor = Parameters<SiteReadHost["revoke"]>[0];

/** Authenticated server side. Identity comes from the session, never from args. */
export interface SiteTrustTransport {
  /** Server checkPermission for this exact binding and action hash, per read. */
  check(target: Target, signal: AbortSignal): Promise<boolean>;
  /** Server revokePermission for the caller's own decision. */
  revoke(actor: Actor): Promise<boolean>;
}

/**
 * Native top document only. Must resolve the single active principal itself,
 * re-verify documentId and HTTPS origin at read, exclude child frames and honor
 * the signal. The host also races the signal, but cannot stop a native read.
 */
export interface PinnedDocument {
  current(signal: AbortSignal): Promise<unknown>;
  read(target: Target, signal: AbortSignal): Promise<string | null>;
}

/**
 * Synchronous so a revocation is visible before any await. `add` may return the
 * promise of the durable write; it rejects when the revocation was not saved.
 */
export interface RevocationStore {
  has(key: string): boolean;
  add(key: string): void | Promise<void>;
}

export interface SiteReadAudit {
  at: number;
  tenantId: string;
  userId: string;
  decisionId: string;
  documentId?: string;
  origin?: string;
  what?: Target["what"];
  outcome:
    | "started"
    | "read"
    | "revoked-local"
    | "expired"
    | "server-denied"
    | "failed"
    | "revoked"
    | "revoke-failed"
    | "revoke-not-saved";
}

export const revocationKey = (a: Actor) =>
  JSON.stringify([a.tenantId, a.userId, a.decisionId]);

export function createSiteReadHost(deps: {
  transport: SiteTrustTransport;
  document: PinnedDocument;
  /**
   * Must settle once the entry is recorded and fail otherwise: without the
   * "started" entry the page is not read, without the "read" entry the value is
   * dropped. Never receives page content.
   */
  audit: (entry: SiteReadAudit) => void | Promise<void>;
  /** Default is process memory only; revocations are lost on restart. */
  revocations?: RevocationStore;
  now?: () => number;
}): SiteReadHost {
  const now = deps.now ?? Date.now;
  // Holds for this process even when the durable store fails.
  const revoked = new Set<string>();
  const isRevoked = (k: string) =>
    revoked.has(k) || (deps.revocations?.has(k) ?? false);
  const inflight = new Map<string, Set<AbortController>>();
  /** True once recorded. A failing sink never throws from here. */
  const note = async (
    actor: Actor,
    rest: Omit<SiteReadAudit, "at" | "tenantId" | "userId" | "decisionId">,
  ): Promise<boolean> => {
    try {
      const entry = {
        at: now(),
        tenantId: actor.tenantId,
        userId: actor.userId,
        decisionId: actor.decisionId,
        ...rest,
      };
      await deps.audit(entry);
      return true;
    } catch {
      return false;
    }
  };

  return {
    current: (signal) => deps.document.current(signal),
    isRevoked: (actor) => isRevoked(revocationKey(actor)),

    async checkAndRead(target, signal) {
      const k = revocationKey(target);
      const log = (outcome: SiteReadAudit["outcome"]) =>
        note(target, {
          documentId: target.documentId,
          origin: target.origin,
          what: target.what,
          outcome,
        });
      const gone = (): "revoked-local" | "expired" | null =>
        isRevoked(k)
          ? "revoked-local"
          : target.expiresAt <= now()
            ? "expired"
            : null;
      const own = new AbortController();
      // Why a read ended: an abort alone is not a revocation.
      const why = () => gone() ?? (own.signal.aborted ? "failed" : null);
      const early = gone();
      if (early || signal.aborted) {
        void log(early ?? "failed");
        return null;
      }
      // One closing entry per read, also when a port never answers.
      let closed = false;
      const end = (outcome: SiteReadAudit["outcome"]) => {
        if (!closed) void log(outcome);
        closed = true;
      };
      const forward = () => {
        own.abort();
        end(why() ?? "failed");
      };
      signal.addEventListener("abort", forward);
      // A port that never answers must not hold a read past its permission.
      const expiry = setTimeout(
        forward,
        Math.min(target.expiresAt - now() + 2, 2 ** 31 - 1),
      );
      const set = inflight.get(k) ?? new Set<AbortController>();
      inflight.set(k, set);
      set.add(own);
      // Resolves null as soon as this read is aborted, even if a port ignores the signal.
      let wake!: () => void;
      const aborted = new Promise<null>((resolve) => {
        wake = () => resolve(null);
        own.signal.addEventListener("abort", wake);
      });
      const run = async (): Promise<string | null> => {
        if ((await deps.transport.check(target, own.signal)) !== true) {
          end("server-denied");
          return null;
        }
        // Revoked or expired while the server check was in flight: never touch the page.
        const mid = why();
        if (mid) {
          end(mid);
          return null;
        }
        // No audit entry, no read. The entry takes time, so look again after it.
        const recorded = await log("started");
        const late = why();
        if (!recorded || late) {
          end(late ?? "failed");
          return null;
        }
        const value = await deps.document.read(target, own.signal);
        const after = why();
        if (after || typeof value !== "string") {
          end(after ?? "failed");
          return null;
        }
        if (!(await log("read")) || why()) return null;
        return value;
      };
      try {
        return await Promise.race([
          run().catch(
            () => {
              end(why() ?? "failed");
              return null;
            },
          ),
          aborted,
        ]);
      } finally {
        clearTimeout(expiry);
        signal.removeEventListener("abort", forward);
        own.signal.removeEventListener("abort", wake);
        set.delete(own);
        if (set.size === 0) inflight.delete(k);
      }
    },

    async revoke(actor) {
      const k = revocationKey(actor);
      // Immediate and local: record, cancel in-flight reads, then the server.
      // A server failure leaves the local revocation in place.
      revoked.add(k);
      // The durable write runs next to the server call and never holds it back.
      void (async () => deps.revocations?.add(k))().catch(() =>
        note(actor, { outcome: "revoke-not-saved" }),
      );
      void note(actor, { outcome: "revoked-local" });
      for (const c of inflight.get(k) ?? []) c.abort();
      let ok = false;
      try {
        ok = (await deps.transport.revoke(actor)) === true;
      } catch {
        ok = false;
      }
      void note(actor, { outcome: ok ? "revoked" : "revoke-failed" });
      return ok;
    },
  };
}
