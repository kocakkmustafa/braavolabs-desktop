import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.hoisted(() => vi.stubEnv("VITE_BRAAVO_RUN_LOCATION", "1"));
import { contentCut, hiddenFields, pausedReason, readingLines } from "../approval-reading";
import { approvalFingerprint, createDecider, type PlatformApproval } from "../inbox";
import { disposeActiveInbox, mountInbox } from "../inbox-ui";
import { formatUsd, LOCALES, makeT, MESSAGES } from "../i18n";
import { checkLocationLabel, locationLabel } from "../scheduleDisclosure";
import type { Config } from "../config";

const cfg = (): Config => ({ apiUrl: "http://127.0.0.1:18183/api/v1", token: "t", refreshToken: "r" });
const t = makeT("en");
const row = (over: object = {}): PlatformApproval => ({ id: "a1", runId: "r1", type: "SPEND", status: "PENDING", description: "Send mail", amountUsd: null, ...over });
const own = (over: object = {}) => ({ kind: "email", title: "Subject line", body: "Hello there", source: "action", shows: ["subject", "body"], ...over });
const fields = (names: string[], unlistedFields = 0) => ({ dataTransferStructured: { kind: "input_fields", fields: names }, unlistedFields });
const CUT: Array<[string, object]> = [
  ["content", { artifact: own({ cut: true }) }],
  ["content without a source", { artifact: own({ cut: true, source: undefined }) }],
  ["older content", { artifact: own({ shows: undefined, body: "x".repeat(8_000) + "…" }) }],
  ["question", { type: "INPUT", descriptionCut: true }],
  ["escape target", { type: "SANDBOX_ESCAPE" }],
  ["agent's words", { additionalText: "x".repeat(2_000) + "…" }],
  ["older agent's words", { additionalText: "x".repeat(200) }],
];

class El {
  textContent = ""; className = ""; disabled = false; style: Record<string, string> = {};
  attrs: Record<string, string> = {}; children: El[] = []; handlers = new Map<string, () => unknown>(); parent: El | null = null;
  constructor(readonly tag: string) {}
  append(...c: El[]) { for (const x of c) { x.parent = this; this.children.push(x); } }
  replaceChildren(...c: El[]) { this.children = []; this.append(...c); }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  addEventListener(n: string, h: () => unknown) { this.handlers.set(n, h); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(x => x !== this); this.parent = null; }
  all(): El[] { return [this, ...this.children.flatMap(c => c.all())]; }
}
const res = (status: number, body: unknown) => ({ status, ok: status < 300, statusText: String(status), headers: { get: () => null }, json: async () => body });
const flush = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };

/** The inbox on the screen; every POST is kept. */
async function inbox(approvals: unknown[], runs: unknown[] = []) {
  vi.stubGlobal("document", { createElement: (tag: string) => new El(tag) });
  const host = new El("div"), posts: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: any) => {
    if (url.endsWith("/open")) return res(404, { error: "Not found" }); // an older platform
    if (init.method === "POST") { posts.push(JSON.parse(init.body)); return res(200, {}); }
    return res(200, url.includes("/runs") ? { runs: url.includes("bucket=working") ? runs : [], nextCursor: null } : approvals);
  }));
  mountInbox(host as any, cfg(), t).open();
  await flush();
  const all = () => host.all();
  return { posts, field: () => all().find(e => e.tag === "input"), texts: () => all().map(e => e.textContent), button: (key: string) => all().find(e => e.tag === "button" && e.textContent === t(key)) };
}
afterEach(() => { disposeActiveInbox(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("the rule of the phone and the web", () => {
  it.each(CUT)("cut %s", (_n, over) => expect(contentCut(row(over))).toBe(true));
  it("whole content, a short sign and a guessed draft are not cut", () => {
    for (const over of [{}, { artifact: own() }, { artifact: own({ shows: undefined, body: "and so on…" }) }, { additionalText: "short …" }, { artifact: own({ cut: true, guessed: true }) }, { artifact: own({ cut: true, source: "draft" }) }])
      expect(contentCut(row(over))).toBe(false);
  });
  it("names hidden fields and counts the unnamed", () => {
    expect(hiddenFields(row({ artifact: own(), details: fields(["subject", "body"]) }))).toBeNull();
    expect(hiddenFields(row({ artifact: own(), details: fields(["subject", "body", "to"], 2) }))).toEqual({ names: ["to"], more: 2 });
    expect(hiddenFields(row({ details: "x" }))).toBeNull();
  });
  it("draws amount, content, the full target and the agent's words, but no guessed draft", () => {
    const lines = readingLines(row({ amountUsd: "12.5", artifact: own(), additionalText: "because", details: { dataTransferStructured: { kind: "sandbox_escape", target: "/a/b" } } }), t, formatUsd);
    expect(lines).toEqual(["Amount: $12.50", "Subject line", "Hello there", "Full target: ⁦/a/b⁩", "Text from the agent: because"]);
    expect(readingLines(row({ artifact: own({ guessed: true }) }), t, formatUsd)).toEqual([]);
  });
});

describe("the inbox", () => {
  it("shows whole content and both answers", async () => {
    const value = randomUUID();
    const ui = await inbox([row({ artifact: own(), details: fields(["body", "to"]), metadata: { toolName: "send", input: { to: value } } })]);
    expect(ui.texts()).toContain("Hello there");
    expect(ui.texts()).toContain(t("inbox.valuesHidden") + " to");
    expect(ui.texts().join("\n")).not.toContain(value);
    expect(ui.button("inbox.approve")).toBeDefined();
    expect(ui.button("inbox.reject")).toBeDefined();
  });
  it.each(CUT)("cut %s: no yes, the reason, and Reject works", async (_n, over) => {
    const ui = await inbox([row(over)]);
    expect(ui.button("inbox.approve")).toBeUndefined();
    expect(ui.texts()).toContain(t("inbox.cut"));
    ui.button("inbox.reject")!.handlers.get("click")!();
    await flush();
    expect(ui.posts).toEqual([{ decision: "REJECTED" }]);
  });
  it("a question needs an answer, and the answer is sent", async () => {
    const ui = await inbox([row({ type: "INPUT", description: "Which one?" })]);
    const field = ui.field()!;
    Object.assign(field, { value: " ", focus() {} });
    ui.button("inbox.approve")!.handlers.get("click")!();
    await flush();
    expect(ui.posts).toEqual([]);
    expect(ui.texts()).toContain(t("inbox.answerNeeded"));
    Object.assign(field, { value: "The first" });
    ui.button("inbox.approve")!.handlers.get("click")!();
    await flush();
    expect(ui.posts).toEqual([{ decision: "APPROVED", note: "The first" }]);
  });
  it("a refused yes leaves the no possible", async () => {
    const posts: string[] = [];
    const fetchImpl = vi.fn(async (url: string, init: any) => {
      if (init.method !== "POST") return res(200, [row()]);
      if (url.endsWith("/open")) return res(404, { error: "Not found" }); // an older platform
      posts.push(JSON.parse(init.body).decision);
      return posts.length === 1 ? res(409, { error: "not ready" }) : res(200, {});
    });
    const d = createDecider({ cfg: cfg(), fetchImpl, isOnline: () => true });
    expect(await d.decide(row(), "APPROVED")).toMatchObject({ ok: false, reason: "error" });
    expect(await d.decide(row(), "REJECTED")).toEqual({ ok: true, decision: "REJECTED" });
    expect(posts).toEqual(["APPROVED", "REJECTED"]);
  });
  it("the decider refuses a yes for cut content without a request; a changed text is another card", async () => {
    const fetchImpl = vi.fn();
    const d = createDecider({ cfg: cfg(), fetchImpl, isOnline: () => true });
    expect(await d.decide(row({ artifact: own({ cut: true }) }), "APPROVED")).toEqual({ ok: false, reason: "cut" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(approvalFingerprint(row({ additionalText: "a" }))).not.toBe(approvalFingerprint(row({ additionalText: "b" })));
  });
});

describe("MOB-04: place of work on the rows (build switch on)", () => {
  const run = (id: string, over: object) => ({ id, status: "RUNNING", state: null, resultStatus: null, startedAt: null, completedAt: null, pipeline: { name: id }, ...over });
  const place = (host: string) => `${t("inbox.place.label")}: ${t(`inbox.place.${host}`)}`;
  it("says server or computer, nothing for the rest, and goes after a minute without an answer", async () => {
    vi.useFakeTimers();
    const ui = await inbox([], [run("a", { executionHost: "server" }), run("b", { executionHost: "computer" }), run("c", { executionHost: "unknown" }), run("d", {}), run("e", { status: "PAUSED", executionHost: "server" })]);
    const shown = () => ui.texts().filter(x => x.startsWith(t("inbox.place.label")));
    expect(shown()).toEqual([place("server"), place("computer")]);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
    await vi.advanceTimersByTimeAsync(59_000);
    expect(shown()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(shown()).toEqual([]);
  });
});

describe("words", () => {
  it.each(LOCALES)("%s has its own", locale => {
    for (const key of ["amount", "target", "agentText", "valuesHidden", "valuesUnnamed", "cut", "answer", "answerNeeded", "place.label", "place.server", "place.computer"]) expect(MESSAGES[locale]["inbox." + key]).toMatch(/\S/);
    if (locale !== "en") {
      expect(MESSAGES[locale]["inbox.cut"]).not.toBe(MESSAGES.en["inbox.cut"]);
      expect(checkLocationLabel(locale)).not.toBe(checkLocationLabel("en"));
      expect(locationLabel(locale, null, false)).not.toBe(locationLabel("en", null, false));
    }
  });
});

describe("why a question or a run waits again", () => {
  it.each(LOCALES)("says first why an approved question is asked again (%s)", locale => {
    const own = makeT(locale);
    expect(readingLines(row({ askedAgain: "approver_right_lost" }), own, formatUsd)[0]).toBe(MESSAGES[locale]["inbox.askedAgain"]);
  });
  it("says nothing of it on another card", () => {
    for (const askedAgain of [undefined, true, "something_else"])
      expect(readingLines(row({ askedAgain }), t, formatUsd)).not.toContain(MESSAGES.en["inbox.askedAgain"]);
  });
  const waits = (name: unknown) => ({ status: "PAUSED", waitingFor: { kind: "milestone", name } });
  it("names the milestone a paused run waits for, as one line that cannot turn ours", () => {
    expect(pausedReason(waits("Draft ready"), t)).toContain("Draft ready");
    expect(pausedReason(waits(null), t)).toBe(MESSAGES.en["inbox.waitsMilestoneUnnamed"]);
    const hostile = pausedReason(waits("a\nb\u202e" + "x".repeat(400)), t)!;
    expect(hostile).not.toMatch(/[\n\u202e]/);
    expect(hostile.length).toBeLessThan(260);
  });
  it("names no reason the server did not give", () => {
    for (const detail of [null, {}, { status: "PAUSED" }, { status: "RUNNING", waitingFor: { kind: "milestone" } }, { status: "PAUSED", waitingFor: { kind: "other" } }])
      expect(pausedReason(detail, t)).toBeNull();
  });
});
