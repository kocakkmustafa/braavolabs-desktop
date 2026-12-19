import { afterEach, expect, it, vi } from "vitest";
import { disposeActiveInbox, mountInbox } from "../inbox-ui";
import { makeT } from "../i18n";
import type { Config } from "../config";

class El { value = "";
  textContent = ""; className = ""; disabled = false; style: Record<string, string> = {};
  attrs: Record<string, string> = {}; children: El[] = []; handlers = new Map<string, () => unknown>(); parent: El | null = null;
  constructor(readonly tag: string) {}
  append(...c: El[]) { for (const x of c) { x.parent = this; this.children.push(x); } }
  replaceChildren(...c: El[]) { this.children = []; this.append(...c); }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  addEventListener(n: string, h: () => unknown) { this.handlers.set(n, h); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(x => x !== this); this.parent = null; }
  all(): El[] { return [this, ...this.children.flatMap(c => c.all())]; }
  button(text: string) { const b = this.all().find(e => e.tag === "button" && e.textContent === text); if (!b) throw Error("no button " + text); return b; }
}
const cfg = (): Config => ({ apiUrl: "http://127.0.0.1:18183/api/v1", token: "t", refreshToken: "r" });
const t = makeT("en");

function stubDom() {
  vi.stubGlobal("document", { createElement: (tag: string) => new El(tag) });
  const host = new El("div");
  return host;
}

afterEach(() => { disposeActiveInbox(); vi.unstubAllGlobals(); });

it("opens only the run picker, edits from the DOM and waits for an explicit replacement", async () => {
  const host = stubDom();
  const calls: string[] = [];
  const replies = [
    { runs: [{ id: "job" }] },
    { messages: [{ id: "m", mine: true, role: "USER", content: "before", revision: 1 }] },
    { error: "conflict" },
    { messages: [{ id: "m", mine: true, role: "USER", content: "new", revision: 2 }] },
    { messageId: "m", revision: 3 },
  ];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push(init.method + " " + new URL(url).pathname);
    return Response.json(replies.shift(), { status: calls.length === 3 ? 409 : 200 });
  });
  const handle = mountInbox(host as unknown as HTMLElement, cfg(), t, undefined, true);
  expect(calls).toEqual([]);
  handle.open();
  const click = async (label: string) => {
    await vi.waitFor(() => expect(host.button(label).disabled).toBe(false));
    await host.button(label).handlers.get("click")!();
  };
  await click("Chat · My messages");
  await click("v1 · before");
  const input = host.all().find(el => el.tag === "textarea")!;
  input.value = "draft";
  input.handlers.get("input")!();
  await click("Save");
  expect(host.all().find(el => el.tag === "textarea")?.value).toBe("draft");
  expect(host.all().some(el => el.textContent.includes("v2 · new"))).toBe(true);
  expect(calls).toHaveLength(4);
  await click("Replace latest with my draft");
  expect(host.button("v3 · draft")).toBeDefined();
  expect(calls).toEqual(["GET /api/v1/runs", "GET /api/v1/runs/job/chat", "PATCH /api/v1/runs/job/chat/m",
    "GET /api/v1/runs/job/chat", "PATCH /api/v1/runs/job/chat/m"]);
});
