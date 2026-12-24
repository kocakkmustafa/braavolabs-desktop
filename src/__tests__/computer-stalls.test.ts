import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createComputerPane } from "../computer-pane";
import { isolated } from "../bidi";
import { createStallScreen, readServerStalls, readStallNames, STALL_IDLE_MS, STALL_OFF_MS, STALL_POLL_MS, stallsOf } from "../computer-stalls";
import { LOCALES, makeT } from "../i18n";

class NodeStub {
  children: NodeStub[] = [];
  parent?: NodeStub;
  handlers = new Map<string, () => void>();
  attributes: Record<string, string> = {};
  disabled = false; hidden = false; className = ""; textContent = ""; type = ""; value = ""; checked = false; src?: string;
  constructor(readonly tag: string) {}
  private adopt(nodes: NodeStub[]) { for (const n of nodes) n.parent = this; return nodes; }
  append(...nodes: NodeStub[]) { this.children.push(...this.adopt(nodes)); }
  after(...nodes: NodeStub[]) { const p = this.parent!; p.children.splice(p.children.indexOf(this) + 1, 0, ...p.adopt(nodes)); }
  replaceChildren(...nodes: NodeStub[]) { this.children = this.adopt(nodes); }
  contains(node: NodeStub) { return this.all().includes(node); }
  setAttribute(name: string, value: string) { this.attributes[name] = value; }
  removeAttribute() {}
  addEventListener(name: string, fn: () => void) { this.handlers.set(name, fn); }
  all(): NodeStub[] { return [this, ...this.children.flatMap(n => n.all())]; }
}
const t = makeT("en");
const id = (c: string) => c.repeat(32);
/** One entry as the contract writes it. */
const stall = (c: string, over: object = {}) => ({
  id: id(c), kind: "return_unsettled", desktopKind: "return", since: "2026-12-21T11:59:30.000Z", runId: "run", stepId: "step",
  attempt: "2026-12-21T11:58:00.000Z", assignmentId: "0b9a2c1e-1111-4222-8333-444455556666", computerId: "2b9a2c1e-1111-8222-8333-444455556666",
  effectId: "1b9a2c1e-1111-4222-8333-444455556666", effectHash: "a".repeat(64), abandonable: true, ...over,
});
const answer = (stalls: unknown[], truncated = false) => ({ status: 200, body: { observedAt: "2026-12-21T12:00:00.000Z", pollMs: 5000, truncated, stalls } });

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("document", { createElement: (tag: string) => new NodeStub(tag) });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function screen(active = true) {
  let reply: () => unknown = () => answer([]);
  const read = vi.fn(async (_signal: AbortSignal) => reply() as { status: number; body: unknown });
  const invoke = vi.fn(async (_cmd: string, _args?: Record<string, unknown>): Promise<unknown> => true);
  const on = { active };
  const s = createStallScreen({ t, locale: () => "en", read, invoke, active: () => on.active });
  const root = s.element as unknown as NodeStub;
  const text = () => root.all().map(n => n.textContent).filter(Boolean);
  const button = () => root.all().find(n => n.tag === "button");
  return { s, root, read, invoke, on, text, button, says: (f: () => unknown) => { reply = f; } };
}

describe("the server's answer", () => {
  it("is taken only whole", () => {
    expect(stallsOf(answer([stall("a"), stall("b", { effectId: null, effectHash: null, abandonable: false, kind: "computer_silent" })]).body)?.stalls).toHaveLength(2);
    for (const bad of [{ id: "x" }, { kind: "new_kind" }, { since: "soon" }, { abandonable: 1 }, { effectId: "../x" }, { effectHash: null }, { effectId: null }])
      expect(stallsOf(answer([stall("a"), stall("b", bad)]).body), JSON.stringify(bad)).toBeNull();
    for (const bad of [null, "x", {}, { stalls: [] }, { stalls: {}, truncated: false }]) expect(stallsOf(bad)).toBeNull();
  });
});

describe("stuck steps on the screen", () => {
  it("shows a stall once, keeps it while nothing is known, and clears it when the server says it is gone", async () => {
    const f = screen();
    await f.s.poll();
    expect(f.root.hidden).toBe(true);
    f.says(() => answer([stall("a")]));
    await vi.advanceTimersByTimeAsync(STALL_POLL_MS);
    expect(f.root.hidden).toBe(false);
    expect(f.text()).toContain(t("computer.stuck.unknown"));
    const card = f.root.children[1].children[0];
    // The same again is not drawn again: a screen reader would read it out every 5 s.
    await vi.advanceTimersByTimeAsync(STALL_POLL_MS);
    expect(f.root.children[1].children[0]).toBe(card);
    // No answer, an error, a login that ended, a broken body and "off": none says that it is over.
    for (const nothing of [() => { throw new Error("offline"); }, () => ({ status: 500, body: null }), () => ({ status: 401, body: {} }),
      () => ({ status: 200, body: { stalls: [] } }), () => ({ status: 404, body: null })]) {
      f.says(nothing);
      await f.s.poll();
      expect(f.root.children[1].children[0]).toBe(card);
    }
    f.says(() => answer([]));
    await f.s.poll();
    expect(f.root.hidden).toBe(true);
    f.s.dispose();
  });

  it("clears nothing on a cut answer and says that there are more", async () => {
    const f = screen();
    f.says(() => answer([stall("a")]));
    await f.s.poll();
    f.says(() => answer([stall("b")], true));
    await f.s.poll();
    expect(f.root.children[1].children).toHaveLength(3);
    expect(f.text()).toContain(t("computer.stuck.more"));
    f.s.dispose();
  });

  it("says what is known for each kind, and offers the way out only where the server allows it", async () => {
    const f = screen();
    for (const [over, key, later, way] of [
      [{ kind: "computer_silent", effectId: null, effectHash: null, abandonable: false }, "waiting", false, false],
      [{ kind: "computer_silent", abandonable: false }, "unknown", true, false],
      [{ kind: "turn_overdue", abandonable: false }, "overdue", false, false],
      [{ kind: "takeover_unsettled" }, "unknown", false, true],
    ] as const) {
      f.says(() => answer([stall("c", over)]));
      await f.s.poll();
      expect(f.text()).toContain(t(`computer.stuck.${key}`));
      expect(f.text().includes(t("computer.stuck.later"))).toBe(later);
      expect(!!f.button()).toBe(way);
      f.says(() => answer([]));
      await f.s.poll();
    }
    f.s.dispose();
  });

  it("asks natively, once, and lets the server's next answer decide what is shown", async () => {
    const f = screen();
    f.says(() => answer([stall("a")]));
    await f.s.poll();
    let done!: (v: unknown) => void;
    f.invoke.mockImplementationOnce(() => new Promise(r => { done = r; }));
    const card = f.root.children[1].children[0];
    const press = f.button()!.handlers.get("click")!;
    press(); press();
    expect(f.button()!.disabled).toBe(true);
    expect(f.invoke.mock.calls).toEqual([["computer_effect_give_up", { effectId: stall("a").effectId, effectHash: "a".repeat(64), ts: expect.any(Number) }]]);
    done(null); // the user said no
    await vi.advanceTimersByTimeAsync(0);
    expect(f.button()!.disabled).toBe(false);
    expect(f.root.children[2].textContent).toBe("");

    f.invoke.mockResolvedValueOnce(false);
    f.button()!.handlers.get("click")!();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.root.children[2].textContent).toBe(t("computer.stuck.changed"));
    f.invoke.mockRejectedValueOnce("no answer");
    f.button()!.handlers.get("click")!();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.root.children[2].textContent).toBe(t("computer.stuck.failed"));
    // Nothing was drawn again, so nothing is read out again and the focus stays.
    expect(f.root.children[1].children[0]).toBe(card);

    // Confirmed by the server: gone, also when the next answer does not come.
    f.says(() => { throw new Error("offline"); });
    f.button()!.handlers.get("click")!();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.root.hidden).toBe(true);
    f.s.dispose();
  });

  it("looks often only while there is a reason to, hardly at all when it is off, and never after the end", async () => {
    const f = screen(false);
    await f.s.poll();
    await vi.advanceTimersByTimeAsync(STALL_IDLE_MS / 2);
    expect(f.read).toHaveBeenCalledTimes(1);
    f.on.active = true;
    f.s.update(); // a session started: from now on every 5 s
    await vi.advanceTimersByTimeAsync(STALL_POLL_MS);
    expect(f.read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(STALL_POLL_MS);
    expect(f.read).toHaveBeenCalledTimes(3);
    f.says(() => ({ status: 404, body: null }));
    await vi.advanceTimersByTimeAsync(STALL_POLL_MS);
    expect(f.read).toHaveBeenCalledTimes(4);
    f.s.update();
    await vi.advanceTimersByTimeAsync(STALL_OFF_MS - 1);
    expect(f.read).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.read).toHaveBeenCalledTimes(5);
    f.s.dispose();
    await vi.advanceTimersByTimeAsync(STALL_OFF_MS * 2);
    expect(f.read).toHaveBeenCalledTimes(5);
  });

  it("says which job and which computer: the id at once, the name when it is known, on the same card", async () => {
    const fetched: string[] = [];
    let named = false;
    const fetchImpl = vi.fn(async (url: string) => {
      const path = url.split("/api/v1")[1];
      fetched.push(path);
      if (!named) return { ok: false, status: 404, statusText: "", headers: { get: () => null }, text: async () => "{}", json: async () => ({}) };
      const body = path === "/runs/run" ? { pipeline: { name: "Weekly report" }, steps: [{ id: "other", name: "x" }, { id: "step", name: "Fill the form" }] }
        : { computers: [{ computerId: "2b9a2c1e-1111-8222-8333-444455556666", name: "Office" }], truncated: false };
      return { ok: true, status: 200, statusText: "OK", headers: { get: () => null }, text: async () => JSON.stringify(body), json: async () => body };
    });
    const cfg = { apiUrl: "https://api.example.test/api/v1", token: "signed-in" };
    let reply = answer([stall("a"), stall("b")]);
    const s = createStallScreen({ t, locale: () => "en", read: async () => reply, invoke: vi.fn(), active: () => true, names: readStallNames(cfg as never, undefined, fetchImpl as never) });
    const root = s.element as unknown as NodeStub;
    const text = () => root.all().map(n => n.textContent);
    const said = (job: string, computer: string) => `${t("computer.stuck.job", { name: isolated(job) })} · ${t("computer.stuck.computer", { name: isolated(computer) })}`;
    await s.poll();
    await vi.advanceTimersByTimeAsync(0);
    expect(text().filter(x => x === said("run", "2b9a2c1e"))).toHaveLength(2);
    expect(fetched.sort()).toEqual(["/executor/v1/computers", "/runs/run"]); // once for both cards
    named = true; // the list is the same as before: the names are still asked for
    const card = root.children[1].children[0];
    await s.poll();
    await vi.advanceTimersByTimeAsync(0);
    expect(text().filter(x => x === said("Weekly report · Fill the form", "Office"))).toHaveLength(2);
    expect(root.children[1].children[0]).toBe(card);
    s.dispose();
  });

  it("asks for a name that nobody knows a few times and then no more", async () => {
    const names = vi.fn(async () => ({ job: null, computer: null }));
    const s = createStallScreen({ t, locale: () => "en", read: async () => answer([stall("a")]), invoke: vi.fn(), active: () => true, names });
    for (let i = 0; i < 9; i++) { await s.poll(); await vi.advanceTimersByTimeAsync(0); }
    expect(names).toHaveBeenCalledTimes(5);
    s.dispose();
    const slow = vi.fn(() => new Promise<never>(() => undefined));
    const one = createStallScreen({ t, locale: () => "en", read: async () => answer([stall("a")]), invoke: vi.fn(), active: () => true, names: slow });
    await one.poll();
    await one.poll();
    expect(slow).toHaveBeenCalledTimes(1); // one at a time: a later answer without a name cannot take an earlier one away
    one.dispose();
  });

  it("an answer without a usable job or computer is still an alert", async () => {
    const f = screen();
    f.says(() => answer([stall("a", { runId: undefined, computerId: "../x" })]));
    await f.s.poll();
    expect(f.root.hidden).toBe(false);
    expect(f.text().join()).not.toContain("../x");
    f.s.dispose();
  });

  it("gives up on an answer that never comes, and goes on", async () => {
    const f = screen();
    f.read.mockImplementationOnce(signal => new Promise((_, no) => signal.addEventListener("abort", () => no(new Error("aborted")))));
    void f.s.poll();
    await vi.advanceTimersByTimeAsync(10_000 + STALL_POLL_MS);
    expect(f.read).toHaveBeenCalledTimes(2);
    f.s.dispose();
  });

  it("has its own words in every language", () => {
    for (const key of ["title", "unknown", "waiting", "overdue", "since", "later", "checked", "changed", "failed", "more", "job"])
      for (const l of LOCALES.filter(l => l !== "en")) {
        const said = makeT(l)(`computer.stuck.${key}`);
        expect(said, `${l} ${key}`).not.toBe(`computer.stuck.${key}`);
        expect(said, `${l} ${key}`).not.toBe(t(`computer.stuck.${key}`));
      }
  });
});

describe("from the server to the pane", () => {
  const session = { id: "one", actions: 0, maxActions: 50, remainingSecs: 600, readGranted: false };
  async function pane(flag: boolean) {
    vi.stubGlobal("addEventListener", () => undefined);
    vi.stubGlobal("removeEventListener", () => undefined);
    vi.stubGlobal("localStorage", { getItem: (k: string) => (flag && k === "bv.flags.computerStalls" ? "1" : null) });
    let stalls: unknown[] = [stall("a")];
    const requests: string[] = [];
    const fetchImpl = vi.fn(async (url: string, init: { method: string; headers: Record<string, string> }) => {
      requests.push(`${init.method} ${url}`);
      const body = JSON.stringify(answer(stalls).body);
      return { ok: true, status: 200, statusText: "OK", headers: { get: () => null }, text: async () => body, json: async () => JSON.parse(body) };
    });
    const cfg = { apiUrl: "https://api.example.test/api/v1", token: "signed-in" };
    const invoke = vi.fn(async (cmd: string): Promise<unknown> => {
      if (cmd === "computer_effect_give_up") { stalls = []; return true; }
      if (cmd === "computer_status") return { generation: "7", supported: true, accessibility: true, screenRecording: true, apps: [], allowApps: [], session };
      return undefined;
    });
    const p = createComputerPane({ t, invoke, gate: vi.fn(), stalls: { locale: () => "en", read: readServerStalls(cfg as never, undefined, fetchImpl as never) } });
    await p.refresh();
    await vi.advanceTimersByTimeAsync(0);
    const root = p.element as unknown as NodeStub;
    return { p, root, invoke, requests, texts: () => root.all().map(n => n.textContent) };
  }

  it("is shown in the pane, confirmed by the user and gone", async () => {
    const f = await pane(true);
    expect(f.requests).toEqual(["GET https://api.example.test/api/v1/executor/v1/stalls"]);
    const box = f.root.all().find(n => n.className === "cc-stuck")!;
    expect(box.hidden).toBe(false);
    expect(f.texts()).toContain(t("computer.stuck.unknown"));
    box.all().find(n => n.tag === "button")!.handlers.get("click")!();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.invoke).toHaveBeenCalledWith("computer_effect_give_up", expect.objectContaining({ effectHash: "a".repeat(64) }));
    expect(box.hidden).toBe(true);
    const before = f.requests.length;
    f.p.dispose();
    await vi.advanceTimersByTimeAsync(STALL_IDLE_MS);
    expect(f.requests).toHaveLength(before);
  });

  it("asks and shows nothing while the flag is off", async () => {
    const f = await pane(false);
    await vi.advanceTimersByTimeAsync(STALL_IDLE_MS);
    expect(f.requests).toEqual([]);
    expect(f.root.all().some(n => n.className === "cc-stuck")).toBe(false);
    f.p.dispose();
  });
});
