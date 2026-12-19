import { expect, it } from "vitest";
import { inspectSchedule, locationLabel, SCHEDULE_LOCATION } from "../scheduleDisclosure";

const job = { id: "pipeline", companyId: "workspace" };
const row = { id: "run", status: "RUNNING", pipelineId: job.id, trigger: "scheduled",
  pipeline: { id: job.id, company: { id: job.companyId } } };
const step = { id: "step", status: "RUNNING", startedAt: "2026-12-19T15:00:00.000Z" };
const session = { sessionId: "12345678-1234-1234-1234-123456789abc", revision: 2,
  version: "work-session-usage.v1", operation: "replace", closed: false, jobs: [{ runId: row.id }] };
const assignment = { runId: row.id, stepId: step.id, startedAt: step.startedAt, sessionId: session.sessionId,
  revision: session.revision, computer: "0123456789ab", ttlMs: 5000 };
const detail = { ...row, steps: [step], executionHost: "computer", executionAssignment: assignment, workSessionUsage: session };
const page = { runs: [row], nextCursor: null };

function inspect(patch = {}, list: unknown = page, delay = 250, active = () => true) {
  let time = 1000;
  return inspectSchedule(job, async path => {
    if (path === "/runs?bucket=working&limit=100&companyId=workspace") return list;
    if (path !== "/runs/run") throw Error("unexpected path");
    time += delay;
    return { ...detail, ...patch };
  }, active, () => time);
}

it("binds a scheduled attempt to a confirmed assignment and charges request time", async () => {
  expect(SCHEDULE_LOCATION).toBe(false);
  expect(await inspect()).toEqual({ host: "computer", runId: row.id, suffix: assignment.computer, until: 6000 });
  expect(await inspect({}, page, 5000)).toBeNull();
  expect(await inspect({}, page, -1)).toBeNull();
  let checks = 0;
  expect(await inspect({}, page, 100, () => ++checks < 3)).toBeNull();
});

it("separates observed server work, local offline mode and unknown transport", async () => {
  const server = await inspect({ executionHost: "server", executionAssignment: undefined });
  expect(server?.host).toBe("server");
  expect(locationLabel("tr", server && { ...server, until: Date.now() + 5000 }, false)).toContain("Sunucu");
  expect(locationLabel("tr", server, true)).toContain("çevrimdışı");
  expect(locationLabel("tr", server, false)).toBe("Çalışma yeri bilinmiyor");
  expect(await inspectSchedule(job, async () => { throw Error("network"); }, () => true)).toBeNull();
});

it("rejects incomplete discovery, mixed identities, stale steps and unassigned hints", async () => {
  expect(await inspect({}, { ...page, nextCursor: "more" })).toBeNull();
  expect(await inspect({}, { ...page, runs: [row, row] })).toBeNull();
  expect(await inspect({}, { ...page, runs: [{ ...row, trigger: "manual" }] })).toBeNull();
  for (const patch of [
    { id: "other" }, { pipelineId: "other" }, { trigger: "manual" }, { status: "PAUSED" },
    { pipeline: { id: job.id, company: { id: "other" } } }, { steps: [step, step] },
    { steps: [{ ...step, startedAt: null }] }, { executionHost: "unknown" },
    { executionAssignment: null, connected: true, paired: true, reviewOnly: true, computer: assignment.computer },
    { workSessionUsage: { ...session, closed: true } },
    ...[{ runId: "other" }, { stepId: "other" }, { revision: 1 }, { sessionId: "other" },
      { ttlMs: 15001 }, { computer: "untrusted" }].map(change => ({ executionAssignment: { ...assignment, ...change } })),
  ]) expect(await inspect(patch)).toBeNull();
});
