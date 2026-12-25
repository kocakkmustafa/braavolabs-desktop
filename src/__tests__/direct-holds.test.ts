import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { cascade } from "../client";
import { directChat, type DirectProvider } from "../direct";
import { HELD_OUTPUT_TOKENS, spendHoldsEnabled, spendRefusal, withSpendHold } from "../direct-holds";

const cfg = () => ({ apiUrl: "https://braavolabs.com/api/v1", token: "tok", refreshToken: "r" }) as never;
const reply = (status: number, body: unknown) => ({ status, ok: status < 400, statusText: "", json: async () => body, headers: { get: () => null } });
type Step = { status: number; body?: unknown } | "throw";
const OK = { content: [{ type: "text", text: "hi" }], model: "claude-sonnet-5-5", usage: { input_tokens: 12, output_tokens: 3 } };

/** The platform answers `reserve` in order (the last one repeats); closes answer `close`. */
function setup(o: { reserve?: Step[]; close?: Step[]; provider?: Step; companyId?: string; signal?: AbortSignal; name?: DirectProvider; model?: string } = {}) {
  const log: { path: string; body: any }[] = [], sent: any[] = [];
  const reserve = [...(o.reserve ?? [{ status: 201, body: { status: "reserved", maximumMicros: "9" } }])], close = [...(o.close ?? [{ status: 200, body: {} }])];
  const next = (steps: Step[]) => { const s = steps.length > 1 ? steps.shift()! : steps[0]; if (s === "throw") throw new Error("offline"); return reply(s.status, s.body ?? {}); };
  const fetchImpl = async (url: string, init: any) => {
    const path = new URL(url).pathname.replace("/api/v1", "");
    log.push({ path, body: JSON.parse(init.body) });
    return next(path === "/spend/session-holds" ? reserve : close);
  };
  const apiKey = randomUUID(), model = o.model ?? "claude-sonnet-5-5", name = o.name ?? "anthropic";
  const provider = async (_url: string, init: any) => { sent.push(JSON.parse(init.body)); const p = o.provider ?? { status: 200, body: OK }; if (p === "throw") throw new Error("socket"); return reply(p.status, p.body); };
  const run = () => withSpendHold({ cfg: cfg(), companyId: o.companyId, provider: name, model, question: "merhaba ş", signal: o.signal, fetchImpl: fetchImpl as never, wait: async () => {} },
    maxOutputTokens => directChat(name, apiKey, model, "merhaba ş", { fetchImpl: provider, maxOutputTokens }));
  return { run, log, sent, paths: () => log.map(l => l.path.replace(/desktop\.[0-9a-f-]+/, "ID")), apiKey };
}
afterEach(() => vi.unstubAllEnvs());
/** The bookkeeping runs beside the answer: let it finish before looking. */
const idle = () => new Promise(resolve => setTimeout(resolve, 20));

it("ships OFF", () => {
  expect(spendHoldsEnabled()).toBe(false);
  vi.stubEnv("VITE_BRAAVO_MAL01_HOLDS", "1");
  expect(spendHoldsEnabled()).toBe(true);
});

it("reserves before the send, sends once with the reserved limit, and settles with the counted tokens", async () => {
  const s = setup({ companyId: "c1" });
  expect((await s.run()).content).toBe("hi"); await idle();
  expect(s.paths()).toEqual(["/spend/session-holds", "/spend/session-holds/ID/settle"]);
  const hold = s.log[0].body;
  expect(hold).toMatchObject({ version: "session-hold.v1", companyId: "c1", provider: "ANTHROPIC", model: "claude-sonnet-5-5", messageCount: 1, maxOutputTokens: HELD_OUTPUT_TOKENS });
  expect(hold.inputBytes).toBe(Buffer.byteLength(JSON.stringify(s.sent[0].messages)));
  expect(s.sent).toHaveLength(1);
  expect(s.sent[0].max_tokens).toBe(HELD_OUTPUT_TOKENS);
  expect(s.log[1].body).toEqual({ hold, inputTokens: 12, outputTokens: 3 });
  // Neither the text nor the key leaves for the platform.
  expect(JSON.stringify(s.log)).not.toContain("merhaba");
  expect(JSON.stringify(s.log)).not.toContain(s.apiKey);
});

it.each([
  [{ status: 200, body: { status: "refused", reason: "budget" } }, "budget"], [{ status: 200, body: { status: "refused", reason: "halted" } }, "budget"],
  [{ status: 200, body: { status: "refused", reason: "company-needed" } }, "company"], [{ status: 404, body: { status: "unknown-scope" } }, "company"],
  [{ status: 200, body: { status: "refused", reason: "unpriced" } }, "unpriced"], [{ status: 200, body: { status: "refused", reason: "unknown-cost" } }, "waiting"],
  [{ status: 200, body: { status: "refused", reason: "open-limit" } }, "quota"], [{ status: 200, body: { status: "refused", reason: "constructor" } }, "unclear"],
  [{ status: 409, body: { status: "conflict" } }, "unclear"], [{ status: 200, body: {} }, "unclear"], [{ status: 403, body: { error: "no" } }, "unclear"],
] as [Step, string][])("does not send without a clear yes: %j", async (step, code) => {
  const s = setup({ reserve: [step] });
  await expect(s.run()).rejects.toMatchObject({ name: "HoldRefused", code });
  expect(s.sent).toEqual([]);
  expect(s.paths()).toEqual(["/spend/session-holds"]);
});

it("asks once more under the same id after a lost answer, and takes a reservation back that may exist", async () => {
  const again = setup({ reserve: ["throw", { status: 201, body: { status: "reserved" } }] });
  await again.run();
  expect(again.log[1].body.callId).toBe(again.log[0].body.callId);
  expect(again.sent).toHaveLength(1);
  const gone = setup({ reserve: [{ status: 503 }], close: [{ status: 404 }, { status: 200 }] });
  await expect(gone.run()).rejects.toMatchObject({ code: "unclear" }); await idle();
  expect(gone.paths()).toEqual(["/spend/session-holds", "/spend/session-holds", "/spend/session-holds/ID/cancel", "/spend/session-holds/ID/cancel"]);
  expect(gone.sent).toEqual([]);
});

it("cancels only what was surely not billed; a cut call stays reserved", async () => {
  for (const status of [401, 410]) {
    const refused = setup({ provider: { status, body: { error: { message: "bad" } } } });
    await expect(refused.run()).rejects.toMatchObject({ status }); await idle();
    expect(refused.paths().at(-1)).toBe("/spend/session-holds/ID/cancel");
  }
  for (const provider of [{ status: 500, body: {} }, { status: 408, body: {} }, "throw"] as Step[]) {
    const s = setup({ provider });
    await expect(s.run()).rejects.toThrow(); await idle();
    expect(s.paths()).toEqual(["/spend/session-holds"]);
  }
  for (const body of [{ ...OK, usage: undefined }, { ...OK, usage: { input_tokens: 0, output_tokens: 3 } }, { ...OK, model: "claude-opus-5-5" }]) {
    const s = setup({ provider: { status: 200, body } });
    expect((await s.run()).content).toBe("hi"); await idle();
    expect(s.paths()).toEqual(["/spend/session-holds"]);
  }
  const dated = setup({ provider: { status: 200, body: { ...OK, model: "claude-sonnet-5-5-20260901" } } });
  await dated.run(); await idle();
  expect(dated.paths().at(-1)).toBe("/spend/session-holds/ID/settle");
});

it("a lost close never loses the answer and is tried twice", async () => {
  const s = setup({ close: ["throw"] });
  expect((await s.run()).content).toBe("hi"); await idle();
  expect(s.paths()).toHaveLength(3);
});

it("without a budget the call is sent and reported, so a later budget knows it; an old server is not asked again", async () => {
  const s = setup({ companyId: "c1", reserve: [{ status: 200, body: { status: "not-required" } }], close: [{ status: 201, body: { status: "recorded" } }] });
  await s.run(); await idle();
  expect(s.paths()).toEqual(["/spend/session-holds", "/spend/usage-reports"]);
  expect(s.log[1].body).toMatchObject({ version: "client-usage-report.v1", callId: s.log[0].body.callId, route: "tenant-key", provider: "ANTHROPIC", inputTokens: 12, outputTokens: 3, scope: { companyId: "c1" } });
  const noCompany = setup({ reserve: [{ status: 200, body: { status: "not-required" } }] });
  await noCompany.run(); await idle();
  expect(noCompany.paths()).toEqual(["/spend/session-holds"]);
  const old = setup({ companyId: "c1", reserve: [{ status: 404, body: { error: "Not found" } }] });
  expect((await old.run()).content).toBe("hi"); await idle();
  expect(old.paths()).toEqual(["/spend/session-holds"]);
});

it("the answer does not wait for the bookkeeping, and Stop during it loses nothing", async () => {
  const c = new AbortController(), paths: string[] = [];
  let finish = () => {};
  const fetchImpl = async (url: string) => {
    paths.push(new URL(url).pathname);
    if (paths.length === 1) return reply(201, { status: "reserved" });
    await new Promise<void>(resolve => { finish = resolve; });
    return reply(200, {});
  };
  const out = await withSpendHold({ cfg: cfg(), provider: "anthropic", model: "claude-sonnet-5-5", question: "q", signal: c.signal, fetchImpl: fetchImpl as never },
    async () => ({ content: "hi", model: "claude-sonnet-5-5", provider: "anthropic", usage: { inputTokens: 1, outputTokens: 1 } }));
  expect(out.content).toBe("hi");
  c.abort(); await idle();
  expect(paths.at(-1)).toMatch(/\/settle$/);
  finish();
});

it("stopped while it reserves: nothing is sent and the reservation is taken back", async () => {
  const c = new AbortController(), paths: string[] = [], send = vi.fn();
  const fetchImpl = async (url: string) => { paths.push(new URL(url).pathname); c.abort(); return reply(paths.length === 1 ? 201 : 200, { status: "reserved" }); };
  await expect(withSpendHold({ cfg: cfg(), provider: "groq", model: "m", question: "q", signal: c.signal, fetchImpl: fetchImpl as never, wait: async () => {} }, send)).rejects.toMatchObject({ name: "AbortError" });
  expect(send).not.toHaveBeenCalled();
  expect(paths.at(-1)).toMatch(/\/cancel$/);
});

it("without a budget a cut call is written down with unknown counts, a refused one is not", async () => {
  const free = { companyId: "c1", reserve: [{ status: 200, body: { status: "not-required" } }] as Step[], close: [{ status: 201 }] as Step[] };
  const cut = setup({ ...free, provider: { status: 500, body: {} } });
  await expect(cut.run()).rejects.toThrow(); await idle();
  expect(cut.log[1]).toMatchObject({ path: "/spend/usage-reports", body: { model: "claude-sonnet-5-5", inputTokens: null, outputTokens: null } });
  const refused = setup({ ...free, provider: { status: 401, body: {} } });
  await expect(refused.run()).rejects.toThrow(); await idle();
  expect(refused.paths()).toEqual(["/spend/session-holds"]);
});

it("keeps the reservation when tokens may have been made or another price may apply", async () => {
  const limit = setup({ provider: { status: 400, body: { error: { message: "max_tokens or model output limit was reached" } } } });
  await expect(limit.run()).rejects.toMatchObject({ status: 400 }); await idle();
  expect(limit.paths()).toEqual(["/spend/session-holds"]);
  for (const served of ["gpt-4o-2024-05-13", "gpt-4o-mini"]) {
    const s = setup({ name: "openai", model: "gpt-4o", provider: { status: 200, body: { choices: [{ message: { content: "ok" } }], model: served, usage: { prompt_tokens: 9, completion_tokens: 2 } } } });
    await s.run(); await idle();
    expect(s.paths(), served).toEqual(["/spend/session-holds"]);
  }
});

it("takes the reservation back when a proxy refuses with a page that is no JSON", async () => {
  const page = async () => ({ status: 413, ok: false, statusText: "Too large", json: async () => { throw new SyntaxError("<html>"); }, headers: { get: () => null } });
  await expect(directChat("anthropic", randomUUID(), "m", "q", { fetchImpl: page as never, maxOutputTokens: 5 })).rejects.toMatchObject({ name: "DirectApiError", status: 413 });
});

it("a 400 is free unless it says tokens were made or cannot be read", async () => {
  const long = setup({ provider: { status: 400, body: { error: { message: "input length and `max_tokens` exceed context limit" } } } });
  await expect(long.run()).rejects.toMatchObject({ status: 400 }); await idle();
  expect(long.paths().at(-1)).toBe("/spend/session-holds/ID/cancel");
  const cut = async () => ({ status: 400, ok: false, statusText: "", json: async () => { throw new Error("socket"); }, headers: { get: () => null } });
  await expect(directChat("openai", randomUUID(), "m", "q", { fetchImpl: cut as never, maxOutputTokens: 5 })).rejects.not.toMatchObject({ name: "DirectApiError" });
});

it("a plain 404 after a lost answer is no yes", async () => {
  const s = setup({ reserve: ["throw", { status: 404, body: { error: "Not found" } }] });
  await expect(s.run()).rejects.toMatchObject({ code: "unclear" }); await idle();
  expect(s.sent).toEqual([]);
  expect(s.paths().at(-1)).toBe("/spend/session-holds/ID/cancel");
});

it("stopped before the send: nothing is sent", async () => {
  const c = new AbortController(); c.abort();
  const s = setup({ signal: c.signal });
  await expect(s.run()).rejects.toMatchObject({ name: "AbortError" });
  expect(s.log).toEqual([]); expect(s.sent).toEqual([]);
});

it("the providers without a default limit get one only with a reservation", async () => {
  const body = { choices: [{ message: { content: "ok" } }], model: "gpt-4o-mini-2024-07-18", usage: { prompt_tokens: 9, completion_tokens: 2 } };
  const s = setup({ name: "openai", model: "gpt-4o-mini", provider: { status: 200, body } });
  expect(await s.run()).toMatchObject({ content: "ok", usage: { inputTokens: 9, outputTokens: 2 } });
  expect(s.sent[0].max_completion_tokens).toBe(HELD_OUTPUT_TOKENS);
  await idle(); // the dated name OpenAI answers with has the same price: settled
  expect(s.paths().at(-1)).toBe("/spend/session-holds/ID/settle");
  const plain: any[] = [];
  const out = await directChat("openai", randomUUID(), "gpt-4o-mini", "x", { fetchImpl: async (_u: string, init: any) => { plain.push(JSON.parse(init.body)); return reply(200, body); } });
  expect(plain).toEqual([{ model: "gpt-4o-mini", messages: [{ role: "user", content: "x" }] }]);
  expect(out).toEqual({ content: "ok", model: "gpt-4o-mini", provider: "openai" });
});

it("chat names a company only when it is given, and the two server refusals have a text", async () => {
  const bodies: any[] = [];
  const fetchImpl = async (_u: string, init: any) => { bodies.push(JSON.parse(init.body)); return reply(200, {}); };
  await cascade(cfg(), { prompt: "p" }, { fetchImpl });
  await cascade(cfg(), { prompt: "p", companyId: "c1" }, { fetchImpl });
  expect(bodies).toEqual([{ prompt: "p" }, { prompt: "p", companyId: "c1" }]);
  expect(["SPEND_COMPANY_NEEDED", "SPEND_COMPANY_UNKNOWN", "SPEND_STOPPED", "SPEND_COST_WAITING", "SPEND_PRICE_UNKNOWN", "OTHER", "constructor", undefined].map(spendRefusal))
    .toEqual(["company", "company", "budget", "waiting", "unpriced", null, null, null]);
});

it("the screen uses the reservation only behind the switch and only when signed in", () => {
  const ui = readFileSync(new URL("../ui.ts", import.meta.url), "utf8");
  expect(ui).toContain("const budgetCompany = spendHoldsEnabled() && !!cfg.token;");
  expect(ui).toMatch(/const res = budgetCompany\s+\? await withSpendHold\(/);
  expect(ui).toContain("budgetCompany && runCompanyId ? { ...request, companyId: runCompanyId } : request");
  expect(ui).toContain("const usageReports = cfg.token && usageReportsEnabled()");
});
