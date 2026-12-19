import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { expect, test } from "vitest";
import { profileSession } from "../connector-profiles";

test("desktop pins selection and session through the API transport", async () => {
  const writes: unknown[] = [];
  const row = {
    id: "c1", profile: "work", accountRevision: "legacy", connector: { slug: "demo" },
    isEnabled: true, revokedAt: null, scopes: ["*"], cachedToolsManifest: [{ name: "read" }],
  };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (body) writes.push([req.url, JSON.parse(body)]);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(req.url?.endsWith("/me") ? { role: "ADMIN" }
      : req.url?.endsWith("/installed") ? [{ ...row, profile: "default", id: "c2" }, row]
      : { profile: "work", slug: "demo", success: true }));
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const apiUrl = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/v1";
    const cfg = { apiUrl, token: "synthetic" };
    const controller = new AbortController();
    const session = profileSession(cfg, controller.signal);
    await session.install("demo", "work", "synthetic-only", ["read"]);
    const selected = (await session.list())[1]!;
    await session.change(selected, "revoke");
    await expect(session.install("demo", "default", "other", [])).rejects.toThrow();
    cfg.token = "other";
    await expect(session.change(selected, "uninstall")).rejects.toThrow();
    controller.abort();
    await expect(session.list()).rejects.toThrow();
    expect(writes).toEqual([
      ["/api/v1/marketplace/profiles/demo/install", { profile: "work", credentials: { apiKey: "synthetic-only" }, scopes: ["read"] }],
      ["/api/v1/marketplace/profiles/demo/revoke", { profile: "work", installationId: "c1", accountRevision: "legacy" }],
    ]);
  } finally {
    server.close();
  }
});
