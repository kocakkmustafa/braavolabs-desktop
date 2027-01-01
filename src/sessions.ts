/**
 * Local chat sessions — the sidebar's TODAY / EARLIER list (design v3).
 *
 * Pure and storage-injected like keyvault/spawn: the UI resolves a
 * localStorage-backed store at runtime, tests inject a memory Storage.
 * Sessions are plain user content (prompts + final answer text) and NEVER
 * secrets, so localStorage — not the secure store — is the right home; the
 * secure store stays reserved for tokens.
 *
 * Restore fidelity is deliberately plain-text: reopening a session replays
 * user/assistant/error lines, not the rich cascade/compare cards (those need
 * live API payloads we intentionally don't persist). Honest, bounded, local.
 */

export type SessionRole = "user" | "assistant" | "error";

export interface SessionEntry {
  role: SessionRole;
  /** Dispatch lane the entry came from ("cascade" | "compare" | "local" | "direct"). */
  mode: string;
  text: string;
  at: number;
}

export interface ChatSession {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  entries: SessionEntry[];
}

/** Newest sessions kept; older ones dropped on write. */
export const MAX_SESSIONS = 50;
/** Per-session entry cap — oldest entries dropped first. */
export const MAX_ENTRIES = 200;
/** Per-entry character cap. Model answers are unbounded and localStorage is
 *  ~5MB/origin; the transcript is a convenience record, not an archive. */
export const MAX_ENTRY_CHARS = 4000;
/** Sidebar title length, derived from the first user entry. */
export const TITLE_MAX = 42;

const STORE_KEY = "bv.sessions.v1";

/** The subset of Storage we need — lets tests pass a plain Map wrapper. */
export interface KVStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface SessionStatus { persistence: "saved" | "failed" | "corrupt" | "volatile"; truncated: boolean; legacy?: boolean; }

export interface SessionStore {
  /** Retire this handle permanently without changing disk. */
  clearMemory(): void;
  status(): SessionStatus;
  canMigrate(): boolean;
  /** Whether chats from another computer can be saved here now. */
  canAdd(): boolean;
  /** Adds the chats whose id is not here, newest first, while there is room: nothing here is changed or removed.
   * Null when nothing could be saved. */
  addMissing(sessions: readonly ChatSession[]): { added: number; noRoom: number } | null;
  clearImported(snapshots: ReadonlyMap<string, string>): boolean;
  export(): string;
  /** Newest-first. */
  list(): ChatSession[];
  get(id: string): ChatSession | undefined;
  create(now?: number): ChatSession;
  /** Appends, derives the title from the first user entry, persists. */
  append(id: string, entry: SessionEntry): ChatSession | undefined;
  remove(id: string): void;
}

export function deriveTitle(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  return flat.length <= TITLE_MAX ? flat : `${flat.slice(0, TITLE_MAX - 1)}…`;
}

/** Split for the sidebar: Today / Yesterday / previous 7 days / older, by local midnight of `now`. */
export function groupSessions<T extends { updatedAt: number } = ChatSession>(
  sessions: T[],
  now: number,
): { today: T[]; yesterday: T[]; last7: T[]; older: T[] } {
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const dayStart = (back: number) => { const d = new Date(midnight); d.setDate(d.getDate() - back); return d.getTime(); };
  const cutToday = midnight.getTime(), cutYesterday = dayStart(1), cutWeek = dayStart(8);
  const today: T[] = [], yesterday: T[] = [], last7: T[] = [], older: T[] = [];
  for (const s of sessions) {
    if (s.updatedAt >= cutToday) today.push(s);
    else if (s.updatedAt >= cutYesterday) yesterday.push(s);
    else if (s.updatedAt >= cutWeek) last7.push(s);
    else older.push(s);
  }
  return { today, yesterday, last7, older };
}

function sanitize(raw: unknown): { sessions: ChatSession[]; changed: boolean } {
  if (!Array.isArray(raw)) return { sessions: [], changed: true };
  const out: ChatSession[] = []; let changed = false;
  const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 8.64e15;
  for (const row of raw) {
    if (!row || typeof row !== "object" || typeof row.id !== "string" || !row.id.trim() || row.id.length > 200 || out.some(s => s.id === row.id) || !Array.isArray(row.entries)) { changed = true; continue; }
    const entries: SessionEntry[] = [];
    for (const entry of row.entries) {
      if (!entry || typeof entry !== "object" || !["user", "assistant", "error"].includes(entry.role)
        || typeof entry.mode !== "string" || typeof entry.text !== "string" || !finite(entry.at)) { changed = true; continue; }
      if (Object.keys(entry).some(key => !["role", "mode", "text", "at"].includes(key))) changed = true;
      entries.push({ role: entry.role, mode: entry.mode, text: entry.text, at: entry.at });
    }
    if (typeof row.title !== "string" || !finite(row.createdAt) || !finite(row.updatedAt)
      || Object.keys(row).some(key => !["id", "title", "createdAt", "updatedAt", "entries"].includes(key))) changed = true;
    out.push({ id: row.id, title: typeof row.title === "string" ? row.title : "",
      createdAt: finite(row.createdAt) ? row.createdAt : 0, updatedAt: finite(row.updatedAt) ? row.updatedAt : 0, entries });
  }
  return { sessions: out, changed };
}

/** One chat of an export file, only if every part of it is what this app writes; anything else is not guessed at. */
export function readSessionRow(row: unknown): ChatSession | undefined {
  const result = sanitize([row]);
  const session = result.changed ? undefined : result.sessions[0];
  if (!session || session.title.length > 200 || session.entries.length > MAX_ENTRIES
    // A shortened entry carries one mark more than the cap.
    || session.entries.some(e => e.mode.length > 40 || e.text.length > MAX_ENTRY_CHARS + 1)) return undefined;
  return session;
}

/** The raw copy an export carries is there for a damaged history and for a merely shortened one. Damaged is what
 * the store itself would call damaged on reading it. */
export function recoveryIsDamaged(raw: unknown): boolean {
  if (typeof raw !== "string") return true;
  try {
    const parsed: unknown = JSON.parse(raw);
    return !Array.isArray(parsed) || sanitize(parsed).changed;
  } catch { return true; }
}

/** A decoded JWT can propose a local partition label only. It never proves
 * identity or authorizes disk rehydration. A successful authenticated API reply
 * must bind the label to this exact config/API/token snapshot first. */
function namespaceFromIdentity(apiUrl: string, userId: unknown, tenantId: unknown): string | null {
  try {
    const api = new URL(apiUrl);
    if (api.username || api.password || !["http:", "https:"].includes(api.protocol)) return null;
    if (typeof userId !== "string" || !userId || typeof tenantId !== "string" || !tenantId || userId.length > 256 || tenantId.length > 256) return null;
    return `bv.sessions.v2:${encodeURIComponent(JSON.stringify([api.origin + api.pathname.replace(/\/+$/, ""), tenantId, userId]))}`;
  } catch { return null; }
}
export function sessionNamespace(apiUrl: string, accessToken?: string): string | null {
  try {
    const pieces = accessToken?.split("."); if (pieces?.length !== 3 || pieces[1].length > 16_384) return null;
    const part = pieces[1].replaceAll("-", "+").replaceAll("_", "/");
    const bytes = Uint8Array.from(atob(part.padEnd(Math.ceil(part.length / 4) * 4, "=")), character => character.charCodeAt(0));
    const claims = JSON.parse(new TextDecoder().decode(bytes));
    if (!claims || claims.typ === "refresh") return null;
    return namespaceFromIdentity(apiUrl, claims.userId, claims.tenantId);
  } catch { return null; }
}
/** The two ids of that label. Like it no proof: the server answers only for the token's own person. */
export function sessionUser(apiUrl: string, accessToken?: string): { tenantId: string; userId: string } | null {
  const label = sessionNamespace(apiUrl, accessToken)?.slice("bv.sessions.v2:".length);
  if (!label) return null;
  const [, tenantId, userId] = JSON.parse(decodeURIComponent(label)) as string[];
  return { tenantId, userId };
}
type HistoryConfig = { apiUrl: string; token?: string };
const verifiedOwners = new WeakMap<HistoryConfig, { apiUrl: string; token: string; key: string; email?: string }>();
export function rememberHistoryIdentity(cfg: HistoryConfig, authenticatedReply: { user?: { id?: string }; tenant?: { id?: string } }, email?: unknown): boolean {
  verifiedOwners.delete(cfg);
  const key = namespaceFromIdentity(cfg.apiUrl, authenticatedReply.user?.id, authenticatedReply.tenant?.id);
  if (!cfg.token || !key || sessionNamespace(cfg.apiUrl, cfg.token) !== key) return false;
  verifiedOwners.set(cfg, { apiUrl: cfg.apiUrl, token: cfg.token, key, email: typeof email === "string" ? email : undefined });
  return true;
}
export function historyEmail(cfg: HistoryConfig): string {
  return verifiedNamespace(cfg) ? verifiedOwners.get(cfg)?.email ?? "" : "";
}
export function forgetHistoryIdentity(cfg: HistoryConfig): void { verifiedOwners.delete(cfg); }
function verifiedNamespace(cfg: HistoryConfig): string | null {
  const owner = verifiedOwners.get(cfg);
  if (!owner || owner.apiUrl !== cfg.apiUrl || owner.token !== cfg.token || sessionNamespace(cfg.apiUrl, cfg.token) !== owner.key) return null;
  return owner.key;
}

export function createSessionStore(storage: KVStorage, idGen?: () => string, options: { key?: string; volatile?: boolean; legacy?: boolean } = {}): SessionStore {
  const storeKey = options.key ?? STORE_KEY;
  const nextId =
    idGen ??
    (() =>
      globalThis.crypto?.randomUUID?.() ??
      `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`);

  let state: SessionStatus = { persistence: options.volatile ? "volatile" : "saved", truncated: false, ...(options.legacy ? { legacy: true } : {}) };
  let original = "";
  let persisted: string | null = null;
  let cache: ChatSession[] = [];
  try {
    persisted = storage.getItem(storeKey);
    original = persisted ?? "[]";
    const parsed: unknown = JSON.parse(original);
    if (!Array.isArray(parsed)) throw new Error("invalid transcript");
    const result = sanitize(parsed); cache = result.sessions;
    if (result.changed) state.persistence = "corrupt";
  } catch { state.persistence = "corrupt"; }
  const bound = (sessions: ChatSession[]) => {
    if (sessions.length > MAX_SESSIONS) state.truncated = true;
    return [...sessions].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_SESSIONS).map(s => {
      if (s.entries.length > MAX_ENTRIES || s.entries.some(e => e.text.length > MAX_ENTRY_CHARS)) state.truncated = true;
      return { ...s, entries: s.entries.slice(-MAX_ENTRIES).map(e => e.text.length > MAX_ENTRY_CHARS
        ? { ...e, text: `${e.text.slice(0, MAX_ENTRY_CHARS)}…` } : e) };
    });
  };
  cache = bound(cache);
  let retired = false;
  const load = () => retired ? [] : cache;
  const write = (sessions: ChatSession[]) => {
    const raw = JSON.stringify(sessions);
    // Also reject changes from older clients which do not take our lock.
    if (storage.getItem(storeKey) !== persisted) throw new Error("History changed");
    storage.setItem(storeKey, raw);
    persisted = raw;
    state.persistence = "saved";
  };
  const canMigrate = () => {
    if (retired || !storeKey.startsWith("bv.sessions.v2:") || state.persistence !== "saved" || state.truncated) return false;
    try { return storage.getItem(storeKey) === persisted; }
    catch { return false; }
  };
  const canAdd = () => {
    if (retired || state.persistence !== "saved") return false;
    try { return storage.getItem(storeKey) === persisted; }
    catch { return false; }
  };
  const save = (sessions: ChatSession[]) => {
    if (retired) return;
    cache = bound(sessions);
    // Preserve the original corrupt record for recovery/export. Never silently
    // overwrite it or evict 3/4 of history after a quota failure.
    if (state.persistence === "corrupt" || state.persistence === "volatile") return;
    try { write(cache); }
    catch { state.persistence = "failed"; }
  };

  return {
    canMigrate,
    canAdd,
    addMissing(sessions) {
      if (!canAdd()) return null;
      const held = new Set(cache.map(s => s.id));
      const fresh = sessions.filter(s => !held.has(s.id)).sort((a, b) => b.updatedAt - a.updatedAt);
      const taken = fresh.slice(0, Math.max(0, MAX_SESSIONS - cache.length));
      if (taken.length) {
        const next = bound([...cache, ...taken.map(s => ({ ...s, entries: s.entries.map(e => ({ ...e })) }))]);
        try { write(next); }
        catch { return null; }
        cache = next;
      }
      return { added: taken.length, noRoom: fresh.length - taken.length };
    },
    clearImported(snapshots) {
      if (!canMigrate()) return false;
      const keep = cache.filter(s => !snapshots.has(s.id));
      if (cache.length - keep.length !== snapshots.size ||
          cache.some(s => snapshots.has(s.id) && snapshots.get(s.id) !== JSON.stringify(s))) return false;
      try { write(keep); }
      catch { state.persistence = "failed"; return false; }
      original = persisted ?? "[]";
      cache = keep;
      return true;
    },
    clearMemory() {
      persisted = null;
      // Late callbacks can still hold this store after sign-out. Drop recovery
      // bytes as well as parsed entries and never recreate the old disk key.
      retired = true;
      cache = [];
      original = "";
      state = { persistence: "volatile", truncated: false };
    },
    status() { return { ...state }; },
    export() { return JSON.stringify({ version: 1, sessions: cache, ...(state.persistence === "corrupt" || state.truncated ? { recovery: original } : {}) }, null, 2); },
    list() {
      return load().sort((a, b) => b.updatedAt - a.updatedAt);
    },
    get(id) {
      return load().find((s) => s.id === id);
    },
    create(now = Date.now()) {
      const sessions = load();
      const s: ChatSession = { id: nextId(), title: "", createdAt: now, updatedAt: now, entries: [] };
      sessions.push(s);
      save(sessions);
      return s;
    },
    append(id, entry) {
      const sessions = load();
      const s = sessions.find((x) => x.id === id);
      if (!s) return undefined;
      if (entry.text.length > MAX_ENTRY_CHARS || s.entries.length >= MAX_ENTRIES) state.truncated = true;
      s.entries.push(
        entry.text.length > MAX_ENTRY_CHARS
          ? { ...entry, text: `${entry.text.slice(0, MAX_ENTRY_CHARS)}…` }
          : entry,
      );
      if (s.entries.length > MAX_ENTRIES) s.entries.splice(0, s.entries.length - MAX_ENTRIES);
      if (!s.title && entry.role === "user") s.title = deriveTitle(entry.text);
      s.updatedAt = entry.at;
      save(sessions);
      return s;
    },
    remove(id) {
      save(load().filter((s) => s.id !== id));
    },
  };
}

/**
 * Wipe every persisted transcript + the cached account email. Called on
 * sign-out: these are plain user content (which is why localStorage is the
 * right home) but they are still THAT user's content — the next account to
 * sign in on this machine must not find them waiting in the sidebar.
 */
let activeRuntimeStore: SessionStore | undefined;
let activeRuntimeKey: string | undefined;
let activeRuntimeConfig: HistoryConfig | undefined;

// A window holds this origin-wide lock through synchronous saves, migration
// cleanup and sign-out. Never expose account identifiers in Web Lock names.
export function acquireHistoryWriter(): Promise<(() => void) | null> {
  return new Promise(resolve => {
    try {
      const locks = globalThis.navigator?.locks;
      if (!locks) { resolve(null); return; }
      void locks.request("bv.sessions.writer.v2", { mode: "exclusive", ifAvailable: true }, lock => {
        if (!lock) { resolve(null); return; }
        return new Promise<void>(release => resolve(release));
      }).catch(() => resolve(null));
    } catch { resolve(null); }
  });
}

let blockedWriter = false;

/** Relinquish deletion authority before releasing the window lock. */
export function retireHistoryWriter(store: SessionStore): void {
  store.clearMemory();
  if (activeRuntimeStore !== store) return;
  activeRuntimeStore = undefined;
  blockedWriter ||= !!activeRuntimeKey;
  activeRuntimeKey = undefined;
}

/** Forget only the current runtime's scoped transcript and the old shared key.
 * A failed delete is visible; another account still opens a distinct namespace. */
export function clearAllSessions(): boolean {
  activeRuntimeStore?.clearMemory(); activeRuntimeStore = undefined;
  if (activeRuntimeConfig) forgetHistoryIdentity(activeRuntimeConfig); activeRuntimeConfig = undefined;
  const key = activeRuntimeKey; activeRuntimeKey = undefined;
  const blocked = blockedWriter;
  blockedWriter = false;
  try {
    const storage = globalThis.localStorage;
    if (!storage) return !blocked;
    if (key) storage.removeItem(key);
    // The unscoped v1 record has no verified owner. Ordinary logout must not
    // erase it; it is reserved for explicit owner-verified recovery/erasure.
    if (blocked) return false;
    storage.removeItem("bv.account.email");
    return (!key || storage.getItem(key) === null) && storage.getItem("bv.account.email") === null;
  } catch { return false; }
}

/** Unknown token identity/storage failure never falls back to the old shared
 * record. Legacy bytes remain untouched for owner-verified recovery. */
export function resolveSessionStore(scope: HistoryConfig, writer: boolean): SessionStore {
  activeRuntimeStore?.clearMemory();
  const key = verifiedNamespace(scope);
  activeRuntimeConfig = scope;
  blockedWriter = !!key && !writer;
  activeRuntimeKey = writer ? key ?? undefined : undefined;
  if (blockedWriter) {
    const draft = createSessionStore({ getItem: () => null, setItem: () => {} }, undefined, { volatile: true });
    activeRuntimeStore = { ...draft, status: () => ({ ...draft.status(), persistence: "failed" }) };
    return activeRuntimeStore;
  }
  try {
    const storage = globalThis.localStorage;
    if (!key) throw new Error("history identity unavailable");
    storage.getItem(key);
    activeRuntimeStore = createSessionStore(storage, undefined, { key, legacy: storage.getItem(STORE_KEY) !== null });
  } catch {
    const mem = new Map<string, string>();
    activeRuntimeStore = createSessionStore({ getItem: name => mem.get(name) ?? null, setItem: (name, value) => void mem.set(name, value) }, undefined, { volatile: true });
  }
  return activeRuntimeStore;
}
