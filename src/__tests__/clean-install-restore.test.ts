import { expect, it, vi } from "vitest";
import { createMemoryStore, hydrateConfig } from "../store";
import { openLibrary } from "../team-library";

const apiUrl = "https://example.invalid/api/v1";
const actor = {
  id: "recipient",
  role: "OWNER",
  tenant: { id: "new", name: "New" },
  emailVerifiedAt: "2026-12-18T10:00:00.000Z",
};

it("requires fresh credentials and discards an install confirmed after profile replacement", async () => {
  const store = createMemoryStore();
  const cfg = await hydrateConfig({ apiUrl }, store);
  const transport = vi.fn(async () => Response.json(actor));
  const open = () => openLibrary(cfg, new AbortController().signal, () => true, transport);
  await expect(open()).rejects.toThrow();
  expect(transport).not.toHaveBeenCalled();

  await store.set({ token: "recipient" });
  await hydrateConfig(cfg, store);
  const library = await open();
  transport.mockClear();
  transport.mockImplementationOnce(async () => {
    await store.set({ token: "replacement" });
    await hydrateConfig(cfg, store);
    return Response.json(actor);
  });
  await expect(library.importFile(backup)).rejects.toThrow();
  expect(transport).toHaveBeenCalledTimes(1);
  expect(await store.get()).toMatchObject({ token: "replacement" });
});

// Captured from the local /file/export route with a synthetic hierarchical team.
const backup = JSON.stringify({
  "format": "braavo.team.v1",
  "snapshot": {
    "schemaVersion": 1,
    "name": "Editorial",
    "description": null,
    "primitives": [],
    "agents": [
      {
        "handle": "agent-1",
        "name": "Lead",
        "role": "manager",
        "systemPrompt": "[redacted]",
        "model": "claude-sonnet-4-20250514",
        "maxTokens": 4096,
        "tools": []
      },
      {
        "handle": "agent-2",
        "name": "Writer",
        "role": "writer",
        "systemPrompt": "[redacted]",
        "model": "claude-sonnet-4-20250514",
        "maxTokens": 4096,
        "tools": []
      }
    ],
    "pipelines": [
      {
        "name": "Weekly",
        "trigger": "SCHEDULED",
        "schedule": "0 9 * * 2",
        "pipelineType": "HIERARCHICAL",
        "managerAgentHandle": "agent-1",
        "maxDelegationDepth": 3,
        "steps": [
          {
            "name": "Draft",
            "agentRole": "writer",
            "order": 1
          }
        ],
        "config": {}
      }
    ],
    "memorySeeds": []
  }
});

it("keeps a clean profile intact on rejected files and restores only a draft after explicit retry", async () => {
  const store = createMemoryStore();
  await store.set({ token: "recipient" });
  const cfg = await hydrateConfig({ apiUrl }, store);
  const writes: unknown[] = [];
  let fail = true;
  const transport = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    if (url === apiUrl + "/users/me") return Response.json(actor);
    if (url === apiUrl + "/companies") return Response.json([]);
    writes.push([url, init?.method, JSON.parse(String(init?.body))]);
    if (fail) return Response.json({}, { status: 500 });
    return Response.json({ companyId: "draft", status: "DRAFT", slug: "team",
      setupRequired: { prompts: true, reviewBindings: true } }, { status: 201 });
  });
  const open = () => openLibrary(cfg, new AbortController().signal, () => true, transport);
  const library = await open();
  expect(await library.companies()).toEqual([]);
  transport.mockClear();
  for (const invalid of [backup.slice(0, -1), backup.replace("team.v1", "team.v99"),
    backup.replace('"schemaVersion":1', '"schemaVersion":99')]) {
    await expect(library.importFile(invalid)).rejects.toThrow();
  }
  expect(transport).not.toHaveBeenCalled();
  await expect(library.importFile(backup)).rejects.toThrow();
  const write = [apiUrl + "/marketplace/templates/file/import", "POST", { file: backup, confirm: true }];
  expect(writes).toEqual([write]);
  expect(await store.get()).toMatchObject({ token: "recipient" });
  fail = false;
  expect(await (await open()).importFile(backup)).toMatchObject({
    companyId: "draft", status: "DRAFT", setupRequired: { prompts: true, reviewBindings: true },
  });
  expect(writes).toEqual([write, write]);
  expect(await store.get()).toMatchObject({ token: "recipient" });
});
