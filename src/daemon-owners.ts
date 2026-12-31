/**
 * Whose a conversation in the local daemon is. The daemon knows only this computer, not the signed-in account, so the
 * app remembers the ones it created or moved there under the account's history label (sessions.ts). Any other one (made
 * in the terminal, by an agent, or whose creating answer was lost) belongs to the account that was signed in here last
 * when it was made. Where that cannot be told, no account is shown it; it stays in the daemon and in the terminal.
 * Both lists outlive a sign-out: that is what keeps these conversations from the next account.
 */
const KEY = "bv.daemon.owners.v1";
/** `[from, label, seen]`, oldest first: whose the time from `from` on is, and the latest time that can have been its
 * own so far. "" is nobody that can be named. */
type Period = [from: number, label: string, seen: number];
const TIMES_KEY = "bv.daemon.accounts.v1";
const HISTORY = "bv.sessions.v2:";
/** So many changes of the account are kept; what is older than the first one kept belongs to nobody. */
const MAX_TIMES = 200;
/** What this page labelled: counts also when the storage refuses. */
const here = new Map<string, string>();
let times: Period[] | null = null;
/** When the conversations this page has seen were made, for a place that is not told it (search, a link). */
const made = new Map<string, number>();

function read(key: string): unknown {
  return JSON.parse(globalThis.localStorage?.getItem(key) ?? "null");
}

function owners(): Map<string, string> {
  const all = new Map<string, string>();
  try {
    for (const [label, ids] of Object.entries(read(KEY) ?? {})) {
      if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string") all.set(id, label);
    }
  } catch { /* unreadable: only what this page knows */ }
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

function accountTimes(): Period[] {
  if (times) return times;
  try {
    const raw = read(TIMES_KEY);
    if (raw === null) return [];
    if (Array.isArray(raw) && raw.every((row) => Array.isArray(row) && Number.isFinite(row[0]) && typeof row[1] === "string" && Number.isFinite(row[2]))) return raw as Period[];
  } catch { /* as damaged */ }
  return [[0, "", 0]]; // damaged: nobody can say whose the time before was
}

function keep(next: Period[]): void {
  const kept = next.slice(-MAX_TIMES);
  if (JSON.stringify(kept) === JSON.stringify(times)) return;
  times = kept;
  try { globalThis.localStorage?.setItem(TIMES_KEY, JSON.stringify(kept)); } catch { /* this page still knows */ }
}

/** From `from` on nobody can say whose it is. */
function nobodyFrom(all: Period[], from: number): Period[] {
  const kept = all.filter(([start]) => start < from);
  return kept.at(-1)?.[1] === "" ? kept : [...kept, [from, "", from]];
}

/**
 * The account of the last period is here at `now`, and a conversation says that it was made at `latest`. A clock that
 * was set back shows in both: `now` lies before the account came, or `latest` lies where its clock has not been yet.
 * Then an account before it can have made what lies between, and that belongs to nobody.
 */
function keepSeen(now: number, latest = 0): void {
  const all = accountTimes(), last = all.at(-1);
  if (!last) return;
  const [from, label, seen] = last;
  if (all.length === 1) { keep([[from, label, Math.max(seen, now, latest)]]); return; }
  const before = now < from ? nobodyFrom(all.slice(0, -1), now) : all.slice(0, -1);
  if (latest > Math.max(seen, now)) keep([...before, [from, "", latest], [latest + 1, label, latest + 1]]);
  else keep([...before, [from, label, Math.max(seen, now)]]);
}

/** The account behind `label` is signed in from now on. The first one ever seen here also has what was made before. */
export function noteDaemonAccount(label: string | null, now = Date.now()): void {
  const all = accountTimes(), last = all.at(-1), mine = label ?? "";
  if (last?.[1] === mine) { times = all; keepSeen(now); return; }
  if (!last) { keep(othersKnown(mine) ? [[0, "", now], [now, mine, now]] : [[0, mine, now]]); return; }
  const end = Math.max(last[0], last[2]);
  // The clock went back: what is made until it has caught up could be either account's.
  if (now <= end) keep([...nobodyFrom(all, now), [end + 1, mine, end + 1]]);
  else keep([...all, [now, mine, now]]);
}

/** The first label stays: a conversation never changes hands. */
export function labelDaemonConversations(ids: unknown, label: string | null): void {
  if (!Array.isArray(ids)) return;
  const all = owners();
  const fresh = ids.filter((id): id is string => typeof id === "string" && !!id && !all.has(id));
  if (!fresh.length) return;
  for (const id of fresh) { here.set(id, label ?? ""); all.set(id, label ?? ""); }
  const byLabel: Record<string, string[]> = {};
  for (const [id, owner] of all) (byLabel[owner] ??= []).push(id);
  try { globalThis.localStorage?.setItem(KEY, JSON.stringify(byLabel)); } catch { /* this page still knows */ }
}

/** Those of `items` that the account behind `label` may see. `madeOf`: when it was made, where the item says it. */
export function daemonConversationsFor<T>(items: T[], label: string | null, idOf: (item: T) => string, madeOf?: (item: T) => string | null | undefined, now = Date.now()): T[] {
  let latest = 0;
  for (const item of items) {
    const at = Date.parse(madeOf?.(item) ?? "");
    if (Number.isFinite(at)) { made.set(idOf(item), at); latest = Math.max(latest, at); }
  }
  if (accountTimes().at(-1)?.[1] === (label ?? "")) keepSeen(now, latest);
  const all = owners(), periods = accountTimes();
  const only = periods.length <= 1 ? periods[0]?.[1] : undefined;
  return items.filter((item) => {
    const id = idOf(item);
    const owner = all.get(id) ?? only ?? periods.filter(([from]) => from <= (made.get(id) ?? Number.NaN)).at(-1)?.[1];
    // An account without a name sees only what this page itself made for it.
    return label ? owner === label : here.get(id) === "";
  });
}

/** Nobody has said yet when this one was made, and that would tell whose it is: ask the daemon before it is shown. */
export function daemonOwnerUnknown(id: string): boolean {
  return !made.has(id) && !owners().has(id);
}
