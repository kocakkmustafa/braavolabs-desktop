import { expect, it, vi } from "vitest";
import { policySummary, readBundlePolicy, unavailablePolicy } from "../bundle-policy";

const target = { companyId: "c_demo", agentId: "a_demo", installationId: "i_demo" };
const cfg = { apiUrl: "https://braavolabs.com/api/v1", token: "synthetic", refreshToken: "never-use" } as any;
const manifest = JSON.stringify({ schemaVersion: "2" });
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
  const send = serve(b => ({ body: { toolName: b.toolName, effective: b.toolName.endsWith("write") ? "deny" : "require-approval", previewOnly: true } }));
  const policy = await readBundlePolicy({ ...cfg }, manifest, target, connectors, { fetchImpl: send });
  expect(policy).toMatchObject({ status: "available", authorized: false, unchecked: 0 });
  expect(policy.tools.map(t => [t.toolName, t.effective])).toEqual([
    ["mcp_demo_read", "require-approval"], ["mcp_demo_write", "deny"]]);
  expect(send.mock.calls[0][0]).toBe("https://braavolabs.com/api/v1/export/c_demo/micro-app/policy");
  expect(Object.keys(JSON.parse(send.mock.calls[0][1].body)).sort()).toEqual(["agentId", "installationId", "manifest", "toolName"]);
  expect(policySummary(policy, true)).toContain("demo · write · Engelli");
});

it.each([
  ["a grant-like verdict", { body: { toolName: "mcp_demo_read", effective: "allow", previewOnly: true } }],
  ["a different tool", { body: { toolName: "mcp_demo_other", effective: "deny", previewOnly: true } }],
  ["an extra field", { body: { toolName: "mcp_demo_read", effective: "deny", previewOnly: true, accountId: "u" } }],
  ["a non preview answer", { body: { toolName: "mcp_demo_read", effective: "deny", previewOnly: false } }],
  ["an error", { status: 403, body: {} }],
  ["a cacheable answer", { body: { toolName: "mcp_demo_read", effective: "deny", previewOnly: true }, headers: { "Content-Type": "application/json" } }],
])("fails closed on %s", async (_name, out) => {
  const send = serve(() => out as any);
  await expect(readBundlePolicy({ ...cfg }, manifest, target, connectors, { fetchImpl: send })).resolves.toEqual(unavailablePolicy(2));
});

it("sends nothing to another host, skips unnameable tools and rejects unsafe ids", async () => {
  const send = serve(b => ({ body: { toolName: b.toolName, effective: "deny", previewOnly: true } }));
  await expect(readBundlePolicy({ ...cfg, apiUrl: "https://evil.example/api/v1" }, manifest, target, connectors, { fetchImpl: send }))
    .resolves.toEqual(unavailablePolicy(2));
  expect(send).not.toHaveBeenCalled();
  const odd = await readBundlePolicy({ ...cfg }, manifest, target, [{ provider: "a_b", scopes: ["x"] }, { provider: "demo", scopes: ["read"] }], { fetchImpl: send });
  expect(odd).toMatchObject({ status: "available", unchecked: 1 });
  await expect(readBundlePolicy({ ...cfg }, manifest, { ...target, agentId: "../x" }, connectors, { fetchImpl: send })).rejects.toThrow();
});
