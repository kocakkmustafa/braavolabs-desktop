import { afterEach, expect, it, vi } from "vitest";
import { makeT } from "../i18n";
import { mountRoom } from "../team-room-ui";

class Element {
  children: Element[] = [];
  textContent = "";
  onclick?: (event: { isTrusted: boolean }) => void;
  setAttribute() {}
  append(...args: Element[]) { this.children.push(...args); }
  replaceChildren() { this.children = []; }
  contains(node: Element) { return this.children.includes(node); }
}

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("pins the host session through a room claim and cancels polling on Stop", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("document", { createElement: () => new Element() });
  const leaseId = "a".repeat(36);
  const revision = "b".repeat(36);
  const path = "/collaboration/rooms/company%3Aco";
  const requests: { path: string; auth: boolean; libraryEpoch: string; body: unknown }[] = [];
  const view = {
    roomId: "company:co", viewerUserId: "me", participants: [{ userId: "me", userName: "Me" }],
    control: { revision, scope: "shared", controllerUserId: null, version: "room-control.v1" },
  };
  const replies = [[{ id: "co", name: "Test" }], { leaseId }, view, {}, {
    ...view, control: { ...view.control, revision: "c".repeat(36), controllerUserId: "me" },
  }];
  vi.stubGlobal("__TAURI__", { core: { invoke: async (name: string, args: { req: typeof requests[number] }) => {
    if (name === "library_epoch") return "42";
    requests.push(args.req);
    return { status: 200, body: JSON.stringify(replies.shift() ?? {}), headers: {} };
  } } });
  const ui = mountRoom(makeT("en"), { apiUrl: "https://example.invalid/api/v1", token: "host" }, () => true);
  const body = (ui.root as unknown as Element).children[2];
  const click = async (prefix: string, isTrusted = true) => {
    body.children.find(c => c.textContent.startsWith(prefix))!.onclick!({ isTrusted });
    await vi.advanceTimersByTimeAsync(0);
  };
  await click("Join room", false);
  expect(requests).toHaveLength(0);
  await click("Join room");
  await click("Join room · Test");
  await click("Take control");
  expect(body.children.some(c => c.textContent === "Release control")).toBe(true);
  ui.abort();
  await vi.advanceTimersByTimeAsync(30000);
  expect(requests.map(r => r.path)).toEqual(["/companies", path + "/join", path, path + "/control", path]);
  expect(requests.every(r => r.auth && r.libraryEpoch === "42")).toBe(true);
  expect(requests[3].body).toEqual({ action: "claim", expectedRevision: revision, leaseId });
});
