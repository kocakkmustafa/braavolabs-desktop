import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { ApiError, apiFetch, AuthenticationPersistenceError } from "../client";
import { DirectApiError, directChat } from "../direct";
import { applyLocale, formatUsd, LOCALES, makeT, MESSAGES } from "../i18n";
import * as refusal from "../refusal";
import { toCompareView } from "../render";

const { compareFailure, compareStatus, isNoAnswer, SaidError, saidError, saidReason, saidText, wholeText } = refusal;
const en = makeT("en");
afterEach(() => applyLocale("en"));

/** The error of a refused request, through the real client. */
async function refused(status: number, body: unknown, statusText = ""): Promise<unknown> {
  const fetchImpl = async () => ({ ok: false, status, statusText, json: async () => { if (body === undefined) throw new SyntaxError("no JSON"); return body; } });
  return apiFetch("/x", { cfg: { apiUrl: "https://api.example.invalid/api/v1" }, fetchImpl }).then(() => { throw Error("not refused"); }, e => e);
}
const params = { limitUsd: 0.5, callUsd: 0.75, leftUsd: 0.1, neededUsd: 1.234567, costUsd: 9, budgetUsd: 10, percent: 90, agent: "Ada", count: 5, limit: "usd", scope: "company" };
/** Every code of the server's list (platform refusal-reason.ts and the chat's own codes) that has a sentence of its own. */
const CODES = ["RUN_LIMIT_TOO_SMALL", "MONTH_LIMIT_REACHED", "RUN_BUDGET_NO_ROOM", "JOB_BUDGET_EXHAUSTED", "RUN_BUDGET_EXHAUSTED", "ACTION_OVER_BUDGET", "RUN_COST_SHARE",
  "CONNECTOR_CAP_REACHED", "BUDGET_INVALID", "SPEND_BUDGET_UNREADABLE", "RUN_BUDGET_UNREADABLE", "STOP_UNREADABLE", "SPEND_UNAVAILABLE", "OWN_KEY_NEEDED", "MEMBER_KEY_NEEDED",
  "SPEND_PRICE_UNKNOWN", "TEAM_MODEL_DENIED", "SPEND_COMPANY_NEEDED", "SPEND_COMPANY_INACTIVE", "SPEND_COMPANY_UNKNOWN", "SPEND_COST_WAITING", "SPEND_HALTED", "SCOPE_STOPPED",
  "AGENT_LOCKED", "STOPPED_BY_SUPPORT", "STEP_FAILURES", "RUN_TIMED_OUT", "RUN_STOPPED", "RUN_CHANGED", "STEP_ATTEMPT_SUPERSEDED", "ACTION_NOT_RUN", "CALL_NOT_SENT",
  "VOICE_AGENT_DISABLED", "VOICE_AGENT_INACTIVE", "OUTSIDE_CALL_WINDOW", "VOICE_CALL_LIMIT", "VOICE_QUOTA_UNREADABLE", "SPEND_OUTCOME_UNKNOWN", "SPEND_STOPPED", "RUN_LOOP_LIMIT",
  "JOB_BUDGET_OVER_AFTER_WORK", "RUN_BUDGET_EXHAUSTED_AFTER_ACTION", "STOPPED_AFTER_WORK", "TEAM_RULES_UNREADABLE", "CONNECTOR_CAP_GONE", "HANDOFF_INCOMPLETE", "cost-limit-not-enforced"];
/** Codes whose sentence says of itself that money may have been spent. */
const SAYS_COST = ["JOB_BUDGET_EXHAUSTED", "RUN_BUDGET_EXHAUSTED", "ACTION_OVER_BUDGET", "RUN_COST_SHARE", "SPEND_BUDGET_UNREADABLE", "RUN_BUDGET_UNREADABLE", "STOP_UNREADABLE", "SPEND_UNAVAILABLE",
  "SPEND_OUTCOME_UNKNOWN", "RUN_LOOP_LIMIT", "JOB_BUDGET_OVER_AFTER_WORK", "RUN_BUDGET_EXHAUSTED_AFTER_ACTION", "STOPPED_AFTER_WORK", "cost-limit-not-enforced"];

describe("the sentence of a reason", () => {
  it.each(LOCALES)("every code has one in %s, with its values filled in", locale => {
    applyLocale(locale);
    const t = makeT(locale);
    for (const code of CODES) {
      const { said } = saidText("raw", { code, params }, t);
      expect(said, code).not.toBe(t("refusal.general"));
      expect(said, code).not.toMatch(/[{}]|refusal\./);
    }
    const own = Object.keys(MESSAGES.en).filter(key => key.startsWith("refusal."));
    expect(own.length).toBeGreaterThan(30);
    if (locale !== "en") expect(own.filter(key => t(key) === en(key))).toEqual([]);
  });
  it("keeps the small places of an amount: a limit to raise is never rounded down", () => {
    const { said, detail } = saidText("raw", { code: "RUN_LIMIT_TOO_SMALL", params }, en);
    expect(said).toBe("The limit of this run, $0.50, is too small. This call can cost up to $0.75, and $0.10 is left for it. Set the limit to at least $1.234567.");
    expect(detail).toBeUndefined();
  });
  it("says whose limit it is only when the server does", () => {
    expect(saidText("raw", { code: "SPEND_STOPPED", params: { scope: "company" } }, en).said).toBe("A spending limit was reached. It is the limit of the company.");
    for (const scope of [undefined, "constructor", 5]) expect(saidText("raw", { code: "SPEND_STOPPED", params: { scope } }, en).said).toBe("A spending limit was reached.");
    expect(saidText("raw", { code: "SCOPE_STOPPED", params: { scope: "company" } }, en).said).not.toContain("limit");
  });
  it("tells a job's money from its other limits", () => {
    expect(saidText("raw", { code: "JOB_BUDGET_EXHAUSTED", params: { limit: "usd" } }, en)).toEqual({ said: en("refusal.budgetUsed"), detail: "raw" });
    for (const limit of ["steps", undefined]) expect(saidText("raw", { code: "JOB_BUDGET_EXHAUSTED", params: { limit } }, en).said).toBe(en("refusal.jobLimit"));
  });
  it("shows the server's words for what it does not know, and never guesses, fails or stays empty", () => {
    const general = { said: "The server’s message:", detail: "raw" };
    const odd = [undefined, null, 5, "SCOPE_STOPPED", [], {}, { code: 7 }, { code: "" }, { code: "NEW_ONE", params: {} }, { code: "constructor" }, { code: "__proto__" }, { code: "RUN_WAITS" },
      { code: "RUN_LIMIT_TOO_SMALL" }, { code: "RUN_LIMIT_TOO_SMALL", params: { ...params, leftUsd: "0.1" } }, { code: "RUN_COST_SHARE", params: { ...params, percent: Number.NaN } }, { code: "AGENT_LOCKED", params: { agent: "" } }, { code: "STEP_FAILURES", params: null }];
    for (const reason of odd) expect(saidText("raw", reason, en), JSON.stringify(reason)).toEqual(general);
    for (const text of [undefined, "", "  "]) expect(saidText(text, null, en)).toEqual({ said: "There is no clear answer from the server." });
    expect(saidText("raw", { code: "SCOPE_STOPPED" }, en).said).toBe(en("refusal.globalStop"));
  });
  it("a name cannot turn the sentence around it, and a secret is not shown", () => {
    expect(saidText("raw", { code: "AGENT_LOCKED", params: { agent: "a‮b" } }, en).said).toContain("“⁨ab⁩”");
    const secret = "k".repeat(40);
    expect(JSON.stringify(saidText(`Bearer ${secret}`, null, en))).not.toContain(secret);
  });
  // Where it is not certain that nothing was charged, nobody says so.
  it("never says of an uncertain call that it was not sent or not paid", () => {
    const { said, detail } = saidText("Provider spend blocked: duplicate", { code: "SPEND_OUTCOME_UNKNOWN", params: {} }, en);
    expect(said).toContain("It may already have been charged");
    expect(detail).toContain("duplicate");
    for (const key of Object.keys(MESSAGES.en).filter(k => k.startsWith("refusal.") && k !== "refusal.callNotSent" && k !== "refusal.callNotPlaced"))
      expect(en(key), key).not.toMatch(/not sent|nothing (more )?was|not (been )?charged|free of charge/i);
  });
});

describe("work before the refusal that may have cost money", () => {
  it.each(LOCALES)("is said once, behind every sentence and above an unknown text, in %s", locale => {
    applyLocale(locale);
    const t = makeT(locale), before = t("refusal.paidBefore");
    for (const code of CODES) {
      const plain = saidText("raw", { code, params }, t).said, said = saidText("raw", { code, params: { ...params, mayHaveCost: 1 } }, t).said;
      expect(said, code).toBe(SAYS_COST.includes(code) ? plain : `${plain}${plain.endsWith("。") ? "" : " "}${before}`);
    }
    for (const code of ["NEW_ONE", "RUN_LIMIT_TOO_SMALL"]) {
      const { said, detail } = saidText("raw", { code, params: { mayHaveCost: 1 } }, t);
      expect([said.startsWith(before), said.endsWith(t("refusal.general")), detail]).toEqual([true, true, "raw"]);
    }
  });
  it("the answer of an earlier model is read from a real refusal; an older server or an odd value gives none", async () => {
    const answer = async (stoppedAnswer: unknown) => refusal.stoppedAnswer(await refused(409, { error: "x", code: "SCOPE_STOPPED", stoppedAnswer }));
    expect(await answer({ text: "Early", provider: "A", model: "small" })).toEqual({ text: "Early", by: "A · small" });
    expect(await answer({ text: "Early", provider: 5 })).toEqual({ text: "Early", by: "" });
    expect(await answer({ text: "Early", model: "small", failed: true })).toEqual({ text: "Early", by: "small", failed: true });
    expect(await answer({ text: "Early", failed: "yes" })).toEqual({ text: "Early", by: "" });
    for (const odd of [undefined, null, "x", {}, { text: 5 }, { text: "  " }]) expect(await answer(odd)).toBeNull();
    for (const e of [null, undefined, new Error("x"), new ApiError(409, "x")]) expect(refusal.stoppedAnswer(e)).toBeNull();
  });
  it("nobody is invited to repeat work that ran", () => {
    for (const code of ["JOB_BUDGET_OVER_AFTER_WORK", "RUN_BUDGET_EXHAUSTED_AFTER_ACTION", "STOPPED_AFTER_WORK"]) {
      const { said, detail } = saidText("raw", { code, params: { mayHaveCost: 1 } }, en);
      expect(said, code).toContain("may have cost money");
      expect(said, code).not.toMatch(/try again|then start|not run/i);
      expect(detail).toBe("raw");
    }
  });
  it("a refused request says it too, also with a code nobody here knows, and in the panel of the Stop", async () => {
    const body = { error: "x", errorReason: { code: "NEW_ONE", params: { mayHaveCost: 1 } } };
    expect(saidError(await refused(409, body), en)).toEqual({ said: `${en("refusal.paidBefore")} ${en("refusal.general")}`, detail: "409 · x" });
    expect(saidReason(body, "x", en)?.said).toContain(en("refusal.paidBefore"));
    expect(saidError(await refused(402, { error: "x", code: "SPEND_STOPPED", errorReason: { code: "SPEND_HALTED", params: { mayHaveCost: 1 } } }), en).said).toBe(`${en("refusal.halted")} ${en("refusal.paidBefore")}`);
  });
});

describe("a refused request", () => {
  it("speaks by its reason, whatever the status is", async () => {
    const body = { error: "Provider spend blocked: price-unknown", code: "SPEND_PRICE_UNKNOWN", errorReason: { code: "SPEND_PRICE_UNKNOWN", params: {} } };
    expect(saidError(await refused(422, body), en)).toEqual({ said: en("refusal.price") });
    expect(saidError(await refused(500, { error: "Internal server error", code: "SPEND_OUTCOME_UNKNOWN", errorReason: { code: "SPEND_OUTCOME_UNKNOWN", params: {} } }), en))
      .toEqual({ said: en("refusal.outcomeUnknown"), detail: "500 · Internal server error" });
  });
  it("the reason tells a lock, support or an unread state from the global Stop, although the code is the same", async () => {
    for (const [code, key] of [["STOPPED_BY_SUPPORT", "support"], ["STOP_UNREADABLE", "unreadable"], ["SCOPE_STOPPED", "globalStop"]])
      expect(saidError(await refused(409, { error: "x", code: "SCOPE_STOPPED", errorReason: { code, params: {} } }), en).said).toBe(en(`refusal.${key}`));
    // An older server sends the code alone: it does not say which of them it was.
    expect(saidError(await refused(409, { error: "Agent \"Ada\" is locked", code: "SCOPE_STOPPED" }), en)).toEqual({ said: en("refusal.general"), detail: "409 · Agent \"Ada\" is locked" });
  });
  it("the chat's own SPEND_ codes have a sentence without a reason", async () => {
    for (const [code, key] of [["SPEND_COMPANY_NEEDED", "company"], ["SPEND_COMPANY_INACTIVE", "company"], ["SPEND_COMPANY_UNKNOWN", "company"], ["SPEND_COST_WAITING", "costWaiting"], ["SPEND_PRICE_UNKNOWN", "price"], ["SPEND_BUDGET_UNREADABLE", "unreadable"], ["SPEND_HALTED", "halted"], ["SPEND_UNAVAILABLE", "unreadable"]])
      expect(saidError(await refused(409, { error: "raw", code }), en), code).toEqual({ said: en(`refusal.${key}`) });
    expect(saidError(await refused(402, { error: "Spend limit reached", code: "SPEND_STOPPED", details: { scope: "tenant" } }), en).said).toBe("A spending limit was reached. It is the limit of the whole workspace.");
  });
  it("an older or a newer server: a general sentence and the text", async () => {
    for (const body of [{ error: "Not allowed" }, { error: "Not allowed", code: "OTHER" }, { message: "Not allowed" }, { error: "Not allowed", errorReason: null }, { error: "Not allowed", errorReason: { code: "NEW_ONE" }, code: "SPEND_HALTED" }])
      expect(saidError(await refused(403, body), en)).toEqual({ said: "The server’s message:", detail: "403 · Not allowed" });
  });
  it("an answer without words is not called the server's message", async () => {
    for (const body of [undefined, null, {}]) expect(saidError(await refused(502, body), en)).toEqual({ said: en("refusal.noWords"), detail: "502" });
    expect(saidError(new ApiError(408, "Timed out"), en)).toEqual({ said: en("refusal.noWords"), detail: "408 · Timed out" });
  });
  it("sentences this app already had stay, and what is no answer of a server stays as it was", async () => {
    expect(saidError(await refused(409, { error: "raw", code: "REQUEST_RESULT_GONE" }), en)).toEqual({ said: en("paid.before") });
    expect(saidError(new SaidError("Ours"), en)).toEqual({ said: "Ours" });
    expect(saidError(new Error("Something of ours"), en)).toEqual({ said: "Error: Something of ours" });
    expect(saidError(new ApiError(0, "Invalid API URL"), en)).toEqual({ said: "Invalid API URL" });
    expect(saidError(new DirectApiError("openai", 401, "bad key"), en)).toEqual({ said: "The provider’s message:", detail: "401 · bad key" });
    expect(saidError(new DirectApiError("openai", 502, ""), en)).toEqual({ said: "There is no clear answer from the provider.", detail: "502" });
  });
  it("a request without a whole answer is neither sent nor unsent: it says that this is not certain", async () => {
    const cut = (words: string) => directChat("openai", randomUUID(), "m", "q", { fetchImpl: async () => { throw new TypeError(words); } }).then(() => { throw Error("answered"); }, e => e);
    const ends = [new TypeError("Failed to fetch"), new TypeError("Load failed"), new TypeError("Load failed (api.example.invalid)"), new TypeError("NetworkError when attempting to fetch resource."), "API request failed",
      new Error("API request timed out"), new Error("API stream failed"), new DOMException("signal timed out", "TimeoutError"), await cut("Load failed")];
    for (const e of ends) expect(saidError(e, en), String(e)).toEqual({ said: en("refusal.noAnswer") });
    expect(en("refusal.noAnswer")).toMatch(/not certain whether the request arrived/);
    // The words this app's host uses, and no others.
    const host = readFileSync(new URL("../../src-tauri/src/api_proxy.rs", import.meta.url), "utf8");
    for (const words of ["API request failed", "API request timed out", "API stream failed", "API stream timed out", "API response failed", "API response too large"]) {
      expect(host).toContain(`"${words}"`);
      expect(isNoAnswer(new Error(words)), words).toBe(true);
    }
    for (const e of [new Error("Couldn't: Failed to fetch"), new ApiError(503, "Failed to fetch"), new DirectApiError("openai", 500, "fetch failed"), undefined, null]) expect(isNoAnswer(e), String(e)).toBe(false);
  });
  it("a sign-in that could not be saved here is not called the server's silence", () => {
    expect(saidError(new AuthenticationPersistenceError(503, "Unable to persist refreshed session"), en)).toEqual({ said: en("refusal.sessionNotSaved") });
  });
  it("names the place where the key is kept: the workspace on the web, not this app", () => {
    for (const key of ["refusal.key", "refusal.memberKey"]) expect(en(key)).toContain("in the settings of your workspace on the web");
  });
  it("says nothing of a body without a known reason", () => {
    for (const body of [null, "x", {}, { errorReason: { code: "NEW_ONE" } }]) expect(saidReason(body, "raw", en)).toBeNull();
  });
});

describe("the results of a compare", () => {
  const source = ts.createSourceFile("ui.ts", readFileSync(new URL("../ui.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
  const part = (name: string) => source.statements.find(n => (ts.isFunctionDeclaration(n) && n.name?.text === name) || (ts.isVariableStatement(n) && n.getText(source).startsWith(`const ${name} =`)))!.getText(source);
  interface N { cls: string; text: string; kids: N[]; append(...kids: N[]): void; setAttribute(): void; addEventListener(): void }
  const node = (_tag: string, cls = "", text = ""): N => ({ cls, text, kids: [], append(...kids) { this.kids.push(...kids); }, setAttribute() {}, addEventListener() {} });
  const all = (n: N): N[] => [n, ...n.kids.flatMap(all)];
  const page = runInNewContext(ts.transpileModule(`${["saidNodes", "renderCompareAnswer", "renderErrorCard", "renderCompareInspector", "renderStoppedAnswer"].map(part).join("\n")}\n({ renderCompareAnswer, renderErrorCard, renderCompareInspector, renderStoppedAnswer });`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, {
    ...refusal, formatUsd, makeT, getLocale: () => "en", icon: () => node("i"), speakButton: () => null, chipBlock: () => node("div"), el: node, document: { createTextNode: (text: string) => node("#", "", text) },
  });
  const draw = (session: unknown) => { const scroll = node("section"); page.renderCompareAnswer(scroll, toCompareView(session), en); return all(scroll); };
  const texts = (nodes: N[]) => nodes.map(n => n.text).filter(Boolean);
  const mm = { perModel: [{ provider: "A", model: "a", answer: "yes", costUsd: 0.1 }], finalAnswer: "yes", synthesisParsed: true, failed: [] as object[] };

  it("a failed model says why, or shows the server's text small", () => {
    const failed = [{ provider: "B", model: "b", error: "Candidate model call failed", errorReason: { code: "MEMBER_KEY_NEEDED", params: {} } }, { provider: "C", model: "c", error: "raw text" }, { provider: "D", model: "d" }];
    const nodes = draw({ status: "COMPLETED", findings: { multiModel: { ...mm, failed } } });
    expect(texts(nodes)).toEqual(expect.arrayContaining([en("refusal.memberKey"), en("refusal.general"), en("refusal.noWords")]));
    expect(nodes.filter(n => n.cls === "said-detail").map(n => n.text)).toEqual(["raw text"]);
  });
  it("a synthesis that was refused says why beside the answer, and stays silent without a reason", () => {
    const why = { synthesizerError: "Provider spend blocked: halted", synthesizerErrorReason: { code: "SPEND_HALTED", params: {} } };
    expect(texts(draw({ status: "COMPLETED", findings: { multiModel: { ...mm, ...why } } }))).toContain(en("refusal.halted"));
    expect(texts(draw({ status: "COMPLETED", findings: { multiModel: { ...mm, synthesizerError: "raw" } } })).join(" ")).not.toMatch(/raw|message/);
  });
  it("a failed compare: its reason, the reason of its synthesis, or the text", () => {
    const view = (session: unknown) => compareFailure(toCompareView(session), en);
    expect(view({ status: "FAILED", error: "x", errorReason: { code: "SCOPE_STOPPED", params: {} } })).toEqual({ said: en("refusal.globalStop") });
    expect(view({ status: "FAILED", error: "All 2 failed", errorReason: { code: "COMPARE_ALL_FAILED", params: { count: 2 } } })).toEqual({ said: en("refusal.general"), detail: "All 2 failed" });
    expect(view({ status: "FAILED", error: "x", errorReason: null, findings: { multiModel: { synthesisStatus: "invalid_structured", synthesizerErrorReason: { code: "SPEND_HALTED" } } } })).toEqual({ said: en("refusal.halted") });
    expect(view({ status: "FAILED" })).toEqual({ said: en("chat.empty") });
    // A synthesis that could not be read, without a text: ours is not shown as the server's.
    expect(view({ status: "FAILED", findings: { multiModel: { synthesisStatus: "invalid_structured" } } })).toEqual({ said: en("chat.empty") });
    const label = (status: string) => compareStatus(toCompareView({ status }), en);
    expect(["FAILED", "CANCELLED", "TIMED_OUT"].map(label)).toEqual(["No final answer", "Cancelled", "No final answer"]);
    // Cancelled here: our own words, whatever the server had written.
    expect(view({ status: "CANCELLED", error: "Cancelled.", errorReason: { code: "SPEND_HALTED" } })).toEqual({ said: "Cancelled." });
  });
  it("the answer of an earlier model carries its mark and the warning, never the label of a final answer", () => {
    const scroll = node("section");
    page.renderStoppedAnswer(scroll, { text: "Early", by: "A · small" }, en);
    expect(texts(all(scroll))).toEqual([en("refusal.stoppedAnswer"), en("refusal.stoppedAnswerNote"), "Early", "A · small"]);
  });
  it("of a further model that failed it says that, and not that the work was stopped", () => {
    const scroll = node("section"), answer = { text: "Early", by: "A · small", failed: true as const };
    page.renderStoppedAnswer(scroll, answer, en);
    expect(texts(all(scroll))).toEqual([en("refusal.stoppedAnswer"), en("refusal.failedAnswerNote"), "Early", "A · small"]);
    expect(refusal.stoppedText(answer, en)).toBe(`${en("refusal.stoppedAnswer")} (A · small)\n${en("refusal.failedAnswerNote")}\n\nEarly`);
    expect(en("refusal.failedAnswerNote")).toMatch(/failed.*may have cost money/);
  });
  it("the error card puts the server's text below the sentence", () => {
    const scroll = node("section");
    page.renderErrorCard(scroll, "Said", undefined, "raw");
    const words = all(scroll).find(n => n.cls === "st-text")!;
    expect([words.text, words.kids.map(k => [k.cls, k.text])]).toEqual(["Said", [["said-detail", "raw"]]]);
    expect(wholeText({ said: "Said", detail: "raw" })).toBe("Said raw");
  });
  it("the panel beside a compare without a result says the same as the card", () => {
    const body = node("aside");
    page.renderCompareInspector(body, toCompareView({ status: "FAILED", error: "raw", errorReason: { code: "NEW_ONE" } }), en);
    expect(texts(all(body))).toEqual([en("refusal.general"), "raw"]);
  });
});

it("the company page: what could not be loaded, why, and the server's text small below", async () => {
  const source = ts.createSourceFile("ui.ts", readFileSync(new URL("../ui.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
  const parts: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isVariableStatement(n) && ["renderCompany", "loadCompany"].includes(n.declarationList.declarations[0].name.getText(source))) parts.push(n.getText(source));
    ts.forEachChild(n, visit);
  };
  visit(source);
  const drawn = async (error: unknown) => {
    const texts: string[] = [];
    const el = (_tag: string, cls: string, text: string) => { if (cls !== "company-empty") texts.push(text); return { append() {} }; };
    await runInNewContext(ts.transpileModule(`${parts.join("\n")}\nloadCompany();`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, {
      ...refusal, el, t: en, isolated: (text: string) => text, clearLocation() {}, cloudBox: { append() {}, replaceChildren() {} }, cfg: {}, deps: {},
      listCompanies: async () => { throw error; }, listScheduledPipelines: async () => null, toCompanyViews: () => [], toJobViews: () => [],
    });
    return texts;
  };
  expect(parts).toHaveLength(2);
  expect(await drawn(await refused(409, { error: "raw", errorReason: { code: "SCOPE_STOPPED", params: {} } }))).toEqual([`Couldn't load companies: ${en("refusal.globalStop")}`]);
  expect(await drawn(await refused(500, { error: "raw" }))).toEqual(["Couldn't load companies: The server’s message:", "500 · raw"]);
});
