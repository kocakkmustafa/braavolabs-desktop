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

/** The app is started (again): only localStorage stays. `made`: when the daemon says the conversation was made. */
async function app() {
  vi.resetModules();
  const m = await import("../daemon-owners");
  let clock = 1;
  return {
    label: m.labelDaemonConversations, unknown: m.daemonOwnerUnknown,
    signIn: (label: string | null, at: number) => { clock = at; m.noteDaemonAccount(label, at); },
    /** `now`: what the clock says when the list is read; without it a clock that nobody touched. */
    seen: (made: Record<string, number | null>, label: string | null, now = Math.max(clock, ...Object.values(made).map((at) => at ?? 0))) =>
      m.daemonConversationsFor(Object.entries(made), label, ([id]) => id, ([, at]) => at === null ? null : new Date(at).toISOString(), now).map(([id]) => id),
  };
}

it("a labelled conversation is seen by its account only, also after a sign-out and a restart", async () => {
  const first = await app(); first.signIn("A", 100); first.label(["a1", "a2"], "A");
  expect(clearAllSessions()).toBe(true);
  const next = await app(); next.signIn("B", 200); next.label(["b1"], "B");
  const all = { a1: 110, a2: null, b1: null };
  expect(next.seen(all, "A")).toEqual(["a1", "a2"]);
  expect(next.seen(all, "B")).toEqual(["b1"]);
  expect(next.seen(all, null)).toEqual([]);
});

it("one without a label belongs to the account that was signed in last when it was made", async () => {
  (await app()).signIn("A", 100);
  expect(clearAllSessions()).toBe(true);
  (await app()).signIn("B", 200);
  const m = await app(); m.signIn("A", 300); m.signIn("A", 350);
  const made = { before: 1, terminalA: 150, atTheChange: 200, terminalB: 299, again: 400, unknown: null };
  expect(m.seen(made, "A")).toEqual(["before", "terminalA", "again"]);
  expect(m.seen(made, "B")).toEqual(["atTheChange", "terminalB"]);
  expect(m.seen(made, null)).toEqual([]);
  // A place that is not told the time (search, a link) knows it from the list.
  expect(m.seen({ terminalA: null, terminalB: null }, "B")).toEqual(["terminalB"]);
  expect([m.unknown("terminalA"), m.unknown("unknown")]).toEqual([false, true]);
});

it("with one account on this computer everything is that account's, also when no time is known", async () => {
  const m = await app(); m.signIn("A", 100);
  expect(m.seen({ old: 1, terminal: 150, unknown: null }, "A")).toEqual(["old", "terminal", "unknown"]);
  expect(m.seen({ old: 1, terminal: 150, unknown: null }, "B")).toEqual([]);
});

it.each([
  ["a label", () => values.set("bv.daemon.owners.v1", JSON.stringify({ A: ["x"] }))],
  ["a history", () => values.set("bv.sessions.v2:A", "[]")],
  ["a damaged label list", () => values.set("bv.daemon.owners.v1", "{broken")],
  ["a damaged account list", () => values.set("bv.daemon.accounts.v1", '[["x"]]')],
])("the first account that is noted does not get older ones when there is %s", async (_name, before) => {
  before();
  vi.stubGlobal("localStorage", { ...storage, get length() { return values.size; }, key: (i: number) => [...values.keys()][i] ?? null });
  const m = await app(); m.signIn("B", 200);
  expect(m.seen({ older: 150, newer: 250 }, "B")).toEqual(["newer"]);
  expect(m.seen({ older: 150, newer: 250 }, "A")).toEqual([]);
  expect(m.seen({ older: 150, newer: 250 }, null)).toEqual([]);
});

it("while the clock is behind the last change, what is made belongs to nobody", async () => {
  const m = await app(); m.signIn("A", 100); m.signIn("B", 500); m.signIn("A", 300);
  const made = { a: 200, unclear: 350, later: 600 };
  expect(m.seen(made, "A")).toEqual(["a", "later"]); expect(m.seen(made, "B")).toEqual([]);
});

it.each([
  ["before the other account came", 300, 550, 800],
  ["after it came", 600, 900, 1200],
])("what was made while the clock ran ahead is nobody's after it was set back to a time %s", async (_name, back, chat, later) => {
  // The other account's list was read after it was made, or never.
  for (const listed of [true, false]) {
    values.clear();
    const first = await app(); first.signIn("A", 100); first.signIn("B", 500);
    if (listed) expect(first.seen({ chat }, "B")).toEqual(["chat"]);
    const m = await app(); m.signIn("A", back);
    expect(m.seen({ chat }, "A", back + 1)).toEqual([]);
    expect(m.seen({ chat }, "B", back + 1)).toEqual([]);
    // It stays so when the clock has passed it, and what is made then is this account's again.
    const again = await app(); again.signIn("A", later);
    expect(again.seen({ a: 90, chat, now: later }, "A")).toEqual(["a", "now"]);
  }
});

it("a clock that is set back while an account stays signed in gives it nothing of the account before, and the next one nothing of it", async () => {
  const m = await app(); m.signIn("A", 100); m.signIn("B", 500);
  m.signIn("B", 250);
  expect(m.seen({ either: 260, b: 510 }, "B", 270)).toEqual([]);
  expect(m.seen({ either: 260 }, "A", 270)).toEqual([]);
  m.signIn("B", 700); m.signIn("A", 800);
  expect(m.seen({ a: 200, either: 260, b: 650, now: 850 }, "A")).toEqual(["a", "now"]);
});

it("with one account a clock that is set back hides nothing", async () => {
  const m = await app(); m.signIn("A", 100);
  expect(m.seen({ ahead: 900 }, "A", 200)).toEqual(["ahead"]);
  m.signIn("B", 300);
  expect(m.seen({ ahead: 900, b: 950 }, "B")).toEqual(["b"]);
});

it("keeps a bounded number of changes, and what is older than those belongs to nobody", async () => {
  const m = await app();
  for (let i = 1; i <= 250; i++) m.signIn(i % 2 ? "A" : "B", i * 10);
  expect(JSON.parse(values.get("bv.daemon.accounts.v1")!)).toHaveLength(200);
  expect([...m.seen({ old: 15, late: 2505 }, "A"), ...m.seen({ old: 15, late: 2505 }, "B")]).toEqual(["late"]);
});

it("a conversation never changes hands, and one made without an account name is shown on this page only", async () => {
  const m = await app(); m.signIn("A", 100);
  m.label(["x"], "A"); m.label(["x"], "B"); m.label(["y"], null); m.label(undefined, "A"); m.label([1, ""], "A");
  expect(m.seen({ x: 110, y: 110 }, "B")).toEqual([]); expect(m.seen({ x: 110, y: 110 }, "A")).toEqual(["x"]);
  expect(m.seen({ x: 110, y: 110 }, null)).toEqual(["y"]);
  expect((await app()).seen({ x: 110, y: 110 }, null)).toEqual([]);
});

it("a storage that refuses or is damaged still separates the accounts on this page", async () => {
  values.set("bv.daemon.owners.v1", "{broken");
  vi.stubGlobal("localStorage", { ...storage, setItem: () => { throw new Error("full"); } });
  const m = await app(); m.signIn("A", 100); m.label(["x"], "A"); m.signIn("B", 200);
  expect(m.seen({ x: null, shell: 150 }, "B")).toEqual([]); expect(m.seen({ x: null, shell: 150 }, "A")).toEqual(["x", "shell"]);
});
