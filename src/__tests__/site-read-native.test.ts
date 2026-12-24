import { expect, it, vi } from "vitest";
import { siteReader } from "../site-read";
import { createSiteReadHost } from "../site-read-host";
import { nativeSiteReadPorts } from "../site-read-native";

const scope = {
  tenantId: "t",
  userId: "u",
  companyId: "c",
  agentId: "a",
  runId: "r",
  role: "MEMBER",
  planVersion: 1,
  authorizationRevision: "role1",
  policyRevision: "42",
  actionHash: "v1:" + "a".repeat(64),
  toolName: "browser.read",
  origin: "https://example.org",
  what: "dom" as const,
  expiresAt: Date.now() + 600000,
};
const dom = { op: "read", what: "dom" } as const;
const user = { tenantId: "t", userId: "u" };
let n = 0;

/** A stand-in for the Tauri host; `disk` outlives one "start of the app". */
function native(disk: Set<string>, over: Record<string, () => unknown> = {}) {
  return vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (over[cmd]) return over[cmd]();
    if (cmd === "site_read_revocations") return [...disk];
    if (cmd === "site_read_document") return "TOP:L1";
    if (cmd === "site_read_page") return "page";
    if (cmd === "site_read_revoke")
      disk.add((args as { actor: { decisionId: string } }).actor.decisionId);
    return null;
  });
}

async function start(
  invoke: ReturnType<typeof native>,
  decisionId = `n${++n}`,
) {
  const own = { ...scope, decisionId };
  const ports = await nativeSiteReadPorts(invoke, user, async () => own);
  const check = vi.fn(async () => true);
  const host = createSiteReadHost({
    transport: { check, revoke: async () => false },
    ...ports,
  });
  return { own, host, check, reader: siteReader(own, host) };
}
const calls = (invoke: ReturnType<typeof native>, cmd: string) =>
  invoke.mock.calls.filter((c) => c[0] === cmd).map((c) => c[1]);

it("reads through the host with the pinned document and reports without content", async () => {
  const invoke = native(new Set());
  const s = await start(invoke);
  expect(await s.reader.read(dom)).toBe("page");
  expect(calls(invoke, "site_read_page")).toEqual([
    { target: { ...s.own, documentId: "TOP:L1", grant: null } },
  ]);
  const reports = calls(invoke, "site_read_report");
  expect(reports.map((r) => (r?.entry as { outcome: string }).outcome)).toEqual(
    ["started", "read"],
  );
  expect(Object.keys(reports[0]?.entry as object).sort()).toEqual([
    "decisionId",
    "origin",
    "outcome",
    "what",
  ]);
});

it("a revocation is saved and still holds after a restart, before any server call", async () => {
  const disk = new Set<string>();
  const first = await start(native(disk));
  expect(await first.reader.revoke()).toBe(false);
  expect([...disk]).toEqual([first.own.decisionId]);
  const invoke = native(disk);
  const second = await start(invoke, first.own.decisionId);
  const target = { ...second.own, documentId: "TOP:L1" } as never;
  expect(
    await second.host.checkAndRead(target, new AbortController().signal),
  ).toBeNull();
  expect(second.check).not.toHaveBeenCalled();
  expect(calls(invoke, "site_read_page")).toEqual([]);
});

it("no host is built when the saved revocations cannot be read", async () => {
  const off = native(new Set(), {
    site_read_revocations: () => Promise.reject(new Error("off")),
  });
  await expect(start(off)).rejects.toThrow("off");
  const odd = native(new Set(), { site_read_revocations: () => null });
  await expect(start(odd)).rejects.toThrow("unavailable");
});

it("another page, a refused report or a refused read gives nothing", async () => {
  const away = await start(
    native(new Set(), { site_read_document: () => null }),
  );
  expect(await away.reader.read(dom)).toBeNull();
  expect(away.check).not.toHaveBeenCalled();

  const silent = native(new Set(), {
    site_read_report: () => Promise.reject(new Error("disk full")),
  });
  expect(await (await start(silent)).reader.read(dom)).toBeNull();
  expect(calls(silent, "site_read_page")).toEqual([]);

  const refused = await start(
    native(new Set(), {
      site_read_page: () => Promise.reject(new Error("site read refused")),
    }),
  );
  expect(await refused.reader.read(dom)).toBeNull();
});
