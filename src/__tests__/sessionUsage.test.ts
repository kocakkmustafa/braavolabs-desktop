import { afterEach, expect, it, vi } from "vitest";
import { isChatConversationsEnabled } from "../conversation-usage";
import { LOCALES, makeT } from "../i18n";
import { sessionCoverageLines } from "../receiptCoverage";
import { isRunCostConsentEnabled } from "../run-cost-consent";
import { sessionLines, sessionUsage, chatUsage } from "../sessionUsage";

const job = { runId: "r", pending: 1, cancelled: 2, settled: {
  version: "job-agent-cost.v1", runId: "r", status: "matched", calls: 1, totalMicroUsd: "1",
} };
const snapshot = { version: "work-session-usage.v1", operation: "replace", sessionId: "s",
  closed: true, revision: 4, complete: false, status: "unknown", totalMicroUsd: null, tokens: null,
  jobs: [job, { ...job, runId: "b", settled: null }] };
const read = (changes = {}) => sessionUsage("r", { id: "r", receiptUsage: job,
  workSessionUsage: { ...snapshot, ...changes } });

it("shows each posting once, never as session spend, even after closure or replay", () => {
  read();
  expect(read()).toMatchObject({ totalMicroUsd: null, tokens: null, revision: 4 });
  expect(sessionLines(read(), "en").join(" ").match(/\$0.000001/g)).toHaveLength(1);
  expect(read({ jobs: [job] }).totalMicroUsd).toBeNull();
  expect(read({ jobs: [{ ...job, settled: null }] }).jobs[0].postedMicroUsd).toBeNull();
  expect(sessionUsage("r", null).jobs).toEqual([]);
  expect(sessionUsage("x", { id: "r", workSessionUsage: snapshot }).jobs).toEqual([]);
});
it.each([{ jobs: [] }, { jobs: [job, job] }, { jobs: [snapshot.jobs[1]] }, { complete: true },
  { revision: -1 }, { operation: "add" }, { jobs: [{ ...job, settled: { ...job.settled, runId: "b" } }] },
  { jobs: [{ ...job, settled: { ...job.settled, totalMicroUsd: "-1" } }] }])("rejects conflicting evidence %j", changes => {
  expect(read(changes).jobs).toEqual([]);
});
const closed = [{ ...job, pending: 0, settled: { ...job.settled, calls: 3, totalMicroUsd: "1200000" } }];
const totals = { version: "work-session-totals.v1", status: "matched", final: true, totalMicroUsd: "1200000", calls: 3, tokens: { inputTokens: 7, outputTokens: 2 } };
const t = makeT("en");
it("EK1-04: shows the server's total of a closed session, only with the switch on", () => {
  const view = read({ jobs: closed, totals });
  expect(sessionLines(view, "en", t, true).slice(0, 3)).toEqual(["Session total · USD 1.200000 · Model calls: 3", "Tokens: 7 in / 2 out", "s · v4"]);
  expect(sessionLines(view, "en", t, false)).toEqual(sessionLines(read({ jobs: closed }), "en"));
  const growing = sessionLines(read({ jobs: closed, totals: { ...totals, final: false, tokens: null } }), "en", t, true);
  expect(growing.slice(1, 3)).toEqual(["Tokens unknown", "Part of it can still be run again, and the total can then grow."]);
  for (const locale of LOCALES) expect(sessionLines(view, locale, makeT(locale), true)[0]).toContain("USD 1.200000");
  const covered = { listedRuns: 1, listedSettledMicroUsd: "1200000", listedRunsCovered: true } as Parameters<typeof sessionCoverageLines>[0];
  expect(sessionCoverageLines(covered, t).join()).toContain("no session total");
  expect(sessionCoverageLines(covered, t, true)).toEqual(sessionCoverageLines(covered, t).slice(1));
});
it.each([{ totals: undefined }, { totals: { ...totals, status: "unknown", reason: "open" } }, { totals: { ...totals, status: "mismatch" } },
  { totals: { ...totals, version: "work-session-totals.v2" } }, { totals: { ...totals, totalMicroUsd: "0" } }, { totals: { ...totals, totalMicroUsd: "1200001" } }, { totals: { ...totals, totalMicroUsd: "-5" } },
  { totals: { ...totals, tokens: { inputTokens: -1, outputTokens: 0 } } }, { totals, closed: false }, { totals, jobs: [job] }])("EK1-04: says unknown for %j", changes => {
  expect(sessionLines(read({ jobs: closed, ...changes }), "en", t, true)[0]).toBe("Session total · Cost and tokens unknown");
});
afterEach(() => { vi.unstubAllEnvs(); });
it.each([["VITE_BRAAVO_RUN_COST_CONSENT", isRunCostConsentEnabled], ["VITE_BRAAVO_CHAT_CONVERSATIONS", isChatConversationsEnabled]] as const)("%s: off without a value, on only with 1", (name, on) => {
  const none = { getItem: () => null };
  expect(on(none)).toBe(false);
  for (const v of ["0", "true", ""]) { vi.stubEnv(name, v); expect(on(none)).toBe(false); }
  vi.stubEnv(name, "1"); expect(on(none)).toBe(true);
});
it("separates last reply from incomplete history", () => {
  expect(chatUsage("en", { inputTokens: 7, outputTokens: 2 })).toContain("7 / 2 tokens · Chat total · Cost and tokens unknown");
  expect(chatUsage("en", { inputTokens: 7, outputTokens: 0 })).toContain("Last request · Input / output 7 / ?");
  expect(chatUsage("tr", { inputTokens: -1, outputTokens: 0 })).toBe(chatUsage("tr"));
});
