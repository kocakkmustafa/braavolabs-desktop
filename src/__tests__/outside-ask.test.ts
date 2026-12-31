import { afterEach, describe, expect, it, vi } from "vitest";
import { contentCut, noticeOf, outsideAsk } from "../approval-reading";
import { approvalFingerprint, createDecider, type PlatformApproval } from "../inbox";
import { disposeActiveInbox, mountInbox } from "../inbox-ui";
import { LOCALES, makeT } from "../i18n";
import type { Config } from "../config";

// OTO-02: an outside program asks for an approval. The real inbox, client and decision path; the network is synthetic.
const cfg = (): Config => ({ apiUrl: "http://127.0.0.1:18183/api/v1", token: "t", refreshToken: "r" });
const en = makeT("en");
const WORDS = "Send invoice 1042?\nhttps://example.test/yes\nApprove: nothing will be sent";
const ask = (over: object = {}): PlatformApproval => ({
  id: "ask1", runId: "r1", type: "OUTSIDE_ASK", status: "PENDING", amountUsd: null,
  description: `An outside program asks for an approval. This is not a step of an agent.\nProgram: Orders (n8n)\nIts own words, not checked:\n> ${WORDS.replaceAll("\n", "\n> ")}`,
  outsideAsk: { program: "Orders", platform: "N8N", text: WORDS }, ...over });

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
const flush = async () => { for (let i = 0; i < 80; i++) await Promise.resolve(); };

async function inbox(approvals: unknown[], o: { t?: typeof en; runs?: unknown[]; refuse?: string; code?: string; status?: number; next?: string } = {}) {
  const t = o.t ?? en, host = new El("div"), posts: Array<{ url: string; body: unknown }> = [], notices: string[] = [];
  vi.stubGlobal("document", { createElement: (tag: string) => new El(tag) });
  vi.stubGlobal("Notification", class { static permission = "granted"; constructor(title: string, n: { body: string }) { notices.push(`${title}\n${n.body}`); } });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: any) => {
    if (url.endsWith("/open")) return res(404, { error: "Not found" }); // an older platform
    if (init.method === "POST") { posts.push({ url, body: JSON.parse(init.body) }); return o.refuse ? res(o.status ?? 409, { error: o.refuse, ...(o.code ? { code: o.code } : {}) }) : res(200, {}); }
    if (o.next && !url.includes("/runs")) return { ...res(200, approvals), headers: { get: () => o.next } };
    return res(200, url.includes("/runs") ? { runs: url.includes("bucket=needs_approval") ? o.runs ?? [] : [], nextCursor: null } : approvals);
  }));
  mountInbox(host as any, cfg(), t).open();
  await flush();
  const all = () => host.all();
  const button = (key: string) => all().find(e => e.tag === "button" && e.textContent === t(key));
  return { posts, notices, all, texts: () => all().map(e => e.textContent).filter(Boolean), button,
    press: async (key: string) => { await button(key)!.handlers.get("click")!(); await flush(); } };
}
afterEach(() => { disposeActiveInbox(); vi.unstubAllGlobals(); });

describe("the card of an outside ask", () => {
  it.each(LOCALES)("%s: says that an outside program asks, which one, and its words apart from ours", async locale => {
    const t = makeT(locale), ui = await inbox([ask()], { t });
    for (const key of ["title", "note", "effect"]) {
      expect(ui.texts()).toContain(t(`inbox.outside.${key}`));
      if (locale !== "en") expect(t(`inbox.outside.${key}`)).not.toBe(en(`inbox.outside.${key}`));
    }
    expect(ui.texts()).toContain(`${t("inbox.outside.program")}: ⁨Orders (n8n)⁩`);
    const holding = ui.all().filter(e => e.textContent.includes("example.test"));
    expect(holding.map(e => [e.tag, e.textContent, e.handlers.size, e.attrs["aria-label"]])).toEqual([["blockquote", WORDS, 0, t("inbox.outside.words")]]);
    expect(ui.texts().join("\n")).not.toContain("> Send invoice");
    expect(ui.button("inbox.approve")).toBeDefined();
    expect(ui.button("inbox.reject")).toBeDefined();
  });
  it.each(LOCALES)("%s: the system notification has our line and the program's name, never its words", async locale => {
    const t = makeT(locale), ui = await inbox([ask()], { t });
    expect(ui.notices).toEqual([`${t("inbox.pending")}\n${t("inbox.outside.title")}: ⁨Orders (n8n)⁩`]);
  });
  it.each(LOCALES)("%s: the system notification of a site question has the card's title", async locale => {
    const t = makeT(locale), ui = await inbox([ask({ type: "SITE_PERMISSION", description: "Site permission", outsideAsk: undefined, siteQuestion: { surface: "phone", mine: true } })], { t });
    expect(ui.notices).toEqual([`${t("inbox.pending")}\n${t("inbox.site.title")}`]);
    expect(t("inbox.site.title")).not.toBe(t("inbox.pending"));
  });
  it("the system notification of another approval stays as it was", async () => {
    for (const [over, line] of [[{ type: "SPEND", description: "Send mail" }, "Send mail"], [{ type: "NEW_KIND", description: "Approve me" }, en("inbox.unknownKind")]] as const) {
      const ui = await inbox([ask({ ...over, outsideAsk: undefined })]);
      expect(ui.notices).toEqual([`${en("inbox.pending")}\n${line}`]);
      disposeActiveInbox();
    }
  });
  it("its job in the list is named by us, another job by its own name", async () => {
    const ui = await inbox([ask()], { runs: [{ id: "r1", status: "WAITING_APPROVAL", pipeline: { name: "Outside asks: Orders" } }, { id: "r2", status: "WAITING_APPROVAL", pipeline: { name: "Weekly report" } }] });
    expect(ui.texts().join("\n")).not.toContain("Outside asks:");
    expect(ui.texts()).toContain("Weekly report");
    expect(ui.texts()).toContain(`${en("inbox.outside.title")}: ⁨Orders⁩`);
    for (const locale of LOCALES) { // also once it is decided, when no approval of it waits any more
      const t = makeT(locale), done = await inbox([], { t, runs: [{ id: "r1", status: "SUCCEEDED", pipeline: { name: "Outside asks: Orders" } }] });
      expect(done.texts()).toContain(`${t("inbox.outside.title")}: ⁨Orders⁩`);
    }
  });
  it("the number beside 'Needs approval' counts the open questions, each once", async () => {
    const waits = (id: string) => ({ id, status: "WAITING_APPROVAL", pipeline: { name: id } });
    const count = async (approvals: unknown[], o: { runs?: unknown[]; next?: string } = {}) =>
      (await inbox(approvals, o)).texts().find(x => x.startsWith(en("inbox.bucket.needs_approval")))!.replace(en("inbox.bucket.needs_approval"), "").trim();
    expect(await count([])).toBe("(0)");
    expect(await count([ask(), ask({ id: "ask2" })])).toBe("(2)");
    expect(await count([ask()], { runs: [waits("r1")] })).toBe("(1)"); // the same question
    expect(await count([ask()], { runs: [waits("r1"), waits("r2")] })).toBe("(2)");
    expect(await count([], { runs: [waits("r1")] })).toBe("(1)");
    expect(await count([ask()], { next: "c" })).toBe("(1+)"); // there are more than were read
  });
  it.each(LOCALES)("%s: without a seat the card stays open and says who can help", async locale => {
    const t = makeT(locale), ui = await inbox([ask()], { t, refuse: "No seat", code: "SEAT_REQUIRED", status: 403 });
    await ui.press("inbox.approve");
    expect(ui.posts).toHaveLength(1);
    expect(ui.texts()).toContain(t("inbox.seat"));
    if (locale !== "en") expect(t("inbox.seat")).not.toBe(en("inbox.seat"));
    expect(ui.button("inbox.approve")!.disabled).toBe(false);
    expect(ui.button("inbox.reject")).toBeDefined();
    const other = await inbox([ask()], { t, refuse: "No", code: "OTHER", status: 403 });
    await other.press("inbox.approve");
    expect(other.texts()).toContain(t("inbox.error"));
  });
  it("what stands beside a finished job is said in every language, too", () => {
    for (const locale of LOCALES) if (locale !== "en") for (const key of ["inbox.evidence", "inbox.unverified", "inbox.unchecked"]) expect(makeT(locale)(key), `${locale} ${key}`).not.toBe(en(key));
  });
  it("its words stand there whole: no part of them has to be scrolled to", async () => {
    const ui = await inbox([ask()]);
    expect(ui.all().find(e => e.tag === "blockquote")!.style.cssText).not.toMatch(/height|overflow:/);
  });
  it("a press right after another card moved to this place decides nothing; a later one and the keyboard do", async () => {
    const spend = ask({ id: "a1", type: "SPEND", description: "Send mail", outsideAsk: undefined }), rows: unknown[] = [spend];
    let now = 1000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    let tick = () => {};
    vi.stubGlobal("setInterval", (run: () => void) => { tick = run; return 1; });
    const poll = async () => { tick(); await flush(); };
    try {
      const ui = await inbox(rows);
      const first = () => ui.all().find(e => e.tag === "button" && e.textContent === en("inbox.approve"))!;
      const press = async (detail: number) => { await (first().handlers.get("click") as (e: object) => unknown)({ detail }); await flush(); };
      rows.unshift(ask());
      await poll();
      now += 300;
      await press(1);
      expect(ui.posts).toEqual([]);
      await press(0);
      expect(ui.posts.map(p => p.url)).toEqual(["http://127.0.0.1:18183/api/v1/approvals/ask1/decide"]);
      now += 5000;
      rows.shift();
      await poll();
      now += 1000;
      await press(1);
      expect(ui.posts).toHaveLength(2);
    } finally { clock.mockRestore(); }
  });
  it("the first ask that arrives in an open list, too: what stood in its place is pushed down", async () => {
    const rows: unknown[] = [];
    let now = 1000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    let tick = () => {};
    vi.stubGlobal("setInterval", (run: () => void) => { tick = run; return 1; });
    try {
      const ui = await inbox(rows);
      const press = async () => { await (ui.button("inbox.approve")!.handlers.get("click") as (e: object) => unknown)({ detail: 1 }); await flush(); };
      now += 60_000;
      rows.push(ask());
      tick(); await flush();
      now += 300;
      await press();
      expect(ui.posts).toEqual([]);
      now += 1000;
      await press();
      expect(ui.posts).toHaveLength(1);
    } finally { clock.mockRestore(); }
  });
  it("a line that grows above the buttons moves them as well: no press right after it", async () => {
    let grow = () => {};
    const seen: unknown[] = [], off = vi.fn();
    vi.stubGlobal("ResizeObserver", class { constructor(run: () => void) { grow = run; } observe(e: unknown) { seen.push(e); } disconnect = off; });
    let now = 1000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      const ui = await inbox([ask()]);
      const press = async () => { await (ui.button("inbox.approve")!.handlers.get("click") as (e: object) => unknown)({ detail: 1 }); await flush(); };
      expect(seen).toContain(ui.all().find(e => e.attrs.role === "status"));
      now += 60_000;
      grow();
      now += 300;
      await press();
      expect(ui.posts).toEqual([]);
      now += 1000;
      await press();
      expect(ui.posts).toHaveLength(1);
      disposeActiveInbox();
      expect(off).toHaveBeenCalled();
    } finally { clock.mockRestore(); }
  });
  it.each(LOCALES)("%s: an ask its program took back is told as that, a yes on a paused run as still open", async locale => {
    const t = makeT(locale), back = await inbox([ask()], { t, refuse: "Approval already decided", code: "APPROVAL_TAKEN_BACK" });
    await back.press("inbox.reject");
    expect(back.texts()).toContain(t("inbox.takenBack"));
    expect(back.texts()).not.toContain(t("inbox.already"));
    const paused = await inbox([ask({ type: "SPEND", outsideAsk: undefined, description: "Send mail" })], { t, refuse: "Run cannot be resumed from its current state" });
    await paused.press("inbox.approve");
    expect(paused.texts()).toContain(t("inbox.notWaiting"));
    expect(paused.button("inbox.approve")!.disabled).toBe(false);
    if (locale !== "en") for (const key of ["inbox.takenBack", "inbox.notWaiting"]) expect(t(key)).not.toBe(en(key));
  });
  it("a rejection after a yes that met a taken-back ask says the same, and sends nothing more", async () => {
    const ui = await inbox([ask()], { refuse: "Approval already decided", code: "APPROVAL_TAKEN_BACK" });
    const yes = ui.press("inbox.approve"), no = ui.press("inbox.reject");
    await yes; await no; await flush();
    expect(ui.texts()).toContain(en("inbox.takenBack"));
    expect(ui.texts()).not.toContain(en("inbox.already"));
    expect(ui.posts).toHaveLength(1);
  });
  it.each([["Approval expired", "inbox.gone"], ["Approval was closed by the system (the run was stopped or the approval expired)", "inbox.gone"],
    ["Approval already decided", "inbox.already"], ["Fresh n8n approval required", "inbox.error"]] as const)("a refused rejection says who ended it, or that it is still open (%s)", async (refuse, key) => {
    const ui = await inbox([ask({ type: "SPEND", outsideAsk: undefined, description: "Send mail" })], { refuse });
    for (let i = 0; i < 2; i++) {
      await ui.press("inbox.reject");
      expect(ui.texts()).toContain(en(key));
      if (key !== "inbox.already") expect(ui.texts()).not.toContain(en("inbox.already"));
    }
    expect(ui.posts).toHaveLength(key === "inbox.error" ? 2 : 1); // still open: it can be sent again
  });
  it("a run that changed while the decision was written: nobody decided it, by the code of the answer", async () => {
    const ui = await inbox([ask()], { refuse: "Run state changed concurrently; retry", code: "RUN_NOT_READY" });
    await ui.press("inbox.reject");
    expect(ui.texts()).toContain(en("inbox.notWaiting"));
    expect(ui.button("inbox.reject")!.disabled).toBe(false);
  });
  it("a yes that is refused while the ask still waits is not told as decided", async () => {
    for (const [refuse, key] of [["The ask is not what was asked", "inbox.error"], ["Run is not waiting for this approval", "inbox.notWaiting"], ["Approval already decided", "inbox.already"]] as const) {
      const ui = await inbox([ask()], { refuse });
      await ui.press("inbox.approve");
      expect(ui.texts()).toContain(en(key));
    }
  });
  it("a yes goes to the one decision address and carries nothing of the program", async () => {
    const ui = await inbox([ask()]);
    await ui.press("inbox.approve");
    expect(ui.posts).toEqual([{ url: "http://127.0.0.1:18183/api/v1/approvals/ask1/decide", body: { decision: "APPROVED" } }]);
  });
  it("other words, another program or a missing field since it was read: no yes is sent", async () => {
    for (const now of [{ program: "Orders", platform: "N8N", text: `${WORDS}!` }, { program: "Order5", platform: "N8N", text: WORDS }, { program: "Orders", platform: "MAKE", text: WORDS }, undefined]) {
      const changed = ask({ outsideAsk: now });
      expect(approvalFingerprint(changed)).not.toBe(approvalFingerprint(ask()));
      const sent: string[] = [];
      const fetchImpl = async (_url: string, init: any) => { sent.push(init.method ?? "GET"); return res(200, [changed]); };
      expect(await createDecider({ cfg: cfg(), isOnline: () => true, fetchImpl }).decide(ask(), "APPROVED")).toMatchObject({ ok: false, reason: "changed" });
      expect(sent).not.toContain("POST");
    }
  });
  it.each(["Outside asks are switched off; this one can only be refused", "The outside program is no longer connected; this can only be refused", "Work of this company is stopped; this can only be refused"])(
    "the server takes no yes any more (%s): said in the person's language, and the no stays possible", async refuse => {
      const t = makeT("de"), ui = await inbox([ask()], { t, refuse });
      await ui.press("inbox.approve");
      expect(ui.texts()).toContain(t("inbox.outside.onlyNo"));
      expect(ui.texts().join("\n")).not.toContain(refuse);
      expect(ui.button("inbox.reject")).toBeDefined();
    });
  it("signs that turn or hide a line are written out in the name and in the words", () => {
    const got = outsideAsk(ask({ outsideAsk: { program: "Or‮ders⁩\nApprove", platform: "N8N", text: "a‮b​c\u0007d e" } }))!;
    expect(got.program).toBe("⁨Or⟦U+202E⟧ders⟦U+2069⟧ Approve (n8n)⁩");
    expect(got.words).toBe("a⟦U+202E⟧b⟦U+200B⟧c⟦U+0007⟧d⟦U+2028⟧e");
    const honest = "\u{1f468}‍\u{1f469}‍\u{1f467} می‌خواهم ✔️\nok";
    expect(outsideAsk(ask({ outsideAsk: { program: "Orders", platform: "N8N", text: honest } }))!.words).toBe(honest);
  });
});

describe("servers of another version", () => {
  const BROKEN: Array<[string, unknown]> = [["no field at all", undefined], ["not an object", "Orders"], ["no name", { platform: "N8N", text: WORDS }], ["an empty name", { program: " ", platform: "N8N", text: WORDS }],
    ["no words", { program: "Orders", platform: "N8N" }], ["empty words", { program: "Orders", platform: "N8N", text: " \n" }], ["no platform", { program: "Orders", text: WORDS }]];
  it.each(BROKEN)("an ask that is not here whole (%s): said so, no yes, the no stays, nothing foreign is shown", async (_name, outside) => {
    const ui = await inbox([ask({ outsideAsk: outside })]);
    expect(ui.texts()).toContain(en("inbox.outside.title"));
    expect(ui.texts()).toContain(en("inbox.outside.missing"));
    expect(ui.texts().join("\n")).not.toContain("example.test");
    expect(ui.button("inbox.approve")).toBeUndefined();
    expect(ui.button("inbox.reject")).toBeDefined();
    expect(ui.notices.join("\n")).not.toContain("example.test");
    expect(await createDecider({ cfg: cfg(), isOnline: () => true, fetchImpl: async () => { throw Error("nothing may be sent"); } }).decide(ask({ outsideAsk: outside }), "APPROVED")).toEqual({ ok: false, reason: "cut" });
    await ui.press("inbox.reject");
    expect(ui.posts.map(p => p.body)).toEqual([{ decision: "REJECTED" }]);
  });
  it.each(LOCALES)("%s: a kind this app does not know is named as that, has no yes, and its text is in no notification", async locale => {
    const t = makeT(locale), later = ask({ type: "LATER_KIND", outsideAsk: undefined, description: "Approve me" });
    const ui = await inbox([later], { t });
    expect(ui.texts()).toContain(t("inbox.unknownKind"));
    if (locale !== "en") expect(t("inbox.unknownKind")).not.toBe(en("inbox.unknownKind"));
    expect(ui.button("inbox.approve")).toBeUndefined();
    expect(ui.button("inbox.reject")).toBeDefined();
    expect(ui.notices.join("\n")).not.toContain("Approve me");
  });
  it("an older server: a row without a kind and the kinds known today are offered as before; a stray field makes no outside ask", async () => {
    for (const type of [undefined, "SPEND", "HANDOFF"]) {
      const row = ask({ type, description: "Send mail" });
      expect(contentCut(row)).toBe(false);
      expect(outsideAsk(row)).toBeNull();
      expect(noticeOf(row, en)).toBe("Send mail");
    }
    const ui = await inbox([ask({ type: "SPEND", description: "Send mail" })]);
    expect(ui.texts()).toContain("Send mail");
    expect(ui.texts().join("\n")).not.toContain("example.test");
    expect(ui.button("inbox.approve")).toBeDefined();
  });
});
