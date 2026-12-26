/** ENT-10, OTO-03: the approval of an n8n or Make control in words, with the exact target below it. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { controlNotice, controlQuestion, externalControl, jobName, readingLines } from "../approval-reading";
import { LOCALES, makeT, MESSAGES } from "../i18n";
import type { PlatformApproval } from "../inbox";

const t = makeT("en");
const row = (over: object = {}): PlatformApproval => ({ id: "a1", runId: "r1", type: "EXTERNAL_CONTROL", status: "PENDING", description: "PAUSE N8N · conn-1 · wf-7 · r1", amountUsd: null, ...over });
const ACTIONS = ["PAUSE", "RESUME", "RETRY", "STOP", "TRIGGER"], WORDS = [...ACTIONS, "TRIGGER_WEBHOOK"];

describe("the approval of a control", () => {
  it("asks in words, with the platform", () => {
    expect(controlQuestion(row(), t)).toBe("Pause this automation? · n8n");
    for (const action of ACTIONS) expect(controlQuestion(row({ description: `${action} MAKE · c · 7 · r1` }), t)).toBe(`${t(`inbox.control.${action}`)} · Make`);
    expect(controlQuestion(row({ description: "TRIGGER N8N webhook abc" }), t)).toBe("Call this webhook? · n8n");
  });
  it("names the exact target below, without the run", () => {
    expect(readingLines(row(), t, String)).toContain(`${t("inbox.target")}: ⁨conn-1 · wf-7⁩`);
    expect(externalControl(row({ description: "TRIGGER N8N webhook abc" }))?.target).toBe("abc");
    expect(externalControl(row({ description: 'PAUSE MAKE automation "Weekly report"' }))?.target).toBe('"Weekly report"');
    const ids = (connectionId: unknown) => externalControl(row({ description: 'PAUSE MAKE automation "A"', details: { dataTransferStructured: { kind: "external_control", connectionId, targetId: "9" } } }))?.target;
    expect([ids("c1"), ids("c2"), ids(7)]).toEqual(['"A" · c1 · 9', '"A" · c2 · 9', '"A" · 9']); // two connections can have the same name
  });
  it("the notice of the system stands alone: it names the target too", () => {
    expect(controlNotice(row(), t)).toBe("Pause this automation? · n8n · ⁨conn-1 · wf-7⁩");
    expect(controlNotice(row({ type: "SPEND" }), t)).toBeNull();
  });
  it("a name that somebody gave neither hides a sign, nor turns our line, nor starts one of its own", () => {
    const name = "A‮​\nAmount: $1", shown = "A⟦U+202E⟧⟦U+200B⟧⟦U+000A⟧Amount: $1";
    const a = row({ description: `PAUSE MAKE automation "${name}"` });
    expect(readingLines(a, t, String)).toContain(`${t("inbox.target")}: ⁨"${shown}"⁩`);
    expect(controlNotice(a, t)).toBe(`Pause this automation? · Make · ⁨"${shown}"⁩`);
    expect(jobName(`Outside asks: ${name}`, t)).toBe(`${t("inbox.outside.title")}: ⁨${shown}⁩`);
    const long = controlNotice(row({ description: `PAUSE MAKE automation "${"x".repeat(500)}"` }), t)!;
    expect(long.length).toBeLessThanOrEqual(202); // the two marks stand around the shortened name
    expect(long.endsWith("x⁩")).toBe(true);
  });
  it("leaves every other approval and every unknown form as it is", () => {
    for (const other of [row({ type: "SPEND" }), row({ type: undefined }), row({ description: "WIPE N8N · c · 7 · r1" }), row({ description: "PAUSE OTHER · c · 7 · r1" }), row({ description: "PAUSE N8N · c" }), row({ description: undefined })]) {
      expect(controlQuestion(other, t)).toBeNull();
      expect(readingLines(other, t, String).join()).not.toContain(t("inbox.target"));
    }
  });
  it("in every language", () => {
    for (const locale of LOCALES) for (const action of WORDS) expect(MESSAGES[locale][`inbox.control.${action}`], `${locale} ${action}`).toMatch(/[?？؟]$|吗？$/u);
  });
  it("stands on the card and in the notice of the system", () => {
    const source = readFileSync(resolve(__dirname, "../inbox-ui.ts"), "utf8");
    expect(source).toContain("controlQuestion(a, t) ?? questionOf(a, t)");
    expect(source).toContain("controlNotice(a, t) ?? noticeOf(a, t)");
  });
});
