import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  QUOTE_TTL_MS, buildConsent, fetchRunCostQuote, formatUsdDecimal, isRunCostConsentEnabled, localizeDecimal, offerView,
  offerExpiresAt, parseQuoteAnswer, parseRunBudget, parseRunCostQuote, startRunWithConsent, type CostOffer, type RunCostQuote,
} from "../run-cost-consent";
import { offerHeadline, reasonText } from "../run-cost-consent-ui";
import { LOCALES, makeT } from "../i18n";

const ID = "a".repeat(64);
const ID2 = "b".repeat(64);
const verified = (over: Partial<RunCostQuote> = {}): RunCostQuote => ({
  version: "run-cost-quote.v1", pipelineId: "p1", status: "verified", upperBoundUsd: "5.000000",
  taskBudgetUsd: "5.000000", enforcedBy: "provider-spend-cap", unverifiedReasons: [], quoteId: ID, ...over,
});
const unverified = (): RunCostQuote => verified({ status: "unverified", upperBoundUsd: null, enforcedBy: null, unverifiedReasons: ["spend-cap-off", "provider-unknown"] });
const unbounded = (): RunCostQuote => verified({ status: "unbounded", upperBoundUsd: null, taskBudgetUsd: null, enforcedBy: null });
const offer = (q: RunCostQuote, at = 1_000): CostOffer => ({ quote: q, fetchedAt: at });
const cfg = { apiUrl: "https://example.invalid/api/v1", token: "t" };

/** Fake fetch: records calls, answers by path. */
function fake(routes: Record<string, () => { status: number; body: unknown }>) {
  const calls: { path: string; body: any }[] = [];
  const fetchImpl = async (url: string, init: any) => {
    const path = new URL(url).pathname.replace("/api/v1", "");
    calls.push({ path, body: init.body ? JSON.parse(init.body) : undefined });
    const r = routes[path]?.() ?? { status: 404, body: {} };
    return { status: r.status, ok: r.status < 400, statusText: "", headers: new Headers(), json: async () => r.body };
  };
  return { calls, fetchImpl };
}

describe("flag", () => {
  it("is off unless the literal 1", () => {
    expect(isRunCostConsentEnabled({ getItem: () => null })).toBe(false);
    expect(isRunCostConsentEnabled({ getItem: () => "true" })).toBe(false);
    expect(isRunCostConsentEnabled({ getItem: () => { throw new Error("x"); } })).toBe(false);
    expect(isRunCostConsentEnabled({ getItem: () => "1" })).toBe(true);
  });
});

describe("parseRunCostQuote", () => {
  it("accepts the three contract shapes and rejects mixed ones", () => {
    expect(parseRunCostQuote(verified(), "p1")?.status).toBe("verified");
    expect(parseRunCostQuote(unverified())?.status).toBe("unverified");
    expect(parseRunCostQuote(unbounded())?.status).toBe("unbounded");
    expect(parseRunCostQuote(verified(), "other")).toBeNull();
    expect(parseRunCostQuote(verified({ upperBoundUsd: null }))).toBeNull(); // verified without a figure
    expect(parseRunCostQuote(verified({ upperBoundUsd: "4.000000" }))).toBeNull(); // bound differs from budget
    expect(parseRunCostQuote(verified({ unverifiedReasons: ["spend-cap-off"] }))).toBeNull();
    expect(parseRunCostQuote({ ...unverified(), upperBoundUsd: "5.000000" })).toBeNull();
    expect(parseRunCostQuote({ ...unbounded(), upperBoundUsd: "0.000000" })).toBeNull(); // unknown is never zero
    expect(parseRunCostQuote({ ...unbounded(), taskBudgetUsd: "1.000000" })).toBeNull();
    expect(parseRunCostQuote({ ...unverified(), unverifiedReasons: [] })).toBeNull();
    expect(parseRunCostQuote(verified({ quoteId: "xyz" }))).toBeNull();
    expect(parseRunCostQuote(verified({ upperBoundUsd: "5", taskBudgetUsd: "5" }))).toBeNull();
    expect(parseRunCostQuote({ ...verified(), version: "v2" })).toBeNull();
    expect(parseRunCostQuote(null)).toBeNull();
    expect(parseRunCostQuote([])).toBeNull();
  });
  it("keeps an explicit verified zero distinct from unknown", () => {
    const zero = parseRunCostQuote(verified({ upperBoundUsd: "0.000000", taskBudgetUsd: "0.000000" }));
    expect(zero?.upperBoundUsd).toBe("0.000000");
    expect(offerView(offer(zero as RunCostQuote)).amount).toBe("0.00");
    expect(offerView(offer(unbounded())).amount).toBeNull();
  });
});

describe("display", () => {
  it("formats decimals as strings and never shows unknown as an amount", () => {
    expect(formatUsdDecimal("5.000000")).toBe("5.00");
    expect(formatUsdDecimal("0.012500")).toBe("0.0125");
    expect(formatUsdDecimal("123456789012.123456")).toBe("123456789012.123456");
    expect(() => formatUsdDecimal("5")).toThrow();
    expect(offerView(offer(verified()))).toEqual({ kind: "verified", amount: "5.00", setBudget: null, reasons: [] });
    const u = offerView(offer(unverified()));
    expect(u.amount).toBeNull();
    expect(u.setBudget).toBe("5.00");
    expect(u.reasons).toEqual(["spend-cap-off", "provider-unknown"]);
    const n = offerView(offer(unbounded()));
    expect(n).toEqual({ kind: "unbounded", amount: null, setBudget: null, reasons: [] });
    const t = makeT("en");
    expect(offerHeadline(n, t)).toContain("unknown");
    expect(offerHeadline(n, t)).not.toMatch(/\b0(\.0+)?\b/);
    expect(offerHeadline(u, t)).toContain("Not verified");
    expect(offerHeadline(offerView(offer(verified())), t)).toContain("USD 5.00");
  });
});

it("localizes separators by string arithmetic so a point is not read as thousands", () => {
  expect(localizeDecimal("1234.50", "en")).toBe("1,234.50");
  expect(localizeDecimal("1234.50", "de")).toBe("1.234,50");
  expect(localizeDecimal("5.00", "de")).toBe("5,00");
  expect(localizeDecimal("1234567.0125", "fr").replace(/\s/g, " ")).toMatch(/^1 234 567,0125$/);
  expect(() => localizeDecimal("5", "en")).toThrow();
  expect(offerHeadline(offerView(offer(verified({ upperBoundUsd: "1234.500000", taskBudgetUsd: "1234.500000" }))), makeT("de"), "de")).toContain("USD 1.234,50");
});

describe("buildConsent", () => {
  const ok = { approved: true as const, quoteId: ID, upperBoundUsd: "5.000000" };
  it("builds consent only for the exact offer, unexpired, explicitly approved", () => {
    expect(buildConsent(offer(verified()), ok, 2_000)).toEqual({ ok: true, consent: { quoteId: ID, upperBoundUsd: "5.000000" } });
    expect(buildConsent(offer(verified()), { ...ok, approved: false }, 2_000)).toEqual({ ok: false, reason: "not-approved" });
    expect(buildConsent(offer(verified()), { ...ok, approved: "yes" as never }, 2_000)).toEqual({ ok: false, reason: "not-approved" });
    expect(buildConsent(offer(verified()), { ...ok, upperBoundUsd: "6.000000" }, 2_000)).toEqual({ ok: false, reason: "mismatch" });
    expect(buildConsent(offer(verified()), { ...ok, upperBoundUsd: null }, 2_000)).toEqual({ ok: false, reason: "mismatch" });
    expect(buildConsent(offer(verified()), { ...ok, quoteId: ID2 }, 2_000)).toEqual({ ok: false, reason: "mismatch" });
    expect(buildConsent(offer(verified()), ok, 1_000 + QUOTE_TTL_MS)).toEqual({ ok: false, reason: "expired" });
    expect(buildConsent(offer(verified()), ok, 1_000 + QUOTE_TTL_MS - 1).ok).toBe(true);
    expect(buildConsent(offer(verified()), ok, 500)).toEqual({ ok: false, reason: "expired" }); // clock went back
    expect(buildConsent(offer(verified()), ok, Number.NaN)).toEqual({ ok: false, reason: "expired" });
  });
  it("unknown consent is null and never matches a zero bound, nor the reverse", () => {
    const u = { approved: true as const, quoteId: ID, upperBoundUsd: null };
    expect(buildConsent(offer(unbounded()), u, 2_000)).toEqual({ ok: true, consent: { quoteId: ID, upperBoundUsd: null } });
    expect(buildConsent(offer(unbounded()), { ...u, upperBoundUsd: "0.000000" }, 2_000)).toEqual({ ok: false, reason: "mismatch" });
    const zero = verified({ upperBoundUsd: "0.000000", taskBudgetUsd: "0.000000" });
    expect(buildConsent(offer(zero), u, 2_000)).toEqual({ ok: false, reason: "mismatch" });
  });
});

describe("fetchRunCostQuote", () => {
  it("reads the quote without consent and stamps the fetch time", async () => {
    const f = fake({ "/pipelines/p1/cost-quote": () => ({ status: 200, body: { quote: verified(), consentRequired: true } }) });
    const r = await fetchRunCostQuote({ cfg, pipelineId: "p1", budget: { maxUsd: 5 }, fetchImpl: f.fetchImpl, now: () => 42 });
    expect(r).toMatchObject({ ok: true, consentRequired: true, offer: { fetchedAt: 42, quote: { quoteId: ID } } });
    expect(f.calls[0]).toEqual({ path: "/pipelines/p1/cost-quote", body: { budget: { maxUsd: 5 } } });
  });
  it("fails closed on malformed, foreign-pipeline or failed answers", async () => {
    for (const [status, body, reason] of [
      [200, { quote: { ...verified(), upperBoundUsd: null }, consentRequired: true }, "malformed"],
      [200, { quote: verified({ pipelineId: "p2" }), consentRequired: true }, "malformed"],
      [200, { quote: verified() }, "malformed"],
      [500, {}, "unavailable"],
      [404, {}, "unavailable"],
    ] as const) {
      const f = fake({ "/pipelines/p1/cost-quote": () => ({ status, body }) });
      expect(await fetchRunCostQuote({ cfg, pipelineId: "p1", fetchImpl: f.fetchImpl })).toEqual({ ok: false, reason });
    }
    const boom = async () => { throw new Error("net"); };
    expect(await fetchRunCostQuote({ cfg, pipelineId: "p1", fetchImpl: boom })).toEqual({ ok: false, reason: "unavailable" });
  });
});

describe("startRunWithConsent", () => {
  const approve = (o: CostOffer) => ({ approved: true, quoteId: o.quote.quoteId, upperBoundUsd: o.quote.upperBoundUsd });
  it("sends the exact approved value with the start request", async () => {
    const f = fake({
      "/pipelines/p1/cost-quote": () => ({ status: 200, body: { quote: verified(), consentRequired: true } }),
      "/pipelines/p1/run": () => ({ status: 201, body: { runId: "r1" } }),
    });
    const r = await startRunWithConsent({ cfg, pipelineId: "p1", budget: { maxUsd: 5 }, fetchImpl: f.fetchImpl, ask: async (_v, o) => approve(o) });
    expect(r).toEqual({ status: "started", run: { runId: "r1" } });
    expect(f.calls[1]).toEqual({ path: "/pipelines/p1/run", body: { budget: { maxUsd: 5 }, costConsent: { quoteId: ID, upperBoundUsd: "5.000000" } } });
  });
  it("sends null consent for an unknown limit and passes the run input through", async () => {
    const f = fake({
      "/pipelines/p1/cost-quote": () => ({ status: 200, body: { quote: unbounded(), consentRequired: true } }),
      "/pipelines/p1/run": () => ({ status: 200, body: {} }),
    });
    await startRunWithConsent({ cfg, pipelineId: "p1", input: { q: 1 }, fetchImpl: f.fetchImpl, ask: async (v, o) => { expect(v.amount).toBeNull(); return approve(o); } });
    expect(f.calls[1].body).toEqual({ input: { q: 1 }, costConsent: { quoteId: ID, upperBoundUsd: null } });
  });
  it("does not start when declined, mismatched or expired", async () => {
    const routes = {
      "/pipelines/p1/cost-quote": () => ({ status: 200, body: { quote: verified(), consentRequired: true } }),
      "/pipelines/p1/run": () => ({ status: 201, body: {} }),
    };
    let f = fake(routes);
    expect(await startRunWithConsent({ cfg, pipelineId: "p1", fetchImpl: f.fetchImpl, ask: async () => null })).toEqual({ status: "declined" });
    expect(f.calls).toHaveLength(1);
    f = fake(routes);
    expect(await startRunWithConsent({ cfg, pipelineId: "p1", fetchImpl: f.fetchImpl, ask: async (_v, o) => ({ ...approve(o), upperBoundUsd: "9.000000" }) }))
      .toEqual({ status: "refused", reason: "mismatch" });
    expect(f.calls).toHaveLength(1);
    f = fake(routes);
    let clock = 0;
    expect(await startRunWithConsent({ cfg, pipelineId: "p1", fetchImpl: f.fetchImpl, now: () => clock,
      ask: async (_v, o) => { clock += QUOTE_TTL_MS; return approve(o); } })).toEqual({ status: "refused", reason: "expired" });
    expect(f.calls).toHaveLength(1); // no run request was sent
  });
  it("offers the fresh quote again after stale or required, never re-approving", async () => {
    const fresh = verified({ upperBoundUsd: "7.000000", taskBudgetUsd: "7.000000", quoteId: ID2 });
    let asked = 0;
    const f = fake({
      "/pipelines/p1/cost-quote": () => ({ status: 200, body: { quote: verified(), consentRequired: true } }),
      "/pipelines/p1/run": () => ({ status: 409, body: { code: "cost-consent-stale", details: { quote: fresh } } }),
    });
    const r = await startRunWithConsent({ cfg, pipelineId: "p1", fetchImpl: f.fetchImpl, now: () => 9, ask: async (_v, o) => { asked++; return approve(o); } });
    expect(r).toMatchObject({ status: "reoffer", offer: { fetchedAt: 9, quote: { quoteId: ID2, upperBoundUsd: "7.000000" } } });
    expect(asked).toBe(1);
    expect(f.calls.filter(c => c.path.endsWith("/run"))).toHaveLength(1);
    const g = fake({
      "/pipelines/p1/cost-quote": () => ({ status: 200, body: { quote: verified(), consentRequired: true } }),
      "/pipelines/p1/run": () => ({ status: 409, body: { code: "cost-consent-required", details: { quote: { junk: 1 } } } }),
    });
    expect(await startRunWithConsent({ cfg, pipelineId: "p1", fetchImpl: g.fetchImpl, ask: async (_v, o) => approve(o) })).toEqual({ status: "reoffer", offer: null });
  });
  it("sends no consent and asks nothing when the server does not require it", async () => {
    const f = fake({
      "/pipelines/p1/cost-quote": () => ({ status: 200, body: { quote: unbounded(), consentRequired: false } }),
      "/pipelines/p1/run": () => ({ status: 201, body: {} }),
    });
    const r = await startRunWithConsent({ cfg, pipelineId: "p1", fetchImpl: f.fetchImpl, ask: async () => { throw new Error("must not ask"); } });
    expect(r.status).toBe("started");
    expect(f.calls[1].body).toEqual({});
  });
  it("reports quote and start failures without starting", async () => {
    const f = fake({ "/pipelines/p1/cost-quote": () => ({ status: 500, body: {} }) });
    expect(await startRunWithConsent({ cfg, pipelineId: "p1", fetchImpl: f.fetchImpl, ask: async () => null })).toEqual({ status: "quote-failed", reason: "unavailable" });
    const g = fake({
      "/pipelines/p1/cost-quote": () => ({ status: 200, body: { quote: verified(), consentRequired: true } }),
      "/pipelines/p1/run": () => ({ status: 402, body: { error: "quota" } }),
    });
    expect(await startRunWithConsent({ cfg, pipelineId: "p1", fetchImpl: g.fetchImpl, ask: async (_v, o) => approve(o) })).toEqual({ status: "failed", httpStatus: 402 });
  });
});

describe("locales", () => {
  const keys = ["title", "verified", "unverified", "unbounded", "reasonsHead", "reason.capOff", "reason.google", "reason.deepseek", "reason.custom",
    "reason.localRemote", "reason.unknownProvider", "reason.proxy", "reason.other", "ack", "approveVerified", "approveUnverified", "cancel",
    "expired", "mismatch", "stale", "failed"].map(k => "runCost." + k);
  it("has every runCost key in all 14 catalogues with the amount placeholder where needed", () => {
    const files = readdirSync(new URL("../locales/", import.meta.url)).filter(f => f.endsWith(".json"));
    expect(files).toHaveLength(14);
    expect(LOCALES).toHaveLength(14);
    for (const f of files) {
      const m = JSON.parse(readFileSync(new URL("../locales/" + f, import.meta.url), "utf8")) as Record<string, string>;
      for (const k of keys) expect(m[k], `${f} ${k}`).toBeTruthy();
      for (const k of ["verified", "unverified", "approveVerified"]) expect(m["runCost." + k], `${f} ${k}`).toContain("{amount}");
      expect(m["runCost.unbounded"]).not.toContain("{amount}");
    }
  });
  it("renders every reason code and an unknown code in every locale", () => {
    for (const l of LOCALES) {
      const t = makeT(l);
      for (const c of ["spend-cap-off", "provider-google-thinking-tokens-uncounted", "provider-deepseek-output-may-exceed-max-tokens",
        "provider-custom-endpoint-unmetered", "provider-local-remote-base-url", "provider-unknown", "provider-proxy-base-url", "new-code"]) {
        expect(reasonText(c, t)).not.toMatch(/^runCost\./);
      }
    }
  });
});

describe("validUntil", () => {
  const at = "2026-12-23T10:00:00.000Z";
  const raw = (validUntil: unknown) => ({ ...verified(), validUntil });
  it("is optional, strict, and refuses the quote when malformed", () => {
    expect(parseRunCostQuote(verified())).not.toHaveProperty("validUntilMs");
    expect(parseRunCostQuote(raw(at))?.validUntilMs).toBe(Date.parse(at));
    for (const bad of [null, "", 5, "tomorrow", "2026-12-23", "2026-12-23T10:00:00+02:00", "2026-02-30T10:00:00Z"]) {
      expect(parseRunCostQuote(raw(bad)), String(bad)).toBeNull();
    }
  });
  it("ends the offer at the earlier of the server time and five minutes", () => {
    const ok = { approved: true, quoteId: ID, upperBoundUsd: "5.000000" };
    const early = offer(verified({ validUntilMs: 61_000 }));
    expect(offerExpiresAt(early)).toBe(61_000);
    expect(buildConsent(early, ok, 60_999).ok).toBe(true);
    expect(buildConsent(early, ok, 61_000)).toEqual({ ok: false, reason: "expired" });
    expect(offerExpiresAt(offer(verified({ validUntilMs: 9_000_000 })))).toBe(1_000 + QUOTE_TTL_MS);
  });
});

it("takes a plan quote only for the asked plan and a pipeline quote only for a pipeline", () => {
  const plan = { ...verified(), pipelineId: null, planHash: "v1:a" };
  expect(parseRunCostQuote(plan, { planHash: "v1:a" })).toMatchObject({ pipelineId: null, planHash: "v1:a" });
  expect(parseRunCostQuote(plan, { planHash: "v1:b" })).toBeNull();
  expect(parseRunCostQuote(plan, "p1")).toBeNull();
  expect(parseRunCostQuote(plan)).toBeNull();
  expect(parseRunCostQuote({ ...plan, pipelineId: "p1" }, { planHash: "v1:a" })).toBeNull();
  expect(parseRunCostQuote({ ...plan, pipelineId: "p1" }, "p1")).toBeNull();
  expect(parseRunCostQuote(verified(), { planHash: "v1:a" })).toBeNull();
  expect(parseQuoteAnswer({ quote: plan }, { planHash: "v1:a" }, 1)).toBeNull();
  expect(parseQuoteAnswer({ quote: plan, consentRequired: true }, { planHash: "v1:a" }, 1)).toMatchObject({ consentRequired: true, offer: { fetchedAt: 1 } });
});

it("reads a budget only when the number carries it exactly", () => {
  expect(parseRunBudget("2.50")).toEqual({ maxUsd: 2.5 });
  expect(parseRunBudget("0.000001")).toEqual({ maxUsd: 0.000001 });
  for (const bad of ["", "0", "0.000000", "01", "+1", "-1", "1,5", "1e3", "1.0000001", ".5", "5.", "999999999999.123456"]) expect(parseRunBudget(bad), bad).toBeNull();
});

it("sends nothing when the session ended after the approval", async () => {
  const f = fake({ "/pipelines/p1/cost-quote": () => ({ status: 200, body: { quote: verified(), consentRequired: true } }) });
  let live = true;
  expect(await startRunWithConsent({ cfg, pipelineId: "p1", fetchImpl: f.fetchImpl, current: () => live,
    ask: async (_v, o) => { live = false; return { approved: true, quoteId: o.quote.quoteId, upperBoundUsd: o.quote.upperBoundUsd }; } })).toEqual({ status: "declined" });
  expect(f.calls).toHaveLength(1);
});
