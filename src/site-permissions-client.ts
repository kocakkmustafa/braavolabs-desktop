// BRA-474 ONY-06 d. OFF (`bv.flags.siteRead`, and the server answers 404). The
// authenticated transport of site-read-host.ts: platform
// /api/v1/site-permissions/v1 through apiFetch, so the token stays in the host.
// It asks for a permission, takes the answer, and supplies the server check, the
// revoke, the current binding and the list of site-read.ts. Every authority
// value comes from the server; only `what` (page text or address) is chosen
// here. The server ends ALL saved permissions of a user with one revoke, so this
// client drops all of them too and lists again.
import { z } from "zod";
import { ApiError, apiFetch, captureSession, isCurrentSession, type RequestOpts } from "./client";
import type { Config } from "./config";
import { listTrustedSites, type SiteReadHost, siteReader } from "./site-read";
import { createSiteReadHost, type SiteTrustTransport } from "./site-read-host";
import { type CurrentBinding, nativeSiteReadPorts, type SiteGrant } from "./site-read-native";

type Target = Parameters<SiteReadHost["checkAndRead"]>[0];
type What = Target["what"];
type Invoke = Parameters<typeof nativeSiteReadPorts>[0];

export const SITE_READ_FLAG_KEY = "bv.flags.siteRead";
const flagOn = () => {
  try {
    return globalThis.localStorage?.getItem(SITE_READ_FLAG_KEY) === "1";
  } catch {
    return false;
  }
};

const id = z.string().regex(/^[a-zA-Z0-9_:-]{1,200}$/);
const planVersion = z.int().positive().max(2147483647);
const role = z.enum(["OWNER", "ADMIN", "MEMBER"]);
const time = z.int().positive().max(8640000000000000);
const hash = z.string().regex(/^v1:[a-f0-9]{64}$/);
const principal = z.strictObject({
  tenantId: id,
  userId: id,
  companyId: id,
  agentId: id,
  runId: id,
  planVersion,
  role,
  authorizationRevision: id,
  policyRevision: id,
});
/** What the grant was given under. `/check` must repeat it exactly. */
const kept = z.object({
  runId: id,
  planVersion,
  role,
  authorizationRevision: id,
  policyRevision: id,
  baseline: z.string(),
  restriction: z.string(),
  mode: z.string(),
  costMicros: z.int(),
  thresholdMicros: z.int(),
  actionHash: hash,
});
const base = { decisionId: id, duration: z.enum(["task", "always"]), surface: z.enum(["desktop", "cli", "phone"]), expiresAt: time };
const entry = z.discriminatedUnion("verified", [
  z.object({
    ...base,
    verified: z.literal(true),
    origin: z.string(),
    toolName: z.literal("browser.read"),
    companyId: id,
    agentId: id,
    runId: id.nullable(),
    check: kept.nullable(),
  }),
  z.object({ ...base, verified: z.literal(false) }),
]);
type Entry = z.infer<typeof entry>;
const page = z.object({
  principal: principal.nullable(),
  entries: z.array(entry),
  truncated: z.boolean(),
  next: id.nullable(),
});
const allowed = z.object({ allowed: z.boolean() });
const revoked = z.object({ revoked: z.boolean() });
const asked = z.object({
  asked: z
    .object({ decisionId: id, actionHash: hash, expiresAt: time, phoneApprovalId: id.optional(),
      waits: z.literal(true).optional(), shown: z.string().optional() })
    .nullable(),
});
const answered = z.object({
  status: z.enum(["pending", "claimed", "refused", "used"]),
  /** Nobody refused it: its task is over, or the minutes of a yes ended before it was taken. */
  over: z.literal(true).optional(),
  /** What the yes to a waiting question was given under: its hash and minutes are made when it is opened. */
  granted: z.object({ actionHash: hash, expiresAt: time, principal }).optional(),
});
const withdrawn = z.object({ withdrawn: z.boolean() });

export interface SiteContext {
  companyId: string;
  agentId: string;
  runId: string;
  planVersion: number;
}
export type SiteQuestion = { origin: string; duration: "once" | "task" | "always"; surface: "desktop" | "phone" };
export type Asked = NonNullable<z.infer<typeof asked>["asked"]>;

/** Not an authority: a page of 200 each, so 50 pages hold far more than a person can grant. */
const MAX_PAGES = 50;
const POLL_MS = 2000;
/** A question that waits (platform switch APPROVALS_WAIT) is asked after quickly for a minute, then
 *  calmly. The phone can open it only while this computer asked within the last minute. */
const CALM_MS = 10_000;
const QUICK_FOR_MS = 60_000;

/** Waiting questions of this start. Any other one that is noted on this computer was left by an earlier start. */
const alive = new Set<string>();
const notedKey = (cfg: Config, user: { tenantId: string; userId: string }) => `bv.siteQuestions:${cfg.apiUrl}:${user.tenantId}:${user.userId}`;
const noted = (key: string): string[] => {
  try {
    const got: unknown = JSON.parse(globalThis.localStorage?.getItem(key) ?? "[]");
    return Array.isArray(got) ? got.filter((v) => id.safeParse(v).success) : [];
  } catch {
    return [];
  }
};
const note = (key: string, ids: string[]) => {
  try {
    if (ids.length) globalThis.localStorage?.setItem(key, JSON.stringify(ids));
    else globalThis.localStorage?.removeItem(key);
  } catch { /* The hourly look of the platform still closes it with its task. */ }
};

const pause = (ms: number, signal: AbortSignal, early?: (go: () => void) => void) =>
  new Promise<void>((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("Request aborted"));
    };
    const go = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      resolve();
    };
    const timer = setTimeout(go, ms);
    early?.(go);
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
  });

export function sitePermissionsClient(deps: {
  cfg: Config;
  /** The signed-in person. An answer about anyone else is refused. */
  user: { tenantId: string; userId: string };
  /** The run to ask for and to read under. Without it permissions can only be listed and ended. */
  context?: SiteContext;
  /**
   * `/request` and `/claim` as the native process sends them (`nativeSiteQuestions`): only it holds
   * the phone and the pairing handle, only what it asked can be decided on this computer, and only an
   * answer it took itself lets it read once. Without it a phone question is not asked.
   */
  native?: { ask(question: Record<string, unknown>): Promise<unknown>; claim(decisionId: string): Promise<unknown> };
  request?: Pick<RequestOpts, "fetchImpl" | "save">;
  pollMs?: number;
}) {
  const { cfg, user, context } = deps;
  const session = captureSession(cfg);
  // "once" has no saved permission: its taken answer is the server's word for one read.
  // It holds only under the principal it was asked for (the server takes no answer under another one).
  const once = new Map<string, Asked & { origin: string; who: string; state: "asked" | "granted" | "over" }>();
  let grants = new Map<string, Extract<Entry, { verified: true }> & { check: z.infer<typeof kept> }>();
  // When the question about it ends. Until then a lost answer is asked for again.
  const deadline = new Map<string, number>();
  // Waiting questions: when their quick asking began, and how to ask at once.
  const quick = new Map<string, { since: number; now?: () => void }>();
  const key = notedKey(cfg, user);
  const settled = (decisionId: string) => {
    quick.delete(decisionId);
    alive.delete(decisionId);
    note(key, noted(key).filter((v) => v !== decisionId));
  };
  // Rises with every revoke: an answer given before it is not used after it.
  let revokes = 0;
  // Revokes the server did not confirm. Nothing saved is used before they are done.
  const unfinished = new Set<string>();
  // Saved revocations of an earlier start that were not compared with the server's list yet.
  let unchecked: readonly string[] = [];

  async function post<T>(schema: z.ZodType<T>, path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    if (!isCurrentSession(cfg, session)) throw new Error("Session changed");
    const reply = await apiFetch(`/site-permissions/v1${path}`, { ...deps.request, cfg, method: "POST", body, signal });
    if (!isCurrentSession(cfg, session)) throw new Error("Session changed");
    return schema.parse(reply);
  }

  /** The same rules as `post` for an answer that came through the native process. */
  async function own<T>(schema: z.ZodType<T>, call: () => Promise<unknown> | undefined): Promise<T> {
    if (!isCurrentSession(cfg, session)) throw new Error("Session changed");
    const reply = await call();
    if (!isCurrentSession(cfg, session)) throw new Error("Session changed");
    return schema.parse(reply);
  }

  /** Every page, or an error: a part of the list must not look like all of it. */
  async function list(signal?: AbortSignal) {
    const entries: Entry[] = [];
    let who: z.infer<typeof principal> | null = null;
    let after: string | undefined;
    for (let n = 0; n < MAX_PAGES; n++) {
      const got = await post(page, "/list", { ...(context ? { context } : {}), ...(after ? { after } : {}) }, signal);
      if (got.principal && (got.principal.tenantId !== user.tenantId || got.principal.userId !== user.userId ||
          !context || (Object.keys(context) as (keyof SiteContext)[]).some((k) => got.principal?.[k] !== context[k])))
        throw new Error("Unexpected principal");
      // Revisions that moved between two pages do not make one list.
      if (n > 0 && JSON.stringify(got.principal) !== JSON.stringify(who)) throw new Error("List changed");
      who = got.principal;
      entries.push(...got.entries);
      if (!got.truncated) return { principal: who, entries };
      if (!got.next || got.next === after) throw new Error("List incomplete");
      after = got.next;
    }
    throw new Error("List incomplete");
  }

  /** Ends every saved permission of the person on the server. */
  async function end(decisionId: string): Promise<boolean> {
    revokes++;
    grants = new Map();
    unfinished.add(decisionId);
    // `true` is said only once. Gone from the list is the same answer.
    const done = (await post(revoked, "/revoke", { decisionId })).revoked ||
      !(await list()).entries.some((e) => e.decisionId === decisionId);
    if (done) unfinished.delete(decisionId);
    return done;
  }

  /** Ends what an earlier start revoked and the server still holds. */
  async function settle(saved: readonly string[]): Promise<boolean> {
    unchecked = saved;
    const open = (await list()).entries.find((e) => saved.includes(e.decisionId));
    if (open) unfinished.add(open.decisionId);
    unchecked = [];
    return !open || end(open.decisionId);
  }

  /** Whether an entry holds for this run, role and policy as they are now. */
  const holds = (who: z.infer<typeof principal> | null, e: Entry): e is Extract<Entry, { verified: true }> & { check: z.infer<typeof kept> } =>
    !!who && e.verified && !!e.check && e.companyId === who.companyId && e.agentId === who.agentId &&
    (e.runId === null || e.runId === who.runId) && (e.duration === "always") === (e.runId === null) &&
    e.check.planVersion === who.planVersion && e.check.role === who.role &&
    e.check.authorizationRevision === who.authorizationRevision && e.check.policyRevision === who.policyRevision;

  /** The permissions that hold for this run right now, bound to the principal. */
  async function usable(signal?: AbortSignal) {
    if (unchecked.length) await settle(unchecked);
    for (const decisionId of unfinished) await end(decisionId);
    if (unfinished.size) throw new Error("Revoke not finished");
    const at = revokes;
    const got = await list(signal);
    if (at !== revokes) throw new Error("Revoked meanwhile");
    const who = got.principal;
    const next: typeof grants = new Map();
    for (const e of got.entries) if (holds(who, e)) next.set(e.decisionId, e);
    grants = next;
    return { principal: who, entries: got.entries };
  }

  const bind = (who: z.infer<typeof principal>, g: { decisionId: string; origin: string; expiresAt: number }, actionHash: string, what: What) =>
    ({ ...who, decisionId: g.decisionId, actionHash, toolName: "browser.read" as const, origin: g.origin, expiresAt: g.expiresAt, what });

  /**
   * Waits for the person's answer. "claimed" is said once per question. A failed request does not end
   * the wait before the question ends: the answer may still come, or was taken and its reply was lost.
   */
  async function answer(decisionId: string, signal: AbortSignal) {
    for (;;) {
      signal.throwIfAborted();
      try {
        const got = deps.native
          ? await own(answered, () => deps.native?.claim(decisionId))
          : await post(answered, "/claim", { decisionId }, signal);
        if (got.status !== "pending") {
          settled(decisionId);
          return got;
        }
      } catch (e) {
        const final = !isCurrentSession(cfg, session) || String(e).includes("not asked here");
        if (final || signal.aborted || Date.now() >= (deadline.get(decisionId) ?? 0)) throw e;
      }
      const mine = quick.get(decisionId);
      const calm = !!mine && Date.now() - mine.since > QUICK_FOR_MS;
      await pause(calm ? CALM_MS : (deps.pollMs ?? POLL_MS), signal, (go) => { if (mine) mine.now = go; });
    }
  }

  const transport: SiteTrustTransport = {
    async check(target, signal) {
      if (target.tenantId !== user.tenantId || target.userId !== user.userId) return false;
      const at = revokes;
      const single = once.get(target.decisionId);
      if (single) {
        // The binding was compared with the server's current principal just before.
        if (single.state !== "granted" || single.origin !== target.origin || single.actionHash !== target.actionHash) return false;
        single.state = "over";
        return true;
      }
      const grant = grants.get(target.decisionId);
      if (!grant || grant.origin !== target.origin || grant.check.actionHash !== target.actionHash ||
          grant.expiresAt !== target.expiresAt) return false;
      const { baseline, restriction, mode, costMicros, thresholdMicros } = grant.check;
      const { companyId, agentId, runId, planVersion, role, authorizationRevision, policyRevision, toolName, origin } = target;
      const reply = await post(allowed, "/check", {
        decisionId: target.decisionId,
        authority: { companyId, agentId, runId, planVersion, role, authorizationRevision, policyRevision, toolName, origin,
          baseline, restriction, mode, costMicros, thresholdMicros },
      }, signal);
      return reply.allowed && at === revokes;
    },
    async revoke(actor) {
      if (actor.tenantId !== user.tenantId || actor.userId !== user.userId) return false;
      const single = once.get(actor.decisionId);
      if (single) {
        // Nothing is saved for one read. Never used here again; an unanswered
        // question still ends by itself on the server, so do not call it revoked.
        const done = single.state !== "asked";
        single.state = "over";
        return done;
      }
      return end(actor.decisionId);
    },
  };

  const binding = (decisionId: string, what: What): CurrentBinding => async (signal) => {
    const single = once.get(decisionId);
    if (single) {
      const who = (await list(signal)).principal;
      if (!who || JSON.stringify(who) !== single.who) {
        // Role, policy or plan moved on: it never holds again. No principal at all can be a pause.
        if (who) single.state = "over";
        throw new Error("No permission");
      }
      return bind(who, single, single.actionHash, what);
    }
    const { principal: who } = await usable(signal);
    const grant = grants.get(decisionId);
    if (!who || !grant) throw new Error("No permission");
    return bind(who, grant, grant.check.actionHash, what);
  };

  return {
    user,
    transport,
    binding,
    /** Null: the server refused and nobody was asked. */
    async ask(question: SiteQuestion, signal?: AbortSignal): Promise<Asked | null> {
      const { origin, duration, surface } = question;
      if (!context) throw new Error("No run");
      const body = { context, origin, duration, surface };
      if (surface === "phone" && (!deps.native || duration === "always")) return null;
      if (!isCurrentSession(cfg, session)) throw new Error("Session changed");
      // Read before asking: a change after this makes the answer unusable, never wider.
      const who = duration === "once" ? JSON.stringify((await list(signal)).principal) : "";
      const reply = deps.native
        ? await own(asked, () => deps.native?.ask(body))
        : await post(asked, "/request", body, signal);
      if (reply.asked) deadline.set(reply.asked.decisionId, reply.asked.waits ? Infinity : reply.asked.expiresAt);
      if (reply.asked?.waits) {
        quick.set(reply.asked.decisionId, { since: Date.now() });
        alive.add(reply.asked.decisionId);
        note(key, [...noted(key), reply.asked.decisionId]);
      }
      if (reply.asked && duration === "once") once.set(reply.asked.decisionId, { ...reply.asked, origin, who, state: "asked" });
      return reply.asked;
    },
    /** The person has just answered here: a waiting question is asked after at once. */
    hurry(decisionId: string) {
      const mine = quick.get(decisionId);
      if (!mine) return;
      mine.since = Date.now();
      mine.now?.();
    },
    /** Takes a waiting question back. Rejects when the server could not be told: the next `takeLeftBack` tries again. */
    async withdraw(decisionId: string): Promise<boolean> {
      quick.delete(decisionId);
      alive.delete(decisionId);
      const done = await post(withdrawn, "/withdraw", { decisionId }).then((r) => r.withdrawn, (e) => {
        if (e instanceof ApiError && e.status === 404) return false; // nothing waits there any more
        throw e;
      });
      settled(decisionId);
      return done;
    },
    /** Questions of an earlier start, and those whose end the server was not told: nobody here waits for them. */
    async takeLeftBack() {
      for (const decisionId of noted(key)) if (!alive.has(decisionId)) await this.withdraw(decisionId).catch(() => undefined);
    },
    /** Waits for the answer and takes it. Open the reader after it, so that the page of that moment is read. "over": nobody refused it. */
    async claim(decisionId: string, signal: AbortSignal): Promise<boolean | "over"> {
      const single = once.get(decisionId);
      if (single && single.state !== "asked") return false;
      const { status, over, granted } = await answer(decisionId, signal);
      if (single) {
        if (single.state !== "asked") return false; // ended here meanwhile
        if (status === "claimed" && single.waits) {
          if (!granted) {
            single.state = "over";
            throw new Error("Answer lost");
          }
          Object.assign(single, { actionHash: granted.actionHash, expiresAt: granted.expiresAt, who: JSON.stringify(granted.principal) });
        }
        single.state = status === "claimed" ? "granted" : "over";
        // The yes was taken, its reply was lost: it cannot be used, but it was no refusal.
        if (status === "used") throw new Error("Answer lost");
        return over ? "over" : status === "claimed";
      }
      if (over) return "over";
      if (status !== "used") return status === "claimed";
      // Taken before, for example by a claim whose reply was lost: the list knows.
      return (await list(signal)).entries.some((e) => e.decisionId === decisionId);
    },
    /** Source of listTrustedSites. */
    snapshot: (what: What) => async (): Promise<unknown> => {
      const { principal: who } = await usable();
      return who && {
        principals: [who],
        grants: [...grants.values()].map((g) => bind(who, g, g.check.actionHash, what)),
      };
    },
    /** What the native check needs beside the target. Null for "once", which has no saved permission. */
    grant(decisionId: string): SiteGrant | null {
      const check = grants.get(decisionId)?.check;
      if (!check) return null;
      const { baseline, restriction, mode, costMicros, thresholdMicros } = check;
      return { baseline, restriction, mode, costMicros, thresholdMicros };
    },
    /** Everything the person can end, also what cannot be used by this run or not be verified. `now`: it can be used. */
    held: async () => {
      const { principal: who, entries } = await list();
      return entries.map((e) => ({ ...e, now: holds(who, e) }));
    },
    /** Whether a "once" was allowed and not used up by a read. */
    unread(decisionId: string): boolean {
      const single = once.get(decisionId);
      return single?.state === "granted" && single.expiresAt > Date.now();
    },
    /**
     * After a start: a revocation that is saved on this computer but that the
     * server never took. True when the server holds none of them any more.
     */
    finishRevokes: settle,
  };
}
export type SitePermissionsClient = ReturnType<typeof sitePermissionsClient>;

/** `/request` and `/claim` through the native process (src-tauri/src/site_read/server.rs). */
export const nativeSiteQuestions = (invoke: Invoke) => ({
  ask: (question: Record<string, unknown>) => invoke("site_read_ask", { question }),
  claim: (decisionId: string) => invoke("site_read_claim", { decisionId }),
});

/**
 * The parts joined: server transport, pinned document, saved revocations and
 * audit. Null while the switch is off. The native half refuses on its own
 * (`ENABLED` in src-tauri/src/site_read.rs).
 */
export async function openSitePermissions(invoke: Invoke, client: SitePermissionsClient, on: () => boolean = flagOn) {
  if (!on()) return null;
  let compared = false;
  /** Rejects when the ends saved on this computer cannot be read. */
  const compare = async () => {
    const saved = await invoke("site_read_revocations", client.user);
    if (!Array.isArray(saved) || saved.some((v) => typeof v !== "string")) throw new Error("saved revocations unavailable");
    compared = true;
    // Not fatal: nothing saved is used before it is done, and every use tries again.
    return client.finishRevokes(saved as string[]).catch(() => false);
  };
  // Unreadable: nothing is read from a page until it can be compared, but a permission can still be ended.
  const revokesFinished = await compare().catch(() => false);
  void client.takeLeftBack();
  const hostFor = async (binding: CurrentBinding) => {
    if (!compared) await compare();
    return createSiteReadHost({ transport: client.transport, ...(await nativeSiteReadPorts(invoke, client.user, binding, client.grant)) });
  };
  return {
    revokesFinished,
    ask: client.ask,
    claim: client.claim,
    held: client.held,
    unread: client.unread,
    withdraw: client.withdraw,
    /**
     * The native question about something asked with `ask` for this computer. False: refused. For one
     * that waits also "later" (nothing was decided) and "over"; `claim` then gets the answer at once.
     */
    async decide(decisionId: string): Promise<boolean | "later" | "over"> {
      const got = await invoke("site_read_decide", { decisionId });
      if (got !== "later") client.hurry(decisionId);
      return got === "later" || got === "over" ? got : got === true;
    },
    /** Everything the native process needs to check a saved permission itself. Rejects when it does not hold now. */
    async target(decisionId: string) {
      const now = await client.binding(decisionId, "dom")(new AbortController().signal);
      return { ...now, grant: client.grant(decisionId) };
    },
    /** The reader of one permission of this run. Rejects when it does not hold now. */
    async reader(decisionId: string, what: What) {
      const binding = client.binding(decisionId, what);
      const host = await hostFor(binding);
      return siteReader(await binding(new AbortController().signal), host);
    },
    /** Null when the list could not be read. */
    async sites(what: What) {
      const host = await hostFor(async () => {
        throw new Error("list only");
      });
      return listTrustedSites({ snapshot: client.snapshot(what) }, host);
    },
    /**
     * Ends an entry of `held()`, also one given under another role, agent or run,
     * or one that cannot be verified. Saved on this computer next to the server
     * call: false means not confirmed yet, and the next use or start finishes it.
     * Rejects when it is neither confirmed nor saved: then a restart forgets it.
     */
    async end(decisionId: string): Promise<boolean> {
      const actor = { ...client.user, decisionId };
      const save = () => invoke("site_read_revoke", { actor });
      const host = await hostFor(async () => {
        throw new Error("end only");
      }).catch(() => null);
      let done: boolean;
      if (host) done = await host.revoke(actor);
      else {
        // The saved ends cannot be read: the server is asked all the same.
        void save().catch(() => undefined);
        done = await client.transport.revoke(actor).catch(() => false);
        const outcome = done ? "revoked" : "revoke-failed";
        void invoke("site_read_report", { entry: { decisionId, outcome } }).catch(() => undefined);
      }
      // Safe to repeat. Resolves only when the end is on disk.
      if (!done) await save();
      return done;
    },
  };
}
