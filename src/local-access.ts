// EK1-06: what other tools on this computer may use, through the local address of the `braavo daemon`
// (cli docs/local-address.md). The daemon keeps the list and asks the system for the person; this client only
// carries the wish. Its routes answer 404 while the daemon's own switch is off.
import { errorFromHost, resolveDaemonTransport, type DaemonReply, type DaemonTransport } from "./daemon-client";

export interface LocalAccess {
  id: string; name: string; companyName: string | null; models: string[]; limitUsd: number; spentUsd: number; calls: number;
  expiresAt: string; state: "live" | "expired" | "ended"; endedWhy: string | null;
}
export interface LocalAccessList { address: string | null; access: LocalAccess[] }
export interface GiveAccess { name: string; models: string[]; limitUsd: number; days: number; companyId?: string }
export interface GivenAccess { access: LocalAccess; token: string; address: string | null }
/** `code`: of the daemon ("NAME_USED", ...), or "NO_ANSWER": it may have happened. `message`: in the daemon's language. */
export class LocalAccessError extends Error { constructor(readonly code: string, message = "") { super(message); } }

const text = (v: unknown): v is string => typeof v === "string";
const amount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
function access(v: any): LocalAccess {
  if (!v || ![v.id, v.name, v.expiresAt].every(text) || !Number.isFinite(Date.parse(v.expiresAt)) || !Array.isArray(v.models) || !v.models.every(text) ||
      ![v.limitUsd, v.spentUsd, v.calls].every(amount) || !["live", "expired", "ended"].includes(v.state)) throw new LocalAccessError("UNREADABLE");
  return { id: v.id, name: v.name, companyName: text(v.companyName) ? v.companyName : null, models: v.models, limitUsd: v.limitUsd, spentUsd: v.spentUsd, calls: v.calls,
    expiresAt: v.expiresAt, state: v.state, endedWhy: text(v.endedWhy) ? v.endedWhy : null };
}

export function createLocalAccess(transport: Pick<DaemonTransport, "request">) {
  async function call(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<any> {
    let reply: DaemonReply;
    try { reply = await transport.request(method, path, body); }
    catch (error) { throw new LocalAccessError(errorFromHost(error).code === "not-running" ? "NOT_RUNNING" : "NO_ANSWER"); }
    const got = (reply.body && typeof reply.body === "object" ? reply.body : {}) as Record<string, unknown>;
    if (reply.status >= 200 && reply.status < 300) return got;
    if (reply.status === 404 && !text(got.code)) throw new LocalAccessError("OFF");
    throw new LocalAccessError(text(got.code) ? got.code : "NO_ANSWER", text(got.error) ? got.error.slice(0, 300) : "");
  }
  return {
    async list(): Promise<LocalAccessList> {
      await payOwedEnd(transport); // what an earlier sign-out ended is not shown, or ended later together with something new
      const got = await call("GET", "/v1/local-access");
      if (!Array.isArray(got.access)) throw new LocalAccessError("UNREADABLE");
      return { address: text(got.address) ? got.address : null, access: got.access.map(access) };
    },
    /** Waits while the system asks the person for a fingerprint or the password. The token is in this answer only. */
    async give(input: GiveAccess, asked: () => void = () => undefined): Promise<GivenAccess> {
      // A sign-out that is not told yet would end this one too, a moment later.
      if (!await payOwedEnd(transport)) throw new LocalAccessError("UNREACHABLE");
      asked(); // after the sign-out, which clears the marks
      const got = await call("POST", "/v1/local-access", input);
      if (!text(got.token) || !got.token) throw new LocalAccessError("NO_ANSWER");
      return { access: access(got.access), token: got.token, address: text(got.address) ? got.address : null };
    },
    async end(id?: string): Promise<number> {
      const got = await call("DELETE", id === undefined ? "/v1/local-access" : `/v1/local-access/${encodeURIComponent(id)}`);
      return amount(got.ended) ? got.ended : 0;
    },
    signedOut: async (): Promise<void> => { await call("DELETE", "/v1/local-access?why=signed-out"); },
    /** Companies of this computer: one of them pays. */
    async companies(): Promise<Array<{ id: string; name: string }>> {
      const got = await call("GET", "/v1/companies");
      return Array.isArray(got.companies) ? got.companies.filter((c: any) => text(c?.id) && text(c?.name)).map((c: any) => ({ id: c.id, name: c.name })) : [];
    },
  };
}
export type LocalAccessClient = ReturnType<typeof createLocalAccess>;

const OWED = "bv.localAccess.end";
type Keep = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const own = (): Keep | undefined => { try { return globalThis.localStorage; } catch { return undefined; } };

const UNSEEN = "bv.localAccess.unseen";
/** The question of the system can stand this long (the time limit of the route in daemon.rs, and a little). */
const QUESTION_MS = 220_000;
/**
 * Names (one living access has a name) that were asked for and whose token was not on the screen yet, with the time.
 * Written before the question of the system, so it also holds when the page or the app is left and the taking back does
 * not arrive.
 */
export const unseen = {
  all(storage = own()): Record<string, number> {
    try {
      const v: unknown = JSON.parse(storage?.getItem(UNSEEN) ?? "{}");
      return v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).filter(([, at]) => amount(at))) : {};
    } catch { return {}; }
  },
  names: (): string[] => Object.keys(unseen.all()),
  keep(marks: Record<string, number>, storage = own()): void {
    try { if (Object.keys(marks).length) storage?.setItem(UNSEEN, JSON.stringify(marks)); else storage?.removeItem(UNSEEN); } catch { /* the list still shows the access */ }
  },
  add(name: string): void { unseen.keep({ ...unseen.all(), [name]: Date.now() }); },
  drop(name: string): void { unseen.keep(Object.fromEntries(Object.entries(unseen.all()).filter(([n]) => n !== name))); },
  /** Those of this list; the others go once their question cannot stand any more: never given, or ended. */
  among(living: LocalAccess[]): Set<string> {
    const has = (name: string) => living.some(a => a.name === name);
    unseen.keep(Object.fromEntries(Object.entries(unseen.all()).filter(([name, at]) => has(name) || Date.now() - at < QUESTION_MS)));
    return new Set(unseen.names().filter(has));
  },
};

/**
 * Signing out ends what other tools were given. A daemon that does not answer now is told at the next start of the
 * app: while it does not run, its address is closed too. Never throws and is never waited for.
 */
export async function endAccessOnSignOut(transport: Pick<DaemonTransport, "request"> | null = resolveDaemonTransport(), storage = own()): Promise<void> {
  if (!transport) return;
  try { storage?.setItem(OWED, "1"); } catch { /* the call below still goes out */ }
  await payOwedEnd(transport, storage, true);
}

/** False: a sign-out is still to be told. */
export async function payOwedEnd(transport: Pick<DaemonTransport, "request"> | null = resolveDaemonTransport(), storage = own(), now = false): Promise<boolean> {
  try {
    if (!transport || (!now && storage?.getItem(OWED) !== "1")) return true;
    try { await createLocalAccess(transport).signedOut(); }
    catch (error) { if (!(error instanceof LocalAccessError && error.code === "OFF")) return false; } // off: nothing can be used
    storage?.removeItem(OWED);
    unseen.keep({}, storage); // ended with all the others
    return true;
  } catch { return false; } // asked again at the next start
}
