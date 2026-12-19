import { expect, it, vi } from "vitest";
import type { BrowserAction } from "../browser";
import { listTrustedSites, siteReader } from "../site-read";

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
  origin: "https://example.org:8443",
  what: "dom",
  expiresAt: Date.now() + 600000,
};
const target = { ...scope, documentId: "page1" };
const dom = { op: "read", what: "dom" } as const;
function setup() {
  const current = vi.fn(async (): Promise<unknown> => [target]);
  const checkAndRead = vi.fn(async (): Promise<string | null> => "text");
  const revoke = vi.fn(async () => true);
  return {
    current,
    checkAndRead,
    revoke,
    reader: siteReader(scope, { current, checkAndRead, revoke }),
  };
}

it("checks every read, including a subsequent server revocation", async () => {
  const s = setup();
  expect(await s.reader.read(dom)).toBe("text");
  s.checkAndRead.mockResolvedValue(null);
  expect(await s.reader.read(dom)).toBeNull();
  expect(s.checkAndRead).toHaveBeenCalledTimes(2);
  expect(s.checkAndRead).toHaveBeenCalledWith(target, expect.anything());
});

it.each([
  "http://example.org",
  "https://*.example.org",
  "https://example.org/",
  "https://u@example.org",
  "https://example.org:443",
  "https://example.org?q",
  "file:///tmp",
  "bad",
])("rejects %s", (origin) => {
  expect(() => siteReader({ ...scope, origin }, setup())).toThrow();
});

it.each(
  [[], [target, target], [{ ...target, userId: undefined }]].map((rows) => ({
    rows,
  })),
)("requires a single complete current identity $rows", async ({ rows }) => {
  const s = setup();
  s.current.mockResolvedValue(rows);
  expect(await s.reader.read(dom)).toBeNull();
  expect(s.checkAndRead).not.toHaveBeenCalled();
});

it.each(Object.keys(scope))("rejects drift of %s", async (key) => {
  const s = setup();
  const changes: Record<string, unknown> = {
    planVersion: 2,
    role: "ADMIN",
    expiresAt: scope.expiresAt + 1,
    origin: "https://sub.example.org:8443",
    actionHash: "v1:" + "b".repeat(64),
    what: "url",
  };
  s.current.mockResolvedValue([{ ...target, [key]: changes[key] ?? "other" }]);
  expect(await s.reader.read(dom)).toBeNull();
  expect(s.checkAndRead).not.toHaveBeenCalled();
});

it("never dispatches writes, navigation, script, mixed or unbound reads", async () => {
  const s = setup();
  for (const action of [
    { op: "interact" },
    { op: "navigate" },
    { op: "eval" },
    { ...dom, js: "x" },
    { ...dom, what: "url" },
    { ...dom, what: "screenshot" },
  ]) {
    expect(await s.reader.read(action as BrowserAction)).toBeNull();
  }
  expect(s.current).not.toHaveBeenCalled();
});

it("discards results across navigation, expiry or host errors", async () => {
  const s = setup();
  s.current
    .mockResolvedValueOnce([target])
    .mockResolvedValueOnce([{ ...target, documentId: "page2" }]);
  expect(await s.reader.read(dom)).toBeNull();
  s.checkAndRead.mockRejectedValueOnce(new Error("private"));
  expect(await s.reader.read(dom)).toBeNull();
  const clock = vi.spyOn(Date, "now");
  try {
    s.checkAndRead.mockImplementationOnce(async () => {
      clock.mockReturnValue(scope.expiresAt);
      return "late";
    });
    expect(await s.reader.read(dom)).toBeNull();
    expect(await s.reader.read(dom)).toBeNull();
    expect(s.checkAndRead).toHaveBeenCalledTimes(3);
  } finally {
    clock.mockRestore();
  }
});

it("validates returned page URLs including protocol and port", async () => {
  const url = { op: "read", what: "url" } as const;
  const s = setup();
  const claim = { ...scope, what: "url", decisionId: "url" };
  s.current.mockResolvedValue([{ ...claim, documentId: "doc" }]);
  const reader = siteReader(claim, s);
  for (const bad of [
    "bad",
    "https://example.org",
    "https://evil.org",
    "blob:https://example.org:8443/id",
  ]) {
    s.checkAndRead.mockResolvedValue(bad);
    expect(await reader.read(url)).toBeNull();
  }
  s.checkAndRead.mockResolvedValue(scope.origin + "/path");
  expect(await reader.read(url)).toBe(scope.origin + "/path");
});

it("aborts all readers immediately even when durable revoke fails, allows retry", async () => {
  const s = setup();
  const claim = { ...scope, decisionId: "cancel" };
  s.current.mockResolvedValue([{ ...target, decisionId: "cancel" }]);
  const other = siteReader(claim, s);
  const owner = siteReader(claim, s);
  s.revoke.mockRejectedValueOnce(new Error());
  s.current.mockReturnValueOnce(new Promise(() => {}));
  const pending = other.read(dom);
  let result: Promise<boolean> | undefined;
  s.checkAndRead.mockImplementationOnce(async () => {
    result = owner.revoke();
    return "late";
  });
  expect(await other.read(dom)).toBeNull();
  expect(await pending).toBeNull();
  expect(await result).toBe(false);
  expect(s.revoke).toHaveBeenCalledWith({
    tenantId: "t",
    userId: "u",
    decisionId: "cancel",
  });
  expect(await siteReader(claim, s).read(dom)).toBeNull();
  expect(s.checkAndRead).toHaveBeenCalledTimes(1);
  expect(await owner.revoke()).toBe(true);
});

it("lists only active decisions and removes locally revoked sites even on stale refresh", async () => {
  const s = setup();
  const {
    tenantId,
    userId,
    companyId,
    agentId,
    runId,
    planVersion,
    role,
    authorizationRevision,
    policyRevision,
  } = scope;
  const actor = {
    tenantId,
    userId,
    companyId,
    agentId,
    runId,
    planVersion,
    role,
    authorizationRevision,
    policyRevision,
  };
  const grant = { ...scope, decisionId: "list" };
  const snapshot = async () => ({
    principals: [actor],
    grants: [grant, { ...scope, decisionId: "expired", expiresAt: 1 }],
  });
  const sites = await listTrustedSites({ snapshot }, s);
  expect(sites).toEqual([
    {
      origin: scope.origin,
      what: "dom",
      expiresAt: scope.expiresAt,
      revocationPending: false,
      revoke: expect.any(Function),
    },
  ]);
  s.revoke.mockResolvedValueOnce(false);
  expect(await sites?.[0].revoke()).toBe(false);
  const retry = await listTrustedSites({ snapshot }, s);
  expect(retry?.[0].revocationPending).toBe(true);
  expect(await siteReader(grant, s).read(dom)).toBeNull();
  expect(s.current).not.toHaveBeenCalled();
  expect(await retry?.[0].revoke()).toBe(true);
  expect(await listTrustedSites({ snapshot }, s)).toEqual([]);
  for (const data of [
    { principals: [actor, actor], grants: [scope] },
    { principals: [actor], grants: [scope, scope] },
    { principals: [actor], grants: [{ ...scope, userId: "foreign" }] },
    { principals: [actor], grants: [{ ...scope, policyRevision: "old" }] },
  ]) {
    expect(
      await listTrustedSites({ snapshot: async () => data }, s),
    ).toBeNull();
  }
  expect(s.checkAndRead).not.toHaveBeenCalled();
});
