import { makeT, MESSAGES } from "../i18n";
import { expect, it, vi } from "vitest";
import { applyLocale } from "../i18n";
import { policySummary, readBundlePolicy, unavailablePolicy } from "../bundle-policy";

const target = { companyId: "c_demo", agentId: "a_demo", installationId: "i_demo" };
const cfg = { apiUrl: "https://braavolabs.com/api/v1", token: "synthetic", refreshToken: "never-use" } as any;
const manifest = JSON.stringify({ schemaVersion: "2" });
const rev = "a".repeat(64);
const connectors = [{ provider: "demo", scopes: ["read", "write"] }];
const ok = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, no-store" };

function serve(reply: (body: any) => { status?: number; body: object; headers?: Record<string, string> }) {
  const send = vi.fn(async (_url: string, init: any) => {
    const out = reply(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(out.body), { status: out.status ?? 200, headers: out.headers ?? ok });
  });
  return send;
}

it("asks the platform per tool with ids only and reports a restriction, never a grant", async () => {
  const send = serve(b => ({ body: { toolName: b.toolName, effective: b.toolName.endsWith("write") ? "deny" : "require-approval", previewOnly: true, revision: rev } }));
  const policy = await readBundlePolicy({ ...cfg }, manifest, target, connectors, { fetchImpl: send });
  expect(policy).toMatchObject({ status: "available", authorized: false, unchecked: 0 });
  expect(policy.tools.map(t => [t.toolName, t.effective])).toEqual([
    ["mcp_demo_read", "require-approval"], ["mcp_demo_write", "deny"]]);
  expect(send.mock.calls[0][0]).toBe("https://braavolabs.com/api/v1/export/c_demo/micro-app/policy");
  expect(Object.keys(JSON.parse(send.mock.calls[0][1].body)).sort()).toEqual(["agentId", "installationId", "manifest", "toolName"]);
  applyLocale("tr");
  expect(policySummary(policy)).toContain("demo · write · Engelli");
  applyLocale("en");
});

it.each([
  ["a grant-like verdict", { body: { toolName: "mcp_demo_read", effective: "allow", previewOnly: true, revision: rev } }],
  ["a different tool", { body: { toolName: "mcp_demo_other", effective: "deny", previewOnly: true, revision: rev } }],
  ["an extra field", { body: { toolName: "mcp_demo_read", effective: "deny", previewOnly: true, revision: rev, accountId: "u" } }],
  ["a non preview answer", { body: { toolName: "mcp_demo_read", effective: "deny", previewOnly: false, revision: rev } }],
  ["an answer without a revision", { body: { toolName: "mcp_demo_read", effective: "deny", previewOnly: true } }],
  ["an open verdict with no authority behind it", { body: { toolName: "mcp_demo_read", effective: "require-approval", previewOnly: true, revision: null } }],
  ["a malformed revision", { body: { toolName: "mcp_demo_read", effective: "deny", previewOnly: true, revision: "A".repeat(64) } }],
  ["an error", { status: 403, body: {} }],
  ["a cacheable answer", { body: { toolName: "mcp_demo_read", effective: "deny", previewOnly: true, revision: rev }, headers: { "Content-Type": "application/json" } }],
])("fails closed on %s", async (_name, out) => {
  const send = serve(() => out as any);
  await expect(readBundlePolicy({ ...cfg }, manifest, target, connectors, { fetchImpl: send })).resolves.toEqual(unavailablePolicy(2));
});

it("sends nothing to another host, skips unnameable tools and rejects unsafe ids", async () => {
  const send = serve(b => ({ body: { toolName: b.toolName, effective: "deny", previewOnly: true, revision: rev } }));
  await expect(readBundlePolicy({ ...cfg, apiUrl: "https://evil.example/api/v1" }, manifest, target, connectors, { fetchImpl: send }))
    .resolves.toEqual(unavailablePolicy(2));
  expect(send).not.toHaveBeenCalled();
  const odd = await readBundlePolicy({ ...cfg }, manifest, target, [{ provider: "a_b", scopes: ["x"] }, { provider: "demo", scopes: ["read"] }], { fetchImpl: send });
  expect(odd).toMatchObject({ status: "available", unchecked: 1 });
  await expect(readBundlePolicy({ ...cfg }, manifest, { ...target, agentId: "../x" }, connectors, { fetchImpl: send })).rejects.toThrow();
});

// The same answers must give the same revision in the CLI and the desktop app: this value stands in both test files.
const GOLDEN = "d01aed5bf99da0707f2b5d03bd737ee6f2d9735662e0fcc9cd1bdc459c229359";
const answers = (over: Record<string, string | null> = {}) => (b: any) => ({ body: {
  toolName: b.toolName, effective: b.toolName.endsWith("write") ? "deny" : "require-approval", previewOnly: true,
  revision: b.toolName in over ? over[b.toolName] : b.toolName.endsWith("write") ? null : rev } });

it("pins the answer to one revision and says when it changed", async () => {
  const send = serve(answers());
  const first = await readBundlePolicy({ ...cfg }, manifest, target, connectors, { fetchImpl: send });
  expect(first).toMatchObject({ status: "available", revision: GOLDEN, tools: [{ revision: rev }, { revision: null }] });
  expect(policySummary(first)).toContain("Policy revision " + GOLDEN);
  await expect(readBundlePolicy({ ...cfg }, manifest, target, connectors, { fetchImpl: send, expected: GOLDEN })).resolves.toEqual(first);
  const other = "b".repeat(64);
  const changed = await readBundlePolicy({ ...cfg }, manifest, target, connectors, { fetchImpl: send, expected: other });
  expect(changed).toEqual({ source: "platform", status: "changed", tools: [], unchecked: 2, expected: other, revision: GOLDEN, authorized: false });
  expect(policySummary(changed)).toBe(`The shared policy changed. Expected revision ${other}, current revision ${GOLDEN}. Read it again before you rely on it.`);
});

it("refuses answers that moved while the package was read", async () => {
  let count = 0;
  const send = serve(b => answers(++count > 2 ? { mcp_demo_read: "b".repeat(64) } : {})(b));
  await expect(readBundlePolicy({ ...cfg }, manifest, target, connectors, { fetchImpl: send })).resolves.toEqual(unavailablePolicy(2));
  expect(count).toBe(4);
});

it("says the shared policy in the chosen language", () => {
  applyLocale("de");
  try {
    expect(policySummary(unavailablePolicy())).toBe(MESSAGES.de["bundlePolicy.unreadable"]);
    const shown = policySummary({ source: "platform", status: "available", unchecked: 2, revision: "r", authorized: false,
      tools: [{ toolName: "t", provider: "demo", scope: "write", effective: "deny", revision: "r" }] } as any);
    expect(shown).toContain(MESSAGES.de["bundlePolicy.head"]);
    expect(shown).toContain("demo · write · " + MESSAGES.de["bundlePolicy.deny"]);
    expect(shown).toContain(makeT("de")("bundlePolicy.unchecked", { n: 2 }));
  } finally { applyLocale("en"); }
});
