import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemoryGovernance, type Governance } from "../governance";
import {
  APPROVAL_LIFETIME_MS,
  bridgeGovernance,
  companionApprove,
  companionReject,
  type CompanionDecisionEnv,
  type CompanionOutcome,
  type RelayBridge,
} from "../relay-bridge";

// BRA-228: a phone approve/reject only starts the host's native confirm for a request THIS bridge showed.
// Every negative case below is "nothing ran / the phone is told".

const fakeBridge = () => ({ emitApprovalRequest: vi.fn(async () => {}), emitAudit: vi.fn(async () => {}) }) as unknown as RelayBridge;
const T = (key: string) => key;

function rig(over: { gov?: Governance; clock?: { now: number } } = {}) {
  const clock = over.clock ?? { now: 1_000 };
  const base = over.gov ?? createMemoryGovernance();
  const mirror = bridgeGovernance(base, fakeBridge(), () => clock.now);
  const open = new Map<string, (o: CompanionOutcome) => void>();
  const audits: string[] = [];
  const owner = { live: true };
  const env = (): CompanionDecisionEnv => ({
    gov: mirror, ageMs: id => mirror.mirroredAgeMs(id), forget: id => mirror.forgetMirrored(id), open, audit: s => audits.push(s), t: T,
    claim: id => mirror.claimApproval(id), release: id => mirror.releaseApproval(id), owns: () => owner.live,
  });
  /** A governed action waiting in the "modal": the map entry is what the local approval dialog registers. */
  const waiting = async (kind = "command.run", detail = { argv: ["ls"], summary: "list files" }) => {
    const res = await mirror.request(kind, detail);
    expect(res.decision).toBe("require-approval");
    const settled: CompanionOutcome[] = [];
    open.set(res.actionId, o => { settled.push(o); open.delete(res.actionId); });
    return { id: res.actionId, settled, detail };
  };
  return { clock, base, mirror, open, audits, env, waiting, owner };
}

describe("BRA-251: the ledger tells which decisions the phone started", () => {
  const decisions = async (r: ReturnType<typeof rig>) => (await r.base.recent(50)).filter(e => e.decision === "require-approval" && e.outcome !== "pending").map(e => [e.outcome, e.origin]);

  it("a phone approve is recorded as 'phone'; the desk's own approve of another request stays 'local'", async () => {
    const r = rig();
    const phone = await r.waiting(); const desk = await r.waiting();
    r.clock.now += 1_000;
    expect(await companionApprove(r.env(), phone.id)).toBe("approved");
    await r.mirror.approve(desk.id);
    expect(await decisions(r)).toEqual([["approved", "phone"], ["approved", "local"]]);
  });

  it("a phone reject, and a phone approve that arrives too late, are recorded as 'phone'", async () => {
    const r = rig();
    const a = await r.waiting(); const b = await r.waiting();
    expect(await companionReject(r.env(), a.id)).toBe("rejected");
    r.clock.now += APPROVAL_LIFETIME_MS;
    expect(await companionApprove(r.env(), b.id)).toBe("expired");
    expect(await decisions(r)).toEqual([["rejected", "phone"], ["rejected", "phone"]]);
  });

  it("the mirroring decorator hands the origin to the real gate unchanged", async () => {
    const base = createMemoryGovernance();
    const approve = vi.spyOn(base, "approve"); const reject = vi.spyOn(base, "reject");
    const mirror = bridgeGovernance(base, fakeBridge(), () => 1_000);
    const a = await mirror.request("command.run", { argv: ["ls"], summary: "x" });
    await mirror.approve(a.actionId, "phone");
    const b = await mirror.request("command.run", { argv: ["ls"], summary: "x" });
    await mirror.reject(b.actionId, "phone");
    expect(approve).toHaveBeenCalledWith(a.actionId, "phone");
    expect(reject).toHaveBeenCalledWith(b.actionId, "phone");
  });
});

describe("companion approve (desktop)", () => {
  it("approve → native confirm via governance → the waiting modal gets the grant once; the phone is told", async () => {
    const r = rig(); const { id, settled } = await r.waiting();
    r.clock.now += 5_000;
    expect(await companionApprove(r.env(), id)).toBe("approved");
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({ approved: true, token: expect.stringMatching(/^tok_/) });
    expect(r.audits).toEqual(["companion.waitingHere", "companion.approvedHere"]);
  });

  it("negative: an id this bridge never mirrored (made up, from before the companion started, or another session) is refused and governance is not touched", async () => {
    const gov = createMemoryGovernance(); const approve = vi.spyOn(gov, "approve"); const reject = vi.spyOn(gov, "reject");
    const r = rig({ gov });
    const pendingElsewhere = await r.base.request("command.run", { argv: ["rm"], summary: "elsewhere" }); // never went through the mirroring gate
    for (const id of ["act_made_up", pendingElsewhere.actionId]) {
      expect(await companionApprove(r.env(), id)).toBe("refused");
      expect(await companionReject(r.env(), id)).toBe("refused");
    }
    expect(approve).not.toHaveBeenCalled(); expect(reject).not.toHaveBeenCalled();
    expect(r.audits).toEqual(Array(4).fill("companion.refusedUnknown"));
  });

  it("negative: a replayed approve cannot approve twice and cannot approve a different action", async () => {
    const r = rig(); const a = await r.waiting("command.run", { argv: ["ls"], summary: "A" }); const b = await r.waiting("command.run", { argv: ["touch", "y"], summary: "B" });
    expect(await companionApprove(r.env(), a.id)).toBe("approved");
    expect(await companionApprove(r.env(), a.id)).toBe("refused"); // replay
    expect(a.settled).toHaveLength(1); expect(b.settled).toHaveLength(0);
    // the grant minted for A is bound to A's action: it cannot be spent on B
    const grant = a.settled[0].token!;
    expect(await r.base.consume(grant, "command.run", { argv: ["touch", "y"], summary: "B" })).toBe(false);
  });

  it("negative: after the approval lifetime the phone's approve is rejected as expired and the native dialog never opens", async () => {
    const gov = createMemoryGovernance(); const approve = vi.spyOn(gov, "approve"); const reject = vi.spyOn(gov, "reject");
    const r = rig({ gov });
    const { id, settled } = await r.waiting();
    r.clock.now += APPROVAL_LIFETIME_MS;
    expect(await companionApprove(r.env(), id)).toBe("expired");
    expect(approve).not.toHaveBeenCalled(); expect(reject).toHaveBeenCalledWith(id, "phone");
    expect(settled).toEqual([{ approved: false, expired: true }]);
    expect(r.audits).toEqual(["companion.refusedExpired"]);
    expect(await companionApprove(r.env(), id)).toBe("refused"); // and nothing is left to approve
  });

  it("negative: the native dialog denied/dismissed/timed out (no token) → not confirmed, nothing runs, the modal is rejected", async () => {
    const gov = createMemoryGovernance(); vi.spyOn(gov, "approve").mockResolvedValue({ token: "" }); // the Rust host returns token null → ""
    const r = rig({ gov });
    const { id, settled } = await r.waiting();
    expect(await companionApprove(r.env(), id)).toBe("not-confirmed");
    expect(settled).toEqual([{ approved: false, notConfirmed: true }]);
    expect(r.audits).toEqual(["companion.waitingHere", "companion.notConfirmed"]);
  });

  it("negative: the local user already decided → the phone's approve is refused, not turned into a second grant", async () => {
    const r = rig(); const { id } = await r.waiting();
    await r.base.reject(id); // local click settled it first
    expect(await companionApprove(r.env(), id)).toBe("refused");
    expect(r.audits.at(-1)).toBe("companion.refusedUnknown");
  });

  it("negative: nothing waits for the grant (modal gone) → refused, no dangling token is reported as approved", async () => {
    const r = rig(); const { id } = await r.waiting(); r.open.delete(id);
    expect(await companionApprove(r.env(), id)).toBe("refused");
    expect(r.audits.at(-1)).toBe("companion.noLocalRequest");
  });

  it("a phone reject of a mirrored request rejects it and closes the modal", async () => {
    const r = rig(); const { id, settled } = await r.waiting();
    expect(await companionReject(r.env(), id)).toBe("rejected");
    expect(settled).toEqual([{ approved: false }]);
    expect(await companionApprove(r.env(), id)).toBe("refused"); // nothing left to approve afterwards
  });

  /** The host's native confirm, held open by the test until `answer()` (Rust `approve_action` blocks on the dialog). */
  function heldNativeConfirm(gov: Governance) {
    let answer!: (token: string) => void;
    const approve = vi.spyOn(gov, "approve").mockImplementation(() => new Promise(res => { answer = token => res({ token }); }));
    return { approve, answer: (token: string) => answer(token) };
  }

  it("a second phone approve while the first native confirm is open is idempotent: nothing changes, the request stays answerable", async () => {
    const gov = createMemoryGovernance(); const held = heldNativeConfirm(gov); const reject = vi.spyOn(gov, "reject");
    const r = rig({ gov }); const { id, settled } = await r.waiting();
    const first = companionApprove(r.env(), id);
    expect(await companionApprove(r.env(), id)).toBe("waiting"); // double tap / re-delivered command
    expect(held.approve).toHaveBeenCalledTimes(1);
    expect(reject).not.toHaveBeenCalled(); expect(settled).toHaveLength(0);
    expect(r.mirror.mirroredAgeMs(id)).not.toBeNull(); // still decidable: a phone reject can still reach it
    held.answer("tok_grant"); // the human allows at the desk
    expect(await first).toBe("approved");
    expect(settled).toEqual([{ approved: true, token: "tok_grant" }]);
  });

  it("negative (O1): approve, approve, then a phone REJECT rejects the request and closes the local window; a late allow at the desk hands out nothing", async () => {
    const gov = createMemoryGovernance(); const held = heldNativeConfirm(gov); const reject = vi.spyOn(gov, "reject");
    const r = rig({ gov }); const { id, settled } = await r.waiting();
    const first = companionApprove(r.env(), id);
    expect(await companionApprove(r.env(), id)).toBe("waiting");
    expect(await companionReject(r.env(), id)).toBe("rejected"); // not "unknown request"
    expect(reject).toHaveBeenCalledWith(id, "phone");
    expect(settled).toEqual([{ approved: false }]); // the local window is closed and rejected
    expect(r.audits).not.toContain("companion.refusedUnknown");
    held.answer("tok_late"); // the native confirm still answers afterwards
    expect(await first).toBe("rejected");
    expect(settled).toEqual([{ approved: false }]); // no grant was handed to anyone
    expect(r.audits).not.toContain("companion.approvedHere");
  });

  it("negative (Codex P2, locally started confirm): the desk clicked Allow first, the phone approves then REJECTS: the reject reaches the open native confirm and nothing is granted", async () => {
    // The Rust host drops the pending record BEFORE it awaits the native confirm: while the desk's confirm is open a
    // second approve for the same id throws "no pending action". That must not make the request unanswerable.
    const gov = createMemoryGovernance();
    let answerLocal!: (token: string) => void;
    const approve = vi.spyOn(gov, "approve")
      .mockImplementationOnce(() => new Promise(res => { answerLocal = token => res({ token }); }))
      .mockRejectedValue(new Error("no pending action for that id"));
    const reject = vi.spyOn(gov, "reject");
    const r = rig({ gov }); const { id, settled } = await r.waiting();
    const local = r.mirror.approve(id); // what ui.ts gateAction/gateForToken do after the desk's click (deps.gov is the mirror)
    expect(approve).toHaveBeenCalledTimes(1);
    expect(await companionApprove(r.env(), id)).toBe("waiting"); // refused as a SECOND approve, but the request stays answerable
    expect(approve).toHaveBeenCalledTimes(1); // the phone's approve never reached governance
    expect(r.mirror.mirroredAgeMs(id)).not.toBeNull();
    expect(await companionReject(r.env(), id)).toBe("rejected"); // not "unknown request"
    expect(reject).toHaveBeenCalledWith(id, "phone");
    expect(r.audits).not.toContain("companion.refusedUnknown");
    answerLocal("tok_late"); await local;
    expect(settled).toEqual([{ approved: false }]); // the phone's reject closed the window as a rejection; no grant went to anyone
    expect(r.audits).not.toContain("companion.approvedHere");
  });

  it("negative (review D1 of #54): the desk approved and got its grant → a LATE phone reject/approve is refused with a visible line, not answered as a fresh 'rejected'", async () => {
    // Before: the request stayed "mirrored" after a local approve, so a phone RET got "rejected" although the action had run.
    const r = rig(); const { id } = await r.waiting();
    const grant = await r.mirror.approve(id); // the desk's own click (deps.gov is the mirror)
    expect(grant.token).toMatch(/^tok_/);
    expect(r.mirror.mirroredAgeMs(id)).toBeNull(); // settled: no longer answerable from the phone
    expect(await companionReject(r.env(), id)).toBe("refused");
    expect(await companionApprove(r.env(), id)).toBe("refused");
    expect(r.audits).toEqual(["companion.refusedUnknown", "companion.refusedUnknown"]);
  });

  it("a local approve that FAILS keeps the request answerable (the desk may retry, the phone may still reject)", async () => {
    const gov = createMemoryGovernance();
    vi.spyOn(gov, "approve").mockRejectedValueOnce(new Error("native confirm failed"));
    const r = rig({ gov }); const { id } = await r.waiting();
    await expect(r.mirror.approve(id)).rejects.toThrow();
    expect(r.mirror.mirroredAgeMs(id)).not.toBeNull();
  });

  it("a local approve that finished (or failed) no longer blocks the slot", async () => {
    const r = rig(); const { id } = await r.waiting();
    await r.mirror.approve(id); // desk approved and the confirm completed
    expect(r.mirror.claimApproval(id)).toBe(true); // nothing local is in flight any more
    r.mirror.releaseApproval(id);
    await expect(r.mirror.approve(id)).rejects.toThrow(); // a second approve of a spent record throws
    expect(r.mirror.claimApproval(id)).toBe(true); // and the failed attempt did not leave the slot taken
  });

  it("negative (D1): the companion was switched off while the native confirm was open → the grant is not handed to the local window", async () => {
    const gov = createMemoryGovernance(); const held = heldNativeConfirm(gov);
    const r = rig({ gov }); const { id, settled } = await r.waiting();
    const first = companionApprove(r.env(), id);
    r.owner.live = false;
    held.answer("tok_grant");
    expect(await first).toBe("refused");
    expect(settled).toHaveLength(0);
    expect(r.audits).not.toContain("companion.approvedHere");
  });

  it("a request mirrored by an OLD bridge cannot be decided through a new one", async () => {
    const r1 = rig(); const { id } = await r1.waiting();
    const newMirror = bridgeGovernance(r1.base, fakeBridge()); // companion toggled off and on
    expect(newMirror.mirroredAgeMs(id)).toBeNull();
  });
});

describe("BRA-251: the ledger view (actual ui.ts renderAuditRow)", () => {
  const source = ts.createSourceFile("ui.ts", readFileSync(new URL("../ui.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
  const fn = source.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === "renderAuditRow")!.getText(source);
  const render = runInNewContext(`${ts.transpileModule(fn, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText};renderAuditRow`, {
    el: (_tag: string, cls?: string, text?: string) => ({ cls, text, children: [] as unknown[], append(...a: unknown[]) { this.children.push(...a); } }),
    formatTime: (ts: number) => `t${ts}`,
  }) as (e: unknown, t: (k: string) => string) => { children: Array<{ cls: string; text: string }> };
  const row = (e: object) => render({ seq: 1, ts: 5, kind: "command.run", decision: "require-approval", summary: "", ...e }, k => `<${k}>`);

  it("a decision the phone started reads 'approved · from phone' in the outcome cell; the row keeps its three cells", () => {
    const r = row({ outcome: "approved", origin: "phone" });
    expect(r.children).toHaveLength(3);
    expect(r.children[2]).toMatchObject({ cls: "audit-outcome", text: "approved · <audit.fromPhone>" });
  });

  it("a rejected one from the phone keeps the 'bad' styling; a local one, an old line and an odd origin show the outcome alone", () => {
    expect(row({ outcome: "rejected", origin: "phone" }).children[2]).toMatchObject({ cls: "audit-outcome bad", text: "rejected · <audit.fromPhone>" });
    for (const origin of ["local", undefined, "<b>phone</b>"]) expect(row({ outcome: "approved", origin }).children[2].text).toBe("approved");
  });
});

describe("approval modal lifetime and decline reasons (actual ui.ts code)", () => {
  afterEach(() => { vi.useRealTimers(); });
  const source = ts.createSourceFile("ui.ts", readFileSync(new URL("../ui.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
  const pick = (name: string) => source.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === name)!.getText(source);
  const code = (...names: string[]) => ts.transpileModule(names.map(pick).join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

  function stubDom() {
    const mk = (text = ""): any => ({ textContent: text, children: [] as unknown[], append(...a: unknown[]) { this.children.push(...a); }, addEventListener() {}, setAttribute() {}, remove: vi.fn(), focus() {} });
    return mk;
  }

  it("the modal rejects itself when the lifetime runs out and counts down", async () => {
    vi.useFakeTimers();
    const mk = stubDom(); const openApprovals = new Map<string, (o: unknown) => void>(); const root = mk();
    const modal = runInNewContext(`${code("showApprovalModal")};showApprovalModal`, {
      el: (_tag: string, _cls?: string, text?: string) => mk(text), createBrandMotion: () => ({ element: mk(), dispose() {} }),
      containDialog: () => () => {}, openApprovals, APPROVAL_LIFETIME_MS, Date, setInterval, clearInterval, setTimeout, clearTimeout,
    }) as (...a: any[]) => Promise<unknown>;
    const t = (key: string, vars?: { s: number }) => (vars ? `${key}:${vars.s}` : key);
    const outcome = modal({ t, root }, "act_1", { summary: "a picture of the window" }, "why", false);
    expect(openApprovals.has("act_1")).toBe(true);
    let done = false; void outcome.then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(APPROVAL_LIFETIME_MS - 1);
    expect(done).toBe(false); expect(openApprovals.has("act_1")).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toEqual({ approved: false, expired: true });
    expect(openApprovals.has("act_1")).toBe(false);
  });

  it("a question that waits has no countdown and is still there a day later", async () => {
    vi.useFakeTimers();
    const mk = stubDom(); const openApprovals = new Map<string, (o: unknown) => void>(); const root = mk(); const texts: any[] = [];
    const modal = runInNewContext(code("showApprovalModal") + ";showApprovalModal", {
      el: (_tag: string, _cls?: string, text?: string) => { const e = mk(text); texts.push(e); return e; }, createBrandMotion: () => ({ element: mk(), dispose() {} }),
      containDialog: () => () => {}, openApprovals, APPROVAL_LIFETIME_MS, Date, setInterval, clearInterval, setTimeout, clearTimeout,
    }) as (...a: any[]) => Promise<unknown>;
    const outcome = modal({ t: (k: string) => k, root }, "act_1", { summary: "list files" }, "why", true);
    await vi.advanceTimersByTimeAsync(24 * 3_600_000);
    expect(openApprovals.has("act_1")).toBe(true);
    expect(texts.some(e => e.textContent === "gov.waits")).toBe(true);
    expect(texts.some(e => String(e.textContent).startsWith("gov.remaining"))).toBe(false);
    openApprovals.get("act_1")!({ approved: true });
    expect(await outcome).toEqual({ approved: true });
  });

  describe("a yes after a long wait", () => {
    /** The host's answers in order, and what the person does at each question (the time they take, then the outcome). */
    function gateWith(answers: object[], person: Array<[number, object]>) {
      let now = 0;
      const gov = { request: vi.fn(async () => ({ actionId: "a" + gov.request.mock.calls.length, decision: "require-approval", reason: "r", ...answers.shift() })), reject: vi.fn(async (_id: string) => {}), approve: vi.fn(async (id: string) => ({ token: "for " + id })) };
      const modal = vi.fn(async (..._a: unknown[]) => { const [took, outcome] = person.shift()!; now += took; return outcome; });
      const gate = runInNewContext(code("declineReason", "gateForToken") + ";gateForToken", { reasonWords: (_t: unknown, r: string) => r, stopsRunning: 0, stopEpoch: 0, APPROVAL_LIFETIME_MS, showApprovalModal: modal, Date: { now: () => now } }) as (...a: any[]) => Promise<any>;
      return { gov, modal, pass: (ms: number) => { now += ms; }, run: (kind ="command.run", signal?: AbortSignal) => gate({ gov, t: (k: string) => k }, kind, { summary: "x" }, undefined, 0, () => true, signal) };
    }
    const HOUR = 3_600_000, yes = { approved: true };

    it("a quick yes uses the request the person read", async () => {
      const g = gateWith([{}], [[900, yes]]);
      expect(await g.run()).toEqual({ ok: true, token: "for a1" });
      expect(g.gov.request).toHaveBeenCalledTimes(1);
    });
    it("the host looks at the action again; the old request is retired and never approved", async () => {
      const g = gateWith([{}, {}], [[HOUR, yes]]);
      expect(await g.run()).toEqual({ ok: true, token: "for a2" });
      expect(g.gov.reject.mock.calls).toEqual([["a1"]]);
      expect(g.gov.approve.mock.calls).toEqual([["a2"]]);
      expect(g.modal).toHaveBeenCalledTimes(1);
    });
    it("another answer of the host is read first, and only a yes to that one acts", async () => {
      const g = gateWith([{}, { reason: "now outside the folder" }], [[HOUR, yes], [1_000, { approved: false }]]);
      expect(await g.run()).toEqual({ ok: false, reason: "gov.rejectedByUser" });
      expect(g.modal.mock.calls[1][3]).toBe("now outside the folder");
      expect(g.gov.approve).not.toHaveBeenCalled();
    });
    it("a stop takes the open question of the host away, and a late yes to it gives nothing", async () => {
      const stop = new AbortController();
      const g = gateWith([{}], [[900, yes]]);
      let answer!: (v: { token: string }) => void;
      g.gov.approve.mockReturnValueOnce(new Promise(r => { answer = r; }));
      const out = g.run("computer.read", stop.signal);
      await vi.waitFor(() => expect(g.gov.approve).toHaveBeenCalledTimes(1));
      stop.abort();
      expect(g.gov.reject.mock.calls).toEqual([["a1"]]);
      answer({ token: "late" });
      expect(await out).toEqual({ ok: false, reason: "gov.resolvedElsewhere" });
    });
    it("an action the host refuses by now does not run", async () => {
      const g = gateWith([{}, { decision: "deny" }], [[HOUR, yes]]);
      expect(await g.run()).toEqual({ ok: false, reason: "gov.denied" });
      expect(g.gov.approve).not.toHaveBeenCalled();
    });
    it("a yes at 55 s and an Allow 70 s later: the window belongs to a fresh request, so the Allow counts", async () => {
      const g = gateWith([{}, {}], [[55_000, yes]]);
      g.gov.approve.mockImplementationOnce(async id => { g.pass(70_000); return { token: "for " + id }; });
      expect(await g.run()).toEqual({ ok: true, token: "for a2" });
      expect(g.gov.request.mock.calls.map(c => (c as unknown[])[2])).toEqual([undefined, { actionId: "a1", quiet: true }]);
      expect(g.modal).toHaveBeenCalledTimes(1);
    });
    it.each(["refuses", "throws"])("the host's window that closed by itself is no answer: the question stands again (%s)", async how => {
      const g = gateWith([{}, {}], [[900, yes], [900, yes]]);
      g.gov.approve.mockImplementationOnce(async () => { g.pass(APPROVAL_LIFETIME_MS); if (how === "throws") throw new Error("gone"); return {} as { token: string }; });
      expect(await g.run()).toEqual({ ok: true, token: "for a2" });
      expect(g.modal.mock.calls.map(c => c[1])).toEqual(["a1", "a2"]);
    });
    it("a no in the host's window is a no", async () => {
      const g = gateWith([{}], [[900, yes]]);
      g.gov.approve.mockImplementationOnce(async () => { g.pass(30_000); return {} as { token: string }; });
      expect(await g.run()).toEqual({ ok: false, reason: "gov.rejectedByUser" });
      expect(g.modal).toHaveBeenCalledTimes(1);
    });
    it("a picture or a click of the computer pane keeps its time",async () => {
      const g = gateWith([{}], [[HOUR, { approved: false, expired: true }]]);
      expect(await g.run("computer.interact")).toEqual({ ok: false, reason: "gov.expired" });
      expect(g.modal.mock.calls[0][4]).toBe(false);
    });
  });

  describe("a yes from the phone to a question that waits (bridge, gate and phone together)", () => {
    const HOUR = 3_600_000;
    function world() {
      const clock = { now: 1_000 };
      const bridge = { emitApprovalRequest: vi.fn(async (_id: string) => {}), emitAudit: vi.fn(async () => {}) };
      const base = createMemoryGovernance(); const r = { reason: "r" }; const hold: { until?: Promise<void> } = {};
      const ask = base.request.bind(base);
      base.request = async (kind, detail) => { await hold.until; return { ...await ask(kind, detail), reason: r.reason }; };
      /** What the person does in the host's own window, in order; the time it takes, and what they press ("" = Don't allow, or nobody). */
      const windows: Array<(id: string) => Promise<{ token: string }>> = [];
      const real = base.approve.bind(base); const approve = vi.fn((id: string, _origin?: string) => windows.shift()!(id)); base.approve = approve;
      const mirror = bridgeGovernance(base, bridge as unknown as RelayBridge, () => clock.now);
      const open: CompanionDecisionEnv["open"] = new Map(); const audits: string[] = []; const owner = { live: true };
      const env: CompanionDecisionEnv = {
        gov: mirror, ageMs: id => mirror.mirroredAgeMs(id), forget: id => mirror.forgetMirrored(id), open, audit: s => audits.push(s), t: T,
        current: (id, choice) => mirror.currentId(id, choice), decline: id => mirror.declineMirrored(id),
        claim: id => mirror.claimApproval(id), release: id => mirror.releaseApproval(id), owns: () => owner.live,
      };
      const modal = (_d: unknown, id: string, _x: unknown, _r: string, waits: boolean) => new Promise(resolve => {
        open.set(id, Object.assign((o: CompanionOutcome) => { open.delete(id); resolve(o); }, { waits }));
      });
      const gate = runInNewContext(code("declineReason", "gateForToken") + ";gateForToken", { reasonWords: (_t: unknown, r: string) => r, stopsRunning: 0, stopEpoch: 0, APPROVAL_LIFETIME_MS, showApprovalModal: modal, Date: { now: () => clock.now } }) as (...a: any[]) => Promise<any>;
      const tick = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
      return {
        clock, bridge, approve, open, audits, owner, windows, r, hold, tick, env, mirror,
        start: async () => { const box: { done?: unknown } = {}; void gate({ gov: mirror, t: T }, "command.run", { argv: ["ls"], summary: "x" }).then(v => { box.done = v; }); await tick(); return box; },
        cards: () => bridge.emitApprovalRequest.mock.calls.map(c => c[0]),
        allow: (ms = 5_000) => async (id: string) => { clock.now += ms; return real(id); },
        nothing: (ms: number) => async (id: string) => { clock.now += ms; await base.reject(id); return { token: "" }; },
      };
    }
    it("the window that closed by itself: the question stands again on both, the phone hears that the computer is still missing, and the next yes works", async () => {
      const w = world(); const box = await w.start(); const [first] = w.cards();
      w.windows.push(w.nothing(APPROVAL_LIFETIME_MS));
      expect(await companionApprove(w.env, first)).toBe("waiting");
      await w.tick();
      expect(w.audits).toEqual(["companion.waitingHere", "companion.stillWaits"]);
      expect(box.done).toBeUndefined();
      const [, second] = w.cards();
      expect([...w.open.keys()]).toEqual([second]);
      expect(await companionApprove(w.env, first)).toBe("refused"); // the old card counts no more
      w.windows.push(w.allow());
      expect(await companionApprove(w.env, second)).toBe("approved");
      expect(box.done).toMatchObject({ ok: true });
      expect(w.approve.mock.calls.map(c => c[1])).toEqual(["phone", "phone"]);
    });
    it("two yeses at once to an old question open one window, and the phone hears no refusal", async () => {
      for (const who of ["phone", "desk"]) {
        const w = world(); const box = await w.start(); const [card] = w.cards();
        w.clock.now += HOUR;
        w.windows.push(w.allow());
        let first: Promise<unknown> | undefined;
        if (who === "phone") first = companionApprove(w.env, card); else { w.open.get(card)!({ approved: true }); await Promise.resolve(); await Promise.resolve(); }
        expect(await companionApprove(w.env, card)).toBe("waiting");
        await first; await w.tick();
        expect(box.done).toMatchObject({ ok: true });
        expect(w.approve).toHaveBeenCalledTimes(1);
        expect(w.cards()).toEqual([card]);
        expect(w.audits).not.toContain("companion.refusedExpired");
      }
    });
    it("a no while the host is asked anew sends no second card and holds", async () => {
      const w = world(); const box = await w.start(); const [card] = w.cards();
      w.clock.now += HOUR;
      let answer!: () => void; w.hold.until = new Promise<void>(resolve => { answer = resolve; });
      const yes = companionApprove(w.env, card); await w.tick();
      expect(await companionReject(w.env, card)).toBe("rejected");
      answer();
      expect(await yes).toBe("rejected");
      await w.tick();
      expect(box.done).toEqual({ ok: false, reason: "gov.rejectedByUser" });
      expect(w.cards()).toEqual([card]); expect(w.approve).not.toHaveBeenCalled();
      expect(w.audits).toEqual(["companion.waitingHere"]);
    });
    it("Don't allow at the computer is a no, however old the question", async () => {
      const w = world(); const box = await w.start();
      w.clock.now += HOUR;
      w.windows.push(w.nothing(100_000));
      expect(await companionApprove(w.env, w.cards()[0])).toBe("not-confirmed");
      expect(box.done).toEqual({ ok: false, reason: "gov.notConfirmedHere" });
      expect(w.open.size).toBe(0);
    });
    it("a yes a day later opens the window on a fresh request, without a second card; an Allow after 110 s counts", async () => {
      const w = world(); const box = await w.start(); const [card] = w.cards();
      w.clock.now += 24 * HOUR;
      w.windows.push(w.allow(110_000));
      expect(await companionApprove(w.env, card)).toBe("approved");
      expect(box.done).toMatchObject({ ok: true });
      expect(w.cards()).toEqual([card]);
      expect(w.approve.mock.calls[0][0]).not.toBe(card);
    });
    it("the host answers differently by now: a new card, no window", async () => {
      const w = world(); const box = await w.start(); const [card] = w.cards();
      w.clock.now += HOUR; w.r.reason = "now outside the folder";
      expect(await companionApprove(w.env, card)).toBe("waiting");
      expect(w.approve).not.toHaveBeenCalled(); expect(box.done).toBeUndefined();
      expect(w.cards()).toHaveLength(2);
    });
    it.each([["phone", 30_000], ["phone", APPROVAL_LIFETIME_MS], ["desk", 30_000], ["desk", APPROVAL_LIFETIME_MS]])("a no from the phone while the window is open (a yes from the %s) stays a no, whatever the window answers after %i ms", async (who, ms) => {
      for (const answer of ["allow", "nothing"] as const) {
        const w = world(); const box = await w.start(); const [card] = w.cards();
        w.clock.now += HOUR;
        w.windows.push(async id => {
          expect(await companionApprove(w.env, card)).toBe("waiting"); // a second tap opens nothing
          expect(await companionReject(w.env, card)).toBe("rejected"); // the card with the old number reaches it
          if (answer === "allow") { w.clock.now += ms; return { token: "tok_late" }; }
          return w.nothing(ms)(id);
        });
        if (who === "phone") expect(await companionApprove(w.env, card)).toBe("rejected");
        else { w.open.get(card)!({ approved: true }); await w.tick(); }
        expect(box.done).toEqual({ ok: false, reason: "gov.rejectedByUser" });
        expect(w.open.size).toBe(0);
        expect(w.audits).not.toContain("companion.approvedHere");
      }
    });
    it("a no from the phone reaches a question that was asked again, also from the first card", async () => {
      const w = world(); const box = await w.start(); const [first] = w.cards();
      w.windows.push(w.nothing(APPROVAL_LIFETIME_MS));
      await companionApprove(w.env, first); await w.tick();
      expect(await companionReject(w.env, first)).toBe("rejected");
      await w.tick();
      expect(box.done).toEqual({ ok: false, reason: "gov.rejectedByUser" });
    });
    it("the companion was switched off meanwhile: its Allow counts for nothing and the question stands", async () => {
      const w = world(); const box = await w.start();
      w.windows.push(async () => { w.owner.live = false; return { token: "tok_late" }; });
      expect(await companionApprove(w.env, w.cards()[0])).toBe("refused");
      await w.tick();
      expect(box.done).toBeUndefined(); expect(w.open.size).toBe(1);
      expect(w.audits).toEqual(["companion.waitingHere"]);
    });
  });

  it.each([
    [{ approved: false, expired: true }, "gov.expired"],
    [{ approved: false, notConfirmed: true }, "gov.notConfirmedHere"],
    [{ approved: false }, "gov.rejectedByUser"],
  ])("a declined approval says why (%j → %s) and never runs the action", async (outcome, reason) => {
    const gov = { ...createMemoryGovernance(), request: vi.fn(async () => ({ actionId: "a1", kind: "command.run", decision: "require-approval", reason: "r" })), reject: vi.fn(async () => {}), approve: vi.fn(), consume: vi.fn() };
    const gate = runInNewContext(`${code("declineReason", "gateAction", "gateForToken")};[gateAction, gateForToken]`, { reasonWords: (_t: unknown, r: string) => r, stopsRunning: 0, stopEpoch: 0, APPROVAL_LIFETIME_MS, showApprovalModal: vi.fn(async () => outcome) }) as Array<(...a: any[]) => Promise<any>>;
    for (const fn of gate) {
      expect(await fn({ gov, t: (k: string) => k }, "expired" in outcome ? "computer.read" : "command.run", { summary: "x" })).toEqual({ ok: false, reason });
    }
    expect(gov.reject).toHaveBeenCalledTimes(2); expect(gov.approve).not.toHaveBeenCalled(); expect(gov.consume).not.toHaveBeenCalled();
  });
});
