import { afterEach, describe, expect, it, vi } from "vitest";
import { makeT, LOCALES, MESSAGES } from "../i18n";
import { coverageLines, matchLines, parseRunCoverage, parseRunMatch, parseSessionCoverage,
  receiptUsageEnabled, runReceiptExtras, sessionCoverageLines, sessionReceiptExtras } from "../receiptCoverage";

const t = makeT("en");
afterEach(() => vi.unstubAllGlobals());

const cov = { version: "run-receipt-coverage.v1", heldCalls: 2, pending: 0, unpricedCalls: 0, unpricedTokens: null,
  toolCharges: 0, outsideMicroUsd: "0", covered: true };
const agent = { agentId: "a", settledMicroUsd: "17", recordedMicroUsd: "17", outsideMicroUsd: "0", shortMicroUsd: "0", matched: true };
const match = { version: "run-receipt-match.v1", status: "matched", settledMicroUsd: "17", runRecordedMicroUsd: "17",
  unassignedMicroUsd: "0", stepsOverRunMicroUsd: "0", agents: [agent] };
const sess = { version: "work-session-coverage.v1", listedRuns: 2, listedSettledMicroUsd: "30", heldCalls: 3, pending: 0,
  unpricedCalls: 0, toolCharges: 0, outsideMicroUsd: "0", listedRunsCovered: true };

describe("flag", () => {
  it("is OFF unless exactly 1", () => {
    expect(receiptUsageEnabled({ getItem: () => null })).toBe(false);
    expect(receiptUsageEnabled({ getItem: () => "true" })).toBe(false);
    expect(receiptUsageEnabled({ getItem: () => "1" })).toBe(true);
    expect(receiptUsageEnabled({ getItem: () => { throw Error("x"); } })).toBe(false);
  });
});

describe("run coverage", () => {
  it("shows covered only for a clean finished run", () => {
    expect(coverageLines(parseRunCoverage(cov), t)).toEqual([t("receipt.coverage.covered")]);
  });
  it.each([{ pending: 1 }, { unpricedCalls: 1 }, { toolCharges: 1 }, { outsideMicroUsd: "5" }, { outsideMicroUsd: null }])(
    "rejects covered:true that contradicts its counters %#", f => expect(parseRunCoverage({ ...cov, ...f })).toBeNull());
  it("lists the reasons when not covered, never a total", () => {
    const lines = coverageLines(parseRunCoverage({ ...cov, covered: false, pending: 0, unpricedCalls: 2,
      unpricedTokens: { inputTokens: 5, outputTokens: 6 }, toolCharges: 3, outsideMicroUsd: "1500000" }), t);
    expect(lines).toEqual(["Not covered", "  Calls without a known price: 2",
      "  Their tokens: 5 in / 6 out", "  Paid-tool charges: 3", "  Cost outside receipts: USD 1.500000"]);
  });
  it("lists open holds and an unknown outside cost together", () => {
    expect(coverageLines(parseRunCoverage({ ...cov, covered: false, pending: 1, outsideMicroUsd: null }), t))
      .toEqual(["Not covered", "  Open holds (no amount yet): 1", "  Cost outside receipts: not known yet"]);
  });
  it("says outside cost is unknown for an unfinished run and tokens unknown when null", () => {
    expect(coverageLines(parseRunCoverage({ ...cov, covered: false, unpricedCalls: 1, outsideMicroUsd: null }), t))
      .toEqual(["Not covered", "  Calls without a known price: 1", "  Their tokens: unknown",
        "  Cost outside receipts: not known yet"]);
  });
  it("rejects a known outside amount while a hold is open", () =>
    expect(parseRunCoverage({ ...cov, covered: false, pending: 1, outsideMicroUsd: "0" })).toBeNull());
  it.each([undefined, null, {}, { ...cov, version: "v2" }, { ...cov, covered: undefined }, { ...cov, heldCalls: -1 },
    { ...cov, pending: 3 }, { ...cov, outsideMicroUsd: "1.5" }, { ...cov, outsideMicroUsd: undefined },
    { ...cov, unpricedTokens: { inputTokens: 1 } }])("absent or malformed is unavailable, never covered %#", x => {
    expect(parseRunCoverage(x)).toBeNull();
    expect(coverageLines(parseRunCoverage(x), t)).toEqual(["Coverage unavailable"]);
  });
});

describe("session coverage", () => {
  it("names listed runs only and never a session total", () => {
    expect(sessionCoverageLines(parseSessionCoverage(sess), t)).toEqual([
      "Listed runs only: 2 · no session total", "Settled on listed runs: USD 0.000030", "Listed runs covered"]);
    const open = sessionCoverageLines(parseSessionCoverage({ ...sess, listedRunsCovered: false, pending: 2, outsideMicroUsd: null }), t);
    expect(open).toContain("Listed runs not covered");
    expect(open).toContain("  Open holds (no amount yet): 2");
    expect(open).toContain("  Cost outside receipts: not known yet");
  });
  it.each([null, {}, { ...sess, version: "x" }, { ...sess, listedRuns: 0 }, { ...sess, outsideMicroUsd: "3" },
    { ...sess, listedSettledMicroUsd: 30 }, { ...sess, listedRunsCovered: undefined }])("strict %#", x =>
    expect(sessionCoverageLines(parseSessionCoverage(x), t)).toEqual(["Coverage unavailable"]));
  it("reads only the matching session and only with the flag on", () => {
    const detail = { workSessionUsage: { sessionId: "s1", coverage: sess } };
    expect(sessionReceiptExtras("s1", detail, t, false)).toEqual([]);
    expect(sessionReceiptExtras("s2", detail, t, true)).toEqual([]);
    expect(sessionReceiptExtras("s1", detail, t, true)[0]).toContain("no session total");
    expect(sessionReceiptExtras("s1", { workSessionUsage: { sessionId: "s1" } }, t, true)).toEqual(["Coverage unavailable"]);
  });
});

describe("run match", () => {
  it("matched needs a clean run", () => {
    expect(matchLines(parseRunMatch(match), t)).toEqual([t("receipt.match.matched"), "• a · settled USD 0.000017 · recorded USD 0.000017"]);
    for (const bad of [{ unassignedMicroUsd: "1" }, { stepsOverRunMicroUsd: "1" }, { runRecordedMicroUsd: null },
      { agents: [{ ...agent, matched: false }] }, { agents: [{ ...agent, recordedMicroUsd: "18" }] },
      { agents: [{ ...agent, outsideMicroUsd: "1" }] }, { agents: [agent, agent] }, { agents: [{ ...agent, shortMicroUsd: null }] },
      { runRecordedMicroUsd: "99" }, { agents: [] }, { agents: [{ ...agent, agentId: "x".repeat(161) }] },
      { agents: [{ ...agent, agentId: "a\u200fb" }] }, { status: "bogus" }, { version: "v2" }, { settledMicroUsd: 17 }])
      expect(parseRunMatch({ ...match, ...bad })).toBeNull();
  });
  it("differs shows per-agent settled vs recorded with outside and short apart", () => {
    const d = { ...match, status: "differs", runRecordedMicroUsd: "30", unassignedMicroUsd: "2", stepsOverRunMicroUsd: "1",
      agents: [{ agentId: "a", settledMicroUsd: "17", recordedMicroUsd: "20", outsideMicroUsd: "5", shortMicroUsd: "2", matched: false }] };
    expect(matchLines(parseRunMatch(d), t)).toEqual(["Differs from the recorded cost",
      "• a · settled USD 0.000017 · recorded USD 0.000020", "    recorded beyond receipts: USD 0.000005",
      "    receipts beyond recorded: USD 0.000002", "Recorded on no agent: USD 0.000002", "Steps record more than the run: USD 0.000001"]);
    expect(parseRunMatch({ ...match, status: "differs" })).toBeNull(); // a clean run is not "differs"
  });
  it.each(["pending", "conflict"])("%s shows no number at all", status => {
    const x = { ...match, status, runRecordedMicroUsd: "99", unassignedMicroUsd: "7", agents: [{ ...agent, recordedMicroUsd: "99" }] };
    const lines = matchLines(parseRunMatch(x), t);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toMatch(/\d{2}|USD/);
    expect(parseRunMatch({ ...x, runRecordedMicroUsd: null, agents: [] })).toEqual({ status });
  });
  it("rejects agent amounts that contradict each other", () => {
    const d = { ...match, status: "differs", agents: [{ ...agent, outsideMicroUsd: "3" }] };
    expect(parseRunMatch(d)).toBeNull();
    expect(parseRunMatch({ ...d, agents: [{ ...agent, recordedMicroUsd: "20", outsideMicroUsd: "3", matched: true }] })).toBeNull();
  });
  it("absent match is unavailable, not matched", () => {
    expect(matchLines(parseRunMatch(undefined), t)).toEqual(["Match unavailable"]);
    expect(matchLines(parseRunMatch({ ...match, status: undefined }), t)).toEqual(["Match unavailable"]);
  });
});

describe("runReceiptExtras", () => {
  const settled = { calls: 2, totalMicroUsd: "17" };
  const usage = { version: "run-receipts.v1", runId: "r", pending: 0, cancelled: 0, settled, coverage: cov, match };
  const detail = { id: "r", receiptUsage: usage };
  it("is empty with the flag off or for another run", () => {
    expect(runReceiptExtras("r", detail, t, false)).toBe("");
    expect(runReceiptExtras("r", { ...detail, id: "z" }, t, true)).toBe("");
    expect(runReceiptExtras("r", { id: "r", receiptUsage: { ...detail.receiptUsage, runId: "z" } }, t, true)).toBe("");
    expect(runReceiptExtras("r", { id: "r" }, t, true)).toBe("");
  });
  it("treats blocks that contradict the snapshot as unavailable", () => {
    const show = (u: object) => runReceiptExtras("r", { id: "r", receiptUsage: { ...usage, ...u } }, t, true);
    expect(show({ pending: 1 })).toBe("Coverage unavailable\nMatch unavailable");
    expect(show({ cancelled: 1 })).toBe("Coverage unavailable\n" + matchLines(parseRunMatch(match), t).join("\n"));
    expect(show({ settled: { calls: 2, totalMicroUsd: "18" } }).split("\n")).toContain("Match unavailable");
    expect(show({ settled: null }).split("\n")[0]).toBe("Coverage unavailable");
  });
  it("shows coverage and match, and 'unavailable' for absent fields", () => {
    expect(runReceiptExtras("r", detail, t, true).split("\n")[0]).toBe(t("receipt.coverage.covered"));
    const bare = { id: "r", receiptUsage: { version: "run-receipts.v1", runId: "r" } };
    expect(runReceiptExtras("r", bare, t, true)).toBe("Coverage unavailable\nMatch unavailable");
  });
});

describe("locales", () => {
  it("every locale has every key with its placeholders", () => {
    const keys = Object.keys(MESSAGES.en).filter(k => /^receipt\.(coverage|session|match)\./.test(k));
    expect(keys.length).toBe(28);
    for (const locale of LOCALES) for (const k of keys) {
      const m = (MESSAGES[locale] as Record<string, string>)[k];
      expect(m, `${locale} ${k}`).toBeTruthy();
      const ph = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort().join();
      expect(ph(m), `${locale} ${k}`).toBe(ph((MESSAGES.en as Record<string, string>)[k]));
    }
  });
});

describe("why the recorded cost differs", () => {
  const parts = { agentId: "a", otherMicroUsd: "0", models: [{ model: "m1", settledMicroUsd: "17", recordedMicroUsd: "20", outsideMicroUsd: "3", shortMicroUsd: "0" }] };
  const causes = { version: "run-receipt-causes.v1", status: "unexplained", toolMicroUsd: "0", unpricedMicroUsd: "0",
    unexplainedMicroUsd: "3", modelStatus: "differs", manager: null, agents: [parts] };
  const differs = { ...match, status: "differs", runRecordedMicroUsd: "20",
    agents: [{ ...agent, recordedMicroUsd: "20", outsideMicroUsd: "3", matched: false }] };
  const detail = (over: object, sent: unknown = causes) => ({ id: "r1", receiptUsage: { version: "run-receipts.v1", runId: "r1",
    pending: 0, cancelled: 0, settled: { calls: 2, totalMicroUsd: "17" }, coverage: { ...cov, covered: false, outsideMicroUsd: "3" },
    match: differs, causes: sent, ...over } });

  it("names the amount no record explains, and the model", () => {
    const text = runReceiptExtras("r1", detail({}), t, true);
    expect(text).toContain("Not explained by any record: USD 0.000003");
    expect(text).toContain("Model by model: differs");
    expect(text).toContain("a / m1");
  });
  it.each(LOCALES)("says it in %s", locale => {
    const own = makeT(locale);
    const text = runReceiptExtras("r1", detail({}), own, true);
    expect(text).toContain(own("receipt.causes.unexplained", { amount: "USD 0.000003" }));
    expect(text).toContain(MESSAGES[locale]["receipt.models.differs"]);
  });
  it("says nothing about causes when the server sends none", () => {
    for (const none of [null, undefined]) expect(runReceiptExtras("r1", detail({ causes: none }), t, true)).not.toContain("Model by model");
  });
  it("an unreadable block, or one that disagrees with the match, is not known", () => {
    for (const bad of [{ ...causes, status: "none" }, { ...causes, agents: [{ ...parts, models: [] }] },
      { ...causes, status: "none", unexplainedMicroUsd: "0", toolMicroUsd: "5" }]) {
      const text = runReceiptExtras("r1", detail({}, bad), t, true);
      expect(text).toContain(MESSAGES.en["receipt.causes.unknown"]);
      expect(text).toContain(MESSAGES.en["receipt.models.unknown"]);
      expect(text).not.toContain("USD 0.000003 ·");
      expect(text).not.toContain("Not explained by any record");
    }
  });
  it("a covered run whose causes name a paid tool does not read as covered", () => {
    const paid = { ...causes, status: "expected", unexplainedMicroUsd: "0", toolMicroUsd: "5", modelStatus: "matched",
      agents: [{ agentId: "a", otherMicroUsd: "0", models: [{ model: "m1", settledMicroUsd: "17", recordedMicroUsd: "17", outsideMicroUsd: "0", shortMicroUsd: "0" }] }] };
    const text = runReceiptExtras("r1", detail({ coverage: cov, match }, paid), t, true);
    expect(text).toContain(MESSAGES.en["receipt.coverage.unavailable"]);
    expect(text).not.toContain(MESSAGES.en["receipt.coverage.covered"]);
  });
});
