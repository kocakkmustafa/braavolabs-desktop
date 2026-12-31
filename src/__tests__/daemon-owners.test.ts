import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearAllSessions } from "../sessions";

const values = new Map<string, string>();
const storage = {
  getItem: (key: string) => values.get(key) ?? null,
  setItem: (key: string, value: string) => { values.set(key, value); },
  removeItem: (key: string) => { values.delete(key); },
};
/** The daemon: ids of this computer with the time of their last use. */
let chats: { id: string; updatedAt: string }[] = [];
const make = (id: string, at = 1) => { chats.push({ id, updatedAt: new Date(at).toISOString() }); };
/** Like the daemon: newest first, `before` compared as text. */
const list = async ({ limit, before }: { limit: number; before?: string }) =>
  chats.filter((c) => before === undefined || c.updatedAt < before).sort((a, b) => a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0).slice(0, limit);
beforeEach(() => { values.clear(); chats = []; vi.stubGlobal("localStorage", storage); });
afterEach(() => { vi.unstubAllGlobals(); });

/** The app is started (again): only localStorage stays. */
async function app() {
  vi.resetModules();
  const m = await import("../daemon-owners");
  return {
    signIn: m.noteDaemonAccount, label: m.labelDaemonConversations,
    read: async (label: string | null, from: typeof list = list, current = () => true) => (await m.readDaemonConversations(from, label, current))?.map((c) => c.id).sort(),
    seen: (ids: string[], label: string | null) => m.daemonConversationsFor(ids, label, (id) => id),
  };
}

it("a labelled conversation is seen by its account only, also after a sign-out and a restart", async () => {
  const first = await app(); first.signIn("A"); first.label(["a1", "a2"], "A");
  expect(clearAllSessions()).toBe(true);
  const next = await app(); next.signIn("B"); next.label(["b1"], "B");
  const all = ["a1", "a2", "b1"];
  expect(next.seen(all, "A")).toEqual(["a1", "a2"]);
  expect(next.seen(all, "B")).toEqual(["b1"]);
  expect(next.seen(all, null)).toEqual([]);
});

it("with one account on this computer everything is that account's, and stays so when another one comes", async () => {
  make("older"); make("terminal");
  const m = await app(); m.signIn("A");
  expect(await m.read("A")).toEqual(["older", "terminal"]);
  expect(clearAllSessions()).toBe(true);
  const next = await app(); next.signIn("B");
  expect(await next.read("B")).toEqual([]);
  next.signIn("A");
  expect(await next.read("A")).toEqual(["older", "terminal"]);
});

it("after another account came, what it finds unread is nobody's, and what is made from then on is its own", async () => {
  const m = await app(); m.signIn("A"); await m.read("A");
  make("unread"); m.signIn("B");
  // Before the list was read nobody can say it: a search or a link shows it to no account either.
  expect(m.seen(["unread"], "B")).toEqual([]);
  expect(await m.read("B")).toEqual([]);
  make("b"); expect(m.seen(["b"], "B")).toEqual(["b"]);
  const again = await app(); again.signIn("B"); make("b2");
  expect(await again.read("B")).toEqual(["b", "b2"]);
  again.signIn("A");
  expect(await again.read("A")).toEqual([]);
  expect(again.seen(["unread", "b", "b2"], "A")).toEqual([]);
});

it.each([["never read", []], ["read", ["b"]]])("a clock that is set back changes no owner (the list of the account in between was %s)", async (_name, own) => {
  // A came at 100, B at 500 by a clock that ran ahead; it is set right and B's conversation gets the time 250.
  const now = vi.spyOn(Date, "now");
  const m = await app();
  now.mockReturnValue(100); m.signIn("A"); await m.read("A"); make("a", 200); await m.read("A");
  now.mockReturnValue(500); m.signIn("B"); await m.read("B");
  now.mockReturnValue(250); make("b", 250);
  if (own.length) expect(await m.read("B")).toEqual(own);
  for (const back of [300, 900]) {
    now.mockReturnValue(back);
    const a = await app(); a.signIn("A");
    expect(await a.read("A")).toEqual(["a"]);
  }
  const b = await app(); b.signIn("B");
  expect(await b.read("B")).toEqual(own);
  now.mockRestore();
});

it("in any order of sign-ins, restarts, terminal chats, reads and clock jumps nobody sees another account's", async () => {
  let state = 7;
  const random = (n: number) => { state = (state * 48271) % 2147483647; return state % n; };
  let shown = 0;
  for (let run = 0; run < 200; run++) {
    values.clear(); chats = [];
    const madeBy = new Map<string, string>(), told = new Set<string>();
    let m = await app(), who = "A", clock = 1000, whole = false;
    m.signIn(who);
    for (let step = 0; step < 40; step++) {
      clock += 1 + random(20);
      switch (random(7)) {
        case 0: { const next = "ABC"[random(3)]!; if (next !== who) whole = false; who = next; m.signIn(who); break; }
        case 1: clearAllSessions(); break;
        case 2: m = await app(); m.signIn(who); break;
        case 3: clock = Math.max(1, clock + random(2001) - 1000); break;
        case 4: case 5: { const id = `c${madeBy.size}`; make(id, clock); madeBy.set(id, who); if (whole) told.add(id); break; }
        default: {
          const ids = (await m.read(who))!;
          expect(ids.filter((id) => madeBy.get(id) !== who), `run ${run}, step ${step}`).toEqual([]);
          // What was made after its account had read the list is found by this read at the latest, if no other came between.
          if (whole) expect(ids).toEqual(expect.arrayContaining([...told].filter((id) => madeBy.get(id) === who)));
          for (const id of [...told]) if (!ids.includes(id)) told.delete(id);
          shown += ids.length; whole = true;
        }
      }
    }
  }
  expect(shown).toBeGreaterThan(1000);
});

it.each([
  ["a label", () => values.set("bv.daemon.owners.v1", JSON.stringify({ A: ["x"] }))],
  ["a history", () => values.set("bv.sessions.v2:A", "[]")],
  ["a damaged label list", () => values.set("bv.daemon.owners.v1", "{broken")],
  ["a damaged record", () => values.set("bv.daemon.seen.v1", '{"account":"B"}')],
])("the first account that is noted does not get older ones when there is %s", async (_name, before) => {
  before();
  vi.stubGlobal("localStorage", { ...storage, get length() { return values.size; }, key: (i: number) => [...values.keys()][i] ?? null });
  make("older");
  const m = await app(); m.signIn("B");
  expect(await m.read("B")).toEqual([]);
  make("newer");
  expect(await m.read("B")).toEqual(["newer"]);
  expect(m.seen(["older", "newer"], "A")).toEqual([]);
});

it("labels that become unreadable give the account nothing that was there", async () => {
  const m = await app(); m.signIn("A"); m.label(["a"], "A"); make("a"); m.signIn("B"); await m.read("B");
  values.set("bv.daemon.owners.v1", "{broken");
  const next = await app(); next.signIn("B");
  expect(await next.read("B")).toEqual([]);
});

it("reads a long list to its end once, also where many have the same time", async () => {
  for (let i = 0; i < 450; i++) make(`old${i}`, 1000 + Math.floor(i / 150));
  const m = await app(); m.signIn("A"); m.signIn("B");
  const calls = vi.fn(list);
  expect(await m.read("B", calls)).toEqual([]);
  expect(calls.mock.calls.length).toBeGreaterThan(3);
  calls.mockClear();
  // One of the oldest is used again and comes to the front: it is not a new one.
  chats.find((c) => c.id === "old0")!.updatedAt = new Date(5000).toISOString(); make("b", 6000);
  expect(await m.read("B", calls)).toEqual(["b"]);
  expect(calls).toHaveBeenCalledOnce();
});

it("a list that could not be read to its end is read again, and until then a new one is nobody's", async () => {
  // All have one time: the pages cannot get past it.
  for (let i = 0; i < 250; i++) make(`old${i}`, 1000);
  const m = await app(); m.signIn("A"); m.signIn("B");
  expect(await m.read("B")).toEqual([]);
  expect(m.seen(["old240", "old249"], "B")).toEqual([]);
  // While it was read, all of the first page were used again, and right before them one that no page had yet.
  chats = []; for (let i = 0; i < 450; i++) make(`more${i}`, 1000 + i);
  let reads = 0;
  const moving = async (page: { limit: number; before?: string }) => {
    const got = (await list(page)).map((c) => ({ ...c }));
    if (reads++ === 0) for (const [i, c] of ["more0", ...got.map((c) => c.id)].entries()) chats.find((o) => o.id === c)!.updatedAt = new Date(9000 + i).toISOString();
    return got;
  };
  expect(await m.read("B", moving)).toEqual([]);
  expect(m.seen(["more0"], "B")).toEqual([]);
  expect(m.seen(["not-in-any-list"], "B")).toEqual([]);
  expect(await m.read("B")).toEqual([]);
  expect(m.seen(["new"], "B")).toEqual(["new"]);
});

it("an answer that comes after its account has left changes nothing", async () => {
  const m = await app(); m.signIn("A"); m.signIn("B"); make("x");
  let on = true;
  expect(await m.read("B", async (page) => { on = false; m.signIn("A"); return list(page); }, () => on)).toBeUndefined();
  expect(m.seen(["x"], "B")).toEqual([]);
  expect(await m.read("A")).toEqual([]); expect(m.seen(["y"], "A")).toEqual(["y"]);
  m.signIn("B"); await m.read("B"); expect(m.seen(["z"], "A")).toEqual([]);
  m.signIn("A"); await m.read("A"); m.signIn("B"); expect(m.seen(["z"], "A")).toEqual([]);
});

it("a conversation never changes hands, and one made without an account name is shown on this page only", async () => {
  const m = await app(); m.signIn("A");
  m.label(["x"], "A"); m.label(["x"], "B"); m.label(["y"], null); m.label(undefined, "A"); m.label([1, ""], "A");
  expect(m.seen(["x", "y"], "B")).toEqual([]); expect(m.seen(["x", "y"], "A")).toEqual(["x"]);
  expect(m.seen(["x", "y", "z"], null)).toEqual(["y"]);
  expect((await app()).seen(["x", "y"], null)).toEqual([]);
  // The app made it for B, and A's list had it before the answer came.
  m.signIn("B"); m.signIn("A"); await m.read("A"); m.seen(["late"], "A"); m.label(["late"], "B");
  expect([m.seen(["late"], "A"), m.seen(["late"], "B")]).toEqual([[], ["late"]]);
});

it("a storage that refuses still separates the accounts, on this page and after a restart", async () => {
  const m = await app(); m.signIn("A"); await m.read("A");
  // Only something short still fits.
  vi.stubGlobal("localStorage", { ...storage, setItem: (key: string, value: string) => { if (value.length > 5) throw new Error("full"); values.set(key, value); } });
  m.label(["x"], "A"); m.signIn("B"); make("x"); make("b0"); await m.read("B"); make("b");
  expect([await m.read("B"), m.seen(["x", "b"], "A")]).toEqual([["b"], ["x"]]);
  const next = await app(); next.signIn("A");
  expect(await next.read("A")).toEqual([]);
  // And when it refuses from the start, nobody can say who was here before.
  values.clear(); vi.stubGlobal("localStorage", { ...storage, setItem: () => { throw new Error("full"); } });
  const first = await app(); first.signIn("A");
  expect(await first.read("A")).toEqual([]);
});
