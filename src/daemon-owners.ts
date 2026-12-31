/**
 * Whose a conversation in the local daemon is. The daemon knows only this computer, not the signed-in account, so the
 * app remembers the ones it created or moved there under the account's history label (sessions.ts). Any other one (made
 * in the terminal, by an agent, or whose creating answer was lost) gets its owner when the app sees it first:
 * - only one account was ever signed in here: that account's;
 * - the app has read the whole list since the account came: a new one was made since, so it is this account's;
 * - else an account before it can have made it: nobody's. The app shows it to no account; it stays in the daemon and in
 *   the terminal.
 * No clock is asked: a computer's time can be changed. An owner that was written down stays.
 * Both records outlive a sign-out: that is what keeps these conversations from the next account.
 */
const KEY = "bv.daemon.owners.v1";
const SEEN_KEY = "bv.daemon.seen.v1";
const HISTORY = "bv.sessions.v2:";
/** The owner "nobody". No label looks like it. */
const NOBODY = "-";
const PAGE = 200;
const MAX_PAGES = 100;
/** What this page labelled: counts also when the storage refuses. */
const here = new Map<string, string>();

interface Seen {
  /** The account that is signed in, or was last. "" has no name. */
  account: string;
  /** Another account was here before it, or that cannot be excluded. */
  others: boolean;
  /** The whole list was read since this account came. */
  whole: boolean;
  /** Whose the conversations are that the app did not make, as of their first sight. */
  owners: Map<string, string>;
}
let seen: Seen | null = null;

function read(key: string): unknown {
  return JSON.parse(globalThis.localStorage?.getItem(key) ?? "null");
}

function byOwner(all: Map<string, string>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [id, owner] of all) (out[owner] ??= []).push(id);
  return out;
}

function fromOwners(raw: unknown): Map<string, string> {
  const all = new Map<string, string>();
  for (const [owner, ids] of Object.entries(raw ?? {})) {
    if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string") all.set(id, owner);
  }
  return all;
}

function labelled(): Map<string, string> {
  let all = new Map<string, string>();
  try { all = fromOwners(read(KEY)); } catch { /* unreadable: only what this page knows */ }
  for (const [id, label] of here) all.set(id, label);
  return all;
}

/** Whether the storage names an account other than `label`, or cannot say. */
function othersKnown(label: string): boolean {
  try {
    if (Object.keys(read(KEY) ?? {}).some((known) => known !== label)) return true;
    const storage = globalThis.localStorage as Storage | undefined;
    for (let i = 0; i < (storage?.length ?? 0); i++) {
      const key = storage?.key(i);
      if (key?.startsWith(HISTORY) && key !== label) return true;
    }
    return false;
  } catch { return true; }
}

function load(): Seen | null {
  try {
    const raw = read(SEEN_KEY);
    if (raw === null) return null;
    const { account, others, whole, owners } = raw as Record<string, unknown>;
    if (typeof account === "string" && typeof others === "boolean" && typeof whole === "boolean" && owners && typeof owners === "object") {
      return { account, others, whole, owners: fromOwners(owners) };
    }
  } catch { /* as damaged */ }
  return { account: "", others: true, whole: false, owners: new Map() };
}

/** False: it was not written, and this page alone knows it. */
function save(next: Seen): boolean {
  seen = next;
  try {
    globalThis.localStorage?.setItem(SEEN_KEY, JSON.stringify({ ...next, owners: byOwner(next.owners) }));
    return true;
  } catch {
    // An old record would tell the next start something that is no longer so. A damaged one gives nothing away.
    try { globalThis.localStorage?.setItem(SEEN_KEY, "0"); } catch { /* nothing fits */ }
    return false;
  }
}

/** The account behind `label` is signed in from now on. The first one ever seen here also has what was made before. */
export function noteDaemonAccount(label: string | null): void {
  const last = seen ?? load(), account = label ?? "";
  let next: Seen = last ?? { account, others: othersKnown(account), whole: false, owners: new Map() };
  if (next.account !== account) next = { ...next, account, others: true, whole: false };
  // Labels that cannot be read any more: a conversation of another account would look like a new one.
  try { read(KEY); } catch { next = { ...next, others: true, whole: false }; }
  if (!save(next) && !last) seen = { ...next, others: true };
}

/** The first label stays: a conversation never changes hands. It counts more than what was found at first sight. */
export function labelDaemonConversations(ids: unknown, label: string | null): void {
  if (!Array.isArray(ids)) return;
  const all = labelled();
  const fresh = ids.filter((id): id is string => typeof id === "string" && !!id && !all.has(id));
  if (!fresh.length) return;
  for (const id of fresh) { here.set(id, label ?? ""); all.set(id, label ?? ""); }
  try { globalThis.localStorage?.setItem(KEY, JSON.stringify(byOwner(all))); } catch { /* this page still knows */ }
}

/** Gives every conversation of `ids` that has no owner yet its owner. `whole`: these are all there are. */
function firstSight(ids: string[], label: string | null, whole = false): void {
  // An answer that arrives after its account has left says nothing about the next one.
  if (!seen || seen.account !== (label ?? "")) return;
  const all = labelled(), owners = new Map(seen.owners);
  const owner = label && (!seen.others || seen.whole) ? label : NOBODY;
  for (const id of ids) if (typeof id === "string" && !all.has(id) && !owners.has(id)) owners.set(id, owner);
  if (owners.size !== seen.owners.size || (whole && !seen.whole)) save({ ...seen, whole: seen.whole || whole, owners });
}

/** Those of `items` that the account behind `label` may see. */
export function daemonConversationsFor<T>(items: T[], label: string | null, idOf: (item: T) => string): T[] {
  firstSight(items.map(idOf), label);
  const all = labelled();
  return items.filter((item) => {
    const id = idOf(item);
    // An account without a name sees only what this page itself made for it.
    return label ? (all.get(id) ?? seen?.owners.get(id)) === label : here.get(id) === "";
  });
}

/**
 * The newest conversations of the account behind `label`, newest first; null once `current` says that it is over.
 * After an account came, the list is read to its end once, so that what is there already is not taken for new later.
 */
export async function readDaemonConversations<T extends { id: string; updatedAt: string }>(
  list: (page: { limit: number; before?: string }) => Promise<T[]>, label: string | null, current: () => boolean,
): Promise<T[] | null> {
  const first = await list({ limit: PAGE });
  if (!current()) return null;
  const ids = new Set(first.map((c) => c.id));
  let whole = first.length < PAGE;
  if (!whole && !(seen?.whole && seen.account === (label ?? ""))) {
    let page = first;
    for (let n = 1; n < MAX_PAGES && page.length >= PAGE; n++) {
      const size = ids.size;
      // The daemon compares the text of the time: with a letter behind it, others of the same time come again.
      page = await list({ limit: PAGE, before: `${page.at(-1)?.updatedAt}~` });
      if (!current()) return null;
      for (const c of page) ids.add(c.id);
      if (ids.size === size) break;
    }
    // One that was used meanwhile moved to the front: before one that did not move, so all of these are in this page.
    const again = await list({ limit: PAGE });
    if (!current()) return null;
    whole = page.length < PAGE && again.some((c) => first.some((f) => f.id === c.id && f.updatedAt === c.updatedAt));
    for (const c of again) ids.add(c.id);
  }
  firstSight([...ids], label, whole);
  return daemonConversationsFor(first, label, (c) => c.id);
}
