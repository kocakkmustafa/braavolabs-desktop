import { afterEach, expect, it, vi } from "vitest";
import { mountBuilder } from "../company-builder-ui";

class NodeStub {
  children: NodeStub[] = [];
  style = {};
  textContent = "";
  value = "";
  disabled = false;
  events = new Map<string, Function>();
  constructor(readonly tag: string) {}
  append(node: NodeStub) { this.children.push(node); }
  replaceChildren() { this.children = []; }
  focus() {}
  setAttribute() {}
  addEventListener(name: string, fn: Function) { this.events.set(name, fn); }
  click(isTrusted = true) { return this.events.get("click")!({ isTrusted }); }
}
afterEach(() => vi.unstubAllGlobals());

const sessionId = "build_12345678-1234-1234-1234-123456789abc";
function preview() {
  return { sessionId, status: "ready", turn: 2, companySpec: {
    name: "Desk", description: "Daily briefing",
    agents: [{ name: "Ada", role: "editor", systemPrompt: "Write", tools: ["read"] }],
    pipelines: ["MANUAL", "EVENT", "WEBHOOK"].map(trigger => ({
      name: trigger + " flow", trigger,
      steps: [{ name: "Write", order: 2, agentRole: "editor" }, { name: "<Read>", order: 1, agentRole: "editor" }],
    })),
  } };
}
function setup(...responses: unknown[]) {
  vi.stubGlobal("document", { createElement: (tag: string) => new NodeStub(tag) });
  const host = new NodeStub("section");
  const calls: [string, string, unknown][] = [];
  const reload = vi.fn();
  const view = mountBuilder(host as unknown as HTMLElement, key => key, {
    cfg: { apiUrl: "https://example.test", token: "fixture", refreshToken: "fixture" },
    fetchImpl: async (url, init) => {
      calls.push([init.method, new URL(url).pathname, init.body && JSON.parse(init.body)]);
      const value = await responses.shift();
      return value instanceof Response ? value : Response.json(value);
    },
  }, () => true, reload);
  const get = (text: string) => host.children.find(node => node.textContent === text)!;
  const enter = (value: string) => {
    const input = host.children.find(node => node.tag === "textarea")!;
    input.value = value;
    input.events.get("input")!();
  };
  get("builder.start").click();
  enter("Prepare a daily brief");
  return { host, calls, get, enter, reload, view };
}

it("shows the actual steps in runner order and commits the reviewed session once", async () => {
  const ready = preview();
  const f = setup({ sessionId, turn: 1, status: "clarifying", message: "When?" }, ready, ready,
    { ...ready, status: "created", companyId: "company" });
  await f.get("builder.preview").click();
  expect(f.get("When?")).toBeDefined();
  f.enter("Now");
  await f.get("builder.answer").click();
  const rows = f.host.children.map(x => x.textContent).filter(x => /^\d/.test(x));
  expect(rows).toEqual(Array(3).fill(["1 · <Read> · editor", "2 · Write · editor"]).flat());
  const confirm = f.get("builder.confirm");
  await confirm.click(false);
  expect(f.calls).toHaveLength(2);
  await Promise.all([confirm.click(), confirm.click()]);
  const base = "/companies/build/" + sessionId;
  expect(f.calls).toEqual([
    ["POST", "/companies/build", { description: "Prepare a daily brief" }],
    ["POST", base + "/answer", { answer: "Now" }],
    ["GET", base, undefined], ["POST", base + "/confirm", undefined],
  ]);
  expect(f.reload).toHaveBeenCalledOnce();
});

it("rejects locally and invalidates detached approval buttons", async () => {
  const f = setup(preview());
  await f.get("builder.preview").click();
  const confirm = f.get("builder.confirm");
  f.get("inbox.reject").click();
  await confirm.click();
  f.get("panel.cancel").click();
  expect(f.calls).toHaveLength(1);
  expect(f.get("builder.start")).toBeDefined();
});

it.each([{ order: 3 }, { name: "Delete" }, { agentRole: "manager" }])("blocks changed steps %j", async patch => {
  const changed = preview();
  Object.assign(changed.companySpec.pipelines[0].steps[0], patch);
  const f = setup(preview(), changed);
  await f.get("builder.preview").click();
  await f.get("builder.confirm").click();
  expect(f.calls).toHaveLength(2);
  expect(f.get("builder.retry")).toBeDefined();
});

it.each([undefined, [], [{}], [{ name: "x", order: 1.5, agentRole: "a" }]])("blocks malformed steps %j", async steps => {
  const ready = preview();
  Object.assign(ready.companySpec.pipelines[0], { steps });
  const f = setup(ready);
  await f.get("builder.preview").click();
  expect(f.get("builder.confirm")).toBeUndefined();
  expect(f.get("builder.retry")).toBeDefined();
});

it("stops before confirmation when the workspace closes during revalidation", async () => {
  let resolve!: (v: unknown) => void;
  const pending = new Promise<unknown>(done => { resolve = done; });
  const f = setup(preview(), pending);
  await f.get("builder.preview").click();
  const done = f.get("builder.confirm").click();
  f.view.reset();
  resolve(preview());
  await done;
  expect(f.calls).toHaveLength(2);
  expect(f.get("builder.start")).toBeDefined();
});

it("does not report creation after refusal", async () => {
  const f = setup(preview(), preview(), new Response("{}", { status: 403 }));
  await f.get("builder.preview").click();
  await f.get("builder.confirm").click();
  expect(f.reload).not.toHaveBeenCalled();
  expect(f.get("builder.retry")).toBeDefined();
});

it("does not refresh or replay a refused confirmation", async () => {
  const f = setup(preview(), preview(), new Response("{}", { status: 401 }));
  await f.get("builder.preview").click();
  await f.get("builder.confirm").click();
  expect(f.calls).toHaveLength(3);
  expect(f.reload).not.toHaveBeenCalled();
});

it("pins all native requests to the preview account and reports omitted tools", async () => {
  const ready = preview();
  const responses = [ready, ready, { ...ready, status: "created", companyId: "id", droppedTools: ["read"] }];
  const invoke = vi.fn(async (cmd, args) => {
    if (cmd === "library_epoch") return "12";
    expect(cmd).toBe("api_request");
    expect(args.req.libraryEpoch).toBe("12");
    return { status: 200, headers: {}, body: JSON.stringify(responses.shift()) };
  });
  vi.stubGlobal("__TAURI__", { core: { invoke } });
  const f = setup();
  await f.get("builder.preview").click();
  await f.get("builder.confirm").click();
  expect(invoke).toHaveBeenCalledTimes(4);
  expect(f.get("builder.created · builder.dropped · read")).toBeDefined();
});

it("retains the description when the step role has no agent", async () => {
  const ready = preview();
  ready.companySpec.agents = [];
  const f = setup(ready);
  await f.get("builder.preview").click();
  expect(f.get("builder.confirm")).toBeUndefined();
  expect(f.host.children.find(x => x.tag === "textarea")?.value).toBe("Prepare a daily brief");
});

it.each([true, false])("checks and displays only a future scheduled preview (future=%s)", async future => {
  const ready = preview();
  const at = new Date(future ? "2099-01-01T12:00:00Z" : "2000-01-01T12:00:00Z");
  const pattern = "0 12 * * *";
  const nextFireLocal = at.toISOString().slice(0, 19).replace("T", " ");
  Object.assign(ready.companySpec.pipelines[0], {
    trigger: "SCHEDULED", schedule: pattern,
    schedulePreview: { pattern, timeZone: "UTC", nextFireAt: at.toISOString(), nextFireLocal },
  });
  const f = setup(ready);
  await f.get("builder.preview").click();
  expect(Boolean(f.get("builder.confirm"))).toBe(future);
  expect(f.host.children.some(x => x.textContent.includes(nextFireLocal))).toBe(future);
  expect(f.host.children.some(x => x.textContent.includes("\u2066" + pattern + "\u2069"))).toBe(future);
});
