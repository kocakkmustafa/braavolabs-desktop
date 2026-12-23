import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  enforceOrderedVerdict,
  governOrderedTool,
  readOrderedCard,
} from "../ordered-verdict";

const scope = { approvalId: "ap_demo", toolName: "mcp_demo_read" };
const auth = "a".repeat(64);
const verdict = {
  version: "ordered-card.v1",
  ...scope,
  state: "current",
  effect: "require-approval",
  baseline: "require-approval",
  restriction: "require-approval",
  authorizationRevision: auth,
  policyRevision: "7",
};
const changed = {
  version: "ordered-card.v1",
  ...scope,
  state: "changed",
  effect: "deny",
};
const cfg = () =>
  ({ apiUrl: "https://braavolabs.com/api/v1", token: randomUUID() }) as any;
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
  it.each([
    verdict,
    { ...verdict, effect: "deny" },
    { ...verdict, effect: "deny", baseline: "deny", restriction: "deny" },
    changed,
  ])("reads twice, fresh, and returns the server verdict %#", async (body) => {
    const fetchImpl = serve([body, body]);
    await expect(
      readOrderedCard(cfg(), scope, { fetchImpl }),
    ).resolves.toEqual(body);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [url, init] = fetchImpl.mock.calls[0] as [
      string,
      { cache: string; redirect: string },
    ];
    expect(url).toBe(
      "https://braavolabs.com/api/v1/approvals/ap_demo/ordered",
    );
    expect(init).toMatchObject({ cache: "no-store", redirect: "error" });
  });

  it.each([
    { policyRevision: "8" },
    { authorizationRevision: "b".repeat(64) },
    { effect: "deny" },
  ])("never answers from a reading that moved %#", async (patch) => {
    const moved = { ...verdict, ...patch };
    // It moves once: the new reading counts, when it is seen twice.
    const once = serve([verdict, moved, moved]);
    await expect(
      readOrderedCard(cfg(), scope, { fetchImpl: once }),
    ).resolves.toEqual(moved);
    expect(once).toHaveBeenCalledTimes(3);
    // It moves every time: no answer after four readings.
    const always = serve([verdict, moved, verdict, moved, moved]);
    await expect(
      readOrderedCard(cfg(), scope, { fetchImpl: always }),
    ).rejects.toThrow();
    expect(always).toHaveBeenCalledTimes(4);
  });

  it("refuses a verdict weaker than its restriction, or a restriction weaker than its baseline", async () => {
    for (const patch of [
      { restriction: "deny" },
      { baseline: "deny" },
      { effect: "deny", baseline: "deny" },
      { baseline: "deny", restriction: "deny" },
    ]) {
      const body = { ...verdict, ...patch };
      await expect(
        readOrderedCard(cfg(), scope, { fetchImpl: serve([body, body]) }),
      ).rejects.toThrow();
      expect(enforceOrderedVerdict({}, body)).toBe("deny");
    }
  });

  it.each([
    { effect: "inherit" },
    { effect: "allow" },
    { policyRevision: "0" },
    { policyRevision: 7 },
    { approvalId: "ap_other" },
    { state: "changed" },
    { state: "other" },
    { restriction: "inherit" },
    { baseline: undefined },
    { toolName: "mcp_demo_write" },
    { granted: true },
    { version: "ordered-card.v2" },
  ])(
    "withholds malformed, unrelated or relaxing verdicts %#",
    async (patch) => {
      await expect(
        readOrderedCard(cfg(), scope, {
          fetchImpl: serve([
            { ...verdict, ...patch },
            { ...verdict, ...patch },
          ]),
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
        readOrderedCard(cfg(), scope, {
          fetchImpl: serve([verdict, verdict], extra),
        }),
      ).rejects.toThrow();
    }
    const text = JSON.stringify(verdict);
    for (const bad of [
      `{"effect":"deny",${text.slice(1)}`,
      " ".repeat(4096) + text,
    ]) {
      await expect(
        readOrderedCard(cfg(), scope, { fetchImpl: serve([bad, bad]) }),
      ).rejects.toThrow();
    }
  });

  it("refuses other API roots and a missing sign-in before any read", async () => {
    const fetchImpl = serve([verdict]);
    await expect(
      readOrderedCard(
        { ...cfg(), apiUrl: "https://example.org/api/v1" },
        scope,
        { fetchImpl },
      ),
    ).rejects.toThrow();
    await expect(
      readOrderedCard({ ...cfg(), token: undefined }, scope, { fetchImpl }),
    ).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses when the sign-in changes between the two reads", async () => {
    const config = cfg();
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      if (++calls === 1) config.token = randomUUID();
      return new Response(JSON.stringify(verdict), { headers });
    });
    await expect(
      readOrderedCard(config, scope, { fetchImpl }),
    ).rejects.toThrow();
  });

  it("reads the longest names the platform makes, and nothing for any other name", async () => {
    const profile = `mcp_p_${"c".repeat(25)}_${"s".repeat(62)}_${"R".repeat(80)}`;
    for (const name of [profile, `mcp_${"s".repeat(62)}_${"r".repeat(80)}`]) {
      const body = { ...verdict, toolName: name };
      await expect(
        readOrderedCard(
          cfg(),
          { ...scope, toolName: name },
          { fetchImpl: serve([body, body]) },
        ),
      ).resolves.toEqual(body);
    }
    for (const name of [`${profile}x`, "publish_post", "mcp_", "mcp_a/b"]) {
      const fetchImpl = serve([verdict]);
      await expect(
        readOrderedCard(cfg(), { ...scope, toolName: name }, { fetchImpl }),
      ).rejects.toThrow();
      expect(fetchImpl).not.toHaveBeenCalled();
    }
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
    expect(
      enforceOrderedVerdict(
        { authorizationRevision: "c".repeat(64) },
        verdict,
      ),
    ).toBe("deny");
    expect(governOrderedTool("auto-allow", {}, changed)).toBe("deny");
  });
});
