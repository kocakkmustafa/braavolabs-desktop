/** The list of local conversations in the real workspace: what a return to the window does to it. */
import { afterEach, expect, it, vi } from "vitest";
import { daemonConversationsFor, noteDaemonAccount } from "../daemon-owners";
import { sessionNamespace } from "../sessions";
import { listOnReturn } from "../list-on-return";
import { renderLogin, renderWorkspace } from "../ui";
import { API, type App, startApp, stopApp } from "./fixtures/journey-app";

afterEach(stopApp);

/** Invented: a list belongs to a named account. */
const token = ["e30", btoa(JSON.stringify({ userId: "u_list", tenantId: "t_list" })), "x"].join(".");
const at = (minute: number) => new Date(Date.now() - 3_600_000 + minute * 60_000).toISOString();
const chat = (id: string, minute: number) => ({ id, title: `Chat ${id}`, provider: "OLLAMA", model: "synthetic", effort: null, companyId: null, agentId: null, source: null, createdAt: at(minute), updatedAt: at(minute), messageCount: 1, lastMessage: null });

/** A made-up daemon on this computer. */
function daemon(running = true) {
  const d = {
    running, chats: [chat("one", 1), chat("two", 2)], opened: [] as string[], lists: 0,
    /** Holds the next list open until it is called. */
    wait: null as Promise<void> | null,
    host: async (cmd: string, args: any) => {
      if (cmd === "daemon_status") return { running: d.running };
      if (cmd !== "daemon_request") return null;
      const path = String(args.path);
      if (path.startsWith("/v1/conversations?")) { d.lists++; await d.wait; return { status: 200, body: { conversations: [...d.chats].sort((a, b) => a.updatedAt < b.updatedAt ? 1 : -1) } }; }
      if (path.startsWith("/v1/conversations/")) { const id = path.split("/").at(-1)!; d.opened.push(id); return { status: 200, body: { conversation: d.chats.find((c) => c.id === id), messages: [] } }; }
      return { status: 404, body: { error: "not found" } };
    },
  };
  return d;
}

const pause = () => new Promise((go) => setTimeout(go, 160));
const titles = (app: App) => app.all(".session-item").map((n) => n.textContent);
const list = (app: App) => app.all(".sessions-sec")[0]!;
const row = (app: App, title: string) => app.all(".session-item").find((n) => n.textContent === title)!;
const mode = (app: App) => app.all('[aria-pressed="true"]').map((n) => n.textContent);

async function start(running = true) {
  const d = daemon(running), app = await startApp({ host: d.host, token, channel: true });
  if (running) await vi.waitFor(() => expect(titles(app)).toEqual(["Chat two", "Chat one"]));
  else await pause();
  return { d, app };
}
/** The window comes to the front and the list is read. */
async function comeBack(app: App, d: ReturnType<typeof daemon>) {
  const before = d.lists;
  app.fire("focus");
  await vi.waitFor(() => expect(d.lists).toBeGreaterThan(before));
  await pause();
  expect(d.lists).toBe(before + 1);
}

it("a conversation made elsewhere is there on return, and the chat mode stays", async () => {
  const { d, app } = await start();
  app.click(app.t("chat.modeCascade"));
  const chosen = mode(app);
  d.chats.push(chat("new", 3));
  await comeBack(app, d);
  expect(titles(app)).toEqual(["Chat new", "Chat two", "Chat one"]);
  expect(mode(app)).toEqual(chosen);
});

it("a return with nothing new leaves what is drawn as it is", async () => {
  const { d, app } = await start();
  const before = app.all(".session-item");
  await comeBack(app, d);
  expect(app.all(".session-item").every((node, i) => node === before[i])).toBe(true);
});

it("under a pointer the list stays as it is until the pointer leaves", async () => {
  const { d, app } = await start();
  const one = row(app, "Chat one");
  app.fire("pointerenter", list(app));
  d.chats.push(chat("new", 3));
  await comeBack(app, d);
  expect(row(app, "Chat one")).toBe(one);
  expect(titles(app)).toHaveLength(2);
  app.fire("pointerleave", list(app));
  await vi.waitFor(() => expect(titles(app)).toEqual(["Chat new", "Chat two", "Chat one"]));
  // Drawn once: a later visit of the pointer finds the same rows.
  const drawn = app.all(".session-item");
  app.fire("pointerenter", list(app));
  app.fire("pointerleave", list(app));
  await pause();
  expect(app.all(".session-item").every((node, i) => node === drawn[i])).toBe(true);
});

it("a finger on the list gets its click where it went down; the new list comes after it", async () => {
  const { d, app } = await start();
  d.chats.push(chat("new", 3));
  app.fire("pointerenter", list(app));
  app.fire("pointerdown", list(app));
  await comeBack(app, d);
  const one = row(app, "Chat one");
  expect(titles(app)).toHaveLength(2);
  app.fire("pointerup");
  app.fire("pointerleave", list(app));
  expect(one.isConnected).toBe(true);
  one.click();
  await vi.waitFor(() => expect(d.opened).toEqual(["one"]));
  await vi.waitFor(() => expect(titles(app)).toContain("Chat new"));
});

it("a list that arrives between the lifting of a finger and its click waits for the click", async () => {
  const { d, app } = await start();
  let done!: () => void;
  d.wait = new Promise((go) => { done = go; });
  d.chats.push(chat("new", 3));
  const one = row(app, "Chat one");
  app.fire("focus");
  app.fire("pointerenter", list(app));
  app.fire("pointerdown", list(app));
  app.fire("pointerup");
  app.fire("pointerleave", list(app));
  done();
  await new Promise((go) => setTimeout(go, 20));
  expect(one.isConnected).toBe(true);
  await vi.waitFor(() => expect(titles(app)).toHaveLength(3));
});

it.each(["pointercancel", "blur", "pointerup"])("a pointer that went down holds the list until %s, also without having entered it", async (end) => {
  const { d, app } = await start();
  d.chats.push(chat("new", 3));
  app.fire("pointerdown", list(app));
  await comeBack(app, d);
  expect(titles(app)).toHaveLength(2);
  app.fire(end);
  await vi.waitFor(() => expect(titles(app)).toHaveLength(3));
});

it("with the keyboard in the list nothing is redrawn until it leaves", async () => {
  const { d, app } = await start();
  const one = row(app, "Chat one");
  one.focus();
  d.chats.push(chat("new", 3));
  await comeBack(app, d);
  expect([titles(app).length, (document as any).activeElement === one]).toEqual([2, true]);
  app.all("textarea")[0]!.focus();
  app.fire("focusout", list(app));
  await vi.waitFor(() => expect(titles(app)).toHaveLength(3));
});

it("a conversation made in the terminal is this account's before another one signs in", async () => {
  const { d, app } = await start(false);
  const chosen = mode(app);
  app.fire("focus");
  await pause();
  expect(d.lists).toBe(0);
  d.running = true;
  d.chats = [chat("terminal", 3)];
  const redraw = vi.spyOn(list(app), "replaceChildren");
  await comeBack(app, d);
  expect(redraw).not.toHaveBeenCalled();
  // Nothing was connected: same mode, nothing drawn.
  expect([mode(app), titles(app)]).toEqual([chosen, []]);
  const own = sessionNamespace(API, token);
  noteDaemonAccount("another");
  expect(daemonConversationsFor(["terminal"], "another", (id) => id)).toEqual([]);
  expect(daemonConversationsFor(["terminal"], own, (id) => id)).toEqual(["terminal"]);
});

it("returns do not stack, and after a sign-out nothing is read", async () => {
  const { d, app } = await start();
  let done!: () => void;
  d.wait = new Promise((go) => { done = go; });
  const before = d.lists;
  app.fire("focus"); app.fire("focus");
  await pause();
  expect(d.lists).toBe(before + 1);
  done(); d.wait = null;
  await pause();
  stopApp();
  vi.stubGlobal("window", globalThis);
  app.fire("focus");
  await pause();
  expect(d.lists).toBe(before + 1);
});

it("a return while the app is still connecting reads nothing of its own", async () => {
  const d = daemon();
  let done!: () => void;
  d.wait = new Promise((go) => { done = go; });
  const app = await startApp({ host: d.host, token, channel: true });
  await vi.waitFor(() => expect(d.lists).toBe(1));
  app.fire("focus");
  await pause();
  expect(d.lists).toBe(1);
  done();
});

it.each(["the sign-out", "another session"])("an answer that arrives after %s notes no owner", async (what) => {
  const { d, app } = await start();
  let done!: () => void;
  d.wait = new Promise((go) => { done = go; });
  d.chats.push(chat("late", 3));
  app.fire("focus");
  await pause();
  if (what === "the sign-out") renderLogin(app.deps); else app.cfg.token = "another-session";
  done();
  await pause();
  expect(app.localStorage.getItem("bv.daemon.seen.v1")).not.toContain("late");
});

it("once ended, a return reads nothing and nothing waiting is drawn", async () => {
  const { app } = await start();
  let answer!: (changed: boolean) => void;
  const read = vi.fn(() => new Promise<boolean>((go) => { answer = go; })), draw = vi.fn();
  const end = listOnReturn(list(app) as unknown as HTMLElement, read, draw);
  app.fire("focus");
  end();
  answer(true);
  await pause();
  app.fire("focus");
  await pause();
  expect([read.mock.calls.length, draw.mock.calls.length]).toEqual([1, 0]);
});

it("a workspace that was drawn again listens once", async () => {
  const { d, app } = await start();
  await renderWorkspace(app.deps);
  await vi.waitFor(() => expect(titles(app)).toHaveLength(2));
  await comeBack(app, d);
});
