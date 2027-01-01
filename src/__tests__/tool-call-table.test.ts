import { afterEach, describe, expect, it, vi } from "vitest";

const table = vi.hoisted(() => [] as unknown[]);
vi.mock("../tool-call-table", () => ({ TOOL_CALL_TABLE: table }));
import { toolCallResult } from "../tool-calls";

const digest = "a".repeat(64);
const row = { model: "tiny:v1", digest, runtime: "0.0.0", testedOn: "2027-01-01", result: "passed" };

afterEach(() => { table.length = 0; });

describe("tool-call table", () => {
  it("answers only for a run model with the run digest", () => {
    expect(toolCallResult("tiny:v1", digest)).toBeUndefined();
    table.push(row, { ...row, model: "other:v1", result: "failed" });
    expect(toolCallResult("tiny:v1", digest)).toBe("passed");
    expect(toolCallResult("tiny:v1", "sha256:" + digest)).toBe("passed");
    expect(toolCallResult("other:v1", digest)).toBe("failed");
    expect(toolCallResult("tiny:v2", digest)).toBeUndefined();
    expect(toolCallResult("tiny:v1", "b".repeat(64))).toBeUndefined();
    expect(toolCallResult("tiny:v1", undefined)).toBeUndefined();
  });

  it("ships only rows that record their run", async () => {
    const { TOOL_CALL_TABLE } = await vi.importActual<typeof import("../tool-call-table")>("../tool-call-table");
    for (const run of TOOL_CALL_TABLE) {
      expect(run.model).toMatch(/^[^\s:]+:[^\s:]+$/);
      expect(run.digest).toMatch(/^[0-9a-f]{64}$/);
      expect(run.runtime).not.toBe("");
      expect(run.testedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(["passed", "failed"]).toContain(run.result);
    }
  });
});
