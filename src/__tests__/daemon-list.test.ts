/** The list of local conversations in the real workspace: what a return to the window does to it. */
import { afterEach, expect, it, vi } from "vitest";
import { type App, startApp, stopApp } from "./fixtures/journey-app";

afterEach(stopApp);

/** Invented: a list belongs to a named account. */
const token = ["e30", btoa(JSON.stringify({ userId: "u_list", tenantId: "t_list" })), "x"].join(".");
const at = (minute: number) => new Date(Date.now() - 3_600_000 + minute * 60_000).toISOString();
const chat = (id: string, minute: number) => ({ id, title: `Chat ${id}`, provider: "OLLAMA", model: "synthetic", effort: null, companyId: null, agentId: null, source: null, createdAt: at(minute), updatedAt: at(minute), messageCount: 1, lastMessage: null });

/** A made-up daemon on this computer. */
function daemon(running = true) {
  const d = {
    running, chats: [chat("one", 1), chat("two", 2), chat("three", 3)], opened: [] as string[], lists: 0,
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
const titles = (app: App) => app.all(".session-item").map((n) => n.textContent);
const row = (app: App, title: string) => app.all(".session-item").find((n) => n.textContent === title)!;

it("the keyboard stays on its conversation, also when a new one comes above it or the order changes", async () => {
  const d = daemon(), app = await startApp({ host: d.host, token });
  await vi.waitFor(() => expect(titles(app)).toEqual(["Chat three", "Chat two", "Chat one"]));
  const two = row(app, "Chat two"); two.focus();
  app.comeBack(); await vi.waitFor(() => expect(d.lists).toBe(2)); await new Promise((go) => setTimeout(go, 5));
  expect((document as any).activeElement).toBe(two);
  d.chats.push(chat("four", 4)); app.comeBack();
  await vi.waitFor(() => expect(titles(app)).toEqual(["Chat four", "Chat three", "Chat two", "Chat one"]));
  expect((document as any).activeElement).toBe(two);
  d.chats[1] = { ...chat("two", 9), title: "Another title" }; app.comeBack();
  await vi.waitFor(() => expect(titles(app)).toEqual(["Another title", "Chat four", "Chat three", "Chat one"]));
  expect((document as any).activeElement).toBe(two); expect(two.isConnected).toBe(true);
  d.chats.splice(0, 1); app.comeBack();
  await vi.waitFor(() => expect(titles(app)).toEqual(["Another title", "Chat four", "Chat three"]));
});

it("the press that brings the window to the front opens the conversation under it, and the new list comes after it", async () => {
  const d = daemon(), app = await startApp({ host: d.host, token });
  await vi.waitFor(() => expect(titles(app)).toHaveLength(3));
  d.chats.push(chat("four", 4)); d.chats.splice(1, 1);
  app.comeBack();
  const release = app.pointer(row(app, "Chat one"));
  await vi.waitFor(() => expect(d.lists).toBe(2)); await new Promise((go) => setTimeout(go, 5));
  expect(titles(app)).toEqual(["Chat three", "Chat two", "Chat one"]);
  release();
  expect(d.opened).toEqual(["one"]);
  await vi.waitFor(() => expect(titles(app)).toEqual(["Chat four", "Chat three", "Chat one"]));
});

it("a daemon that is started after the app is found on the return to the window", async () => {
  const d = daemon(false), app = await startApp({ host: d.host, token });
  await new Promise((go) => setTimeout(go, 5));
  expect([titles(app), d.lists]).toEqual([[], 0]);
  d.running = true; app.comeBack();
  await vi.waitFor(() => expect(titles(app)).toHaveLength(3));
});
