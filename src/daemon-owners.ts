/**
 * Whose a conversation in the local daemon is. The daemon knows only this computer, not the signed-in account, so the
 * app remembers the ones it created or moved there under the account's history label (sessions.ts). A conversation
 * without a label was made elsewhere (the terminal, an older version) and belongs to the computer.
 * The list outlives a sign-out: that is what keeps these conversations from the next account.
 */
const KEY = "bv.daemon.owners.v1";
/** What this page labelled: counts also when the storage refuses. */
const here = new Map<string, string>();

function owners(): Map<string, string> {
  const all = new Map<string, string>();
  try {
    const raw: unknown = JSON.parse(globalThis.localStorage?.getItem(KEY) ?? "{}");
    for (const [label, ids] of Object.entries(raw ?? {})) {
      if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string") all.set(id, label);
    }
  } catch { /* unreadable: only what this page knows */ }
  for (const [id, label] of here) all.set(id, label);
  return all;
}

/** The first label stays: a conversation never changes hands. */
export function labelDaemonConversations(ids: unknown, label: string | null): void {
  if (!label || !Array.isArray(ids)) return;
  const all = owners();
  const fresh = ids.filter((id): id is string => typeof id === "string" && !!id && !all.has(id));
  if (!fresh.length) return;
  for (const id of fresh) { here.set(id, label); all.set(id, label); }
  const byLabel: Record<string, string[]> = {};
  for (const [id, owner] of all) (byLabel[owner] ??= []).push(id);
  try { globalThis.localStorage?.setItem(KEY, JSON.stringify(byLabel)); } catch { /* this page still knows */ }
}

/** Those of `items` that the account behind `label` may see. */
export function daemonConversationsFor<T>(items: T[], label: string | null, idOf: (item: T) => string): T[] {
  const all = owners();
  return items.filter((item) => { const owner = all.get(idOf(item)); return owner === undefined || owner === label; });
}
