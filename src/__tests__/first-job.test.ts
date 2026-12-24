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
    .mockResolvedValueOnce([company]).mockResolvedValueOnce({ intent: "job", planHash, card });
  let live = true;
  const update = vi.fn();
  const job = firstJob(request, () => live, t);
  const advance = () => job.advance(job.view().action!, update);
  const read = (override = {}) => request.mockResolvedValueOnce({
    ...detail, idempotencyKey: (request.mock.calls[2][2] as any).idempotencyKey, ...override,
  });
  return { job, request, advance, read, update, leave: () => { live = false; } };
}

it("requires preview and separate approval, refreshes only the returned run", async () => {
  const { job, request, advance, read } = fixture();
  expect(request).not.toHaveBeenCalled();
  await advance();
  expect(job.view().budget?.usd).toBe(0.1);
  expect(request.mock.calls.map(c => c[0])).toEqual(["/companies", "/jobs/plan"]);
  request.mockResolvedValueOnce({ runId, pipelineId });
  const pending = advance();
  read({ costAttribution: undefined });
  await advance();
  await pending;
  expect(request.mock.calls[2][2]).toEqual({ ...request.mock.calls[1][2], workspaceId, planHash, idempotencyKey: expect.any(String) });
  expect(job.view().failed).toBe(false);
  expect(job.view().lines).toContain(t("common.unknown"));
  read();
  await advance();
  expect(job.view().lines.join(" ")).toContain("gpt-4o");
  expect(request.mock.calls.slice(2).map(c => c[0])).toEqual(["/jobs/start", "/runs/" + runId, "/runs/" + runId]);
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
  expect(request).toHaveBeenCalledTimes(3);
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
  expect(request).toHaveBeenCalledTimes(3);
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
  const warn = request.mock.calls[2][3]!;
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
  expect(f.calls.map(c => c.path)).toEqual(["/companies", "/jobs/plan"]);
  await f.advance();
  expect(f.calls[2]).toEqual({ path: "/jobs/cost-quote", body: { ...f.calls[1].body, workspaceId, planHash } });
  expect(f.starts()).toHaveLength(1);
  expect(f.starts()[0].body).toEqual({ ...f.calls[2].body, idempotencyKey: expect.any(String), costConsent: { quoteId: "c".repeat(64), upperBoundUsd: "0.100000" } });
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
