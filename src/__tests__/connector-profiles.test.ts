import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, expect, test, vi } from "vitest";
import { mountProfiles, profileSession } from "../connector-profiles";
import { applyLocale, LOCALES, makeT, MESSAGES } from "../i18n";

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

// No DOM library in this repository: only the nodes the view touches.
class Node {
  children: Node[] = []; textContent = ""; value = ""; open = false; style = {}; disabled = false;
  onclick?: () => void; onchange?: () => void; ontoggle?: () => void;
  constructor(readonly tag = "") {}
  append(...nodes: Node[]) { this.children.push(...nodes); }
  add(node: Node) { this.children.push(node); }
  replaceChildren(...nodes: Node[]) { this.children = nodes; }
  before() {}
  remove() {}
  setAttribute() {}
  find(tag: string): Node | undefined { return this.tag === tag ? this : this.children.map(c => c.find(tag)).find(Boolean); }
  text(): string { return [this.textContent, ...this.children.map(c => c.text())].join("\n"); }
}

afterEach(() => { vi.unstubAllGlobals(); applyLocale("en"); });

async function detailsOf(extra: object): Promise<string> {
  vi.stubGlobal("document", { createElement: (tag: string) => new Node(tag) });
  vi.stubGlobal("Option", class extends Node { constructor(text = "") { super("option"); this.textContent = text; } });
  const row = { id: "c1", profile: "work", accountRevision: "1", connector: { slug: "demo" },
    isEnabled: true, revokedAt: null, scopes: [], cachedToolsManifest: [], ...extra };
  vi.stubGlobal("fetch", async (url: unknown) => new Response(
    JSON.stringify(String(url).endsWith("/me") ? { role: "ADMIN" } : [row]), { headers: { "Content-Type": "application/json" } }));
  const view = mountProfiles({ apiUrl: "http://127.0.0.1:1/api/v1", token: "synthetic" }, () => true);
  const root = view.root as unknown as Node;
  root.open = true;
  root.ontoggle!();
  await vi.waitFor(() => expect(root.find("select")).toBeDefined());
  const select = root.find("select")!;
  select.value = "c1";
  select.onchange!();
  const text = root.text();
  view.abort();
  return text;
}

test.each(LOCALES)("a paid connector says that the outside service may bill more (%s)", async locale => {
  applyLocale(locale);
  const sentence = MESSAGES[locale]["connectors.outsideBill"]!;
  expect(sentence.length).toBeGreaterThan(20);
  for (const spendCapUsd of ["4", 4.5]) expect(await detailsOf({ spendCapUsd })).toContain(sentence);
});

test("no other connector says it", async () => {
  const sentence = MESSAGES.en["connectors.outsideBill"]!;
  expect(sentence).toBeDefined();
  for (const extra of [{}, { spendCapUsd: null }, { spendCapUsd: "0" }, { spendCapUsd: 0 },
    { spendCapUsd: "4", isEnabled: false }, { spendCapUsd: "4", revokedAt: "2026-01-01T00:00:00Z" }]) {
    expect(await detailsOf(extra)).not.toContain(sentence);
  }
});

test("the account view speaks the chosen language", async () => {
  applyLocale("ko");
  const shown = await detailsOf({});
  for (const key of ["profiles.title", "profiles.refresh", "profiles.revoke", "profiles.remove"]) expect(shown).toContain(MESSAGES.ko[key]);
  expect(shown).not.toContain("Refresh");
  expect(await detailsOf({ isEnabled: false })).toContain(makeT("ko")("profiles.disabled", { name: "demo / work" }));
});
