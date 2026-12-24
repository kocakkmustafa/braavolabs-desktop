import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearAllSessions } from "../sessions";

const values = new Map<string, string>();
const storage = {
  getItem: (key: string) => values.get(key) ?? null,
  setItem: (key: string, value: string) => { values.set(key, value); },
  removeItem: (key: string) => { values.delete(key); },
};
beforeEach(() => { values.clear(); vi.stubGlobal("localStorage", storage); });
afterEach(() => { vi.unstubAllGlobals(); });

/** The app is started (again): only localStorage stays. */
async function app() {
  vi.resetModules();
  const m = await import("../daemon-owners");
  return { label: m.labelDaemonConversations, seen: (ids: string[], label: string | null) => m.daemonConversationsFor(ids, label, id => id) };
}

it("a labelled conversation is seen by its account only, also after a sign-out and a restart", async () => {
  (await app()).label(["a1", "a2"], "A");
  expect(clearAllSessions()).toBe(true);
  const next = await app(); next.label(["b1"], "B");
  const all = ["a1", "a2", "b1", "terminal"];
  expect(next.seen(all, "A")).toEqual(["a1", "a2", "terminal"]);
  expect(next.seen(all, "B")).toEqual(["b1", "terminal"]);
  expect(next.seen(all, null)).toEqual(["terminal"]);
});

it("a conversation never changes hands, and nothing without an account is labelled", async () => {
  const m = await app();
  m.label(["x"], "A"); m.label(["x"], "B"); m.label(["y"], null); m.label(undefined, "A"); m.label([1, ""], "A");
  expect(m.seen(["x", "y"], "B")).toEqual(["y"]); expect(m.seen(["x", "y"], "A")).toEqual(["x", "y"]);
});

it("a storage that refuses or is damaged still separates the accounts on this page", async () => {
  values.set("bv.daemon.owners.v1", "{broken");
  vi.stubGlobal("localStorage", { ...storage, setItem: () => { throw new Error("full"); } });
  const m = await app(); m.label(["x"], "A");
  expect(m.seen(["x"], "B")).toEqual([]); expect(m.seen(["x"], "A")).toEqual(["x"]);
});
