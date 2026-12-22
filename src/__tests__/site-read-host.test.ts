import { expect, it, vi } from "vitest";
import { siteReader } from "../site-read";
import { createSiteReadHost } from "../site-read-host";

const scope = {
  decisionId: "d",
  tenantId: "t",
  userId: "u",
  companyId: "c",
  agentId: "a",
  runId: "r",
  role: "MEMBER",
  planVersion: 1,
  authorizationRevision: "role1",
  policyRevision: "epoch1",
  actionHash: "v1:" + "a".repeat(64),
  toolName: "browser.read",
  origin: "https://example.org",
  what: "dom",
  expiresAt: Date.now() + 600000,
};
let n = 0;
let target: never;
let actor = { tenantId: "t", userId: "u", decisionId: "d" };
const dom = { op: "read", what: "dom" } as const;
const live = () => new AbortController().signal;

function setup(
  over: {
    check?: (target: never, signal: AbortSignal) => Promise<boolean>;
    read?: () => Promise<string | null>;
  } = {},
) {
  // site-read.ts keeps cancellation per decision: use a fresh decision per case.
  const own = { ...scope, decisionId: `d${++n}` };
  target = { ...own, documentId: "p1" } as never;
  actor = { tenantId: "t", userId: "u", decisionId: own.decisionId };
  const check = vi.fn(over.check ?? (async () => true));
  const revoke = vi.fn(async () => true);
  const read = vi.fn(over.read ?? (async () => "page"));
  const audit = vi.fn();
  const host = createSiteReadHost({
    transport: { check, revoke },
    document: { current: async () => [target], read },
    audit,
  });
  return { check, revoke, read, audit, host, reader: siteReader(own, host) };
}

it("reads only after a per-read server check and audits without content", async () => {
  const s = setup();
  expect(await s.reader.read(dom)).toBe("page");
  expect(await s.reader.read(dom)).toBe("page");
  expect(s.check).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(s.audit.mock.calls)).not.toContain("page");
  expect(s.audit.mock.calls.at(-1)?.[0].outcome).toBe("read");
});

it("server denial or transport error never reads the page", async () => {
  const denied = setup({ check: async () => false });
  expect(await denied.reader.read(dom)).toBeNull();
  const broken = setup({
    check: async () => {
      throw new Error("offline");
    },
  });
  expect(await broken.reader.read(dom)).toBeNull();
  expect(denied.read).not.toHaveBeenCalled();
  expect(broken.read).not.toHaveBeenCalled();
});

it("revocation is immediate locally and survives a failed server revoke", async () => {
  const s = setup();
  expect(await s.reader.read(dom)).toBe("page");
  s.revoke.mockResolvedValue(false);
  expect(await s.reader.revoke()).toBe(false);
  s.check.mockClear();
  expect(await s.host.checkAndRead(target, live())).toBeNull();
  expect(s.check).not.toHaveBeenCalled();
  s.revoke.mockResolvedValue(true);
  expect(await s.reader.revoke()).toBe(true);
});

it("revoking during a pending server check stops the read before the page is touched", async () => {
  let release!: (v: boolean) => void;
  const s = setup({ check: () => new Promise<boolean>((r) => (release = r)) });
  const pending = s.host.checkAndRead(target, live());
  await Promise.resolve();
  const revoking = s.host.revoke(actor);
  release(true);
  expect(await pending).toBeNull();
  await revoking;
  expect(s.read).not.toHaveBeenCalled();
});

it("revoking during the page read discards the value", async () => {
  let release!: (v: string) => void;
  const s = setup({ read: () => new Promise<string>((r) => (release = r)) });
  const pending = s.host.checkAndRead(target, live());
  await new Promise((r) => setTimeout(r, 0));
  await s.host.revoke(actor);
  release("secret");
  expect(await pending).toBeNull();
});

it("an expired binding is refused without a server call", async () => {
  const s = setup();
  const old = { ...(target as object), expiresAt: Date.now() - 1 } as never;
  expect(await s.host.checkAndRead(old, live())).toBeNull();
  expect(s.check).not.toHaveBeenCalled();
});

it("a port that ignores the signal cannot hold a revoked read open", async () => {
  const s = setup({ check: () => new Promise<boolean>(() => {}) });
  const pending = s.host.checkAndRead(target, live());
  await s.host.revoke(actor);
  expect(await pending).toBeNull();
});

it("revocation aborts the signal given to the server check, for concurrent reads too", async () => {
  const signals: AbortSignal[] = [];
  const s = setup();
  s.check.mockImplementation((_t: unknown, sig: AbortSignal) => {
    signals.push(sig);
    return new Promise<boolean>(() => {});
  });
  const a = s.host.checkAndRead(target, live());
  const b = s.host.checkAndRead(target, live());
  await s.host.revoke(actor);
  expect(await Promise.all([a, b])).toEqual([null, null]);
  expect(signals).toHaveLength(2);
  expect(signals.every((x) => x.aborted)).toBe(true);
});

it("a durable revocation store survives a new host and other decisions are unaffected", async () => {
  const keys = new Set<string>();
  const store = {
    has: (k: string) => keys.has(k),
    add: (k: string) => void keys.add(k),
  };
  setup();
  const mk = () =>
    createSiteReadHost({
      transport: { check: async () => true, revoke: async () => false },
      document: { current: async () => [target], read: async () => "page" },
      audit: () => {},
      revocations: store,
    });
  await mk().revoke(actor);
  expect(await mk().checkAndRead(target, live())).toBeNull();
  const other = { ...(target as object), decisionId: "other" } as never;
  expect(await mk().checkAndRead(other, live())).toBe("page");
});

it("a permission that expires during the server check is not read", async () => {
  let t = 1000;
  const read = vi.fn(async () => "page");
  const host = createSiteReadHost({
    transport: {
      check: async () => {
        t = 5000;
        return true;
      },
      revoke: async () => true,
    },
    document: { current: async () => [], read },
    audit: () => {},
    now: () => t,
  });
  const bound = { ...(target as object), expiresAt: 2000 } as never;
  expect(await host.checkAndRead(bound, live())).toBeNull();
  expect(read).not.toHaveBeenCalled();
});

it("without a recorded start the page is not read, and nothing throws", async () => {
  const rejecting = setup();
  rejecting.audit.mockImplementation(async () => {
    throw new Error("sink");
  });
  expect(await rejecting.reader.read(dom)).toBeNull();
  expect(rejecting.read).not.toHaveBeenCalled();
  const throwing = setup();
  throwing.audit.mockImplementation(() => {
    throw new Error("x");
  });
  expect(await throwing.reader.read(dom)).toBeNull();
  expect(throwing.read).not.toHaveBeenCalled();
});

it("a read that cannot be recorded is dropped", async () => {
  const s = setup();
  s.audit.mockImplementation(async (e: { outcome: string }) => {
    if (e.outcome === "read") throw new Error("disk full");
  });
  expect(await s.reader.read(dom)).toBeNull();
  expect(s.read).toHaveBeenCalledTimes(1);
});

it("revoking while the start is being recorded stops the read", async () => {
  const s = setup();
  s.audit.mockImplementation(async (e: { outcome: string }) => {
    if (e.outcome === "started") await s.host.revoke(actor);
  });
  expect(await s.reader.read(dom)).toBeNull();
  await new Promise((r) => setTimeout(r, 0));
  expect(s.read).not.toHaveBeenCalled();
});

it("a revocation that cannot be saved holds here, reaches the server and is recorded", async () => {
  setup();
  const outcomes: string[] = [];
  const revoke = vi.fn(async () => true);
  const check = vi.fn(async () => true);
  const host = createSiteReadHost({
    transport: { check, revoke },
    document: { current: async () => [target], read: async () => "page" },
    audit: (e) => void outcomes.push(e.outcome),
    revocations: {
      has: () => false,
      add: () => Promise.reject(new Error("disk full")),
    },
  });
  expect(await host.revoke(actor)).toBe(true);
  expect(revoke).toHaveBeenCalledTimes(1);
  await new Promise((r) => setTimeout(r, 0));
  expect(outcomes).toContain("revoke-not-saved");
  expect(await host.checkAndRead(target, live())).toBeNull();
  expect(check).not.toHaveBeenCalled();
});

it("a read whose ports never answer ends when the permission expires", async () => {
  const s = setup({ check: () => new Promise<boolean>(() => {}) });
  const soon = { ...(target as object), expiresAt: Date.now() + 30 } as never;
  expect(await s.host.checkAndRead(soon, live())).toBeNull();
  expect(s.audit.mock.calls.map((c) => c[0].outcome)).toEqual(["expired"]);
});

it("an aborted read is not recorded as a revocation", async () => {
  const caller = new AbortController();
  const s = setup({
    check: async () => {
      caller.abort();
      return true;
    },
  });
  expect(await s.host.checkAndRead(target, caller.signal)).toBeNull();
  await new Promise((r) => setTimeout(r, 0));
  expect(s.audit.mock.calls.map((c) => c[0].outcome)).toEqual(["failed"]);
  expect(s.read).not.toHaveBeenCalled();
});
