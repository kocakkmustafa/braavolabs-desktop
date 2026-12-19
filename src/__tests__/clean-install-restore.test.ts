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
  const pending = await library.prepare({ op: "install", slug: "portable-team" });
  transport.mockClear();
  await store.set({ token: "replacement" });
  await hydrateConfig(cfg, store);
  await expect(pending.confirm()).rejects.toThrow();
  expect(transport).not.toHaveBeenCalled();
  expect(await store.get()).toMatchObject({ token: "replacement" });
});
