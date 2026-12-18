import { expect, it, vi } from "vitest";
import { firstJob } from "../first-job";
import { makeT } from "../i18n";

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
