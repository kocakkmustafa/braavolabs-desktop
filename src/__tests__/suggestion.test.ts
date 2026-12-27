import { afterEach, expect, it, vi } from "vitest";
import { invalidateSession } from "../client";
import { openSuggestion } from "../suggestion";

class ElementStub {
  children: ElementStub[] = [];
  style = {};
  value = "";
  textContent = "";
  checked = false;
  open = false;
  isConnected = true;
  onclick?: () => Promise<void>;
  setAttribute() {}
  addEventListener() {}
  focus() {}
  showModal() { this.open = true; }
  close() { this.open = false; }
  remove() { this.isConnected = false; }
  append(...nodes: ElementStub[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: ElementStub[]) { this.children = nodes; }
}

const draft = { name: "Planner", role: "planner", systemPrompt: "Plan each task in clear steps.", tools: ["search"] };
const description = "Help me plan a task";
afterEach(() => vi.unstubAllGlobals());

function setup(response: unknown = draft, code = 201, tools: string[] = []) {
  const host = new ElementStub();
  const cfg = { apiUrl: "https://example.test/api/v1", token: "fixture", refreshToken: "fixture" };
  const state = { current: true, text: description };
  const calls: [string, unknown][] = [];
  vi.stubGlobal("document", { createElement: () => new ElementStub() });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.includes("/draft")) url = url.replace(/\?once=[0-9a-f-]{36}$/, ""); // the id of one press: paid-once.test.ts
    calls.push([url, JSON.parse(String(init.body))]);
    if (url.endsWith("/draft")) return Response.json({ draft: response });
    return Response.json({ agent: { ...draft, companyId: "co1", id: "a1", tools } }, { status: code });
  });
  openSuggestion(host as unknown as HTMLElement, cfg, k => k, () => state.text, () => state.current);
  const [company, detail, status, actions] = host.children[0].children;
  company.value = "co1";
  const click = (key: string) => actions.children.find(b => b.textContent === key && b.isConnected)!.onclick!();
  const review = () => { actions.children.at(-2)!.children[0].checked = true; };
  return { review, actions, cfg, state, calls, detail, status, click, company };
}

it("saves precisely the displayed draft once and shows policy-filtered tools", async () => {
  const { review, calls, click, detail, status } = setup();
  await click("instruction.preview");
  expect(JSON.parse(detail.textContent)).toEqual({ companyId: "co1", ...draft });
  expect(calls).toEqual([["https://example.test/api/v1/companies/co1/agents/compose/draft", { description }]]);
  await click("instruction.save");
  expect(calls).toHaveLength(1);
  review();
  await click("instruction.save");
  expect(calls.slice(1)).toEqual([["https://example.test/api/v1/companies/co1/agents/compose/confirm", { confirmed: true, draft }]]);
  expect(status.textContent).toBe("instruction.saved");
  expect(JSON.parse(detail.textContent).tools).toEqual([]);
});

it.each(["reject", "revision", "text", "session", "company", "double"])("guards a captured approval against %s", async reason => {
  const { review, actions, cfg, calls, click, state, company } = setup();
  await click("instruction.preview");
  review();
  const save = actions.children.at(-1)!.onclick!;
  if (reason === "reject") await click("gov.rejectBtn");
  if (reason === "revision") state.current = false;
  if (reason === "text") state.text += "!";
  if (reason === "session") invalidateSession(cfg);
  if (reason === "company") company.value = "co2";
  await Promise.all([save(), save()]);
  expect(calls).toHaveLength(reason === "double" ? 2 : 1);
});

it("rejects mixed decision fields", async () => {
  const { calls, click, status } = setup({ ...draft, confirmed: true });
  await click("instruction.preview");
  expect(status.textContent).toBe("instruction.failed");
  expect(calls).toHaveLength(1);
});

it("never refreshes and replays a refused approval", async () => {
  const { review, calls, click, status } = setup(draft, 401);
  await click("instruction.preview");
  review();
  await click("instruction.save");
  expect(status.textContent).toBe("instruction.unknown");
  expect(calls).toHaveLength(2);
});

it("does not claim success for unreviewed tools", async () => {
  const { review, click, status } = setup(draft, 201, ["different"]);
  await click("instruction.preview");
  review();
  await click("instruction.save");
  expect(status.textContent).toBe("instruction.unknown");
});

it("pins native draft and approval to the same host epoch", async () => {
  let epoch = "7";
  const writes: string[] = [];
  const invoke = vi.fn(async (cmd: string, args?: { req: { libraryEpoch: string, path: string } }) => {
    if (cmd === "library_epoch") return epoch;
    if (args?.req.libraryEpoch !== epoch) throw new Error("stale");
    if (args.req.path.endsWith("/confirm")) writes.push(args.req.path);
    return { status: 200, headers: {}, body: JSON.stringify({ draft }) };
  });
  vi.stubGlobal("__TAURI__", { core: { invoke } });
  const { click, review, status, calls } = setup();
  await click("instruction.preview");
  review();
  epoch = "8";
  await click("instruction.save");
  expect(invoke.mock.calls.at(-1)?.[1]?.req.libraryEpoch).toBe("7");
  expect(status.textContent).toBe("instruction.unknown");
  expect(writes).toEqual([]);
  expect(calls).toEqual([]);
});
