// BRA-475 BIL-03 b. OFF: nothing calls this and the host refuses every command
// (`ENABLED` in src-tauri/src/site_read.rs). Tauri ports for site-read-host.ts:
// the pinned top document, the durable revocations and the audit ledger. The
// host repeats every check itself; an answer from here is never its authority.
import {
  type PinnedDocument,
  type RevocationStore,
  revocationKey,
  type SiteReadAudit,
} from "./site-read-host";

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

/**
 * The permission now, without the document: principal, revisions and origin from
 * the server, plus the client's own `what`, which the server never returns.
 */
export type CurrentBinding = (
  signal: AbortSignal,
) => Promise<{ origin: string; what: "dom" | "url" } & Record<string, unknown>>;

export interface NativeSiteReadPorts {
  document: PinnedDocument;
  revocations: RevocationStore;
  audit: (entry: SiteReadAudit) => Promise<void>;
}

/**
 * Loads the signed-in user's saved revocations first and rejects when that
 * fails: without them a host must not be built.
 */
export async function nativeSiteReadPorts(
  invoke: Invoke,
  user: { tenantId: string; userId: string },
  binding: CurrentBinding,
): Promise<NativeSiteReadPorts> {
  const { tenantId, userId } = user;
  const saved = await invoke("site_read_revocations", { tenantId, userId });
  if (!Array.isArray(saved) || saved.some((id) => typeof id !== "string"))
    throw new Error("saved revocations unavailable");
  const keys = new Set<string>(
    saved.map((decisionId: string) =>
      revocationKey({ tenantId, userId, decisionId }),
    ),
  );
  return {
    document: {
      async current(signal) {
        const now = await binding(signal);
        const documentId = await invoke("site_read_document", {
          origin: now.origin,
        });
        // Not the wanted page: no target, so site-read.ts refuses.
        return typeof documentId === "string" ? [{ ...now, documentId }] : [];
      },
      async read(target, signal) {
        if (signal.aborted) return null;
        const value = await invoke("site_read_page", { target });
        return typeof value === "string" ? value : null;
      },
    },
    revocations: {
      has: (key) => keys.has(key),
      async add(key) {
        keys.add(key);
        const [tenantId, userId, decisionId] = JSON.parse(key) as string[];
        await invoke("site_read_revoke", {
          actor: { tenantId, userId, decisionId },
        });
      },
    },
    async audit({ decisionId, outcome, origin, what }) {
      await invoke("site_read_report", {
        entry: { decisionId, outcome, origin, what },
      });
    },
  };
}
