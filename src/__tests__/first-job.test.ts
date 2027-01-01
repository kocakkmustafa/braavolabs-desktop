import { expect, it, vi } from "vitest";
import { firstJob } from "../first-job";
import { makeT } from "../i18n";
import { ApiError } from "../client";
import type { Approval, CostOffer } from "../run-cost-consent";

const t = makeT("en");
const workspaceId = "c" + "a".repeat(24);
const runId = "c" + "b".repeat(24);
const pipelineId = "c" + "d".repeat(24);
const planHash = "v1:" + "a".repeat(64);
const card = { risk: "low", warnings: [], approvals: [], budget: { maxUsd: 0.1 },
  steps: ["read", "draft", "summarize"].map(tool => ({ tool, needsApproval: false, risk: "low" })) };
const company = { id: workspaceId, name: "Test", status: "ACTIVE" };
const costAttribution = { version: "run-cost-source.v1", status: "observed",
  sources: [{ model: "gpt-4o", keySource: "byok-default", payer: "tenant" }] };

function fixture() {
  const detail = { id: runId, pipelineId, workspaceId, input: { source: "jobs/start", planHash }, costAttribution };
  const request = vi.fn<(path: string, signal: AbortSignal, body?: object, auditFailed?: () => void) => Promise<unknown>>()
    .mockResolvedValueOnce([company]).mockResolvedValueOnce({ intent: "job", planHash, card }).mockResolvedValueOnce([]);
  let live = true;
  const update = vi.fn();
  const job = firstJob(request, () => live, t);
  const advance = () => job.advance(job.view().action!, update);
  const read = (override = {}) => request.mockResolvedValueOnce({
    ...detail, idempotencyKey: (request.mock.calls[3][2] as any).idempotencyKey, ...override,
  });
  return { job, request, advance, read, update, leave: () => { live = false; } };
}

it("requires preview and separate approval, refreshes only the returned run", async () => {
  const { job, request, advance, read } = fixture();
  expect(request).not.toHaveBeenCalled();
  await advance();
  expect(job.view().budget?.usd).toBe(0.1);
  expect(request.mock.calls.map(c => c[0])).toEqual(["/companies", "/jobs/plan", `/companies/${workspaceId}/agents`]);
  request.mockResolvedValueOnce({ runId, pipelineId });
  const pending = advance();
  read({ costAttribution: undefined });
  await advance();
  await pending;
  expect(request.mock.calls[3][2]).toEqual({ ...request.mock.calls[1][2], workspaceId, planHash, idempotencyKey: expect.any(String) });
  expect(job.view().failed).toBe(false);
  expect(job.view().lines).toContain(t("common.unknown"));
  read();
  await advance();
  expect(job.view().lines.join(" ")).toContain("gpt-4o");
  expect(request.mock.calls.slice(3).map(c => c[0])).toEqual(["/jobs/start", "/runs/" + runId, "/runs/" + runId]);
});

it.each([{ id: workspaceId }, { pipelineId: runId }, { workspaceId: runId }, { idempotencyKey: "other" },
  { input: { source: "jobs/start", planHash: "other" } }, { costAttribution: { ...costAttribution, version: "v2" } }])
("fails closed for %j", async override => {
  const { job, request, advance, read } = fixture();
  await advance();
  request.mockResolvedValueOnce({ runId, pipelineId });
  const pending = advance();
  read(override);
  await pending;
  expect(job.view().lines.join(" ")).not.toContain("gpt-4o");
});

it.each(["stop", "signout"])("drops a start response after %s", async reason => {
  const { job, request, advance, leave, update } = fixture();
  await advance();
  request.mockResolvedValueOnce({ runId, pipelineId });
  const pending = advance();
  update.mockClear();
  if (reason === "stop") job.cancel();
  else leave();
  await pending;
  await advance();
  expect(request).toHaveBeenCalledTimes(4);
  expect(update).not.toHaveBeenCalled();
  expect(job.view().lines.join(" ")).not.toContain(runId);
});

it("does not retry an ambiguous start or fetch an unsafe path", async () => {
  const { job, request, advance } = fixture();
  await advance();
  request.mockResolvedValueOnce({ runId: "../other", pipelineId });
  await advance();
  await advance();
  expect(job.view().action).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(4);
});

it.each([{ warnings: ["unknown"] }, { risk: "high" }, { budget: {} }, { steps: [] }])("blocks unsafe preview %j", async change => {
  const request = vi.fn().mockResolvedValueOnce([company]).mockResolvedValueOnce({ intent: "job", planHash, card: { ...card, ...change } });
  const job = firstJob(request, () => true, t);
  await job.advance("plan", vi.fn());
  expect(job.view().action).toBe("plan");
});

it("keeps the verified ID after an audit warning, drops it on conflicting readback", async () => {
  const { job, request, advance, read } = fixture();
  await advance();
  request.mockResolvedValueOnce({ runId, pipelineId });
  const pending = advance();
  read();
  await pending;
  const warn = request.mock.calls[3][3]!;
  warn();
  expect(job.view().auditFailed).toBe(true);
  expect(job.view().lines.join(" ")).toContain(runId);
  read({ id: workspaceId });
  await advance();
  expect(job.view().lines.join(" ")).not.toContain(runId);
  expect(job.view().lines.join(" ")).not.toContain("gpt-4o");
});

it("never chooses a workspace implicitly among several", async () => {
  const request = vi.fn().mockResolvedValue([company, company]);
  const job = firstJob(request, () => true, t);
  await job.advance("plan", vi.fn());
  expect(job.view().action).toBe("plan");
  expect(request).toHaveBeenCalledTimes(1);
});

// MAL-02, flag on: a fake server that starts nothing without the exact consent for this plan.
function costFixture(over: { quote?: object; consentRequired?: boolean; startError?: unknown } = {}) {
  const quote = { version: "run-cost-quote.v1", pipelineId: null, planHash, status: "verified", upperBoundUsd: "0.100000", taskBudgetUsd: "0.100000",
    enforcedBy: "provider-spend-cap", unverifiedReasons: [], quoteId: "c".repeat(64), validUntil: new Date(Date.now() + 300_000).toISOString(), ...over.quote };
  const required = over.consentRequired ?? true;
  const calls: { path: string; body?: any }[] = [];
  const box = { startError: over.startError, quoteError: undefined as unknown };
  const request = async (path: string, _signal: AbortSignal, body?: any): Promise<unknown> => {
    calls.push({ path, body });
    if (path === "/companies") return [company];
    if (path === "/jobs/plan") return { intent: "job", planHash, card };
    if (path.endsWith("/agents")) return [];
    if (path === "/jobs/cost-quote" && box.quoteError) throw box.quoteError;
    if (path === "/jobs/cost-quote") return { quote, consentRequired: required };
    if (path === "/jobs/start") {
      if (box.startError) throw box.startError;
      const given = body.costConsent;
      if (required && (given?.quoteId !== quote.quoteId || given?.upperBoundUsd !== quote.upperBoundUsd)) throw new ApiError(409, "x", "cost-consent-required");
      return { runId, pipelineId };
    }
    const start = calls.find(c => c.path === "/jobs/start")!;
    return { id: runId, pipelineId, workspaceId, idempotencyKey: start.body.idempotencyKey, input: { source: "jobs/start", planHash }, costAttribution };
  };
  let live = true;
  const ask = vi.fn(async (o: CostOffer, _live: () => boolean): Promise<Approval | null> => ({ approved: true, quoteId: o.quote.quoteId, upperBoundUsd: o.quote.upperBoundUsd }));
  const job = firstJob(request, () => live, t, ask);
  return { job, ask, box, calls, starts: () => calls.filter(c => c.path === "/jobs/start"), leave: () => { live = false; },
    advance: () => job.advance(job.view().action!, vi.fn()) };
}

it("cost flag on: asks for the previewed plan's limit and sends exactly that consent", async () => {
  const f = costFixture();
  await f.advance();
  expect(f.calls.map(c => c.path)).toEqual(["/companies", "/jobs/plan", `/companies/${workspaceId}/agents`]);
  await f.advance();
  expect(f.calls[3]).toEqual({ path: "/jobs/cost-quote", body: { ...f.calls[1].body, workspaceId, planHash } });
  expect(f.starts()).toHaveLength(1);
  expect(f.starts()[0].body).toEqual({ ...f.calls[3].body, idempotencyKey: expect.any(String), costConsent: { quoteId: "c".repeat(64), upperBoundUsd: "0.100000" } });
  expect(f.job.view().lines.join(" ")).toContain(runId);
});

it.each([{ planHash: "v1:" + "b".repeat(64) }, { pipelineId }, { validUntil: "soon" }])("cost flag on: an offer that is not for this plan starts nothing %j", async quote => {
  const f = costFixture({ quote });
  await f.advance();
  await f.advance();
  expect(f.ask).not.toHaveBeenCalled();
  expect(f.starts()).toHaveLength(0);
  expect(f.job.view()).toMatchObject({ notice: t("runStart.noQuote"), action: "start", failed: false });
});

it("cost flag on: declining, or leaving during the question, starts nothing", async () => {
  const f = costFixture();
  await f.advance();
  f.ask.mockResolvedValueOnce(null);
  await f.advance();
  expect(f.job.view()).toMatchObject({ notice: t("runStart.declined"), action: "start" });
  f.ask.mockImplementationOnce(async o => { f.leave(); return { approved: true, quoteId: o.quote.quoteId, upperBoundUsd: o.quote.upperBoundUsd }; });
  await f.advance();
  expect(f.starts()).toHaveLength(0);
});

it("cost flag on: a refused consent may be asked again by a new click, an unclear answer never", async () => {
  const f = costFixture({ startError: new ApiError(409, "x", "cost-consent-stale") });
  await f.advance();
  await f.advance();
  expect(f.starts()).toHaveLength(1);
  expect(f.job.view()).toMatchObject({ notice: t("runCost.stale"), action: "start" });
  f.box.startError = new ApiError(502, "x", "cost-consent-stale");
  await f.advance();
  expect(f.ask).toHaveBeenCalledTimes(2);
  expect(f.starts()).toHaveLength(2);
  expect(f.job.view()).toMatchObject({ action: undefined, failed: true });
});

it("cost flag on: a plan that changed since the preview is made again, another failed quote keeps it", async () => {
  const f = costFixture();
  await f.advance();
  f.box.quoteError = new ApiError(500, "x");
  await f.advance();
  expect(f.job.view()).toMatchObject({ action: "start", failed: true });
  f.box.quoteError = new ApiError(409, "x");
  await f.advance();
  expect(f.job.view()).toMatchObject({ action: "plan", failed: true });
  f.box.quoteError = undefined;
  await f.advance();
  await f.advance();
  expect(f.starts()).toHaveLength(1);
});

it("cost flag on, server switch off: no question and the old start body", async () => {
  const f = costFixture({ consentRequired: false });
  await f.advance();
  await f.advance();
  expect(f.ask).not.toHaveBeenCalled();
  expect(Object.keys(f.starts()[0].body).sort()).toEqual(["idempotencyKey", "message", "planHash", "workspaceId"]);
});

const agent = (name: string, role: string, systemPrompt: string, day: number) =>
  ({ name, role, systemPrompt, createdAt: `2026-01-0${day}T00:00:00.000Z` });

async function previewed(list: unknown) {
  const request = vi.fn(async (path: string): Promise<unknown> => {
    if (path === "/companies") return [company];
    if (path === "/jobs/plan") return { intent: "job", planHash, card };
    if (list instanceof Error) throw list;
    return list;
  });
  const job = firstJob(request, () => true, t);
  await job.advance("plan", vi.fn());
  return job.view();
}

it.each([
  ["the oldest agent has none", [agent("Newer", "writer", "Write.", 2), agent("Ada", "lead", " \n ", 1)], "Ada"],
  ["another of the same role has none", [agent("Bo", "lead", "", 2), agent("Ada", "lead", "Lead.", 1)], "Bo"],
])("warns before the start when %s, and the start stays possible", async (_, list, name) => {
  const view = await previewed(list);
  expect(view.lines).toContain(t("setup.jobNoInstruction", { name }));
  expect(view).toMatchObject({ action: "start", failed: false });
});

it.each([
  ["every agent of that role has one", [agent("Newer", "writer", "", 2), agent("Ada", "lead", "Lead.", 1)]],
  ["there is no agent", []],
  ["the list is not a list", { agents: [] }],
  ["the list cannot be read", new Error("offline")],
])("does not warn when %s", async (_, list) => {
  const view = await previewed(list);
  expect(view.lines).toHaveLength(1);
  expect(view).toMatchObject({ action: "start", failed: false, budget: { usd: 0.1 } });
});

async function summaryOf(over: object) {
  const { job, request, advance, read } = fixture();
  await advance();
  request.mockResolvedValueOnce({ runId, pipelineId });
  const pending = advance();
  read(over);
  await pending;
  expect(job.view().failed).toBe(false);
  return job.view().lines.join("\n");
}
const row = (stepIndex: number, status: string) => ({ stepIndex, status });
const steps = [row(0, "COMPLETED"), row(1, "COMPLETED"), row(2, "FAILED")];
const done = (count: number) => t("setup.run.steps", { done: count, total: 3 });
const cost = (amount: string) => t("setup.run.cost", { amount });

it("sums up an ended run: state, finished steps and recorded cost", async () => {
  const text = await summaryOf({ status: "FAILED", costUsd: "0.0125", steps });
  expect(text).toContain(t("setup.run.state", { state: t("panel.taskStatus.FAILED") }));
  expect(text).toContain(done(2));
  expect(text).toContain(cost("$0.0125"));
});

// The server writes a step's row only when the step starts, and another one when the step runs again.
it.each([
  ["a run that failed at its first step", [row(0, "FAILED")], 0],
  ["a run that goes on after its first step", [row(0, "COMPLETED")], 1],
  ["a run whose first step has not started", [], 0],
  ["a step that was run again", [row(0, "COMPLETED"), row(0, "COMPLETED"), row(1, "FAILED"), row(1, "COMPLETED")], 2],
])("counts the finished steps of the previewed plan for %s", async (_, rows, count) => {
  expect(await summaryOf({ status: "RUNNING", steps: rows })).toContain(done(count));
});

it.each([
  ["the run goes on", { status: "RUNNING", costUsd: "0.0125" }],
  ["no cost is recorded", { status: "COMPLETED", costUsd: null }],
  ["the recorded cost is zero", { status: "COMPLETED", costUsd: "0" }],
  ["the cost is not an amount", { status: "COMPLETED", costUsd: "free" }],
  ["the cost is not written as a decimal", { status: "COMPLETED", costUsd: "0x10" }],
  ["the server names no state", { costUsd: "0.0125" }],
])("says the cost is unknown while %s", async (_, over) => {
  expect(await summaryOf(over)).toContain(cost(t("common.unknown")));
});

it("keeps the run verified when a part of it cannot be read", async () => {
  const text = await summaryOf({ status: "toString", steps: [{ status: "COMPLETED" }], costUsd: {} });
  expect(text).toContain(runId);
  expect(text).toContain(t("setup.run.state", { state: t("common.unknown") }));
  expect(text).not.toContain(done(0));
  expect(text).not.toContain(done(1));
});

it("drops the summary with the sources when the setup leaves the run", async () => {
  const { job, request, advance, read } = fixture();
  await advance();
  request.mockResolvedValueOnce({ runId, pipelineId });
  const pending = advance();
  read({ status: "COMPLETED", costUsd: "1" });
  await pending;
  job.cancel();
  expect(job.view().lines.join("\n")).not.toContain(t("setup.run.state", { state: t("panel.taskStatus.DONE") }));
});

it("reads no agents once the setup has ended during the preview", async () => {
  let live = true;
  const request = vi.fn(async (path: string): Promise<unknown> => {
    if (path === "/companies") return [company];
    live = false;
    return { intent: "job", planHash, card };
  });
  await firstJob(request, () => live, t).advance("plan", vi.fn());
  expect(request.mock.calls.map(c => c[0])).toEqual(["/companies", "/jobs/plan"]);
});
