import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonReply, StreamEvent } from "../daemon-client";
import { createPanelApi, createTauriPanelTransport, type PanelTransport } from "../company-panel/api";
import { createPanelStore } from "../company-panel/store";
import { TEMPLATE_IDS } from "../company-panel/map";
import { agent, RAW_PANEL } from "./company-panel-fixture";

type Handler = (body: unknown) => DaemonReply | Promise<DaemonReply>;

/** A fake Rust host: a route table, a request log and a controllable event stream. */
function fakeTransport(routes: Record<string, Handler>) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const subs: { onEvent: (e: StreamEvent) => void; end: (r: DaemonReply) => void; closed: boolean }[] = [];
  const findings: { companyId: string; role: string }[] = [];
  let findingsText = "## 2026-11-01 · Prices\n- https://a.com\n";
  const transport: PanelTransport = {
    async request(method, path, body) {
      calls.push({ method, path, body });
      const h = routes[`${method} ${path}`];
      if (!h) return { status: 404, body: { error: "not found" } };
      return h(body);
    },
    events(onEvent) {
      let end!: (r: DaemonReply) => void;
      const done = new Promise<DaemonReply>(r => { end = r; });
      const sub = { onEvent, end, closed: false };
      subs.push(sub);
      return { done, close: async () => { sub.closed = true; end({ status: 499, body: "cancelled" }); } };
    },
    async findings(companyId, role) {
      findings.push({ companyId, role });
      return { text: findingsText, truncated: false };
    },
  };
  return { transport, calls, subs, findings, setFindings: (t: string) => { findingsText = t; } };
}

const ok = (body: unknown, status = 200): Handler => () => ({ status, body });
const MODELS = { providers: [{ id: "OLLAMA", hasKey: false, local: true }], local: { OLLAMA: ["qwen3:8b"] }, suggestions: { light: { status: "ok", provider: "OLLAMA", model: "qwen3:8b" } } };

const baseRoutes = (): Record<string, Handler> => ({
  "GET /v1/companies": ok({ companies: [{ id: "co_1", name: "Acme" }] }),
  "GET /v1/companies/co_1/panel": ok(RAW_PANEL),
  "GET /v1/models": ok(MODELS),
});

const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("company panel store", () => {
  it("reports an offline daemon from the host error", async () => {
    const fake = fakeTransport({});
    fake.transport.request = async () => { throw "daemon-not-running"; };
    const store = createPanelStore(createPanelApi(fake.transport));
    store.getState().start();
    await vi.waitFor(() => expect(store.getState().phase).toBe("offline"));
    expect(store.getState().error?.code).toBe("not-running");
    store.getState().stop();
  });

  it("shows the create form when there is no company", async () => {
    const fake = fakeTransport({ ...baseRoutes(), "GET /v1/companies": ok({ companies: [] }) });
    const store = createPanelStore(createPanelApi(fake.transport));
    await store.getState().refresh();
    expect(store.getState().phase).toBe("no-company");
    expect(store.getState().panel).toBeNull();
  });

  it("loads the panel, the models and the market analyst's findings", async () => {
    const fake = fakeTransport(baseRoutes());
    const store = createPanelStore(createPanelApi(fake.transport));
    store.getState().start();
    await vi.waitFor(() => expect(store.getState().phase).toBe("ready"));
    await vi.waitFor(() => expect(store.getState().findings).not.toBeNull());
    const s = store.getState();
    expect(s.companyId).toBe("co_1");
    expect(s.panel!.rows.map(r => r.agent.name)).toEqual(["Genel Müdür", "Pazar Analisti", "Teknik Lider"]);
    expect(s.panel!.agents[1]).toMatchObject({ setupNeeded: true, model: null });
    expect(s.models).toEqual(MODELS);
    expect(fake.findings).toEqual([{ companyId: "co_1", role: "market-analyst" }]);
    expect(s.findings!.text).toContain("Prices");
    expect(s.wizardOpen).toBe(false);
    expect(s.live).toBe(true);
    store.getState().stop();
  });

  it("creates a company, hires and shows needsSetup / needsUrls", async () => {
    let created = false;
    const fake = fakeTransport({
      ...baseRoutes(),
      "GET /v1/companies": () => ({ status: 200, body: { companies: created ? [{ id: "co_1", name: "Acme" }] : [] } }),
      "POST /v1/companies": () => { created = true; return { status: 201, body: { company: { id: "co_1", name: "Acme" } } }; },
      "POST /v1/companies/co_1/hire": ok({
        agents: [agent({ status: "error" })], routines: [{ id: "rt_1" }], skipped: [],
        needsSetup: [{ agentId: "ag_1", reason: "setup-required" }], needsUrls: ["release-tracker/watch-releases"],
      }, 201),
    });
    const store = createPanelStore(createPanelApi(fake.transport));
    await store.getState().refresh();
    expect(store.getState().phase).toBe("no-company");
    const ok1 = await store.getState().createAndHire(
      { name: "  Acme ", mission: "" },
      { templates: [...TEMPLATE_IDS], competitorUrls: "https://a.com", releaseUrls: "", timezone: "Europe/Istanbul", appLocale: "tr" },
    );
    expect(ok1).toBe(true);
    const posts = fake.calls.filter(c => c.method === "POST");
    expect(posts.map(c => [c.path, c.body])).toEqual([
      ["/v1/companies", { name: "Acme" }],
      ["/v1/companies/co_1/hire", { templates: "all", urls: { "market-analyst/watch-competitors": ["https://a.com"] }, timezone: "Europe/Istanbul", locale: "tr" }],
    ]);
    const s = store.getState();
    expect(s.phase).toBe("ready");
    expect(s.hireResult!.needsSetup).toEqual([{ agentId: "ag_1", agentName: "Genel Müdür", reason: "setup-required", provider: null }]);
    expect(s.hireResult!.needsUrls).toEqual(["release-tracker/watch-releases"]);
  });

  it("keeps a hire failure inline and the created company", async () => {
    const fake = fakeTransport({
      ...baseRoutes(),
      "POST /v1/companies": ok({ company: { id: "co_1" } }, 201),
      "POST /v1/companies/co_1/hire": ok({ error: "unknown time zone" }, 400),
      "GET /v1/companies/co_1/panel": ok({ ...RAW_PANEL, agents: [], tree: [], routines: [] }),
    });
    const store = createPanelStore(createPanelApi(fake.transport));
    const result = await store.getState().createAndHire({ name: "Acme" }, { templates: ["ceo"], competitorUrls: "", releaseUrls: "", timezone: "Mars/Base", appLocale: "en" });
    expect(result).toBe(false);
    const s = store.getState();
    expect(s.hireError).toEqual({ code: "invalid", message: "unknown time zone" });
    expect(s.phase).toBe("ready");
    expect(s.wizardOpen).toBe(true); // nobody hired yet: the wizard stays open
  });

  it("patches an agent, refreshes, and shows a daemon refusal inline", async () => {
    let fail = false;
    const fake = fakeTransport({
      ...baseRoutes(),
      "PATCH /v1/agents/ag_2": () => fail ? { status: 400, body: { error: "unknown provider" } } : { status: 200, body: { agent: { id: "ag_2" } } },
    });
    const store = createPanelStore(createPanelApi(fake.transport));
    await store.getState().refresh();
    const panelReads = () => fake.calls.filter(c => c.path === "/v1/companies/co_1/panel").length;
    const before = panelReads();
    expect(await store.getState().updateAgent("ag_2", { provider: "OLLAMA", model: "qwen3:8b" })).toBe(true);
    expect(fake.calls.find(c => c.method === "PATCH")!.body).toEqual({ provider: "OLLAMA", model: "qwen3:8b" });
    expect(panelReads()).toBe(before + 1);
    fail = true;
    expect(await store.getState().updateAgent("ag_2", { effort: "high" })).toBe(false);
    expect(store.getState().agentError.ag_2).toEqual({ code: "invalid", message: "unknown provider" });
    expect(store.getState().agentBusy.ag_2).toBeUndefined();
    fail = false;
    await store.getState().updateAgent("ag_2", { status: "paused" });
    expect(store.getState().agentError.ag_2).toBeUndefined();
  });

  it("runs a routine now and keeps the outcome per routine", async () => {
    const fake = fakeTransport({
      ...baseRoutes(),
      "POST /v1/routines/rt_1/run": ok({ outcome: "changed", note: "2 pages" }),
      "POST /v1/routines/rt_2/run": ok({ error: "routine is already running" }, 409),
    });
    const store = createPanelStore(createPanelApi(fake.transport));
    await store.getState().refresh();
    await store.getState().runRoutine("rt_1");
    await store.getState().runRoutine("rt_2");
    const s = store.getState();
    expect(s.routineResult.rt_1).toEqual({ outcome: "changed", note: "2 pages" });
    expect(s.routineResult.rt_2).toEqual({ error: { code: "busy", message: "routine is already running" } });
    expect(s.routineBusy).toEqual({});
  });

  it("refreshes on daemon events (debounced) and applies agent status at once", async () => {
    const fake = fakeTransport(baseRoutes());
    const store = createPanelStore(createPanelApi(fake.transport), { refreshDelayMs: 300 });
    store.getState().start();
    await vi.waitFor(() => expect(store.getState().phase).toBe("ready"));
    const panelReads = () => fake.calls.filter(c => c.path === "/v1/companies/co_1/panel").length;
    const before = panelReads();
    const [sub] = fake.subs;
    sub.onEvent({ event: "agent.status", data: { type: "agent.status", agentId: "ag_3", status: "idle" } });
    expect(store.getState().panel!.agents.find(a => a.id === "ag_3")!.status).toBe("idle");
    sub.onEvent({ event: "company.changed", data: { type: "company.changed", companyId: "co_1" } });
    sub.onEvent({ event: "routine.executed", data: { type: "routine.executed", routineId: "rt_1", outcome: "changed" } });
    sub.onEvent({ event: "conversation.changed", data: { conversationId: "cv_1" } });
    expect(panelReads()).toBe(before);
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    expect(panelReads()).toBe(before + 1); // three events, one refresh
    store.getState().stop();
  });

  it("reconnects a dropped event stream with backoff, and stops cleanly", async () => {
    const fake = fakeTransport(baseRoutes());
    const store = createPanelStore(createPanelApi(fake.transport), { reconnectMs: 1000, reconnectMaxMs: 4000 });
    store.getState().start();
    await vi.waitFor(() => expect(store.getState().phase).toBe("ready"));
    expect(fake.subs).toHaveLength(1);
    fake.subs[0].end({ status: 200, body: "ended" }); // daemon restarted
    await flush();
    expect(store.getState().live).toBe(false);
    await vi.advanceTimersByTimeAsync(999);
    expect(fake.subs).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.subs).toHaveLength(2);
    expect(store.getState().live).toBe(true);
    fake.subs[1].end({ status: 0, body: "daemon-not-running" });
    await flush();
    await vi.advanceTimersByTimeAsync(1999);
    expect(fake.subs).toHaveLength(2); // second delay doubled to 2 s
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.subs).toHaveLength(3);

    store.getState().stop();
    await flush();
    expect(fake.subs[2].closed).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fake.subs).toHaveLength(3); // no reconnect after stop
    expect(store.getState().live).toBe(false);
  });

  it("switches the findings role", async () => {
    const fake = fakeTransport({
      ...baseRoutes(),
      "GET /v1/companies/co_1/panel": ok({ ...RAW_PANEL, agents: [...RAW_PANEL.agents, agent({ id: "ag_4", role: "release-tracker", name: "Sürüm" })] }),
    });
    const store = createPanelStore(createPanelApi(fake.transport));
    await store.getState().refresh();
    fake.setFindings("## releases");
    await store.getState().setFindingsRole("release-tracker");
    expect(fake.findings.at(-1)).toEqual({ companyId: "co_1", role: "release-tracker" });
    expect(store.getState().findings!.text).toBe("## releases");
  });
});

describe("Tauri panel transport", () => {
  it("uses the scoped host commands and a valid subscription id", async () => {
    const invoked: { cmd: string; args?: Record<string, unknown> }[] = [];
    let resolveSub!: (r: DaemonReply) => void;
    const invoke = async (cmd: string, args?: Record<string, unknown>): Promise<unknown> => {
      invoked.push({ cmd, args });
      if (cmd === "daemon_events_subscribe") return new Promise(r => { resolveSub = r; });
      if (cmd === "daemon_events_unsubscribe") { resolveSub({ status: 499, body: "cancelled" }); return true; }
      if (cmd === "daemon_findings") return { text: "x", truncated: false };
      return { status: 200, body: { companies: [] } };
    };
    class Channel { onmessage: ((m: unknown) => void) | null = null; }
    const t = createTauriPanelTransport(invoke, Channel);
    await t.request("GET", "/v1/companies");
    expect(invoked[0]).toEqual({ cmd: "daemon_request", args: { method: "GET", path: "/v1/companies", body: null } });
    const seen: StreamEvent[] = [];
    const sub = t.events(e => seen.push(e));
    const args = invoked[1].args!;
    expect(invoked[1].cmd).toBe("daemon_events_subscribe");
    expect(String(args.subscriptionId)).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
    (args.onEvent as Channel).onmessage!({ event: "company.changed", data: { companyId: "co_1" } });
    (args.onEvent as Channel).onmessage!("junk");
    expect(seen).toEqual([{ event: "company.changed", data: { companyId: "co_1" } }]);
    await sub.close();
    expect(invoked[2]).toEqual({ cmd: "daemon_events_unsubscribe", args: { subscriptionId: args.subscriptionId } });
    expect(await sub.done).toEqual({ status: 499, body: "cancelled" });
    expect(await t.findings("co_1", "market-analyst")).toEqual({ text: "x", truncated: false });
    expect(invoked[3]).toEqual({ cmd: "daemon_findings", args: { companyId: "co_1", role: "market-analyst" } });
  });

  it("turns a failed subscribe into a reconnectable end, not a rejection", async () => {
    const t = createTauriPanelTransport(async (cmd) => { if (cmd === "daemon_events_subscribe") throw "daemon-not-running"; return null; }, class { onmessage = null; });
    expect(await t.events(() => {}).done).toEqual({ status: 0, body: "daemon-not-running" });
  });
});

describe("tasks, budgets and agent chats", () => {
  const TASKS = { tasks: [
    { id: "tk_1", title: "Draft launch post", status: "OPEN", assignee_agent_id: "ag_1", note: null, updated_at: "2026-11-02T01:00:00Z" },
    { id: "tk_2", title: "Old", status: "DONE", assignee_agent_id: "ag_3", result: "ok", conversation_id: "cv_9", updated_at: "2026-11-01T01:00:00Z" },
  ] };

  it("does not treat a missing engine as authority to run directly", async () => {
    const fake = fakeTransport({ ...baseRoutes(), "GET /v1/companies/co_1/tasks": ok(TASKS) });
    const store = createPanelStore(createPanelApi(fake.transport), { initial: { workerControls: true } });
    store.getState().start();
    await vi.waitFor(() => expect(store.getState().tasks).toHaveLength(2));
    await store.getState().runTask("tk_1");
    expect(fake.calls.some(c => c.method === "POST")).toBe(false);
    store.getState().stop();
  });

  it.each(["claude-code", "codex", "gemini"])("starts a reviewed %s worker and stops just its pending task", async engine => {
    let finish!: (reply: DaemonReply) => void;
    const fake = fakeTransport({
      ...baseRoutes(),
      "GET /v1/companies/co_1/panel": ok({ ...RAW_PANEL, agents: [agent({ engine })] }),
      "GET /v1/companies/co_1/tasks": ok(TASKS),
      "POST /v1/tasks/tk_1/run": () => new Promise(resolve => { finish = resolve; }),
      "PATCH /v1/tasks/tk_1": ok({}),
    });
    const store = createPanelStore(createPanelApi(fake.transport), { initial: { workerControls: true } });
    const { start, stop, runTask, reviewTask, stopWorker } = store.getState();
    start();
    await vi.waitFor(() => expect(store.getState().tasks).toHaveLength(2));
    const task = store.getState().tasks[0];
    await stopWorker(task);
    await runTask(task.id);
    expect(fake.calls.filter(c => c.method !== "GET")).toHaveLength(0);
    reviewTask(task.id);
    const pending = runTask(task.id, store.getState().review!);
    expect(store.getState().workerRuns[task.id]).toBe("ag_1");
    await stopWorker({ ...task, status: "RUNNING" });
    expect(fake.calls.filter(c => c.method === "PATCH")).toHaveLength(0);
    await Promise.all([stopWorker(task), stopWorker(task)]);
    expect(fake.calls.filter(c => c.method === "PATCH")).toEqual([
      expect.objectContaining({ path: "/v1/tasks/tk_1", body: { status: "CANCELLED" } }),
    ]);
    finish({ status: 200, body: {} });
    await pending;
    expect(store.getState().workerRuns).toEqual({});
    expect(store.getState().tasks[0].status).toBe("OPEN");
    stop();
  });

  it.each(["native", "unexpected", "gemini"])("rejects inactive or unsupported stops for %s and surfaces daemon refusal", async engine => {
    const fake = fakeTransport({
      ...baseRoutes(),
      "GET /v1/companies/co_1/panel": ok({ ...RAW_PANEL, agents: [agent({ engine })] }),
      "GET /v1/companies/co_1/tasks": ok({ tasks: [{ ...TASKS.tasks[0], status: "RUNNING" }] }),
      "PATCH /v1/tasks/tk_1": () => ({ status: 409, body: { error: "cannot stop" } }),
    });
    const store = createPanelStore(createPanelApi(fake.transport), { initial: { workerControls: true } });
    const { start, stop, stopWorker } = store.getState();
    start();
    await vi.waitFor(() => expect(store.getState().tasks).toHaveLength(1));
    store.setState({ tasksError: { code: "unknown", message: "stale" } });
    await stopWorker(store.getState().tasks[0]);
    expect(fake.calls.filter(c => c.method === "PATCH")).toHaveLength(0);
    store.setState({ tasksError: null });
    await stopWorker(store.getState().tasks[0]);
    if (engine === "gemini") expect(store.getState().taskError.tk_1).toBeDefined();
    expect(store.getState().tasks[0].status).toBe("RUNNING");
    stop();
    await stopWorker(store.getState().tasks[0]);
    expect(fake.calls.filter(c => c.method === "PATCH")).toHaveLength(engine === "gemini" ? 1 : 0);
  });

  it("reads back a late run after returning without restoring the previous recap", async () => {
    let release!: (reply: DaemonReply) => void;
    let done = false;
    const fake = fakeTransport({
      ...baseRoutes(),
      "GET /v1/companies/co_1/tasks": () => ({ status: 200, body: done ? { tasks: [] } : TASKS }),
      "POST /v1/tasks/tk_1/run": () => new Promise(resolve => { release = resolve; }),
    });
    const store = createPanelStore(createPanelApi(fake.transport), { initial: { guideTasks: true } });
    const { start, stop, runTask, reviewTask } = store.getState();
    start();
    await vi.waitFor(() => expect(store.getState().tasks).toHaveLength(2));
    reviewTask("tk_1");
    const pending = runTask("tk_1", store.getState().review!);
    stop();
    start();
    await vi.waitFor(() => expect(fake.calls.filter(c => c.path.endsWith("/tasks"))).toHaveLength(2));
    done = true;
    release({ status: 200, body: {} });
    await pending;
    expect(store.getState().guidedTask).toBeNull();
    expect(store.getState().tasks).toHaveLength(0);
    expect(fake.calls.filter(c => c.path.endsWith("/tasks"))).toHaveLength(3);
    stop();
  });

  it("blocks review during Stop and between cancellation and readback", async () => {
    let allowed = true;
    let delayed = false;
    let release!: (reply: DaemonReply) => void;
    const fake = fakeTransport({
      ...baseRoutes(),
      "GET /v1/companies/co_1/tasks": () => delayed ? new Promise(resolve => { release = resolve; }) : { status: 200, body: TASKS },
      "PATCH /v1/tasks/tk_1": ok({}),
    });
    const store = createPanelStore(createPanelApi(fake.transport), { initial: { guideTasks: true }, canReview: () => allowed });
    const { start, stop, runTask, reviewTask, setTaskStatus } = store.getState();
    start();
    await vi.waitFor(() => expect(store.getState().tasks).toHaveLength(2));
    reviewTask("tk_1");
    allowed = false;
    await runTask("tk_1", store.getState().review!);
    reviewTask("tk_1");
    expect(store.getState().review).toBeNull();
    expect(fake.calls.some(c => c.path.endsWith("/run"))).toBe(false);
    allowed = true;
    delayed = true;
    const pending = setTaskStatus("tk_1", "CANCELLED");
    await vi.waitFor(() => expect(release).toBeDefined());
    reviewTask("tk_1");
    expect(store.getState().review).toBeNull();
    release({ status: 200, body: { tasks: [] } });
    await pending;
    stop();
  });

  it("requires a current single-use plan review and discards changed or stopped reviews", async () => {
    const fake = fakeTransport({
      ...baseRoutes(),
      "GET /v1/companies/co_1/tasks": ok(TASKS),
      "POST /v1/tasks/tk_1/run": ok({ outcome: "done" }),
    });
    const store = createPanelStore(createPanelApi(fake.transport), { initial: { guideTasks: true } });
    const { start, stop, runTask, reviewTask } = store.getState();
    start();
    await vi.waitFor(() => expect(store.getState().tasks).toHaveLength(2));
    const calls = () => fake.calls.filter(c => c.path.endsWith("/run"));
    await runTask("tk_1");
    reviewTask("tk_2");
    expect(store.getState().review).toBeNull();
    reviewTask("tk_1");
    const stale = store.getState().review!;
    const tasks = store.getState().tasks;
    store.setState({ tasks: [{ ...tasks[0], body: "new" }] });
    store.setState({ tasks });
    await runTask("tk_1", stale);
    expect(calls()).toHaveLength(0);
    reviewTask("tk_1");
    const review = store.getState().review!;
    await Promise.all([runTask("tk_1", review), runTask("tk_1", review)]);
    await runTask("tk_1", review);
    expect(store.getState().guidedTask).toBe("tk_1");
    reviewTask("tk_1");
    const stopped = store.getState().review!;
    stop();
    await runTask("tk_1", stopped);
    expect(calls()).toHaveLength(1);
  });

  it("loads tasks with the panel and refreshes after create, run, cancel and budget changes", async () => {
    const fake = fakeTransport({
      ...baseRoutes(),
      "GET /v1/companies/co_1/tasks": ok(TASKS),
      "POST /v1/companies/co_1/tasks": ok({ task: { id: "tk_3" } }, 201),
      "POST /v1/tasks/tk_1/run": ok({ outcome: "done" }),
      "PATCH /v1/tasks/tk_1": ok({ task: {} }),
      "PATCH /v1/companies/co_1": ok({ company: {} }),
    });
    const store = createPanelStore(createPanelApi(fake.transport));
    store.getState().start();
    await vi.waitFor(() => expect(store.getState().tasks.map(t => t.id)).toEqual(["tk_1", "tk_2"]));

    expect(await store.getState().createTask({ title: "  ", assignee: null })).toBe(false);
    expect(store.getState().createTaskError?.code).toBe("invalid");
    expect(await store.getState().createTask({ title: " Write ", body: " more ", assignee: "ag_1" })).toBe(true);
    expect(fake.calls.find(c => c.method === "POST" && c.path.endsWith("/tasks"))?.body).toEqual({ title: "Write", body: "more", assignee: "ag_1" });

    await store.getState().runTask("tk_1");
    await store.getState().setTaskStatus("tk_1", "CANCELLED");
    expect(fake.calls.find(c => c.method === "PATCH" && c.path === "/v1/tasks/tk_1")?.body).toEqual({ status: "CANCELLED" });
    expect(await store.getState().setCompanyBudget(25)).toBe(true);
    expect(fake.calls.find(c => c.method === "PATCH" && c.path === "/v1/companies/co_1")?.body).toEqual({ monthlyBudgetUsd: 25 });
    expect(fake.calls.filter(c => c.path === "/v1/companies/co_1/tasks" && c.method === "GET").length).toBeGreaterThanOrEqual(5);
    store.getState().stop();
  });

  it("keeps a task's run error on that task", async () => {
    const fake = fakeTransport({
      ...baseRoutes(),
      "GET /v1/companies/co_1/tasks": ok(TASKS),
      "POST /v1/tasks/tk_1/run": ok({ error: "another task is running" }, 409),
    });
    const store = createPanelStore(createPanelApi(fake.transport));
    store.getState().start();
    await vi.waitFor(() => expect(store.getState().phase).toBe("ready"));
    await store.getState().runTask("tk_1");
    expect(store.getState().taskError.tk_1?.code).toBe("busy");
    expect(store.getState().taskBusy.tk_1).toBeUndefined();
    store.getState().stop();
  });

  it("lists the selected agent's conversations and opens an existing or a new one", async () => {
    const opened: string[] = [];
    const fake = fakeTransport({
      ...baseRoutes(),
      "GET /v1/companies/co_1/tasks": ok({ tasks: [] }),
      "GET /v1/conversations?agentId=ag_1&limit=20": ok({ conversations: [{ id: "cv_1", title: "Plan", updatedAt: "2026-11-02T00:00:00Z", messageCount: 2 }] }),
      "POST /v1/conversations": ok({ conversation: { id: "cv_new" } }, 201),
    });
    const store = createPanelStore(createPanelApi(fake.transport), { openConversation: id => opened.push(id) });
    store.getState().start();
    await vi.waitFor(() => expect(store.getState().phase).toBe("ready"));
    store.getState().selectAgent("ag_1");
    await vi.waitFor(() => expect(store.getState().agentChats.map(c => c.id)).toEqual(["cv_1"]));
    expect(await store.getState().chatWithAgent("ag_1", "cv_1")).toBe(true);
    expect(await store.getState().chatWithAgent("ag_1")).toBe(true);
    expect(fake.calls.find(c => c.method === "POST" && c.path === "/v1/conversations")?.body).toEqual({ agentId: "ag_1" });
    expect(opened).toEqual(["cv_1", "cv_new"]);
    store.getState().stop();
  });

  it("lists only the conversations of an agent that the shell lets the account see", async () => {
    const at = "2026-11-02T00:00:00Z";
    const fake = fakeTransport({
      ...baseRoutes(),
      "GET /v1/companies/co_1/tasks": ok({ tasks: [] }),
      "GET /v1/conversations?agentId=ag_1&limit=20": ok({ conversations: [{ id: "cv_1", title: "One", createdAt: at }, { id: "cv_2", title: "Two" }] }),
    });
    const asked: unknown[] = [];
    const store = createPanelStore(createPanelApi(fake.transport), { mine: chats => { asked.push(...chats.map(c => c.createdAt)); return chats.filter(c => c.id === "cv_2"); } });
    store.getState().start();
    await vi.waitFor(() => expect(store.getState().phase).toBe("ready"));
    store.getState().selectAgent("ag_1");
    await vi.waitFor(() => expect(store.getState().agentChats.map(c => c.id)).toEqual(["cv_2"]));
    expect(asked).toEqual([at, undefined]);
    store.getState().stop();
  });

  it("shows a budget refusal from the daemon as a budget error", async () => {
    const fake = fakeTransport({
      ...baseRoutes(),
      "POST /v1/conversations": ok({ error: "agent budget used", code: "budget" }, 402),
    });
    const store = createPanelStore(createPanelApi(fake.transport), { openConversation: () => {} });
    store.getState().start();
    await vi.waitFor(() => expect(store.getState().phase).toBe("ready"));
    expect(await store.getState().chatWithAgent("ag_1")).toBe(false);
    expect(store.getState().chatError?.code).toBe("budget");
    store.getState().stop();
  });
});

describe("skills (plan 5.3)", () => {
  it("loads installed skills on start and sets an agent's skills", async () => {
    const fake = fakeTransport({
      ...baseRoutes(),
      "GET /v1/skills": ok({ skills: [{ name: "launch-post", description: "Posts", source: "user", dir: "/x" }, { name: "Bad" }, {}] }),
      "PUT /v1/agents/ag_1/skills": ok({ skills: ["launch-post"] }),
    });
    const store = createPanelStore(createPanelApi(fake.transport));
    store.getState().start();
    await vi.waitFor(() => expect(store.getState().skills).toEqual([{ name: "launch-post", description: "Posts", source: "user" }, { name: "Bad", description: "", source: "user" }]));
    expect(await store.getState().setAgentSkills("ag_1", ["launch-post"])).toBe(true);
    expect(fake.calls.find(c => c.method === "PUT")).toMatchObject({ path: "/v1/agents/ag_1/skills", body: { skills: ["launch-post"] } });
    store.getState().stop();
  });
});

describe("skills that change while the panel is open", () => {
  it("reads them again after a change of the company and after a refused assignment", async () => {
    const answers = [["good"], ["good", "new"], []];
    let reads = 0;
    const fake = fakeTransport({
      ...baseRoutes(),
      "GET /v1/skills": () => ({ status: 200, body: { skills: (answers[reads++] ?? []).map(name => ({ name, source: "user" })) } }),
      "PUT /v1/agents/ag_1/skills": ok({ error: "unknown skills: good" }, 400),
    });
    const store = createPanelStore(createPanelApi(fake.transport));
    const names = () => store.getState().skills?.map(s => s.name);
    store.getState().start();
    await vi.waitFor(() => expect(names()).toEqual(["good"]));
    fake.subs[0]!.onEvent({ event: "company.changed", data: { type: "company.changed", companyId: "co_1" } });
    await vi.waitFor(() => expect(names()).toEqual(["good", "new"]));
    expect(await store.getState().setAgentSkills("ag_1", ["good"])).toBe(false);
    await vi.waitFor(() => expect(names()).toEqual([]));
    store.getState().stop();
  });
});

describe("CLI employees (plan 3.1)", () => {
  const approvalId = "ap_12345678-1234-4123-8123-123456789abc";
  const routes = () => ({
    ...baseRoutes(),
    "GET /v1/companies/co_1/panel": ok({ ...RAW_PANEL, agents: [agent({ engine: "gemini" })] }),
    "GET /v1/companies/co_1/tasks": ok({ tasks: [{ id: "tk_1", status: "RUNNING", assignee_agent_id: "ag_1" }] }),
    "GET /v1/companies/co_1/approvals?status=pending": ok({ approvals: [
      { id: approvalId, company_id: "co_1", task_id: "tk_1", agent_id: "ag_1", title: "npm test", tool: "execute", status: "pending" },
      { id: approvalId.replace("1234", "4321"), company_id: "other", task_id: "tk_1", agent_id: "ag_1", status: "pending" },
    ] }),
    [`POST /v1/approvals/${approvalId}`]: ok({}),
  });

  it.each(["reject", "offline", "session", "stop", "agent"])("guards a managed approval against replay and stale context (%s)", async scenario => {
    const fake = fakeTransport({ ...routes(), "PATCH /v1/tasks/tk_1": ok({}) });
    const store = createPanelStore(createPanelApi(fake.transport), {
      initial: { workerControls: true }, canReview: () => scenario !== "session",
    });
    const { start, stop, stopWorker, decideApproval } = store.getState();
    start();
    await vi.waitFor(() => expect(store.getState().approvals.map(a => a.id)).toEqual([approvalId]));
    if (scenario === "offline") {
      fake.subs[0].end({ status: 503, body: null });
      await vi.waitFor(() => expect(store.getState().live).toBe(false));
    }
    if (scenario === "agent") store.setState({ tasks: [{ ...store.getState().tasks[0], assigneeAgentId: "other" }] });
    if (scenario === "stop") await stopWorker(store.getState().tasks[0]);
    if (scenario === "reject") await decideApproval(approvalId, "reject");
    await decideApproval(approvalId, "allow");
    expect(fake.calls.filter(c => c.method === "POST").map(c => c.body)).toEqual(scenario === "reject" ? [{ decision: "reject" }] : []);
    stop();
  });

  it("permits only a fresh explicit reject after an uncertain answer", async () => {
    const fake = fakeTransport({ ...routes(), [`POST /v1/approvals/${approvalId}`]: ok({}, 503) });
    const store = createPanelStore(createPanelApi(fake.transport));
    const { start, stop, decideApproval, refresh } = store.getState();
    start();
    await vi.waitFor(() => expect(store.getState().approvals).toHaveLength(1));
    await decideApproval(approvalId, "allow");
    expect(store.getState().approvalError).toBeTruthy();
    await decideApproval(approvalId, "reject");
    await refresh();
    await decideApproval(approvalId, "allow");
    await decideApproval(approvalId, "reject");
    expect(fake.calls.filter(c => c.method === "POST").map(c => c.body)).toEqual([{ decision: "allow" }, { decision: "reject" }]);
    stop();
  });

  it("keeps a question that a managed computer refused to allow, so that it can still be rejected", async () => {
    const post = `POST /v1/approvals/${approvalId}`;
    const fake = fakeTransport({ ...routes(), [post]: ok({ error: "An administrator approves", code: "managed_approval" }, 403) });
    const store = createPanelStore(createPanelApi(fake.transport));
    const { start, stop, decideApproval } = store.getState();
    start();
    await vi.waitFor(() => expect(store.getState().approvals).toHaveLength(1));
    await decideApproval(approvalId, "allow");
    expect(store.getState()).toMatchObject({ approvalError: { code: "managed_approval", message: "An administrator approves" }, approvals: [{ id: approvalId }], approvalBusy: {} });
    await decideApproval(approvalId, "reject");
    expect(fake.calls.filter(c => c.method === "POST").map(c => c.body)).toEqual([{ decision: "allow" }, { decision: "reject" }]);
    stop();
  });

  it("loads pending approvals, decides one, hires a worker and loads a task's events", async () => {
    const fake = fakeTransport({
      ...routes(),
      "POST /v1/companies/co_1/workers": ok({ agent: { id: "ag_9" } }, 201),
      "GET /v1/tasks/tk_1/events": ok({ events: [{ seq: 1, kind: "tool_call", data: { tool: "read", title: "Read", paths: [] } }] }),
    });
    const store = createPanelStore(createPanelApi(fake.transport));
    store.getState().start();
    await vi.waitFor(() => expect(store.getState().approvals.map(a => a.id)).toEqual([approvalId]));
    await store.getState().decideApproval(approvalId, "allow");
    expect(fake.calls.find(c => c.method === "POST" && c.path === `/v1/approvals/${approvalId}`)?.body).toEqual({ decision: "allow" });
    expect(await store.getState().hireWorker({ engine: "gemini", workdir: "/w", approvalPolicy: "edits" })).toBe(true);
    expect(fake.calls.find(c => c.path === "/v1/companies/co_1/workers")?.body).toEqual({ engine: "gemini", workdir: "/w", approvalPolicy: "edits" });
    await store.getState().loadTaskEvents("tk_1");
    expect(store.getState().taskEvents.tk_1).toEqual([{ seq: 1, kind: "tool_call", tool: "read", title: "Read", paths: [] }]);
    store.getState().stop();
  });

  it("shows no queue and no error on a daemon without approval routes", async () => {
    const fake = fakeTransport(baseRoutes());
    const store = createPanelStore(createPanelApi(fake.transport));
    store.getState().start();
    await vi.waitFor(() => expect(store.getState().phase).toBe("ready"));
    expect(store.getState()).toMatchObject({ approvals: [], approvalError: null });
    store.getState().stop();
  });
});
