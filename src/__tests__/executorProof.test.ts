import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toJobViews } from "../company";
import { executorLines, showExecutor } from "../executorProof";

const settled = (successVerified: unknown, ...status: string[]) => ({ executorSettlement: { successVerified, steps: status.map(s => ({ status: s })) } });

afterEach(() => { vi.useRealTimers(); });

describe("a run on a person's computer", () => {
  it("says nothing for a server without the contract, a run without a computer, or an unreadable answer", () => {
    for (const run of [null, [], "x", {}, { status: "RUNNING" }, { status: "COMPLETED" }, { status: "RUNNING", executorState: "none" },
      { status: "RUNNING", executorState: "constructor" }, { status: "COMPLETED", executorSettlement: null },
      { status: "FAILED", executorSettlement: "proven" }]) expect(executorLines(run)).toEqual([]);
  });
  it("names the state of the computer only while the run works, and online only with a live assignment", () => {
    for (const state of ["offline", "revoked", "unverified"]) {
      expect(executorLines({ status: "RUNNING", executionHost: "unknown", executorState: state })).toEqual(["executor." + state]);
      expect(executorLines({ status: "PAUSED", executorState: state })).toEqual([]);
    }
    const online = { status: "RUNNING", executionHost: "computer", executorState: "online" };
    expect(executorLines(online)).toEqual(["executor.online"]);
    expect(executorLines(online, false)).toEqual([]);
    expect(executorLines({ ...online, executionHost: "unknown" })).toEqual([]);
  });
  it("finished is not proven: only the server's own true counts", () => {
    expect(executorLines({ status: "COMPLETED", ...settled(true, "succeeded") })).toEqual(["executor.proven"]);
    for (const value of [false, "true", 1, undefined]) expect(executorLines({ status: "COMPLETED", ...settled(value, "succeeded") })).toEqual(["executor.notProven"]);
    expect(executorLines({ status: "RUNNING", ...settled(true, "succeeded") })).toEqual([]);
    expect(executorLines({ status: "FAILED", ...settled(false, "failed") })).toEqual([]);
    expect(executorLines({ status: "FAILED", ...settled(true, "succeeded", "unknown") })).toEqual(["executor.notProven"]);
    expect(executorLines({ status: "CANCELLED", executorSettlement: { successVerified: false } })).toEqual(["executor.notProven"]);
  });
  it("the job row: online ends with the server's lease, a proof stays, another person's screen gets nothing", async () => {
    vi.useFakeTimers();
    const show = async (run: object | Error, current = () => true) => {
      const label = { textContent: "" };
      await showExecutor(label, "r1", async path => { expect(path).toBe("/runs/r1"); if (run instanceof Error) throw run; return run; }, current, k => k);
      return label;
    };
    const online = await show({ id: "r1", status: "RUNNING", executionHost: "computer", executorState: "online", executionAssignment: { ttlMs: 5000 } });
    expect(online.textContent).toBe("executor.online");
    vi.advanceTimersByTime(5000);
    expect(online.textContent).toBe("");
    const done = { id: "r1", status: "COMPLETED", ...settled(true, "succeeded") };
    const proven = await show(done);
    vi.advanceTimersByTime(60_000);
    expect(proven.textContent).toBe("executor.proven");
    for (const label of [await show({ ...done, id: "r2" }), await show(new Error("offline")), await show(done, () => false)]) expect(label.textContent).toBe("");
  });
  it("only a job of the person's own computer names a run", () => {
    const [own, other, odd, old] = toJobViews([{ id: "a", computerRun: "r1" }, { id: "b", computerRun: null }, { id: "c", computerRun: "../x" }, { id: "d" }]);
    expect(own.computerRun).toBe("r1");
    for (const j of [other, odd, old]) expect(j).not.toHaveProperty("computerRun");
  });
  it("has its own words in every language", () => {
    const dir = join(__dirname, "../locales");
    const files = readdirSync(dir).filter(f => f.endsWith(".json"));
    expect(files).toHaveLength(14);
    for (const file of files) {
      const words = JSON.parse(readFileSync(join(dir, file), "utf8")) as Record<string, string>;
      const mine = ["online", "offline", "revoked", "unverified", "proven", "notProven"].map(k => words["executor." + k]);
      expect(new Set(mine.filter(Boolean)).size, file).toBe(6);
    }
  });
});
