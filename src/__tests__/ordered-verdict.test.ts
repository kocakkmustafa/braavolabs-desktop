import { describe, expect, it, vi } from "vitest";
import {
  enforceOrderedVerdict,
  governOrderedTool,
  readOrderedVerdict,
} from "../ordered-verdict";

const scope = {
  tenantId: "t_demo",
  accountId: "u_demo",
  companyId: "c_demo",
  agentId: "a_demo",
  installationId: "i_demo",
  toolName: "mcp_demo_read",
};
const auth = "a".repeat(64);
const verdict = {
  version: "ordered-verdict.v1",
  ...scope,
  authorizationRevision: auth,
  policyRevision: "7",
  effect: "require-approval",
};
const cfg = () =>
  ({ apiUrl: "https://braavolabs.com/api/v1", token: "synthetic" }) as any;
const headers = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "private, no-store",
};

function serve(bodies: unknown[], extra: Record<string, string> = {}) {
  const queue = [...bodies];
  return vi.fn(
    async (_url: string, _init?: unknown) =>
      new Response(
        typeof queue[0] === "string"
          ? (queue.shift() as string)
          : JSON.stringify(queue.shift() ?? verdict),
        {
          headers: { ...headers, ...extra },
        },
      ),
  );
}

describe("EK2-03 desktop ordered verdict", () => {
  it("reads twice, fresh, and returns the server verdict without a grant", async () => {
    const fetchImpl = serve([verdict, verdict]);
    await expect(
      readOrderedVerdict(
        cfg(),
        { ...scope, expectedPolicy: "7", expectedRevision: auth },
        { fetchImpl },
      ),
    ).resolves.toEqual({ ...verdict, authorized: false });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [url, init] = fetchImpl.mock.calls[0] as [
      string,
      { cache: string; redirect: string },
    ];
    expect(url).toBe(
      "https://braavolabs.com/api/v1/marketplace/tool-authority/ordered?companyId=c_demo&agentId=a_demo&installationId=i_demo&toolName=mcp_demo_read",
    );
    expect(init).toMatchObject({ cache: "no-store", redirect: "error" });
  });

  it.each([
    { policyRevision: "8" },
    { authorizationRevision: "b".repeat(64) },
    { effect: "deny" },
  ])("refuses a verdict that moved between reads %#", async (patch) => {
    const fetchImpl = serve([verdict, { ...verdict, ...patch }]);
    await expect(
      readOrderedVerdict(cfg(), scope, { fetchImpl }),
    ).rejects.toThrow();
  });

  it("refuses a stale pin", async () => {
    await expect(
      readOrderedVerdict(
        cfg(),
        { ...scope, expectedPolicy: "6" },
        { fetchImpl: serve([verdict]) },
      ),
    ).rejects.toThrow();
    await expect(
      readOrderedVerdict(
        cfg(),
        { ...scope, expectedRevision: "c".repeat(64) },
        { fetchImpl: serve([verdict]) },
      ),
    ).rejects.toThrow();
  });

  it.each([
    { effect: "inherit" },
    { effect: "allow" },
    { policyRevision: "0" },
    { policyRevision: 7 },
    { tenantId: "other" },
    { toolName: "mcp_demo_write" },
    { granted: true },
    { version: "ordered-verdict.v2" },
  ])(
    "withholds malformed, unrelated or relaxing verdicts %#",
    async (patch) => {
      await expect(
        readOrderedVerdict(cfg(), scope, {
          fetchImpl: serve([{ ...verdict, ...patch }]),
        }),
      ).rejects.toThrow();
    },
  );

  it("refuses cacheable, aged, duplicated or oversized bodies", async () => {
    const extras: Record<string, string>[] = [
      { "Cache-Control": "public, max-age=60" },
      { Age: "5" },
      { "Content-Type": "text/plain" },
    ];
    for (const extra of extras) {
      await expect(
        readOrderedVerdict(cfg(), scope, {
          fetchImpl: serve([verdict], extra),
        }),
      ).rejects.toThrow();
    }
    const text = JSON.stringify(verdict);
    for (const bad of [
      `{"effect":"deny",${text.slice(1)}`,
      " ".repeat(4096) + text,
    ]) {
      await expect(
        readOrderedVerdict(cfg(), scope, { fetchImpl: serve([bad]) }),
      ).rejects.toThrow();
    }
  });

  it("refuses other API roots and a missing sign-in before any read", async () => {
    const fetchImpl = serve([verdict]);
    await expect(
      readOrderedVerdict(
        { ...cfg(), apiUrl: "https://example.org/api/v1" },
        scope,
        { fetchImpl },
      ),
    ).rejects.toThrow();
    await expect(
      readOrderedVerdict({ ...cfg(), token: undefined }, scope, { fetchImpl }),
    ).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses when the sign-in changes between the two reads", async () => {
    const config = cfg();
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      if (++calls === 1) config.token = "rotated";
      return new Response(JSON.stringify(verdict), { headers });
    });
    await expect(
      readOrderedVerdict(config, scope, { fetchImpl }),
    ).rejects.toThrow();
  });

  it("only ever tightens the local decision", () => {
    expect(governOrderedTool("auto-allow", {}, verdict)).toBe(
      "require-approval",
    );
    expect(governOrderedTool("require-approval", {}, verdict)).toBe(
      "require-approval",
    );
    expect(governOrderedTool("deny", {}, verdict)).toBe("deny");
    expect(
      governOrderedTool("auto-allow", {}, { ...verdict, effect: "deny" }),
    ).toBe("deny");
    expect(
      governOrderedTool("auto-allow", { policyRevision: "6" }, verdict),
    ).toBe("deny");
    expect(governOrderedTool("auto-allow", {}, null)).toBe("deny");
    expect(
      enforceOrderedVerdict(
        { authorizationRevision: auth, policyRevision: "7" },
        verdict,
      ),
    ).toBe("require-approval");
    expect(enforceOrderedVerdict({}, { ...verdict, extra: 1 })).toBe("deny");
  });
});
