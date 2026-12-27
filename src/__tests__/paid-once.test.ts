import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, apiFetch, cascade, startCompare } from "../client";
import { advanceBuilder } from "../company-builder";
import type { Config } from "../config";
import { createHostFetch } from "../host-api";
import { startRunWithConsent } from "../run-cost-consent";
import { withinRequestBudget } from "../request-budget";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const cfg: Config = { apiUrl: "https://host/api/v1", token: "t" };
const answer = (status: number, body: unknown, replayed = false) =>
  new Response(JSON.stringify(body), { status, headers: replayed ? { "Idempotency-Replayed": "true" } : {} });
const net = vi.fn();
const once = () => net.mock.calls.map(([url]) => new URL(String(url)).searchParams.get("once"));
const ask = (prompt: string, signal?: AbortSignal) => cascade(cfg, { prompt }, { fetchImpl: net, signal });
const lost = () => Promise.reject(new TypeError("Failed to fetch"));

beforeEach(() => { vi.useFakeTimers(); net.mockReset(); });
afterEach(() => { vi.useRealTimers(); });

describe("one press is paid once", () => {
  it("every request that costs money carries an id, others carry none", async () => {
    net.mockImplementation(async () => answer(200, { id: "s", status: "PENDING", sessionId: "build_1" }));
    await startCompare(cfg, { companyId: "c", query: "q" }, { fetchImpl: net });
    await startCompare(cfg, { companyId: "c", query: "q", selections: [] }, { fetchImpl: net });
    await ask("q");
    await advanceBuilder({ cfg, fetchImpl: net }, new AbortController().signal, () => true, "a shop for tea").catch(() => null);
    expect(once()).toHaveLength(4);
    for (const id of once()) expect(id).toMatch(UUID);
    expect(new Set(once()).size).toBe(4);
    net.mockClear();
    await apiFetch("/users/me", { cfg, fetchImpl: net });
    expect(once()).toEqual([null]);
  });

  it("a press that never arrived: the refusal the server wrote down for the next one ends the id, so a yes to the cost is a new request", async () => {
    const asked = new Response(JSON.stringify({ error: "Approve the cost", code: "cost-consent-required" }), { status: 409, headers: { "Idempotency-Replayed": "false" } });
    net.mockImplementationOnce(lost).mockResolvedValueOnce(asked).mockImplementation(async () => answer(200, {}));
    await expect(ask("unsent")).rejects.toThrow();
    await expect(ask("unsent")).rejects.toMatchObject({ status: 409 });
    await ask("unsent");
    const [first, again, next] = once();
    expect(again).toBe(first);
    expect(next).not.toBe(first);
  });

  it.each([408, 499])("a proxy that gave up waiting (%i) is no answer", async status => {
    net.mockResolvedValueOnce(answer(status, {})).mockImplementation(async () => answer(200, {}));
    await expect(ask("unsent")).rejects.toThrow();
    await ask("unsent");
    expect(new Set(once()).size).toBe(1);
  });

  it("a playbook start: a lost answer keeps the id also with a newer yes; a refusal comes back as a result", async () => {
    const start = (costConsent?: object) => apiFetch("/pipelines/p/run", { cfg, fetchImpl: net, method: "POST", raw: true, paid: true, body: { input: {}, ...(costConsent ? { costConsent } : {}) } });
    const refusal = { error: "Newer price", code: "cost-consent-stale", details: { quote: { id: "q2" } } };
    net.mockImplementationOnce(lost).mockResolvedValueOnce(answer(409, refusal, true)).mockImplementation(async () => answer(201, { id: "run" }));
    await expect(start({ quoteId: "q1" })).rejects.toThrow("Failed to fetch");
    expect(await start()).toMatchObject({ status: 409, body: refusal });
    expect(await start({ quoteId: "q2" })).toMatchObject({ status: 200, body: { id: "run" } });
    const [first, again, next] = once();
    expect(again).toBe(first);
    expect(next).not.toBe(first);
  });

  it.each(["REQUEST_RESULT_GONE", "REQUEST_OUTCOME_UNKNOWN"])("a playbook start answered with %s is unknown, not refused", async code => {
    const validUntil = new Date(Date.now() + 600_000).toISOString();
    const quote = { version: "run-cost-quote.v1", pipelineId: "p", status: "unbounded", upperBoundUsd: null, taskBudgetUsd: null, enforcedBy: null, unverifiedReasons: [], quoteId: "a".repeat(64), validUntil };
    net.mockImplementation(async (url: string) => url.includes("cost-quote") ? answer(200, { quote, consentRequired: false }) : answer(409, { error: "x", code }));
    expect(await startRunWithConsent({ cfg, fetchImpl: net, pipelineId: "p", ask: async () => null })).toEqual({ status: "failed", httpStatus: 0 });
  });
  it("a start refused after work that may have cost money is unknown too, never \"nothing was started\"", async () => {
    const validUntil = new Date(Date.now() + 600_000).toISOString();
    const quote = { version: "run-cost-quote.v1", pipelineId: "p", status: "unbounded", upperBoundUsd: null, taskBudgetUsd: null, enforcedBy: null, unverifiedReasons: [], quoteId: "a".repeat(64), validUntil };
    for (const [params, httpStatus] of [[{ mayHaveCost: 1 }, 0], [{}, 409]] as const) {
      net.mockImplementation(async (url: string) => url.includes("cost-quote") ? answer(200, { quote, consentRequired: false }) : answer(409, { error: "x", errorReason: { code: "SCOPE_STOPPED", params } }));
      expect(await startRunWithConsent({ cfg, fetchImpl: net, pipelineId: "p", ask: async () => null })).toEqual({ status: "failed", httpStatus });
    }
  });

  it("the connection broke: the next press asks for the same work, a press after the answer is new", async () => {
    net.mockImplementationOnce(lost).mockImplementation(async () => answer(200, { answer: "42" }));
    await expect(ask("a")).rejects.toThrow("Failed to fetch");
    await ask("other");
    await ask("a");
    await ask("a");
    const [first, other, again, next] = once();
    expect(again).toBe(first);
    expect(new Set([first, other, next]).size).toBe(3);
  });

  it("the time ran out while the server was working: the next press asks for the same work", async () => {
    net.mockImplementationOnce(() => new Promise(() => undefined)).mockImplementation(async () => answer(200, { answer: "42" }));
    const first = withinRequestBudget(() => ask("slow"), { timeoutMs: 1_000 }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await first).toMatchObject({ name: "TimeoutError" });
    await ask("slow");
    expect(new Set(once()).size).toBe(1);
  });

  it("still running: asked again with the same id; Stop ends the waiting", async () => {
    net.mockImplementation(async () => answer(409, { error: "x", code: "REQUEST_RUNNING" }));
    const stop = new AbortController();
    const pending = ask("long", stop.signal).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(once()).toHaveLength(3);
    stop.abort();
    expect(await pending).toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(once()).toHaveLength(3);
    net.mockImplementation(async () => answer(200, { answer: "42" }));
    await ask("long");
    expect(new Set(once()).size).toBe(1);
  });

  it("after a lost answer a refusal from before the work keeps the id, the end of the work gives it up", async () => {
    net.mockImplementationOnce(lost).mockResolvedValueOnce(answer(429, { error: "Too many" })).mockResolvedValueOnce(answer(409, { error: "x", code: "REQUEST_RESULT_GONE" }))
      .mockImplementation(async () => answer(200, {}));
    await expect(ask("k")).rejects.toThrow();
    await expect(ask("k")).rejects.toMatchObject({ status: 429 });
    const gone = await ask("k").catch((e: unknown) => e) as ApiError;
    expect(gone.message).toMatch(/^This request was already sent once and may have been paid/);
    await ask("k");
    const ids = once();
    expect(new Set(ids.slice(0, 3)).size).toBe(1);
    expect(ids[3]).not.toBe(ids[0]);
  });

  it("the native host gets the id in the path and passes on that an answer is the first one", async () => {
    const invoke = vi.fn(async (_command: string, _args?: Record<string, unknown>) => ({ status: 422, statusText: "", headers: { "idempotency-replayed": "true" }, body: '{"error":"No"}' }));
    const error = await cascade(cfg, { prompt: "native" }, { fetchImpl: createHostFetch(cfg.apiUrl, { invoke })! }).catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 422, replayed: true });
    expect(JSON.stringify(invoke.mock.calls[0])).toMatch(/"path":"\/research\/cascade\?once=[0-9a-f-]{36}"/);
  });
});
