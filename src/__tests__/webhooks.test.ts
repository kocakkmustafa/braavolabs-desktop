import { afterEach, expect, test, vi } from "vitest";
import { mountWebhooks, webhookSession } from "../webhooks";

const url = "https://example.invalid/private-token";
const target = "wh_0123456789abcdef_0123456789abcdef";
const cfg = { apiUrl: "https://braavolabs.com/api/v1", token: "test" };
const calls: Array<[string, unknown]> = [];
let role = "ADMIN";
let binding: string | null = target;
function transport() {
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    const body = init.body && JSON.parse(String(init.body));
    calls.push([path, body]);
    const data = path.endsWith("/me") ? { role }
      : path.endsWith("/external-connections") ? [
        { id: "one", enabled: true, platform: "GENERIC", label: url },
        { id: "two", enabled: false, platform: "ZAPIER" }]
      : path.endsWith("/workflows") ? binding ? [{ id: binding, active: true }] : []
      : path.endsWith("/webhook") ? { connectionId: "one", targetId: binding = body.webhookUrl ? target : null }
      : { ok: true, detail: url };
    return Response.json(data);
  });
}
afterEach(() => {
  vi.unstubAllGlobals();
  role = "ADMIN";
  binding = target;
  calls.length = 0;
});

test("authenticated registration, selection, execution and revocation isolate the destination", async () => {
  transport();
  const api = webhookSession(cfg);
  expect(await api.connections()).toEqual([{ id: "one", platform: "GENERIC" }]);
  expect(await api.bind("one", url)).toBe(target);
  expect(await api.target("one")).toBe(target);
  await api.trigger("one", target);
  expect(calls.at(-1)).toEqual([cfg.apiUrl + "/external-connections/one/control", { type: "TRIGGER", targetId: target }]);
  expect(calls.filter(c => JSON.stringify(c).includes(url))).toEqual([[cfg.apiUrl + "/external-connections/one/webhook", { webhookUrl: url }]]);
  expect(await api.bind("one", null)).toBeNull();
  await expect(api.trigger("one", target)).rejects.toThrow();
});

test("refuse untrusted workflows, disabled connections and insufficient privileges", async () => {
  transport();
  const api = webhookSession(cfg);
  binding = url;
  await expect(api.trigger("one", target)).rejects.toThrow("Invalid webhook target");
  await expect(api.bind("two", url)).rejects.toThrow("Unavailable");
  role = "MEMBER";
  await expect(api.bind("one", url)).rejects.toThrow("Administrator");
  expect(calls.every(([, body]) => !body)).toBe(true);
});

test("discard reflected errors", async () => {
  vi.stubGlobal("fetch", async () => { throw new Error(url); });
  await expect(webhookSession(cfg).connections()).rejects.toThrow(/^Webhook request failed. Check state before retrying\.$/);
});

test("connector UI clears the password and requires a fresh trusted approval", async () => {
  class Element {
    children: Element[] = [];
    text = "";
    value = "";
    type = "";
    onclick?: (e: { isTrusted: boolean }) => void;
    set textContent(s: string) { this.text = s; this.children = []; }
    append(el: Element) { this.children.push(el); }
    contains(el: Element) { return this.children.includes(el); }
    setAttribute() {}
  }
  vi.stubGlobal("document", { createElement: () => new Element() });
  transport();
  binding = null;
  const ui = mountWebhooks(cfg, () => true);
  const root = ui.root as unknown as Element;
  async function click(label: string) {
    await vi.waitFor(() => expect(root.children.some(c => c.text === label)).toBe(true));
    root.children.find(c => c.text === label)!.onclick!({ isTrusted: true });
  }
  await click("Webhooks");
  await click("GENERIC · one");
  await vi.waitFor(() => expect(root.children[0]?.type).toBe("password"));
  const field = root.children[0];
  field.value = url;
  await click("Register webhook");
  expect(field.value).toBe("");
  await click("Webhooks");
  await click("GENERIC · one");
  await click("Trigger " + target);
  expect(root.text).toContain(target);
  expect(root.text).not.toContain(url);
  const approve = root.children[0].onclick!;
  approve({ isTrusted: false });
  expect(calls.some(([path]) => path.endsWith("/control"))).toBe(false);
  await click("Approve and run");
  approve({ isTrusted: true });
  await vi.waitFor(() => expect(root.text).toContain("triggered"));
  expect(calls.filter(([path]) => path.endsWith("/control"))).toHaveLength(1);
});

test("native account change rejects registration before dispatch", async () => {
  let epoch = "1";
  const invoke = vi.fn(async (cmd, args) => {
    if (cmd === "library_epoch") return epoch;
    if (args.req.libraryEpoch !== epoch) throw new Error("stale");
    const data = args.req.path === "/users/me" ? { role: "OWNER" }
      : [{ id: "one", enabled: true, platform: "ZAPIER" }];
    return { status: 200, headers: {}, body: JSON.stringify(data) };
  });
  vi.stubGlobal("__TAURI__", { core: { invoke } });
  const api = webhookSession(cfg);
  expect(await api.connections()).toHaveLength(1);
  epoch = "2";
  await expect(api.bind("one", url)).rejects.toThrow("Webhook request failed");
  expect(JSON.stringify(invoke.mock.calls)).not.toContain(url);
  expect(invoke.mock.calls.at(-1)?.[1].req.libraryEpoch).toBe("1");
});
