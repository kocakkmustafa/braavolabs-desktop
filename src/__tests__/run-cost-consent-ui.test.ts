import { afterEach, expect, it, vi } from "vitest";
import { askRunCostConsent } from "../run-cost-consent-ui";
import { makeT } from "../i18n";
import type { CostOffer, RunCostQuote } from "../run-cost-consent";

afterEach(() => vi.unstubAllGlobals());

class El {
  children: any[] = []; text = ""; disabled = false; checked = false; type = ""; removed = false;
  listeners: Record<string, ((e: any) => void)[]> = {}; attrs: Record<string, string> = {}; style: any = {};
  constructor(public tag: string) {}
  set textContent(v: string) { this.text = v; }
  get textContent() { return this.text + this.children.map(c => (typeof c === "string" ? c : c.textContent)).join(""); }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  append(...n: any[]) { this.children.push(...n); }
  remove() { this.removed = true; }
  addEventListener(t: string, f: (e: any) => void) { (this.listeners[t] ??= []).push(f); }
  fire(t: string, e: any = {}) { for (const f of this.listeners[t] ?? []) f(e); }
  find(tag: string): El[] { return this.children.flatMap(c => typeof c === "string" ? [] : [...(c.tag === tag ? [c] : []), ...c.find(tag)]); }
}

const quote = (over: Partial<RunCostQuote>): CostOffer => ({ fetchedAt: 1, quote: {
  version: "run-cost-quote.v1", pipelineId: "p", status: "verified", upperBoundUsd: "5.000000", taskBudgetUsd: "5.000000",
  enforcedBy: "provider-spend-cap", unverifiedReasons: [], quoteId: "c".repeat(64), ...over } });
const mount = (o: CostOffer) => {
  vi.stubGlobal("document", { createElement: (t: string) => new El(t) });
  const host = new El("div");
  const p = askRunCostConsent(host as never, o, makeT("en"));
  return { p, panel: host.children[0] as El, buttons: (host.children[0] as El).find("button") };
};

it("verified: approve needs a real click and returns exactly the offered quote", async () => {
  const { p, panel, buttons } = mount(quote({}));
  expect(panel.textContent).toContain("USD 5.00");
  const [approve] = buttons;
  expect(approve.text).toBe("Approve up to USD 5.00 and start");
  approve.fire("click", { isTrusted: false });
  expect(panel.removed).toBe(false);
  approve.fire("click", { isTrusted: true });
  expect(await p).toEqual({ approved: true, quoteId: "c".repeat(64), upperBoundUsd: "5.000000" });
  expect(panel.removed).toBe(true);
});

it("unknown limit: no amount, approval locked until acknowledged, null never zero", async () => {
  const { p, panel, buttons } = mount(quote({ status: "unbounded", upperBoundUsd: null, taskBudgetUsd: null, enforcedBy: null }));
  expect(panel.textContent).toContain("unknown");
  expect(panel.textContent).not.toMatch(/USD \d/);
  const [approve] = buttons;
  const [ack] = panel.find("input");
  expect(approve.disabled).toBe(true);
  approve.fire("click", { isTrusted: true });
  expect(panel.removed).toBe(false);
  ack.checked = true; ack.fire("change");
  expect(approve.disabled).toBe(false);
  approve.fire("click", { isTrusted: true });
  expect(await p).toEqual({ approved: true, quoteId: "c".repeat(64), upperBoundUsd: null });
});

it("unverified lists reasons, shows the set budget as not guaranteed, and cancel/Escape return null", async () => {
  const a = mount(quote({ status: "unverified", upperBoundUsd: null, enforcedBy: null, unverifiedReasons: ["spend-cap-off", "provider-proxy-base-url"] }));
  expect(a.panel.textContent).toContain("Not verified");
  expect(a.panel.textContent).toContain("spend cap is off");
  expect(a.panel.textContent).toContain("proxy");
  a.buttons[1].fire("click", { isTrusted: true });
  expect(await a.p).toBeNull();
  const b = mount(quote({}));
  b.panel.fire("keydown", { key: "Escape" });
  expect(await b.p).toBeNull();
  expect(b.panel.removed).toBe(true);
});

it("unverified approval stays locked until acknowledged and returns null consent", async () => {
  const { p, panel, buttons } = mount(quote({ status: "unverified", upperBoundUsd: null, enforcedBy: null, unverifiedReasons: ["spend-cap-off"] }));
  expect(buttons[0].disabled).toBe(true);
  expect(buttons[0].text).toBe("Approve without a verified limit and start");
  expect(buttons[0].text).not.toMatch(/USD/);
  buttons[0].fire("click", { isTrusted: true });
  expect(panel.removed).toBe(false);
  const [ack] = panel.find("input");
  ack.checked = true; ack.fire("change");
  buttons[0].fire("click", { isTrusted: true });
  expect(await p).toEqual({ approved: true, quoteId: "c".repeat(64), upperBoundUsd: null });
});

it("a second offer replaces the first (first resolves declined) and the dialog lapses at the TTL", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1);
  try {
    vi.stubGlobal("document", { createElement: (t: string) => new El(t) });
    const host = new El("div");
    const a = askRunCostConsent(host as never, quote({}), makeT("en"));
    const b = askRunCostConsent(host as never, quote({ quoteId: "d".repeat(64) } as never), makeT("en"));
    expect(await a).toBeNull();
    expect((host.children[0] as El).removed).toBe(true);
    let settled = false;
    void b.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 10);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(20);
    expect(await b).toBeNull();
    expect((host.children[1] as El).removed).toBe(true);
  } finally { vi.useRealTimers(); }
});
