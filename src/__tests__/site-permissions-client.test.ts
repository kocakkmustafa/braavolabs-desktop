import { beforeEach, expect, it, vi } from "vitest";
import { openSitePermissions, SITE_READ_FLAG_KEY, sitePermissionsClient } from "../site-permissions-client";

const user = { tenantId: "t", userId: "u" };
const context = { companyId: "c", agentId: "a", runId: "r", planVersion: 1 };
const principal = { ...user, ...context, role: "MEMBER", authorizationRevision: "role1", policyRevision: "42" };
const origin = "https://example.org";
const dom = { op: "read", what: "dom" } as const;
const actionHash = "v1:" + "a".repeat(64);
let n = 0;

const check = {
  runId: "r",
  planVersion: 1,
  role: "MEMBER",
  authorizationRevision: "role1",
  policyRevision: "42",
  baseline: "inherit",
  restriction: "inherit",
  mode: "auto",
  costMicros: 0,
  thresholdMicros: 1,
  actionHash,
};
const saved = (over: Record<string, unknown> = {}): Record<string, any> => ({
  decisionId: `d${++n}`,
  duration: "task",
  surface: "desktop",
  expiresAt: Date.now() + 600_000,
  verified: true,
  origin,
  toolName: "browser.read",
  companyId: "c",
  agentId: "a",
  runId: "r",
  check,
  ...over,
});
const reply = (value: unknown, status = 200) => ({
  ok: status < 300,
  status,
  statusText: "",
  headers: new Map(),
  json: async () => value,
});

/** A small stand-in for the platform route: one revoke ends all. */
function platform(entries: Record<string, any>[] = []) {
  const state = {
    entries,
    principal: principal as Record<string, unknown> | null,
    allowed: true,
    pageSize: 200,
    answers: [] as string[],
    asked: null as unknown,
    revokeFails: false,
    calls: [] as { path: string; body: any }[],
  };
  const fetchImpl = vi.fn(async (url: string, init: any): Promise<any> => {
    const path = new URL(url).pathname.replace("/api/v1/site-permissions/v1", "");
    const body = JSON.parse(init.body);
    state.calls.push({ path, body });
    const has = state.entries.some((e) => e.decisionId === body.decisionId);
    if (path === "/list") {
      const from = body.after ? state.entries.findIndex((e) => e.decisionId === body.after) + 1 : 0;
      const part = state.entries.slice(from, from + state.pageSize);
      const truncated = from + part.length < state.entries.length;
      return reply({
        policyRevision: "42",
        principal: state.principal,
        entries: part,
        truncated,
        next: truncated ? part[part.length - 1]?.decisionId : null,
      });
    }
    if (path === "/check") return reply({ allowed: state.allowed && has, policyRevision: "42" });
    if (path === "/revoke") {
      if (state.revokeFails) return reply({ error: "down" }, 503);
      if (has) state.entries = [];
      return reply({ revoked: has, policyRevision: "42" });
    }
    if (path === "/request") return reply({ asked: state.asked });
    if (path === "/claim") return reply({ status: state.answers.shift() ?? "used" });
    return reply({ error: "Not found" }, 404);
  });
  const count = (path: string) => state.calls.filter((c) => c.path === path).length;
  const first = (path: string) => state.calls.find((c) => c.path === path)?.body;
  return { state, fetchImpl, count, first };
}

function native(disk = new Set<string>()) {
  return vi.fn(async (cmd: string, args?: Record<string, any>) => {
    if (cmd === "site_read_revocations") return [...disk];
    if (cmd === "site_read_document") return "TOP:L1";
    if (cmd === "site_read_page") return "page";
    if (cmd === "site_read_revoke") disk.add(args?.actor.decisionId);
    return null;
  });
}
const cfg = () => ({ apiUrl: "https://example.test/api/v1", token: "synthetic" });
const clientOf = (p: ReturnType<typeof platform>, over: Record<string, unknown> = {}) =>
  sitePermissionsClient({ cfg: cfg(), user, context, pollMs: 1, request: { fetchImpl: p.fetchImpl }, ...over });
const open = async (p: ReturnType<typeof platform>, invoke = native(), client = clientOf(p)) => {
  const sites = await openSitePermissions(invoke, client, () => true);
  if (!sites) throw new Error("closed");
  return sites;
};
const signal = () => new AbortController().signal;

beforeEach(() => vi.unstubAllGlobals());

it("does nothing while the switch is off", async () => {
  const p = platform([saved()]);
  const invoke = native();
  expect(await openSitePermissions(invoke, clientOf(p))).toBeNull();
  vi.stubGlobal("localStorage", { getItem: () => "0" });
  expect(await openSitePermissions(invoke, clientOf(p))).toBeNull();
  expect(invoke).not.toHaveBeenCalled();
  expect(p.fetchImpl).not.toHaveBeenCalled();
  vi.stubGlobal("localStorage", { getItem: (k: string) => (k === SITE_READ_FLAG_KEY ? "1" : null) });
  expect(await openSitePermissions(invoke, clientOf(p))).not.toBeNull();
});

it("reads with a saved permission and sends exactly the bound check", async () => {
  const mine = saved();
  const p = platform([mine]);
  const reader = await (await open(p)).reader(mine.decisionId, "dom");
  expect(await reader.read(dom)).toBe("page");
  const { actionHash: _, ...echo } = check;
  expect(p.first("/check")).toEqual({
    decisionId: mine.decisionId,
    authority: { ...echo, companyId: "c", agentId: "a", toolName: "browser.read", origin },
  });
  p.state.allowed = false;
  expect(await reader.read(dom)).toBeNull();
});

it("uses an always permission under this run, and none of another run, agent, role or revision", async () => {
  const always = saved({ duration: "always", runId: null, check: { ...check, runId: "older" } });
  const p = platform([
    always,
    saved({ runId: "other" }),
    saved({ agentId: "b" }),
    saved({ check: null }),
    saved({ runId: null }),
    saved({ check: { ...check, role: "ADMIN" } }),
    saved({ check: { ...check, policyRevision: "41" } }),
    { decisionId: `d${++n}`, duration: "task", surface: "cli", expiresAt: Date.now() + 1000, verified: false },
  ]);
  const sites = await open(p);
  expect(await sites.sites("dom")).toHaveLength(1);
  expect(await sites.held()).toHaveLength(8);
  expect(await (await sites.reader(always.decisionId, "dom")).read(dom)).toBe("page");
  expect(p.first("/check").authority.runId).toBe("r");
  await expect(sites.reader(p.state.entries[1]?.decisionId, "dom")).rejects.toThrow("No permission");
});

it("one revoke drops every permission here too, and the answer of a check on its way", async () => {
  const [a, b] = [saved(), saved()];
  const p = platform([a, b]);
  const client = clientOf(p);
  const sites = await open(p, native(), client);
  const other = await sites.reader(b.decisionId, "dom");
  const listed = await sites.sites("dom");
  const target = { ...(await client.binding(b.decisionId, "dom")(signal())), documentId: "TOP:L1" } as never;
  const onItsWay = client.transport.check(target, signal());
  expect(await listed?.[0]?.revoke()).toBe(true);
  expect(await onItsWay).toBe(false);
  expect(await client.transport.check(target, signal())).toBe(false);
  expect(await other.read(dom)).toBeNull();
  expect(await sites.sites("dom")).toEqual([]);
});

it("finishes a revoke after a restart that the server never took", async () => {
  const mine = saved();
  const p = platform([mine]);
  const disk = new Set<string>();
  const first = await open(p, native(disk));
  p.state.revokeFails = true;
  expect(await (await first.reader(mine.decisionId, "dom")).revoke()).toBe(false);
  await vi.waitFor(() => expect([...disk]).toEqual([mine.decisionId]));
  const again = await open(p, native(disk));
  expect(again.revokesFinished).toBe(false);
  // Shown as ending, not as active, also by a client that did not make the revoke.
  const other = clientOf(p);
  other.finishRevokes = async () => false;
  expect(await (await open(p, native(disk), other)).sites("dom")).toMatchObject([{ revocationPending: true }]);
  p.state.revokeFails = false;
  expect((await open(p, native(disk))).revokesFinished).toBe(true);
  expect(p.state.entries).toEqual([]);
  // Nothing of ours is held: no second revoke, a newer permission stays.
  p.state.entries = [saved()];
  const before = p.count("/revoke");
  expect((await open(p, native(disk))).revokesFinished).toBe(true);
  expect(p.count("/revoke")).toBe(before);
});

it("ends a held permission of another role, agent or run, also over a restart", async () => {
  for (const over of [
    { runId: "other" },
    { agentId: "b" },
    { companyId: "c2" },
    { check: { ...check, role: "ADMIN" } },
    { check: null },
    { verified: false },
  ]) {
    const [foreign, mine] = [saved(over), saved()];
    const p = platform([foreign, mine]);
    const disk = new Set<string>();
    const sites = await open(p, native(disk));
    expect((await sites.held()).map((e) => e.decisionId)).toContain(foreign.decisionId);
    await expect(sites.reader(foreign.decisionId, "dom")).rejects.toThrow("No permission");
    // The server does not answer: not called ended, and nothing saved is used meanwhile.
    p.state.revokeFails = true;
    expect(await sites.end(foreign.decisionId)).toBe(false);
    await vi.waitFor(() => expect([...disk]).toEqual([foreign.decisionId]));
    await expect(sites.reader(mine.decisionId, "dom")).rejects.toBeDefined();
    p.state.revokeFails = false;
    expect((await open(p, native(disk))).revokesFinished).toBe(true);
    expect(p.state.entries).toEqual([]);
    // Confirmed at once when the server answers.
    const next = saved(over);
    p.state.entries = [next];
    const again = await open(p, native(disk));
    expect(await again.end(next.decisionId)).toBe(true);
    expect(await again.held()).toEqual([]);
    expect(p.state.calls.filter((c) => c.path === "/revoke").at(-1)?.body).toEqual({ decisionId: next.decisionId });
  }
});

it("does not promise an end that was neither confirmed nor saved", async () => {
  const foreign = saved({ runId: "other" });
  const p = platform([foreign]);
  const ok = native();
  const full = vi.fn(async (cmd: string, args?: Record<string, any>) => {
    if (cmd === "site_read_revoke") throw new Error("disk full");
    return ok(cmd, args);
  });
  const sites = await open(p, full as never);
  p.state.revokeFails = true;
  await expect(sites.end(foreign.decisionId)).rejects.toThrow("disk full");
  p.state.revokeFails = false;
  expect(await sites.end(foreign.decisionId)).toBe(true); // confirmed by the server is enough
});

it("ends a permission while the saved ends cannot be read, and reads no page", async () => {
  for (const from of ["start", "later"]) {
    const [foreign, mine] = [saved({ runId: "other" }), saved()];
    const p = platform([foreign, mine]);
    const disk = new Set<string>();
    const ok = native(disk);
    let broken = from === "start";
    const invoke = vi.fn(async (cmd: string, args?: Record<string, any>) => {
      if (broken && cmd === "site_read_revocations") throw new Error("saved revocations cannot be read");
      return ok(cmd, args);
    });
    const sites = await open(p, invoke as never);
    expect(sites.revokesFinished).toBe(from === "later");
    broken = true;
    await expect(sites.reader(mine.decisionId, "dom")).rejects.toThrow("cannot be read");
    p.state.revokeFails = true;
    expect(await sites.end(foreign.decisionId)).toBe(false);
    expect([...disk]).toEqual([foreign.decisionId]);
    p.state.revokeFails = false;
    expect(await sites.end(foreign.decisionId)).toBe(true);
    expect(p.state.entries).toEqual([]);
    // Readable again: compared before the first use.
    p.state.entries = [mine];
    broken = false;
    expect(await (await sites.reader(mine.decisionId, "dom")).read(dom)).toBe("page");
  }
});

it("uses nothing saved until a failed revoke is confirmed", async () => {
  const [a, b] = [saved(), saved()];
  const p = platform([a, b]);
  const sites = await open(p);
  const [first, second] = [await sites.reader(a.decisionId, "dom"), await sites.reader(b.decisionId, "dom")];
  p.state.revokeFails = true;
  expect(await first.revoke()).toBe(false);
  expect(await second.read(dom)).toBeNull();
  await expect(sites.reader(b.decisionId, "dom")).rejects.toBeDefined();
  p.state.revokeFails = false;
  expect(await sites.sites("dom")).toEqual([]);
  expect(p.state.entries).toEqual([]);
});

it("uses nothing saved while the revokes of an earlier start could not be compared", async () => {
  const [a, b] = [saved(), saved()];
  const p = platform([a, b]);
  p.fetchImpl.mockImplementationOnce(async () => reply({ error: "down" }, 503));
  const sites = await open(p, native(new Set([a.decisionId])));
  expect(sites.revokesFinished).toBe(false);
  await expect(sites.reader(b.decisionId, "dom")).rejects.toBeDefined();
  expect(p.state.entries).toEqual([]);
});

it("an answer for one read ends when the role or a revision changes after it", async () => {
  for (const change of [{ policyRevision: "43" }, { role: "ADMIN" }]) {
    const p = platform();
    const decisionId = `d${++n}`;
    p.state.asked = { decisionId, actionHash, expiresAt: Date.now() + 600_000 };
    p.state.answers = ["claimed"];
    const sites = await open(p);
    await sites.ask({ origin, duration: "once", surface: "desktop" });
    expect(await sites.claim(decisionId, signal())).toBe(true);
    p.state.principal = { ...principal, ...change };
    await expect(sites.reader(decisionId, "dom")).rejects.toThrow("No permission");
  }
});

it("waits on through a lost connection until the question ends, but not after a cancel", async () => {
  const p = platform();
  const asked = { decisionId: "q1", actionHash, expiresAt: Date.now() + 60_000 };
  const claim = vi.fn<(id: string) => Promise<unknown>>().mockRejectedValueOnce("no answer").mockRejectedValueOnce("no answer").mockResolvedValue({ status: "claimed" });
  const client = clientOf(p, { native: { ask: async () => ({ asked }), claim } });
  await client.ask({ origin, duration: "task", surface: "phone" });
  expect(await client.claim("q1", signal())).toBe(true);
  expect(claim).toHaveBeenCalledTimes(3);
  claim.mockReset().mockRejectedValue("not asked here");
  await expect(client.claim("q1", signal())).rejects.toBe("not asked here");
  claim.mockReset().mockRejectedValue("no answer");
  asked.decisionId = "q2";
  asked.expiresAt = Date.now() - 1;
  await client.ask({ origin, duration: "task", surface: "phone" });
  await expect(client.claim("q2", signal())).rejects.toBe("no answer");
  expect(claim).toHaveBeenCalledTimes(1);
  await expect(client.claim("q2", AbortSignal.abort())).rejects.toThrow();
  expect(claim).toHaveBeenCalledTimes(1);
});

it("says which permissions hold now", async () => {
  const good = saved();
  const old = [{ policyRevision: "41" }, { role: "ADMIN" }, { planVersion: 2 }, { authorizationRevision: "role0" }].map((over) => saved({ check: { ...check, ...over } }));
  expect((await clientOf(platform([good, ...old])).held()).map((e) => e.now)).toEqual([true, false, false, false, false]);
});

it("an allowed once is unread until it is used, runs out or its role changes; a lost yes is no refusal", async () => {
  const p = platform();
  const ask = async (expiresAt: number, status = "claimed") => {
    const decisionId = `d${++n}`;
    p.state.asked = { decisionId, actionHash, expiresAt };
    p.state.answers = [status];
    await client.ask({ origin, duration: "once", surface: "desktop" });
    return decisionId;
  };
  const client = clientOf(p);
  const good = await ask(Date.now() + 60_000);
  expect(client.unread(good)).toBe(false);
  await client.claim(good, signal());
  expect(client.unread(good)).toBe(true);
  const old = await ask(Date.now() - 1);
  await client.claim(old, signal());
  expect(client.unread(old)).toBe(false);
  const lost = await ask(Date.now() + 60_000, "used");
  await expect(client.claim(lost, signal())).rejects.toThrow("Answer lost");
  p.state.principal = null;
  await expect(client.binding(good, "dom")(signal())).rejects.toThrow("No permission");
  expect(client.unread(good)).toBe(true);
  p.state.principal = { ...principal, role: "ADMIN" };
  await expect(client.binding(good, "dom")(signal())).rejects.toThrow("No permission");
  p.state.principal = principal;
  expect(client.unread(good)).toBe(false);
});

it("finds a permission whose claim answer was lost", async () => {
  const mine = saved();
  const p = platform([mine]);
  p.state.answers = ["used", "used"];
  const sites = await open(p);
  expect(await sites.claim(mine.decisionId, signal())).toBe(true);
  expect(await sites.claim("gone", signal())).toBe(false);
});

it("says a repeated revoke is done only when the full list no longer holds it", async () => {
  const p = platform([saved(), saved(), saved()]);
  p.state.pageSize = 1;
  const client = clientOf(p);
  const last = p.state.entries[2]?.decisionId;
  expect(await client.held()).toHaveLength(3);
  expect(await client.transport.revoke({ ...user, decisionId: "gone" })).toBe(true);
  p.fetchImpl.mockImplementationOnce(async () => reply({ revoked: false }));
  expect(await client.transport.revoke({ ...user, decisionId: last })).toBe(false);
  expect(await client.transport.revoke({ ...user, userId: "x", decisionId: last })).toBe(false);
});

it("asks for one read, waits for the answer and uses it once", async () => {
  const p = platform();
  const question = { decisionId: `d${++n}`, actionHash, expiresAt: Date.now() + 600_000 };
  p.state.asked = question;
  p.state.answers = ["pending", "pending", "claimed"];
  const sites = await open(p);
  expect(await sites.ask({ origin, duration: "once", surface: "desktop" })).toEqual(question);
  expect(p.first("/request")).toEqual({ context, origin, duration: "once", surface: "desktop" });
  const reader = await sites.reader(question.decisionId, "dom");
  expect(await reader.read(dom)).toBeNull(); // not answered yet
  expect(p.count("/claim")).toBe(0);
  expect(await sites.claim(question.decisionId, signal())).toBe(true);
  expect(await reader.read(dom)).toBe("page");
  expect(await reader.read(dom)).toBeNull();
  expect(p.count("/claim")).toBe(3);
  expect(p.count("/check")).toBe(0);
});

it("a refused read gives nothing, and waiting ends with the signal", async () => {
  const p = platform();
  const decisionId = `d${++n}`;
  p.state.asked = { decisionId, actionHash, expiresAt: Date.now() + 600_000 };
  p.state.answers = ["refused"];
  const sites = await open(p);
  await sites.ask({ origin, duration: "once", surface: "desktop" });
  expect(await sites.claim(decisionId, signal())).toBe(false);
  expect(await (await sites.reader(decisionId, "dom")).read(dom)).toBeNull();
  p.state.answers = Array(10_000).fill("pending");
  const stop = new AbortController();
  const waiting = sites.claim("d-other", stop.signal);
  setTimeout(() => stop.abort(), 20);
  await expect(waiting).rejects.toBeDefined();
});

it("asks the phone only through the native port, never for always", async () => {
  const p = platform();
  const phone = { origin, duration: "task", surface: "phone" } as const;
  expect(await clientOf(p).ask(phone)).toBeNull();
  const asked = { decisionId: "d", actionHash, expiresAt: Date.now() + 1000, phoneApprovalId: "p16_x" };
  const ask = vi.fn(async () => ({ asked }));
  const claim = vi.fn(async () => ({ status: "claimed" }));
  const client = clientOf(p, { native: { ask, claim } });
  expect(await client.ask({ ...phone, duration: "always" })).toBeNull();
  expect(ask).not.toHaveBeenCalled();
  expect(await client.ask(phone)).toEqual(asked);
  expect(ask).toHaveBeenCalledWith({ context, ...phone });
  // The answer is taken natively as well: only then can this computer use it.
  expect(await client.claim("d", signal())).toBe(true);
  expect(claim).toHaveBeenCalledWith("d");
  expect(p.count("/claim") + p.count("/request")).toBe(0);
  expect(p.fetchImpl).not.toHaveBeenCalled();
});

it("refuses another person's or run's answer, an ended run and another session", async () => {
  const mine = saved();
  for (const wrong of [
    { ...principal, userId: "x" },
    { ...principal, runId: "x" },
  ]) {
    const p = platform([mine]);
    p.state.principal = wrong;
    await expect(clientOf(p).held()).rejects.toThrow("Unexpected principal");
  }
  const ended = platform([mine]);
  ended.state.principal = null;
  expect(await (await open(ended)).sites("dom")).toBeNull();
  const own = cfg();
  const p = platform([mine]);
  const client = sitePermissionsClient({ cfg: own, user, context, request: { fetchImpl: p.fetchImpl } });
  own.token = "someone else";
  await expect(client.held()).rejects.toThrow("Session changed");
  expect(p.fetchImpl).not.toHaveBeenCalled();
});

it("gives the native check what the permission was given under, and nothing for one read", async () => {
  const mine = saved();
  const p = platform([mine]);
  const invoke = native();
  const reader = await (await open(p, invoke)).reader(mine.decisionId, "dom");
  expect(await reader.read(dom)).toBe("page");
  const { baseline, restriction, mode, costMicros, thresholdMicros } = check;
  const grant = { baseline, restriction, mode, costMicros, thresholdMicros };
  const target = { ...principal, decisionId: mine.decisionId, actionHash, toolName: "browser.read", origin, expiresAt: mine.expiresAt, what: "dom", grant };
  const sent = (cmd: string) => invoke.mock.calls.filter((c) => c[0] === cmd).map((c) => c[1]?.target);
  expect(sent("site_read_document")).toEqual([target, target]);
  expect(sent("site_read_page")).toEqual([{ ...target, documentId: "TOP:L1" }]);

  p.state.asked = { decisionId: "one", actionHash, expiresAt: Date.now() + 60_000 };
  p.state.answers = ["claimed"];
  const sites = await open(p, invoke);
  await sites.ask({ origin, duration: "once", surface: "desktop" });
  expect(await sites.claim("one", signal())).toBe(true);
  invoke.mockClear();
  expect(await (await sites.reader("one", "dom")).read(dom)).toBe("page");
  expect(sent("site_read_page")).toEqual([expect.objectContaining({ decisionId: "one", grant: null })]);
});

it("lists and ends without a run, and asks for nothing", async () => {
  const mine = saved();
  const p = platform([mine]);
  p.state.principal = null;
  const sites = await open(p, native(), clientOf(p, { context: undefined }));
  expect((await sites.held()).map((e) => e.decisionId)).toEqual([mine.decisionId]);
  expect(p.first("/list")).toEqual({});
  await expect(sites.ask({ origin, duration: "task", surface: "desktop" })).rejects.toThrow("No run");
  await expect(sites.reader(mine.decisionId, "dom")).rejects.toThrow();
  expect(await sites.end(mine.decisionId)).toBe(true);
});

it("the decision on this computer is only what the native question answered", async () => {
  const p = platform();
  const invoke = vi.fn(async (cmd: string) => (cmd === "site_read_revocations" ? [] : cmd === "site_read_decide" ? "yes" : null));
  const sites = await openSitePermissions(invoke, clientOf(p), () => true);
  expect(await sites?.decide("d")).toBe(false);
  expect(invoke).toHaveBeenCalledWith("site_read_decide", { decisionId: "d" });
});

// ── a question that waits (platform switch APPROVALS_WAIT) ──
const waiting = (decisionId: string, over: Record<string, unknown> = {}) => ({ asked: { decisionId, actionHash, expiresAt: Date.now() - 1, waits: true, shown: "s1", ...over } });
const store = () => {
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) });
  return kept;
};

it("a waiting question outlives its first opening and lost connections; a once holds for the opening that was allowed", async () => {
  const kept = store();
  const p = platform();
  const allowedHash = "v1:" + "b".repeat(64), moved = { ...principal, policyRevision: "43" };
  const granted = { actionHash: allowedHash, expiresAt: Date.now() + 60_000, principal: Object.fromEntries(Object.entries(moved).reverse()) };
  const claim = vi.fn<(id: string) => Promise<unknown>>().mockRejectedValueOnce("no answer").mockResolvedValueOnce({ status: "pending" }).mockResolvedValue({ status: "claimed", granted });
  const client = clientOf(p, { native: { ask: async () => waiting("w1"), claim } });
  await client.ask({ origin, duration: "once", surface: "phone" });
  expect([...kept.values()]).toEqual(['["w1"]']);
  expect(await client.claim("w1", signal())).toBe(true);
  expect(kept.size).toBe(0);
  expect(client.unread("w1")).toBe(true);
  p.state.principal = moved; // what the yes was given under, not what it was asked under
  expect(await client.binding("w1", "dom")(signal())).toMatchObject({ actionHash: allowedHash, expiresAt: granted.expiresAt, policyRevision: "43" });
});

it("says over when nobody refused, and takes no once without the word of what was allowed", async () => {
  store();
  const p = platform();
  const native = { ask: vi.fn(async () => waiting("w2")), claim: vi.fn(async (): Promise<unknown> => ({ status: "refused", over: true })) };
  const client = clientOf(p, { native });
  for (const [id, duration] of [["w2", "once"], ["w3", "task"]] as const) {
    native.ask.mockResolvedValue(waiting(id));
    await client.ask({ origin, duration, surface: "phone" });
    expect(await client.claim(id, signal())).toBe("over");
  }
  native.ask.mockResolvedValue(waiting("w4"));
  native.claim.mockResolvedValue({ status: "claimed" });
  await client.ask({ origin, duration: "once", surface: "phone" });
  await expect(client.claim("w4", signal())).rejects.toThrow("Answer lost");
  expect(client.unread("w4")).toBe(false);
});

it("takes back what an earlier start left, but no question of this one", async () => {
  const kept = store();
  const p = platform();
  const down = vi.fn(async () => reply({ error: "down" }, 503));
  const native = { ask: async () => waiting("w5"), claim: async () => ({ status: "pending" }) };
  await clientOf(p, { native }).ask({ origin, duration: "task", surface: "phone" });
  const key = [...kept.keys()][0]!;
  kept.set(key, '["old1","w5","../x"]');
  await clientOf(p, { request: { fetchImpl: down } }).takeLeftBack();
  expect(JSON.parse(kept.get(key)!)).toContain("old1"); // the server was not told
  await clientOf(p).takeLeftBack(); // this stand-in answers 404: nothing waits there any more
  expect(p.state.calls.filter((c) => c.path === "/withdraw").map((c) => c.body)).toEqual([{ decisionId: "old1" }]);
  expect(kept.get(key)).toBe('["w5"]');
  await clientOf(p).withdraw("w5");
  expect(kept.size).toBe(0);
});

it("asks calmly after a minute, and at once when the person has answered here", async () => {
  store();
  vi.useFakeTimers();
  try {
    const claim = vi.fn(async (): Promise<unknown> => ({ status: "pending" }));
    const client = clientOf(platform(), { pollMs: undefined, native: { ask: async () => waiting("w6"), claim } });
    await client.ask({ origin, duration: "task", surface: "desktop" });
    const got = client.claim("w6", signal());
    await vi.advanceTimersByTimeAsync(62_000);
    const before = claim.mock.calls.length;
    expect(before).toBeGreaterThan(25);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(claim.mock.calls.length - before).toBeLessThanOrEqual(6);
    expect(claim.mock.calls.length - before).toBeGreaterThanOrEqual(5); // the phone can open it only while we ask
    claim.mockResolvedValue({ status: "claimed" });
    client.hurry("w6");
    await vi.advanceTimersByTimeAsync(1);
    expect(await got).toBe(true);
  } finally { vi.useRealTimers(); }
});

it("passes the words of the native question on", async () => {
  for (const [said, want] of [[true, true], [false, false], [null, false], ["later", "later"], ["over", "over"]] as const) {
    const sites = await open(platform(), vi.fn(async (cmd: string) => (cmd === "site_read_revocations" ? [] : said)) as never);
    expect(await sites.decide("d1")).toBe(want);
  }
});
