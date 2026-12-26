import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { wordsFor } from "../computer-words";
import { NOT_CONNECTED } from "../enroll-code";
import { LOCALES, makeT, MESSAGES } from "../i18n";
import { createSitePermissionsPane, openSitePermissionsPane, siteOrigin, siteRun, type SitePermissions, type SitePermissionsPaneDeps } from "../site-permissions-pane";

/** As much of a document as the pane uses. */
class El {
  children: El[] = [];
  own = "";
  picked?: string;
  className = ""; hidden = false; disabled = false; checked = false;
  attrs = new Map<string, string>();
  handlers: Record<string, () => void> = {};
  constructor(readonly tag: string) {}
  get textContent(): string { return this.own + this.children.map((c) => c.textContent).join(" "); }
  set textContent(text: string) { this.children = []; this.own = text; }
  get value(): string { return this.picked ?? (this.tag === "select" ? this.children[0]?.value : "") ?? ""; }
  set value(v: string) { this.picked = v; }
  get childElementCount() { return this.children.length; }
  append(...nodes: El[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: El[]) { this.children = nodes; this.own = ""; this.picked = undefined; }
  setAttribute(k: string, v: string) { this.attrs.set(k, v); }
  hasAttribute(k: string) { return this.attrs.has(k); }
  addEventListener(name: string, fn: () => void) { this.handlers[name] = fn; }
  click() { if (!this.disabled) this.handlers.click?.(); }
  all(): El[] { return this.children.flatMap((c) => [c, ...c.all()]); }
  focus() { if (!this.disabled) El.focused = this; }
  static focused: El | null = null;
  querySelectorAll(tag: string) { return this.all().filter((n) => n.tag === tag); }
}
const parse = (html: string) => ({
  title: /<title>(.*?)<\/title>/.exec(html)?.[1] ?? "", createTextNode: (s: string) => s, querySelectorAll: () => [],
  body: { textContent: html.replace(/<(script|title)>.*?<\/\1>/g, "").replace(/<[^>]+>/g, "") },
}) as unknown as Document;

const t = makeT("en");
const SITE = "https://app.example.com";
const RUN = { companyId: "c1", planVersion: 3, agents: [{ id: "a1", name: "Reader" }, { id: "a2", name: "Writer" }] };
const later = Date.now() + 3_600_000;
const given = (over: Record<string, unknown> = {}) => ({
  decisionId: "d1", duration: "task", surface: "desktop", expiresAt: later, verified: true, origin: SITE, toolName: "browser.read",
  companyId: "c1", agentId: "a1", runId: "r1", check: {}, now: true, ...over,
});
const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

function rig(over: { permissions?: Record<string, unknown>; deps?: Partial<SitePermissionsPaneDeps>; own?: () => unknown; start?: () => Promise<unknown> } = {}) {
  let entries: unknown[] = [];
  const permissions = {
    revokesFinished: true,
    ask: vi.fn(async () => ({ decisionId: "d9", actionHash: "h", expiresAt: later })),
    decide: vi.fn(async () => true),
    claim: vi.fn(async () => true),
    withdraw: vi.fn(async () => true),
    held: vi.fn(async () => entries),
    target: vi.fn(async () => ({ decisionId: "d1", grant: {} })),
    reader: vi.fn(async () => ({ read: async () => "<title>Prices</title><p>Pro $19</p><script>x</script>" })),
    unread: vi.fn(() => false),
    end: vi.fn(async () => { entries = []; return true; }),
    ...over.permissions,
  };
  const calls: [string, unknown][] = [];
  const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    calls.push([cmd, args]);
    if (cmd === "site_session_state") return over.own?.() ?? null;
    if (cmd === "site_session_start") return over.start ? over.start() : true;
    if (cmd === "browser_dispatch") return { ok: true, value: `${SITE}/` };
    return null;
  });
  const open = vi.fn(async () => permissions as unknown as SitePermissions);
  const added: string[] = [];
  const pane = createSitePermissionsPane({
    t, invoke, open, gate: async () => ({ ok: true, token: "tok" }), addToMessage: (text) => added.push(text), parse,
    runs: async () => [{ id: "r1", label: "Acme · Weekly" }], run: async () => RUN, lookMs: 20, againMs: 20, ...over.deps,
  });
  const root = pane.element as unknown as El;
  const all = (tag: string) => root.querySelectorAll(tag);
  const press = async (text: string, at = 0) => {
    const b = all("button").filter((n) => n.textContent === text)[at];
    expect(b, text).toBeTruthy();
    b.click();
    await settle();
  };
  return {
    pane, permissions, open, calls, added, all, press,
    give: (...e: unknown[]) => { entries = e; },
    text: () => root.textContent,
    site: (value: string) => { all("input")[0].value = value; },
    pick: (at: number, value: string) => { const s = all("select")[at]; s.value = value; s.handlers.change(); return settle(); },
    has: (text: string) => all("button").some((n) => n.textContent === text && !n.hidden),
  };
}

let open: ReturnType<typeof rig>[] = [];
const make = async (over?: Parameters<typeof rig>[0], ...entries: unknown[]) => {
  const r = rig(over);
  open.push(r);
  r.give(...entries);
  await r.pane.refresh();
  await settle();
  return r;
};
const kept = new Map<string, string>();
beforeEach(() => {
  open = [];
  kept.clear();
  vi.stubGlobal("document", { createElement: (tag: string) => new El(tag), get activeElement() { return El.focused; } });
  El.focused = null;
  vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null });
});
afterEach(() => { for (const r of open) r.pane.dispose(); vi.unstubAllGlobals(); });

describe("site permissions pane (BIL-03)", () => {
  it("asks for one read here, reads it once and hands the page on as untrusted", async () => {
    const r = await make();
    expect(r.open).toHaveBeenLastCalledWith({ companyId: "c1", agentId: "a1", runId: "r1", planVersion: 3 });
    r.site("app.example.com/prices?x=1");
    await r.press(t("sites.askHere"));
    expect(r.permissions.ask).toHaveBeenCalledWith({ origin: SITE, duration: "once", surface: "desktop" }, expect.any(AbortSignal));
    expect(r.permissions.decide).toHaveBeenCalledWith("d9");
    expect(r.text()).toContain(t("sites.granted", { origin: SITE }));
    await r.press(t("sites.read"));
    expect(r.permissions.reader).toHaveBeenCalledWith("d9", "dom");
    expect(r.text()).toContain(t("browser.untrusted"));
    expect(r.text()).toContain("Pro $19");
    expect(r.has(t("sites.read"))).toBe(false);
    await r.press(t("browser.addToMessage"));
    expect(r.added[0]).toMatch(/^<untrusted_web_content[\s\S]*Pro \$19[\s\S]*<\/untrusted_web_content>$/);
  });

  it("asks on the phone without a native question, and never for always", async () => {
    const r = await make();
    r.site(SITE);
    await r.pick(2, "always");
    const phone = r.all("button").find((b) => b.textContent === t("sites.askPhone"))!;
    expect(phone.disabled).toBe(true);
    await r.pick(2, "task");
    await r.press(t("sites.askPhone"));
    expect(r.permissions.ask).toHaveBeenCalledWith({ origin: SITE, duration: "task", surface: "phone" }, expect.any(AbortSignal));
    expect(r.permissions.decide).not.toHaveBeenCalled();
  });

  it("says no in each case where nothing was allowed", async () => {
    const bad = await make();
    for (const site of ["", "http://app.example.com", "https://*.example.com", "localhost", "javascript:alert(1)"]) {
      bad.site(site);
      await bad.press(t("sites.askHere"));
      expect(bad.text(), site).toContain(t("sites.badSite"));
    }
    expect(bad.permissions.ask).not.toHaveBeenCalled();
    for (const [permissions, says] of [
      [{ ask: async () => null }, "sites.nobody"], [{ decide: async () => false }, "sites.refused"], [{ claim: async () => false }, "sites.refused"],
      [{ ask: async () => { throw new Error("offline"); } }, "sites.failed"],
    ] as const) {
      const r = await make({ permissions });
      r.site(SITE);
      await r.press(t("sites.askHere"));
      expect(r.text()).toContain(t(says));
      expect(r.has(t("sites.read"))).toBe(false);
    }
  });

  it("asks for the code from the e-mail when this computer is not connected, and takes it back with the next question", async () => {
    let wants = true;
    const r = await make({ permissions: { decide: async () => { if (wants) throw "the server asks for the code from the e-mail"; return true; } } });
    r.site(SITE);
    await r.press(t("sites.askHere"));
    expect(r.text()).toContain(t("enroll.why"));
    expect(r.text()).not.toContain(t("sites.failed"));
    expect(r.permissions.claim).not.toHaveBeenCalled();
    expect(r.has(t("sites.read"))).toBe(false);
    await r.press(t("enroll.send"));
    expect(r.calls.some(([c]) => c === "computer_executor_code")).toBe(true);
    const digits = String(Date.now()).slice(-8);
    r.all("input").find((n) => n.attrs.get("aria-label") === t("enroll.label"))!.value = digits;
    await r.press(t("enroll.connect"));
    expect(r.calls.find(([c]) => c === "computer_executor_connect")?.[1]).toMatchObject({ code: digits });
    expect(r.text()).toContain(t("enroll.done"));
    expect(r.text()).not.toContain(digits);
    wants = false;
    await r.press(t("sites.askHere"));
    expect(r.text()).toContain(t("sites.granted", { origin: SITE }));
    expect(r.text()).not.toContain(t("enroll.done"));
  });

  it("a yes to a site does not connect this computer: that is asked natively, by itself", async () => {
    const r = await make({ permissions: { decide: async () => { throw NOT_CONNECTED; } } });
    r.site(SITE);
    await r.press(t("sites.askHere"));
    expect(r.calls.filter(([c]) => c === "computer_executor_connect")).toHaveLength(1);
    expect(r.calls.find(([c]) => c === "computer_executor_connect")?.[1]).not.toHaveProperty("code");
    expect(r.text()).toContain(t("enroll.done"));
    expect(r.permissions.claim).not.toHaveBeenCalled();
    expect(readFileSync("src-tauri/src/computer_executor/key.rs", "utf8")).toContain(`NOT_CONNECTED: &str = "${NOT_CONNECTED}"`);
  });

  describe("a question that waits", () => {
    /** The answer comes when the test says so. */
    const rigged = async (over: Record<string, unknown> = {}) => {
      let settleClaim!: (v: boolean | "over") => void, failClaim!: (e: unknown) => void;
      const claim = vi.fn((_: string, s: AbortSignal) => new Promise<boolean | "over">((ok, no) => {
        settleClaim = ok; failClaim = no;
        s.addEventListener("abort", () => no(new Error("aborted")));
      }));
      const r = await make({ permissions: { ask: vi.fn(async () => ({ decisionId: "d9", actionHash: "h", expiresAt: later, waits: true, shown: "s1" })), claim, ...over } }, given());
      r.site(SITE);
      return { ...r, answer: async (v: boolean | "over") => { settleClaim(v); await settle(); }, fail: async (e: unknown) => { failClaim(e); await settle(); } };
    };
    const off = (r: { all(tag: string): El[] }, text: string) => r.all("button").find((b) => b.textContent === text)?.disabled;

    it("for the phone: the pane stays usable, and the answer ends the wait", async () => {
      const r = await rigged();
      await r.press(t("sites.askPhone"));
      expect(r.text()).toContain(t("sites.waitsPhone"));
      expect(r.has(t("sites.answer"))).toBe(false);
      expect([off(r, t("sites.askHere")), off(r, t("sites.askPhone")), off(r, t("sites.refresh")), r.all("select")[0].disabled]).toEqual([true, true, true, true]);
      await r.press(t("sites.read")); // a permission given before
      expect(r.text()).toContain("Pro $19");
      await r.answer(true);
      expect(r.text()).toContain(t("sites.granted", { origin: SITE }));
      expect(r.text()).not.toContain(t("sites.waitsPhone"));
      expect([off(r, t("sites.askHere")), off(r, t("sites.refresh"))]).toEqual([false, false]);
      expect(r.permissions.withdraw).not.toHaveBeenCalled();
    });

    it("here: a dialog that closed by itself decides nothing, and it can be answered later", async () => {
      const words: unknown[] = ["later", true];
      const decide = vi.fn(async () => words.shift());
      const r = await rigged({ decide });
      await r.press(t("sites.askHere"));
      expect(r.text()).toContain(t("sites.later"));
      expect(r.text()).not.toContain(t("sites.refused"));
      await r.press(t("sites.answer"));
      expect(decide).toHaveBeenCalledTimes(2);
      expect(off(r, t("sites.answer"))).toBe(true); // the yes is being taken
      await r.answer(true);
      expect(r.has(t("sites.answer"))).toBe(false);
      expect(r.text()).toContain(t("sites.granted", { origin: SITE }));
    });

    it("here: a no that did not arrive is said, and it can be answered again", async () => {
      const answers = [async () => { throw new Error("the server did not take the decision"); }, async () => false];
      const r = await rigged({ decide: vi.fn(() => answers.shift()!()) });
      await r.press(t("sites.askHere"));
      expect(r.text()).toContain(t("sites.failed"));
      expect(r.text()).toContain(t("sites.waitsHere"));
      expect(off(r, t("sites.answer"))).toBe(false);
      await r.press(t("sites.answer"));
      await r.answer(false);
      expect(r.text()).toContain(t("sites.refused"));
    });

    it("says a refusal and an end that nobody chose in different words", async () => {
      for (const [got, says] of [[false, "sites.refused"], ["over", "sites.over"]] as const) {
        const r = await rigged();
        await r.press(t("sites.askPhone"));
        await r.answer(got);
        expect(r.text()).toContain(t(says));
      }
    });

    it("is taken back by Cancel, by Stop and by closing, and only then", async () => {
      for (const end of ["cancel", "reset", "dispose"] as const) {
        const r = await rigged();
        await r.press(t("sites.askPhone"));
        expect(r.permissions.withdraw).not.toHaveBeenCalled();
        if (end === "cancel") await r.press(t("sites.cancel"), 1); else { r.pane[end](); await settle(); }
        expect(r.permissions.withdraw, end).toHaveBeenCalledExactlyOnceWith("d9");
        expect(r.text()).not.toContain(t("sites.failed"));
      }
    });

    it("is taken back when it was cancelled before its answer had a number", async () => {
      let asked!: (v: unknown) => void;
      const r = await rigged({ ask: () => new Promise((ok) => { asked = ok; }) });
      await r.press(t("sites.askPhone"));
      await r.press(t("sites.cancel"));
      asked({ decisionId: "d9", actionHash: "h", expiresAt: later, waits: true, shown: "s1" });
      await settle();
      expect(r.permissions.withdraw).toHaveBeenCalledExactlyOnceWith("d9");
      expect(r.text()).not.toContain(t("sites.waitsPhone"));
    });

    it("stays while this computer is being connected and after an error", async () => {
      let e: unknown = "the server asks for the code from the e-mail";
      const r = await rigged({ decide: async () => { throw e; } });
      await r.press(t("sites.askHere"));
      expect(r.text()).toContain(t("enroll.why"));
      expect(off(r, t("sites.answer"))).toBe(false);
      e = "no answer";
      await r.press(t("sites.answer"));
      expect(r.text()).toContain(t("sites.failed"));
      expect(r.text()).not.toContain(t("enroll.why"));
      expect(off(r, t("sites.answer"))).toBe(false);
      expect(r.permissions.withdraw).not.toHaveBeenCalled();
      await r.fail(new Error("Session changed")); // nobody here can take an answer any more
      expect(r.has(t("sites.answer"))).toBe(false);
      expect(r.permissions.withdraw).toHaveBeenCalledOnce();
    });
  });

  it("stops waiting when the person cancels", async () => {
    let signal!: AbortSignal;
    const r = await make({ permissions: { claim: (_: string, s: AbortSignal) => { signal = s; return new Promise((_ok, no) => s.addEventListener("abort", () => no(new Error("aborted")))); } } });
    r.site(SITE);
    await r.press(t("sites.askPhone"));
    expect(r.text()).toContain(t("sites.asking"));
    await r.press(t("sites.cancel"));
    expect(signal.aborted).toBe(true);
    expect(r.text()).not.toContain(t("sites.asking"));
    expect(r.has(t("sites.cancel"))).toBe(false);
  });

  it("takes nothing after a cancel in the dialog, and shows what was taken in that very moment", async () => {
    let allow!: (v: boolean) => void;
    const r = await make({ permissions: { decide: () => new Promise<boolean>((ok) => { allow = ok; }) } });
    r.site(SITE);
    await r.press(t("sites.askHere"));
    await r.press(t("sites.cancel"));
    allow(true);
    await settle();
    expect(r.permissions.claim).not.toHaveBeenCalled();
    // The native claim does not know the signal: its answer still comes.
    let taken!: (v: boolean) => void;
    const late = await make({ permissions: { claim: () => new Promise<boolean>((ok) => { taken = ok; }) } });
    late.site(SITE);
    await late.pick(2, "task");
    await late.press(t("sites.askPhone"));
    await late.press(t("sites.cancel"));
    late.give(given());
    taken(true);
    await settle();
    expect(late.text()).toContain(t("sites.granted", { origin: SITE }));
    expect(late.has(t("sites.end"))).toBe(true);
  });

  it("does not wait for an answer after Stop", async () => {
    let signal!: AbortSignal;
    const r = await make({ permissions: { claim: (_: string, s: AbortSignal) => { signal = s; return new Promise(() => {}); } } });
    r.site(SITE);
    await r.press(t("sites.askPhone"));
    r.pane.reset();
    expect(signal.aborted).toBe(true);
  });

  it("keeps the one read when another page was open, and lists after a wait that failed", async () => {
    const r = await make({ permissions: { unread: () => true, reader: async () => ({ read: async () => null }) } });
    r.site(SITE);
    await r.press(t("sites.askHere"));
    await r.press(t("sites.read"));
    expect(r.text()).toContain(t("sites.readFailed"));
    expect(r.has(t("sites.read"))).toBe(true);
    const lost = await make({ permissions: { claim: async () => { throw new Error("offline"); } } });
    lost.site(SITE);
    lost.give(given());
    await lost.press(t("sites.askPhone"));
    expect(lost.text()).toContain(t("sites.failed"));
    expect(lost.has(t("sites.end"))).toBe(true);
  });

  it("does not call an unread list empty, and offers no read of a permission that no longer holds", async () => {
    const r = await make({ permissions: { held: async () => { throw new Error("offline"); } } });
    expect(r.text()).toContain(t("sites.unknown"));
    expect(r.text()).not.toContain(t("sites.none"));
    const old = await make(undefined, given({ now: false }), given({ decisionId: "d2", origin: "https://b.example.com:8443" }));
    expect(old.text()).toContain(t("sites.stale"));
    expect(old.all("button").filter((b) => b.textContent === t("sites.read"))).toHaveLength(1);
    // A browser of its own needs a plain name on the usual port.
    expect(old.has(t("sites.ownOpen"))).toBe(false);
    expect(old.all("button").find((b) => b.textContent === t("sites.end"))?.attrs.get("aria-label")).toBe(`${t("sites.end")}: ${SITE}`);
  });

  it("lists what was given; only what this task and agent may use can be read, all of it can be ended", async () => {
    const r = await make(undefined, given(), given({ decisionId: "d2", agentId: "a2", origin: "https://b.example.com" }), { decisionId: "d3", duration: "task", surface: "cli", expiresAt: later, verified: false });
    expect(r.all("button").filter((b) => b.textContent === t("sites.read"))).toHaveLength(1);
    expect(r.all("button").filter((b) => b.textContent === t("sites.end"))).toHaveLength(3);
    expect(r.text()).toContain(t("sites.unverified"));
    await r.press(t("sites.end"), 2);
    expect(r.permissions.end).toHaveBeenCalledWith("d3");
    expect(r.text()).toContain(t("sites.ended"));
    expect(r.text()).toContain(t("sites.none"));
  });

  it("can end a permission while a question is open and without a running task", async () => {
    const r = await make({ permissions: { claim: () => new Promise(() => {}) } }, given());
    r.site(SITE);
    await r.press(t("sites.askPhone"));
    await r.press(t("sites.end"));
    expect(r.permissions.end).toHaveBeenCalledWith("d1");
    const none = await make({ deps: { runs: async () => [] } }, given());
    expect(none.open).toHaveBeenLastCalledWith(undefined);
    expect(none.text()).toContain(t("sites.noRuns"));
    expect(none.has(t("sites.end"))).toBe(true);
    const broken = await make({ deps: { run: async () => { throw new Error("offline"); } } }, given());
    expect(broken.has(t("sites.end"))).toBe(true);
    expect(broken.text()).toContain(t("sites.failed"));
  });

  it("tries an end again until the server took it, also one of an earlier start", async () => {
    const r = await make({ permissions: { revokesFinished: false } });
    const before = r.open.mock.calls.length;
    r.permissions.revokesFinished = true;
    await vi.waitFor(() => expect(r.open.mock.calls.length).toBeGreaterThan(before));
    await settle();
    const after = r.open.mock.calls.length;
    await new Promise((ok) => setTimeout(ok, 60));
    expect(r.open.mock.calls.length).toBe(after);
    const pending = await make({ permissions: { end: vi.fn(async () => false) } }, given());
    const opened = pending.open.mock.calls.length;
    pending.permissions.revokesFinished = false;
    await pending.press(t("sites.end"));
    expect(pending.text()).toContain(t("sites.endPending"));
    await vi.waitFor(() => expect(pending.open.mock.calls.length).toBeGreaterThan(opened + 1));
    const failed = await make({ permissions: { end: vi.fn(async () => { throw new Error("disk"); }) } }, given());
    await failed.press(t("sites.end"));
    expect(failed.text()).toContain(t("sites.endFailed"));
  });

  it("an earlier retry does not stop the retry of a later end", async () => {
    const r = await make({ permissions: { end: vi.fn(async () => false) } }, given(), given({ decisionId: "d2" }));
    let first!: (v: SitePermissions) => void;
    r.open.mockImplementationOnce(() => new Promise((ok) => { first = ok; }));
    const opened = r.open.mock.calls.length;
    await r.press(t("sites.end"));
    await vi.waitFor(() => expect(r.open.mock.calls.length).toBe(opened + 1));
    await r.press(t("sites.end"), 1);
    first({ ...r.permissions, revokesFinished: true } as unknown as SitePermissions);
    await vi.waitFor(() => expect(r.open.mock.calls.length).toBeGreaterThan(opened + 1));
  });

  it("can end a permission while another agent is loading, and drops what is gone from the screen", async () => {
    const r = await make(undefined, given());
    let connected!: (v: SitePermissions) => void;
    r.open.mockImplementationOnce(() => new Promise((ok) => { connected = ok; }));
    await r.pick(1, "a2");
    await r.press(t("sites.end"));
    expect(r.permissions.end).toHaveBeenCalledWith("d1");
    connected(r.permissions as unknown as SitePermissions);
    await settle();
    expect(r.text()).toContain(t("sites.none"));
    r.pane.dispose();
    r.give(given());
    await r.pane.refresh();
    expect(r.text()).not.toContain(SITE);
  });

  it("asks nothing for the earlier task when the chosen one cannot be loaded", async () => {
    const r = await make({ deps: { run: async (id) => { if (id === "r2") throw new Error("offline"); return RUN; } } }, given());
    r.site(SITE);
    await r.pick(0, "r2");
    expect(r.text()).toContain(t("sites.failed"));
    await r.press(t("sites.askHere"));
    await r.press(t("sites.askPhone"));
    expect(r.permissions.ask).not.toHaveBeenCalled();
    expect(r.has(t("sites.end"))).toBe(true);
    expect(r.has(t("sites.read"))).toBe(false);
  });

  it("keeps an allowed read when the list cannot be read right after it", async () => {
    const r = await make();
    r.permissions.held.mockRejectedValue(new Error("offline"));
    r.site(SITE);
    await r.press(t("sites.askHere"));
    expect(r.text()).toContain(t("sites.granted", { origin: SITE }));
    await r.press(t("sites.read"));
    expect(r.permissions.reader).toHaveBeenCalledWith("d9", "dom");
  });

  it("shows nothing of a read that ends after Stop, and gives the keyboard back after one", async () => {
    let page!: (v: string) => void;
    const r = await make({ permissions: { reader: async () => ({ read: () => new Promise<string>((ok) => { page = ok; }) }) } }, given());
    r.all("button").find((b) => b.textContent === t("sites.read"))?.focus();
    await r.press(t("sites.read"));
    r.pane.reset();
    El.focused = null; // as an engine that takes it from a disabled button
    page("<title>Prices</title><p>Pro $19</p>");
    await settle();
    expect(r.text()).not.toContain("Pro $19");
    expect(r.text()).not.toContain(t("sites.reading"));
    expect(El.focused).toBe(r.all("button").find((b) => b.textContent === t("sites.read")));
  });

  it("gives the keyboard back to the button that asked, but not to someone who went on", async () => {
    const r = await make();
    r.site(SITE);
    const ask = r.all("button").find((b) => b.textContent === t("sites.askHere"))!;
    let answer!: (yes: boolean) => void;
    const cancel = r.all("button").find((b) => b.textContent === t("sites.cancel"))!; // leaves the screen with the question
    for (const other of [null, r.all("input")[0], cancel]) {
      r.permissions.decide.mockImplementationOnce(() => new Promise<boolean>((ok) => { answer = ok; }));
      ask.focus();
      await r.press(t("sites.askHere"));
      expect(ask.disabled).toBe(true);
      if (other === cancel) cancel.hidden = true;
      El.focused = other; // as an engine that takes it from a disabled button
      if (other) Object.assign(other, { isConnected: true });
      answer(false);
      await settle();
      expect(El.focused).toBe(other && other !== cancel ? other : ask);
    }
  });

  it("can forget the computer it connected, and tells whoever else signs with the key", async () => {
    for (const [answer, key, told] of [["removed", "forgotten", 1], ["nothing", "noKey", 1], ["unconfirmed", "forgetLater", 1], [null, "", 0], ["in progress", "busy", 0], ["keychain", "forgetFailed", 0]] as const) {
      const forgotten = vi.fn();
      const asked: string[] = [];
      const r = await make({ deps: { forgotten, invoke: async (cmd: string) => {
        if (cmd !== "computer_executor_forget") return null;
        asked.push(cmd);
        if (answer === "in progress" || answer === "keychain") throw answer;
        return answer;
      } } });
      await r.press(wordsFor(t, () => undefined)("computer.work.forget"));
      expect(asked, String(answer)).toHaveLength(1);
      expect(forgotten, String(answer)).toHaveBeenCalledTimes(told);
      if (key) expect(r.text()).toContain(wordsFor(t, () => undefined)(`computer.work.${key}`));
      else expect(r.text()).not.toContain(t("sites.failed"));
    }
  });

  it("leaves the keyboard on a button when the list is drawn again", async () => {
    const r = await make(undefined, given(), given({ decisionId: "d2" }));
    const end = r.all("button").find((b) => b.textContent === t("sites.end"));
    end?.focus();
    await r.press(t("sites.end"));
    expect(El.focused).not.toBe(end);
    expect(r.all("button")).toContain(El.focused);
  });
});

describe("the browser for one site (BIL-09)", () => {
  const own = { decisionId: "d1", origin: SITE, extra: ["https://cdn.example.net"], signedIn: true, endsAt: later, refused: [{ host: "ads.example.org", times: 4 }] };

  it("opens with the person's choices, shows what it blocks and closes", async () => {
    let state: unknown = null;
    const r = await make({ own: () => state, start: async () => { state = own; return true; } }, given());
    r.all("input")[1].value = "500";
    r.all("textarea")[0].value = "cdn.example.net\n";
    const sign = r.all("input")[2];
    expect(sign.checked).toBe(false);
    sign.checked = true;
    await r.press(t("sites.ownOpen"));
    expect(r.calls.find(([c]) => c === "site_session_start")?.[1]).toEqual({ wish: { target: { decisionId: "d1", grant: {} }, minutes: 60, extra: ["https://cdn.example.net"], signIn: true } });
    expect(sign.checked).toBe(false);
    expect(r.text()).toContain(t("sites.blocked", { hosts: "ads.example.org" }));
    expect(r.text()).toContain(t("sites.signedIn"));
    const go = r.all("button").find((b) => b.textContent === t("sites.ownGo"));
    state = { ...own, refused: [{ host: "ads.example.org", times: 9 }, { host: "b.example.org", times: 1 }] };
    await vi.waitFor(() => expect(r.text()).toContain("b.example.org"));
    // Only the sentence changed: the buttons are the same ones.
    expect(r.all("button")).toContain(go);
    await r.press(t("sites.ownGo"));
    expect(r.calls.find(([c]) => c === "browser_dispatch")?.[1]).toMatchObject({ token: "tok", action: { op: "navigate", url: `${SITE}/` } });
    state = null;
    await vi.waitFor(() => expect(r.has(t("sites.ownEnd"))).toBe(false));
    state = own;
    await r.pane.refresh();
    state = null;
    await r.press(t("sites.ownEnd"));
    expect(r.calls.some(([c]) => c === "site_session_end")).toBe(true);
    expect(r.pane.current()).toBeNull();
  });

  it("says when it was refused, could not open or was given a bad address", async () => {
    const no = await make({ start: async () => false }, given());
    await no.press(t("sites.ownOpen"));
    expect(no.text()).toContain(t("sites.refused"));
    const failed = await make({ start: async () => { throw new Error("secret detail"); } }, given());
    await failed.press(t("sites.ownOpen"));
    expect(failed.text()).toContain(t("sites.ownFailed"));
    expect(failed.text()).not.toContain("secret detail");
    failed.all("textarea")[0].value = "http://x.example.org";
    const before = failed.calls.filter(([c]) => c === "site_session_start").length;
    await failed.press(t("sites.ownOpen"));
    expect(failed.calls.filter(([c]) => c === "site_session_start")).toHaveLength(before);
  });
});

describe("parts", () => {
  it("takes an address or a bare name as an exact origin", () => {
    expect(siteOrigin(" App.Example.com/a?b#c ")).toBe(SITE);
    expect(siteOrigin("https://app.example.com:8443/")).toBe("https://app.example.com:8443");
    for (const bad of ["", "http://a.example.com", "ftp://a.example.com", "https://u@a.example.com", "https://a@b@c", "*.example.com", "intranet"]) expect(siteOrigin(bad), bad).toBeNull();
  });
  it("reads the agents of a run once each and refuses something else", () => {
    expect(siteRun({ companyId: "c1", planVersion: 3, steps: [{ agentId: "a1", agent: { name: "Reader" } }, { agentId: "a1" }, { agentId: "a2", name: "Draft" }, { agentId: null }] }))
      .toEqual({ companyId: "c1", planVersion: 3, agents: [{ id: "a1", name: "Reader" }, { id: "a2", name: "Draft" }] });
    expect(() => siteRun({ companyId: "c1" })).toThrow();
    expect(() => siteRun(null)).toThrow();
  });
  it("is not there without its switch or without a signed-in person", () => {
    const deps = { cfg: { apiUrl: "https://api.example.invalid", token: "x.y.z" } as never, t, invoke: vi.fn(), gate: vi.fn(), addToMessage: vi.fn() };
    expect(openSitePermissionsPane(deps)).toBeNull();
    kept.set("bv.flags.siteRead", "1");
    expect(openSitePermissionsPane(deps)).toBeNull();
    expect(deps.invoke).not.toHaveBeenCalled();
  });
  it("has its words in every language", () => {
    const keys = Object.keys(MESSAGES.en).filter((k) => k.startsWith("sites."));
    expect(keys.length).toBeGreaterThan(40);
    for (const locale of LOCALES.filter((l) => l !== "en"))
      expect(keys.filter((k) => makeT(locale)(k) === MESSAGES.en[k] && !["sites.agent", "sites.site"].includes(k)), locale).toEqual([]);
  });
});
