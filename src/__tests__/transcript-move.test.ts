/** A move to a new computer: export the transcript on one empty profile, check and add it on another, compare. */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LOCALES, makeT, MESSAGES } from "../i18n";
import { createSessionStore, MAX_ENTRIES, MAX_ENTRY_CHARS, MAX_SESSIONS, type KVStorage, type SessionStore } from "../sessions";
import { MAX_FILE_BYTES, TRANSCRIPT_IMPORT_FLAG_KEY, compareTranscript, mountTranscriptMove, readTranscriptExport, transcriptImportOn } from "../transcript-move";
import { installScreen, shown, type Element } from "./fixtures/journey-screen";

const t = makeT("en");
const profile = () => {
  const held = new Map<string, string>();
  const storage: KVStorage & { held: Map<string, string>; full: boolean } = {
    held, full: false,
    getItem: (key) => held.get(key) ?? null,
    setItem(key, value) { if (storage.full) throw new Error("full"); held.set(key, value); },
  };
  return storage;
};
let ids = 0;
const store = (storage: KVStorage, options = {}) => createSessionStore(storage, () => `s${++ids}`, options);
function chat(into: SessionStore, words: string, at: number) {
  const s = into.create(at);
  into.append(s.id, { role: "user", mode: "cascade", text: words, at });
  into.append(s.id, { role: "assistant", mode: "cascade", text: `answer to ${words}`, at: at + 1 });
  return s.id;
}
const old = () => {
  const from = store(profile());
  chat(from, "first", 1000);
  chat(from, "second", 2000);
  return from;
};

it("is off unless the build or this computer says 1", () => {
  const with_ = (value: string | null) => transcriptImportOn({ getItem: (key) => key === TRANSCRIPT_IMPORT_FLAG_KEY ? value : null });
  expect(with_(null)).toBe(false);
  expect(with_("0")).toBe(false);
  expect(with_("1")).toBe(true);
  expect(transcriptImportOn({ getItem: () => { throw new Error("blocked"); } })).toBe(false);
});

it("brings an export of one profile to an empty one, and the two compare as the same", () => {
  const from = old();
  const file = readTranscriptExport(from.export())!;
  const storage = profile();
  const to = store(storage);
  expect(compareTranscript(file.sessions, to)).toMatchObject({ file: 2, same: 0, different: 0 });
  expect(compareTranscript(file.sessions, to).missing).toHaveLength(2);
  expect(to.addMissing(file.sessions)).toEqual({ added: 2, noRoom: 0 });
  expect(compareTranscript(file.sessions, to)).toEqual({ file: 2, same: 2, different: 0, missing: [] });
  // Read from disk again, as after a restart.
  const again = store(storage);
  expect(again.list()).toEqual(from.list());
  expect(again.status().persistence).toBe("saved");
});

it("never changes a chat that is already here, and adding twice adds nothing", () => {
  const from = old();
  const file = readTranscriptExport(from.export())!;
  const to = store(profile());
  to.addMissing(file.sessions);
  const id = file.sessions[0].id;
  to.append(id, { role: "user", mode: "cascade", text: "went on here", at: 5000 });
  const kept = JSON.stringify(to.get(id));
  expect(compareTranscript(file.sessions, to)).toMatchObject({ same: 1, different: 1, missing: [] });
  expect(to.addMissing(file.sessions)).toEqual({ added: 0, noRoom: 0 });
  expect(JSON.stringify(to.get(id))).toBe(kept);
});

it("keeps the newest of the missing chats when there is no room, and removes none", () => {
  const to = store(profile());
  for (let i = 0; i < MAX_SESSIONS - 1; i++) chat(to, `here ${i}`, 10 + i);
  const before = to.list().map((s) => s.id);
  const file = readTranscriptExport(old().export())!;
  // A file does not have to be in order: the newest goes first all the same.
  expect(to.addMissing([...file.sessions].reverse())).toEqual({ added: 1, noRoom: 1 });
  expect(to.list()).toHaveLength(MAX_SESSIONS);
  expect(to.list().map((s) => s.id)).toEqual(expect.arrayContaining(before));
  expect(compareTranscript(file.sessions, to).missing.map((s) => s.title)).toEqual(["first"]);
});

it("adds nothing when it cannot save, and leaves the saved history as it was", () => {
  const storage = profile();
  const to = store(storage);
  chat(to, "here", 10);
  const saved = [...storage.held.values()][0];
  storage.full = true;
  const file = readTranscriptExport(old().export())!;
  expect(to.addMissing(file.sessions)).toBeNull();
  expect(to.list().map((s) => s.title)).toEqual(["here"]);
  expect([...storage.held.values()]).toEqual([saved]);
});

it("adds nothing to a damaged, temporary, retired or meanwhile changed history", () => {
  const file = readTranscriptExport(old().export())!;
  const damaged = profile();
  damaged.held.set("bv.sessions.v1", "{broken");
  expect(store(damaged).addMissing(file.sessions)).toBeNull();
  expect(damaged.held.get("bv.sessions.v1")).toBe("{broken");
  expect(store(profile(), { volatile: true }).addMissing(file.sessions)).toBeNull();
  const signedOut = profile();
  const retired = store(signedOut);
  retired.clearMemory();
  expect(retired.addMissing(file.sessions)).toBeNull();
  expect(signedOut.held.size).toBe(0);
  const shared = profile();
  const one = store(shared);
  chat(store(shared), "written elsewhere", 10);
  expect(one.canAdd()).toBe(false);
  expect(one.addMissing(file.sessions)).toBeNull();
  expect(shared.held.get("bv.sessions.v1")).toContain("written elsewhere");
});

it("a chat that was shortened on the old computer compares as the same", () => {
  const from = store(profile());
  chat(from, "x".repeat(MAX_ENTRY_CHARS + 50), 10);
  const file = readTranscriptExport(from.export())!;
  expect(file.unreadable).toBe(0);
  const to = store(profile());
  to.addMissing(file.sessions);
  expect(compareTranscript(file.sessions, to)).toMatchObject({ same: 1, different: 0 });
});

it("tells a shortened history from a damaged one, in exports the app wrote itself", () => {
  const read = (from: SessionStore) => {
    const { damaged, shortened } = readTranscriptExport(from.export())!;
    return { damaged, shortened };
  };
  expect(read(old())).toEqual({ damaged: false, shortened: false });
  // One long answer: in the window that wrote it, and after a restart.
  const storage = profile();
  const long = store(storage);
  chat(long, "x".repeat(MAX_ENTRY_CHARS + 50), 10);
  expect(long.export()).toContain("recovery");
  expect(read(long)).toEqual({ damaged: false, shortened: true });
  expect(read(store(storage))).toEqual({ damaged: false, shortened: true });
  // More chats than are kept, and more entries than a chat keeps: nothing carries a mark, the raw copy tells it.
  const many = store(profile());
  for (let i = 0; i <= MAX_SESSIONS; i++) chat(many, `chat ${i}`, 10 + i);
  expect(read(many)).toEqual({ damaged: false, shortened: true });
  const deep = store(profile());
  const id = chat(deep, "start", 10);
  for (let i = 0; i < MAX_ENTRIES; i++) deep.append(id, { role: "user", mode: "cascade", text: `${i}`, at: 20 + i });
  expect(read(deep)).toEqual({ damaged: false, shortened: true });
  // Damaged and shortened at once: the mark on the entry still tells the second.
  const both = JSON.parse(long.export());
  expect(readTranscriptExport(JSON.stringify({ ...both, recovery: "{broken" }))).toMatchObject({ damaged: true, shortened: true });
  // Real damage: not JSON, not a list, or a row the store cannot keep.
  for (const raw of ["{broken", "{}", JSON.stringify([{ id: "" }])]) {
    const held = profile();
    held.held.set("bv.sessions.v1", raw);
    expect(read(store(held)), raw).toEqual({ damaged: true, shortened: false });
  }
});

it("reads any file size the app can export", () => {
  expect(MAX_FILE_BYTES).toBeGreaterThan(MAX_SESSIONS * MAX_ENTRIES * (MAX_ENTRY_CHARS + 1) * 6);
});

it("says on the screen that a history was shortened, and does not call it damaged", async () => {
  const from = store(profile());
  chat(from, "x".repeat(MAX_ENTRY_CHARS + 50), 10);
  const ui = mount(store(profile()));
  await ui.pick(from.export());
  expect(ui.said()).toContain(t("move.shortened"));
  expect(ui.said()).not.toContain(t("move.damaged"));
});

it("reads only a transcript export, and counts what it leaves out", () => {
  for (const bad of ["", "{", "[]", "null", "{\"version\":2,\"sessions\":[]}", "{\"version\":1}", "{\"version\":1,\"sessions\":{}}"])
    expect(readTranscriptExport(bad), bad).toBeNull();
  const good = { id: "a", title: "t", createdAt: 1, updatedAt: 2, entries: [{ role: "user", mode: "cascade", text: "hi", at: 1 }] };
  const rows = [
    good,
    { ...good },
    { ...good, id: "b", entries: [{ role: "system", mode: "cascade", text: "hi", at: 1 }] },
    { ...good, id: "c", extra: true },
    { ...good, id: "d", entries: [{ ...good.entries[0], text: "x".repeat(MAX_ENTRY_CHARS + 2) }] },
    { ...good, id: "e", entries: Array(201).fill(good.entries[0]) },
    { ...good, id: "f", title: "x".repeat(201) },
    { ...good, id: "g", entries: [{ ...good.entries[0], mode: "x".repeat(41) }] },
    { ...good, id: "empty", entries: [] },
    null,
  ];
  const read = readTranscriptExport(JSON.stringify({ version: 1, sessions: rows, recovery: "raw" }))!;
  expect(read.shortened).toBe(false);
  expect(read.sessions.map((s) => s.id)).toEqual(["a"]);
  expect(read.unreadable).toBe(8);
  expect(read.damaged).toBe(true);
});

it("has words for every line in every language", () => {
  const keys = Object.keys(MESSAGES.en).filter((key) => key.startsWith("move."));
  expect(keys.length).toBeGreaterThan(8);
  for (const locale of LOCALES) for (const key of keys) {
    expect(MESSAGES[locale][key], `${locale} ${key}`).toBeTruthy();
    const holes = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort();
    expect(holes(MESSAGES[locale][key]), `${locale} ${key}`).toEqual(holes(MESSAGES.en[key]));
  }
});

// ── on the screen ────────────────────────────────────────────────────────────

beforeEach(() => { installScreen(); });
afterEach(() => { vi.unstubAllGlobals(); });

function mount(into: SessionStore, options: { current?: () => boolean; daemon?: boolean; on?: boolean } = {}) {
  const details = document.createElement("details");
  const summary = document.createElement("summary");
  const limits = document.createElement("p");
  limits.textContent = t("sessions.recoveryLimits");
  details.append(summary, limits);
  details.open = true;
  document.body.append(details);
  let added = 0;
  mountTranscriptMove(details, {
    t, store: into, current: options.current ?? (() => true), daemonOnline: () => !!options.daemon, onAdded: () => { added++; },
    storage: { getItem: () => options.on === false ? null : "1" },
  });
  const all = (node: any): any[] => [node, ...(node.children ?? []).flatMap(all)];
  const find = (match: (e: any) => boolean) => all(details).find(match) as any;
  const button = (label: string) => all(details).find((e: any) => e.tagName === "BUTTON" && e.textContent.startsWith(label) && shown(e as Element)) as any;
  const input = () => find((e) => e.tagName === "INPUT");
  const status = () => find((e) => e.attributes?.role === "status");
  const pick = async (text: string | Uint8Array, size?: number, read: Promise<unknown> = Promise.resolve()) => {
    const bytes = typeof text === "string" ? new TextEncoder().encode(text) : text;
    input().files = [{ size: size ?? bytes.length, arrayBuffer: async () => { await read; return bytes.slice().buffer; } }];
    input().dispatchEvent({ type: "change" });
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  return { details, limits, button, pick, said: () => status()?.textContent ?? "", added: () => added };
}
const press = (button: any) => button.dispatchEvent({ type: "click" });
const add = () => t("move.add", { n: 2 });

it("shows nothing new while the switch is off", () => {
  const ui = mount(store(profile()), { on: false });
  expect(ui.details.children).toHaveLength(2);
  expect(ui.limits.textContent).toBe(t("sessions.recoveryLimits"));
});

it("checks a file, adds the missing chats on a second press and reports the new comparison", async () => {
  const to = store(profile());
  const ui = mount(to);
  expect(ui.limits.textContent).toBe(t("move.limits"));
  expect(ui.button(t("move.choose"))).toBeTruthy();
  await ui.pick(old().export());
  expect(ui.said()).toContain(t("move.result", { file: 2, same: 0, different: 0, missing: 2 }));
  expect(to.list()).toHaveLength(0);
  press(ui.button(add()));
  expect(to.list()).toHaveLength(2);
  expect(ui.said()).toContain(t("move.added", { n: 2 }));
  expect(ui.said()).toContain(t("move.result", { file: 2, same: 2, different: 0, missing: 0 }));
  expect(ui.button(add())).toBeUndefined();
  expect(ui.added()).toBe(1);
});

it("keeps the keyboard when the pressed button goes away", async () => {
  const ui = mount(store(profile()));
  await ui.pick(old().export());
  const button = ui.button(add());
  button.focus();
  press(button);
  expect((document.activeElement as HTMLElement).textContent).toBe(t("move.choose"));
});

it("keeps the open block from pushing the message box out of the window", () => {
  expect(mount(store(profile())).details.getAttribute("data-move")).toBe("");
  const styles = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
  expect(styles).toMatch(/details\.storage-notice\[data-move\]\[open\] \{ max-height: \d+vh; overflow-y: auto;/);
});

it("says why a file was not read, and offers nothing", async () => {
  const ui = mount(store(profile()));
  await ui.pick(old().export());
  // One byte that is no text, inside an otherwise good file: nothing is guessed at.
  const broken = new TextEncoder().encode(old().export());
  broken[broken.indexOf("f".charCodeAt(0))] = 0xff;
  for (const [file, size] of [["{broken", undefined], [broken, undefined], [old().export(), MAX_FILE_BYTES + 1]] as const) {
    await ui.pick(file, size);
    expect(ui.said()).toBe(t("move.bad"));
    expect(ui.button(add())).toBeUndefined();
  }
});

it("says what it leaves out: unreadable entries, damaged data, chats with the local service and no room", async () => {
  const to = store(profile());
  for (let i = 0; i < MAX_SESSIONS - 1; i++) chat(to, `here ${i}`, 10 + i);
  const ui = mount(to, { daemon: true });
  const file = JSON.parse(old().export());
  await ui.pick(JSON.stringify({ ...file, sessions: [...file.sessions, { id: 4 }], recovery: "raw" }));
  expect(ui.said()).toContain(t("move.unread", { n: 1 }));
  expect(ui.said()).toContain(t("move.damaged"));
  expect(ui.said()).toContain(t("move.daemon"));
  press(ui.button(add()));
  expect(ui.said()).toContain(t("move.noRoom", { n: 1, max: MAX_SESSIONS }));
});

it("offers no add where this window cannot save, and says so", async () => {
  const ui = mount(store(profile(), { volatile: true }));
  await ui.pick(old().export());
  expect(ui.said()).toContain(t("move.cannot"));
  expect(ui.button(add())).toBeUndefined();
});

it("says that nothing was added when saving fails", async () => {
  const storage = profile();
  const to = store(storage);
  const ui = mount(to);
  await ui.pick(old().export());
  storage.full = true;
  press(ui.button(add()));
  expect(ui.said()).toContain(t("move.failed"));
  expect(to.list()).toHaveLength(0);
  expect(ui.added()).toBe(0);
});

it("does nothing for a window that no longer belongs to this account", async () => {
  let current = true;
  const to = store(profile());
  const ui = mount(to, { current: () => current });
  await ui.pick(old().export());
  current = false;
  press(ui.button(add()));
  expect(to.list()).toHaveLength(0);
  const said = ui.said();
  await ui.pick("{broken");
  expect(ui.said()).toBe(said);
});

it("shows the answer for the file chosen last", async () => {
  const ui = mount(store(profile()));
  let done = () => {};
  await ui.pick(old().export(), undefined, new Promise<void>((resolve) => { done = resolve; }));
  await ui.pick("{broken");
  done();
  for (let i = 0; i < 5; i++) await Promise.resolve();
  expect(ui.said()).toBe(t("move.bad"));
});
