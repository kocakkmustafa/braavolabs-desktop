import { afterEach, describe, expect, it, vi } from "vitest";
import { COVERED, MENU_OPEN, NOT_BEHIND, UNSEEN } from "../computer";
import { createComputerPane, type ComputerStatus } from "../computer-pane";
import vectors from "./fixtures/dispatch-proof.v2.json";
import { LOCALES, makeT, MESSAGES } from "../i18n";
import { wordsFor } from "../computer-words";

const vector = vectors.accepted.find(c => c.name.startsWith("type"))!;

class NodeStub {
  children: NodeStub[] = [];
  handlers = new Map<string, () => void>();
  checked = false; disabled = false; className = ""; hidden = false; textContent = ""; src?: string;
  constructor(readonly tag: string) {}
  value = "";
  get selectedOptions() { return this.children.filter(n => n.value === this.value); }
  append(...nodes: NodeStub[]) {
    if (this.tag === "select" && !this.children.length) this.value = nodes[0]?.value ?? "";
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: NodeStub[]) { this.children = nodes; }
  contains(node: NodeStub) { return this.all().includes(node); }
  setAttribute() {}
  removeAttribute(name: string) { if (name === "src") delete this.src; }
  addEventListener(name: string, fn: () => void) { this.handlers.set(name, fn); }
  all(): NodeStub[] { return [this, ...this.children.flatMap(n => n.all())]; }
}
const app = { bundleId: "com.example.notes", name: "Notes" };
const OUTSIDE = "bv.flags.computerExternal";
const TRIAL = "bv.flags.appTrial";
/** The steps of the session have tests of their own (computer-trail.test.ts); with them the older list is not there. */
const TRAIL = "bv.flags.computerTrail";
const image = { ok: true, png: "synthetic", width: 1, height: 1 };
const approved = { ok: true, token: "synthetic" } as const;
const STEP = { runId: "r", stepId: "s", app: app.bundleId, op: "click", step: "Write" };
function deferred<T>() {
  let resolve!: (t: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function setup(host: Partial<ComputerStatus> = {}, first: (cmd: string) => void = () => {}, locale: "en" | "tr" = "en") {
  const events = new EventTarget();
  vi.stubGlobal("addEventListener", events.addEventListener.bind(events));
  vi.stubGlobal("removeEventListener", events.removeEventListener.bind(events));
  const focus = () => events.dispatchEvent(new Event("focus"));
  vi.stubGlobal("document", { createElement: (tag: string) => new NodeStub(tag) });
  const state: ComputerStatus = {
    generation: "7", supported: true, accessibility: true, screenRecording: true,
    apps: [{ ...app, blocked: null }], allowApps: [app.bundleId],
    session: { id: "one", actions: 0, maxActions: 50, remainingSecs: 30, readGranted: false }, ...host,
  };
  const save = vi.fn(async (apps: string[]) => { state.allowApps = apps; return apps; });
  const dispatch = vi.fn(async () => image);
  const status = vi.fn(async () => structuredClone(state));
  const startSession = vi.fn();
  const handoff = vi.fn(async (manual: boolean) => {
    Object.assign(state.session!, { manual, controlId: manual ? "paused" : "returned", readGranted: false });
  });
  const stop = vi.fn(async () => { state.session = null; });
  const gate = vi.fn(async () => approved);
  const pane = createComputerPane({ t: makeT(locale), gate, invoke: async (cmd, args) => {
    first(cmd);
    if (cmd === "computer_set_allow") return save(args!.apps as string[]);
    if (cmd === "computer_status") return status();
    if (cmd === "computer_session_start") return startSession(args);
    if (cmd === "computer_session_stop") return stop();
    if (cmd === "computer_handoff") return handoff(args!.manual as boolean);
    if (cmd === "computer_dispatch") return dispatch();
    throw new Error(cmd);
  } });
  await pane.refresh();
  const root = pane.element as unknown as NodeStub;
  const shot = root.all().find(n => n.tag === "img")!;
  const clickStop = () => root.all().find(n => n.className.includes("cc-stop"))!.handlers.get("click")!();
  return { handoff, focus, startSession, pane, state, shot, save, clickStop, dispatch, gate, status, stop, root };
}
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("the system the host names", () => {
  const keys = Object.keys(MESSAGES.en).filter(k => k.startsWith("computer."));
  // Never shown away from macOS: the permission cards, what says that only macOS works, and the agent's own look.
  const onlyMac = ["computer.ask", "computer.unsupported", "computer.look.noPermission"];

  it.each([...LOCALES])("%s: no computer text speaks of a Mac on Windows or Linux", locale => {
    const t = wordsFor(makeT(locale), () => ({ os: "windows" }));
    // "macet" is Indonesian for "stuck" (BIL-01), not the name of a computer.
    for (const key of keys.filter(k => !onlyMac.includes(k))) expect(t(key), key).not.toMatch(/mac(?!et\b)/i);
  });

  it("changes nothing on macOS, and nothing for a host that names no system", () => {
    for (const platform of [{ os: "macos" }, {}, undefined]) {
      const t = wordsFor(makeT("tr"), () => platform);
      for (const key of keys) expect(t(key), key).toBe(MESSAGES.tr[key]);
    }
  });

  it("reads well where the ending changes with the name, and leaves the names of apps alone", () => {
    const on = (locale: "tr" | "pl" | "ko" | "ar" | "de") => wordsFor(makeT(locale), () => ({ os: "linuxX11" }));
    expect(on("tr")("computer.work.start")).toBe("Bu bilgisayarda başlat");
    expect(on("pl")("computer.work.stopped")).toContain("tym komputerze");
    expect(on("pl")("computer.work.none")).toContain("na ten komputer");
    expect(on("ko")("computer.work.none")).toContain("이 PC를");
    expect(on("ar")("computer.work.title")).toBe("مهام لهذا الكمبيوتر");
    expect(on("de")("computer.work.title")).toMatch(/PC/);
    expect(on("tr")("computer.work.noWindow", { app: "My Mac \uE0000\uE001" })).toContain("My Mac \uE0000\uE001");
  });

  it.each([["windows", "Windows NT 10.0; Win64; x64"], ["linuxX11", "X11; Linux x86_64"]])("%s: no macOS permission is asked for", async (os, agent) => {
    vi.stubGlobal("navigator", { userAgent: `Mozilla/5.0 (${agent})` }); // for what is drawn before the host answers
    const here = await setup({ platform: { os }, session: null, allowApps: [] });
    const shown = here.root.all().map(n => n.textContent).join("\n");
    expect(shown).not.toMatch(/Screen Recording|Accessibility|Mac|both permissions/);
    expect(shown).toContain("Check at least one app to start.");
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" });
    const mac = await setup({ platform: { os: "macos" } });
    expect(mac.root.all().some(n => n.textContent === "Screen Recording")).toBe(true);
  });

  it("System Settings that do not open in time are told in the person's language", async () => {
    const { root } = await setup({ accessibility: false, platform: { os: "macos" } }, cmd => {
      if (cmd === "computer_open_settings") throw new Error("this computer did not answer in time");
    }, "tr");
    root.all().find(n => n.textContent === makeT("tr")("computer.openSettings"))!.handlers.get("click")!();
    await vi.waitFor(() => expect(root.all().map(n => n.textContent)).toContain(makeT("tr")("computer.work.slow")));
  });

  it("Wayland: says which session works, but only in a build that works there", async () => {
    const shown = async (otherSession: boolean) => {
      const { root } = await setup({ supported: false, session: null, platform: { os: "linuxWayland", otherSession } });
      return root.all().map(n => n.textContent).join("\n");
    };
    expect(await shown(true)).toContain("X11 (Xorg)");
    expect(await shown(false)).not.toContain("X11");
  });
});

describe("computer pane preview lifetime", () => {
  it.each(["permission", "session"])("retires the image immediately on return after a %s change", async change => {
    const { pane, state, shot, status, focus, dispatch } = await setup();
    await pane.screenshot(app);
    expect(shot.hidden).toBe(false);
    if (change === "permission") state.accessibility = false;
    else state.session!.id = "two";
    const pending = deferred<ComputerStatus>();
    status.mockReturnValueOnce(pending.promise);
    focus();
    expect(shot.src).toBeUndefined();
    expect(shot.hidden).toBe(true);
    await pane.screenshot(app);
    expect(dispatch).toHaveBeenCalledOnce();
    pending.resolve(state);
    await vi.waitFor(() => expect(pane.session.id).toBe(state.session!.id));
    expect(shot.src).toBeUndefined();
    if (change === "permission") {
      await pane.screenshot(app);
      expect(dispatch).toHaveBeenCalledOnce();
    }
  });

  it("retries an unavailable host on the next focus without restoring the old image", async () => {
    const { pane, focus, status, shot, root } = await setup();
    await pane.screenshot(app);
    status.mockRejectedValueOnce(new Error("offline"));
    focus();
    await vi.waitFor(() => expect(root.all().some(n => n.textContent === "offline")).toBe(true));
    expect(pane.session.id).toBe("");
    focus();
    await vi.waitFor(() => expect(pane.session.id).toBe("one"));
    expect(shot.src).toBeUndefined();
  });

  it("does not interrupt native approval on focus and removes the listener on disposal", async () => {
    const { pane, gate, focus, status, shot } = await setup();
    const remove = vi.spyOn(globalThis, "removeEventListener");
    const wait = deferred<typeof approved>();
    gate.mockReturnValueOnce(wait.promise);
    const pending = pane.screenshot(app);
    focus();
    expect(status).toHaveBeenCalledOnce();
    wait.resolve(approved);
    await pending;
    expect(shot.src).toContain(image.png);
    pane.dispose();
    expect(remove).toHaveBeenCalledWith("focus", expect.any(Function));
    remove.mockRestore();
  });

  it("erases displayed data immediately on Stop even before the host responds", async () => {
    const { pane, shot, clickStop, stop } = await setup();
    const wait = deferred<void>();
    stop.mockReturnValueOnce(wait.promise);
    await pane.screenshot(app);
    expect(shot.src).toContain(image.png);
    clickStop();
    expect(shot.hidden).toBe(true);
    expect(shot.src).toBeUndefined();
    expect(pane.session.id).toBe("");
    wait.resolve();
  });
  it("does not dispatch a late approval into a new session", async () => {
    const { pane, state, gate, dispatch } = await setup();
    const wait = deferred<typeof approved>();
    gate.mockReturnValueOnce(wait.promise);
    const pending = pane.screenshot(app);
    state.session!.id = "two";
    await pane.refresh();
    wait.resolve(approved);
    await pending;
    expect(dispatch).not.toHaveBeenCalled();
    expect(pane.session).toEqual({ id: "two", readGranted: false });
  });
  it("discards a pending image when the host reports a different session on completion", async () => {
    const { pane, state, shot } = await setup();
    state.session!.id = "two";
    await pane.screenshot(app);
    expect(shot.src).toBeUndefined();
    expect(pane.session).toEqual({ id: "two", readGranted: false });
  });
  it.each(["unsupported", "permission", "allowlist", "expired", "status failure", "ended"])("clears the last preview on %s", async reason => {
    const { state, pane, shot, status } = await setup();
    await pane.screenshot(app);
    expect(shot.hidden).toBe(false);
    if (reason === "unsupported") state.supported = false;
    if (reason === "permission") state.screenRecording = false;
    if (reason === "allowlist") state.allowApps = [];
    if (reason === "expired") state.session!.remainingSecs = 0;
    if (reason === "status failure") status.mockRejectedValueOnce(new Error("offline"));
    if (reason === "ended") state.session = null;
    await pane.refresh();
    expect(shot.hidden).toBe(true);
    expect(shot.src).toBeUndefined();
  });
  it("drops a dispatched result after disposal without changing the host session", async () => {
    const { pane, shot, dispatch, stop, state } = await setup();
    state.session!.readGranted = true;
    await pane.refresh();
    const wait = deferred<typeof image>();
    dispatch.mockReturnValueOnce(wait.promise);
    const pending = pane.screenshot(app);
    expect(dispatch).toHaveBeenCalledOnce();
    pane.dispose();
    wait.resolve(image);
    await pending;
    expect(shot.src).toBeUndefined();
    expect(stop).not.toHaveBeenCalled();
  });
  it("expires the preview even when there is no subsequent refresh", async () => {
    vi.useFakeTimers();
    const { pane, shot, root, startSession } = await setup();
    await pane.screenshot(app);
    expect(shot.hidden).toBe(false);
    vi.advanceTimersByTime(30_000);
    expect(root.all().some(n => n.textContent === "Start session")).toBe(true);
    expect(shot.src).toBeUndefined();
    expect(pane.session.id).toBe("");
    root.all().find(n => n.textContent === "Start session")!.handlers.get("click")!();
    expect(startSession).toHaveBeenCalledOnce();
    expect(startSession).toHaveBeenCalledWith(expect.objectContaining({ generation: "7" }));
  });
  it("requires an applied status after dispatch even when a new refresh is pending", async () => {
    const { pane, shot, state, status } = await setup();
    const old = deferred<ComputerStatus>();
    const fresh = deferred<ComputerStatus>();
    const started = deferred<void>();
    status.mockImplementationOnce(() => { started.resolve(); return old.promise; }).mockReturnValueOnce(fresh.promise);
    const result = pane.screenshot(app);
    await started.promise;
    const current = pane.refresh();
    old.resolve({ ...state, session: null });
    await result;
    expect(shot.src).toBeUndefined();
    fresh.resolve(structuredClone(state));
    await current;
    expect(shot.src).toBeUndefined();
  });
  it("retires a session when the final action is used", async () => {
    const { pane, shot, state, root } = await setup();
    state.session!.actions = state.session!.maxActions;
    await pane.screenshot(app);
    expect(shot.src).toBeUndefined();
    expect(pane.session.id).toBe("");
    expect(root.all().some(n => n.textContent === "Start session")).toBe(true);
  });
  it("queues a second change without restoring the app just unchecked", async () => {
    const { pane, state, root, save, shot } = await setup();
    state.apps.push({ bundleId: "com.example.mail", name: "Mail", blocked: null });
    await pane.screenshot(app);
    const [notes, mail] = root.all().filter(n => n.tag === "input");
    const wait = deferred<string[]>();
    save.mockReturnValueOnce(wait.promise);
    notes.checked = false;
    notes.handlers.get("change")!();
    mail.checked = true;
    mail.handlers.get("change")!();
    expect(save.mock.calls).toEqual([[[]]]);
    expect(shot.src).toBeUndefined();
    wait.resolve([]);
    await vi.waitFor(() => expect(save.mock.calls).toEqual([[[]], [["com.example.mail"]]]));
    expect(state.allowApps).toEqual(["com.example.mail"]);
  });
  it("re-reads permissions after a failed write and ignores obsolete controls", async () => {
    const { root, save, status } = await setup();
    const box = root.all().find(n => n.tag === "input")!;
    save.mockRejectedValueOnce(new Error("failed"));
    box.checked = false;
    box.handlers.get("change")!();
    await vi.waitFor(() => expect(status).toHaveBeenCalledTimes(2));
    expect(root.all().find(n => n.tag === "input")!.checked).toBe(true);
    box.handlers.get("change")!();
    expect(save).toHaveBeenCalledOnce();
  });
  it("does not dispatch while the saved allow list is being read back", async () => {
    const { root, status, pane, dispatch, state } = await setup();
    const started = deferred<void>();
    const wait = deferred<ComputerStatus>();
    status.mockImplementationOnce(() => { started.resolve(); return wait.promise; });
    const box = root.all().find(n => n.tag === "input")!;
    box.checked = false;
    box.handlers.get("change")!();
    await started.promise;
    const pending = pane.screenshot(app);
    wait.resolve(structuredClone(state));
    await pending;
    expect(dispatch).not.toHaveBeenCalled();
  });
  it("finishes a queued revocation even after the pane closes", async () => {
    const { state, root, pane, save } = await setup();
    state.allowApps = [];
    await pane.refresh();
    const box = root.all().find(n => n.tag === "input")!;
    const wait = deferred<string[]>();
    save.mockReturnValueOnce(wait.promise);
    box.checked = true;
    box.handlers.get("change")!();
    box.checked = false;
    box.handlers.get("change")!();
    pane.dispose();
    wait.resolve([app.bundleId]);
    await vi.waitFor(() => expect(save.mock.calls).toEqual([[[app.bundleId]], [[]]]));
  });
  it("ignores an old status response after Stop", async () => {
    const { status, pane, state, clickStop } = await setup();
    const wait = deferred<ComputerStatus>();
    const old = structuredClone(state);
    status.mockReturnValueOnce(wait.promise);
    const pending = pane.refresh();
    clickStop();
    await pane.refresh();
    wait.resolve(old);
    await pending;
    expect(pane.session.id).toBe("");
  });
});

describe("computer preview target", () => {
  async function chooseMail() {
    const f = await setup();
    const mail = { bundleId: "com.example.mail", name: "Mail" };
    f.state.apps.push({ ...mail, blocked: null });
    f.state.allowApps.push(mail.bundleId);
    await f.pane.refresh();
    const pick = () => f.root.all().find(n => n.tag === "select")!;
    const capture = () => f.root.all().find(n => n.textContent === makeT("en")("computer.testShot"))!;
    pick().value = mail.bundleId;
    pick().handlers.get("change")!();
    return { ...f, pick, capture, mail };
  }

  it("retains the chosen app but not its pixels after focus", async () => {
    const { pane, pick, mail, shot, focus } = await chooseMail();
    await pane.screenshot(mail);
    const before = pick();
    focus();
    await vi.waitFor(() => expect(pick()).not.toBe(before));
    expect(shot.src).toBeUndefined();
    expect(pick().value).toBe(mail.bundleId);
  });

  it.each(["revoked", "blocked", "replaced session"])("requires a new choice after %s and ignores stale buttons", async reason => {
    const { pane, state, pick, capture, gate, dispatch } = await chooseMail();
    const old = capture();
    if (reason === "revoked") state.allowApps = [app.bundleId];
    if (reason === "blocked") state.apps[1]!.blocked = "blocked";
    if (reason === "replaced session") state.session!.id = "new";
    await pane.refresh();
    expect(pick().value).toBe("");
    expect(capture().disabled).toBe(true);
    old.handlers.get("click")!();
    capture().handlers.get("click")!();
    expect(gate).not.toHaveBeenCalled();
    pick().value = app.bundleId;
    pick().handlers.get("change")!();
    expect(capture().disabled).toBe(false);
    capture().handlers.get("click")!();
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
  });
});

it("retires a granted read and drops late pixels on global Stop", async () => {
  const { state, pane, stop, dispatch, shot } = await setup();
  state.session!.readGranted = true;
  await pane.refresh();
  const late = deferred<typeof image>();
  dispatch.mockReturnValueOnce(late.promise);
  const pending = pane.screenshot(app);
  const stopping = pane.stop();
  expect(pane.session).toEqual({ id: "", readGranted: false });
  expect(stop).toHaveBeenCalledOnce();
  late.resolve(image);
  expect(await stopping).toBe(true);
  await pending;
  expect(shot.src).toBeUndefined();
});

it("times out a stuck session stop without restoring the grant and accepts a retry", async () => {
  vi.useFakeTimers();
  const { pane, state, stop, dispatch } = await setup();
  state.session!.readGranted = true;
  await pane.refresh();
  stop.mockReturnValueOnce(new Promise(() => {}));
  const first = pane.stop();
  const second = pane.stop();
  await vi.advanceTimersByTimeAsync(4100);
  expect(await first).toBe(false);
  expect(await second).toBe(false);
  expect(stop).toHaveBeenCalledOnce();
  await pane.refresh();
  await pane.screenshot(app);
  expect(dispatch).not.toHaveBeenCalled();
  expect(pane.session.id).toBe("");
  expect(await pane.stop()).toBe(true);
  expect(state.session).toBeNull();
});

it("ignores a retained Start button after disposal", async () => {
  const { pane, root, state, startSession } = await setup();
  state.session = null;
  await pane.refresh();
  const start = root.all().find(n => n.textContent === "Start session")!;
  pane.dispose();
  start.handlers.get("click")!();
  expect(startSession).not.toHaveBeenCalled();
});

it("explains retention before capture and lets the user delete without stopping", async () => {
  const { pane, root, shot, stop } = await setup();
  expect(root.all().some(n => n.textContent.includes("private temporary folder"))).toBe(true);
  const button = root.all().find(n => n.textContent === "Delete preview")!;
  expect(button.hidden).toBe(true);
  await pane.screenshot(app);
  expect(button.hidden).toBe(false);
  button.handlers.get("click")!();
  expect(shot.src).toBeUndefined();
  expect(button.hidden).toBe(true);
  expect(stop).not.toHaveBeenCalled();
  await pane.screenshot(app);
  expect(shot.hidden).toBe(false);
  pane.dispose();
  expect(button.hidden).toBe(true);
  expect(shot.src).toBeUndefined();
});

it.each(["delete", "switch"])("prevents late PNG after %s", async reason => {
  const { pane, root, shot, dispatch } = await setup();
  const pending = deferred<typeof image>();
  dispatch.mockReturnValueOnce(pending.promise);
  const capture = pane.screenshot(app);
  await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
  if (reason === "delete") root.all().find(n => n.textContent === "Delete preview")!.handlers.get("click")!();
  else pane.discardPreview();
  pending.resolve(image);
  await capture;
  expect(shot.src).toBeUndefined();
  expect(shot.hidden).toBe(true);
  pane.dispose();
});

describe("opt-in local preview review", () => {
  async function reviewFixture() {
    const write = vi.fn();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => key === "bv.flags.computerReview" ? "1" : null,
      setItem: write,
    });
    const f = await setup();
    const review = f.root.all().find(n => n.className === "cc-review")!;
    const button = (key: string) => review.all().find(n => n.textContent === makeT("en")("review." + key))!;
    const click = (key: string) => button(key).handlers.get("click")!();
    const text = () => review.all().map(n => n.textContent).join(" ");
    return { ...f, review, click, button, text, write };
  }

  it("keeps the feature off by default", async () => {
    const f = await setup();
    expect(f.root.all().some(n => n.className === "cc-review")).toBe(false);
    f.pane.dispose();
  });

  it("reviews only subsequent outcomes without replaying actions or retaining sensitive data", async () => {
    const f = await reviewFixture();
    await f.pane.screenshot(app);
    f.click("start");
    expect(f.text()).toContain("Waiting for an action");
    await f.pane.screenshot(app);
    f.dispatch.mockRejectedValueOnce(Error("private error"));
    await f.pane.screenshot(app);
    expect(f.text()).toContain("2 / 2 · Preview unavailable");
    f.click("prev");
    expect(f.text()).toContain("1 / 2 · Preview shown");
    expect(f.text()).not.toMatch(/Notes|com.example|synthetic|private error|data:image/);
    expect(f.review.all().some(n => n.tag === "img")).toBe(false);
    f.click("redact");
    f.click("next");
    f.click("prev");
    expect(f.text()).toContain("1 / 2 · Result hidden");
    f.click("erase");
    expect(f.text()).not.toContain("1 / 2");
    expect(f.button("start").hidden).toBe(false);
    expect(f.dispatch).toHaveBeenCalledTimes(3);
    expect(f.write).not.toHaveBeenCalled();
    f.pane.dispose();
  });

  it("retires summaries, opt-in and pixels on a changed allowlist in the same session", async () => {
    const f = await reviewFixture();
    f.click("start");
    await f.pane.screenshot(app);
    expect(f.text()).toContain("1 / 1");
    f.state.allowApps.push("example.other");
    await f.pane.refresh();
    expect(f.shot.src).toBeUndefined();
    expect(f.text()).not.toContain("1 / 1");
    expect(f.button("start").hidden).toBe(false);
    await f.pane.screenshot(app);
    expect(f.shot.hidden).toBe(false);
    expect(f.text()).not.toContain("1 / 1");
    f.pane.dispose();
  });

  it("bounds the list and clears it on chat changes without reenabling collection", async () => {
    const f = await reviewFixture();
    f.click("start");
    for (let i = 0; i < 21; i++) await f.pane.screenshot(app);
    expect(f.text()).toContain("20 / 20");
    f.pane.discardPreview();
    expect(f.text()).not.toContain("20 / 20");
    expect(f.button("start").hidden).toBe(false);
    f.pane.dispose();
  });

  it.each([true, false])("rechecks the owner on focus with visible image=%s", async visible => {
    const f = await reviewFixture();
    f.click("start");
    await f.pane.screenshot(app);
    if (!visible) f.root.all().find(n => n.textContent === "Delete preview")!.handlers.get("click")!();
    const wait = deferred<ComputerStatus>();
    f.status.mockReturnValueOnce(wait.promise);
    f.focus();
    expect(f.shot.src).toBeUndefined();
    expect(f.review.hidden).toBe(true);
    expect(f.pane.session.id).toBe("");
    await f.pane.screenshot(app);
    expect(f.dispatch).toHaveBeenCalledOnce();
    wait.resolve(structuredClone(f.state));
    await vi.waitFor(() => expect(f.review.hidden).toBe(false));
    expect(f.text()).toContain("1 / 1 · Preview shown");
    f.state.session!.id = "replacement";
    f.focus();
    await vi.waitFor(() => expect(f.pane.session.id).toBe("replacement"));
    expect(f.text()).not.toContain("Preview shown");
    expect(f.button("start").hidden).toBe(false);
    f.pane.dispose();
  });

  it("does not re-enable review or reads from a status started before expiry", async () => {
    vi.useFakeTimers();
    const f = await reviewFixture();
    f.click("start");
    await f.pane.screenshot(app);
    const wait = deferred<ComputerStatus>();
    f.status.mockReturnValueOnce(wait.promise);
    f.focus();
    await vi.advanceTimersByTimeAsync(31_000);
    f.state.session!.readGranted = true;
    wait.resolve(f.state);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.pane.session).toEqual({ id: "", readGranted: false });
    expect(f.review.hidden).toBe(true);
    expect(f.text()).not.toContain("Preview shown");
    f.pane.dispose();
  });

  it("only the newest focus can resume review", async () => {
    const f = await reviewFixture();
    f.click("start");
    await f.pane.screenshot(app);
    const old = deferred<ComputerStatus>(), latest = deferred<ComputerStatus>();
    f.status.mockReturnValueOnce(old.promise).mockReturnValueOnce(latest.promise);
    f.focus();
    f.focus();
    old.resolve(structuredClone(f.state));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(f.review.hidden).toBe(true);
    expect(f.pane.session.id).toBe("");
    f.state.session!.id = "new";
    latest.resolve(f.state);
    await vi.waitFor(() => expect(f.pane.session.id).toBe("new"));
    expect(f.text()).not.toContain("Preview shown");
    f.pane.dispose();
  });

  it.each(["erase", "session", "stop", "dispose"])("ignores late outcomes after %s", async boundary => {
    const f = await reviewFixture();
    f.click("start");
    await f.pane.screenshot(app);
    const pending = deferred<typeof image>();
    f.dispatch.mockReturnValueOnce(pending.promise);
    const work = f.pane.screenshot(app);
    await vi.waitFor(() => expect(f.dispatch).toHaveBeenCalledTimes(2));
    if (boundary === "erase") { f.click("erase"); f.click("start"); }
    if (boundary === "session") { f.state.session!.id = "other"; await f.pane.refresh(); }
    if (boundary === "stop") await f.pane.stop();
    if (boundary === "dispose") f.pane.dispose();
    pending.resolve(image);
    await work;
    expect(f.text()).not.toMatch(/Preview shown|Preview unavailable/);
    if (boundary === "erase") expect(f.text()).toContain("Waiting for an action");
    else expect(f.button("start").hidden).toBe(false);
    f.pane.dispose();
  });
});

describe("stuck-state alert", () => {
  const alert = (root: NodeStub) => root.all().find(n => n.className.includes("cc-stall"))!;
  it("alerts when a takeover does not settle, then clears when it does", async () => {
    vi.stubGlobal("localStorage", { getItem: (key: string) => key.endsWith("computerHandoff") ? "1" : null });
    const { state, pane, root, handoff } = await setup();
    state.session!.controlId = "one";
    await pane.refresh();
    vi.useFakeTimers();
    const wait = deferred<void>();
    handoff.mockReturnValueOnce(wait.promise);
    const pending = root.all().find(n => n.className.includes("cc-handoff"))!.handlers.get("click")!();
    expect(alert(root).hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(10001);
    expect(alert(root).hidden).toBe(false);
    expect(alert(root).textContent).toContain("Handing control to you is taking too long");
    wait.resolve();
    await pending;
    expect(alert(root).hidden).toBe(true);
    pane.dispose();
  });
  it("alerts when the driver never answers the status read", async () => {
    const { pane, root, status } = await setup();
    vi.useFakeTimers();
    status.mockReturnValueOnce(new Promise(() => {}));
    void pane.refresh();
    await vi.advanceTimersByTimeAsync(10001);
    expect(alert(root).hidden).toBe(false);
    pane.dispose();
    expect(alert(root).hidden).toBe(true);
  });
  it("alerts for the local driver connection and clears on recovery", async () => {
    const { pane, root, status, state } = await setup();
    status.mockRejectedValueOnce(new Error("driver gone"));
    await pane.refresh();
    expect(alert(root).hidden).toBe(false);
    expect(alert(root).textContent).toContain("local computer driver");
    await pane.refresh();
    expect(state.session).not.toBeNull();
    expect(alert(root).hidden).toBe(true);
    pane.dispose();
  });
  it("Stop clears a stuck takeover alert", async () => {
    vi.stubGlobal("localStorage", { getItem: (key: string) => key.endsWith("computerHandoff") ? "1" : null });
    const { state, pane, root, handoff } = await setup();
    state.session!.controlId = "one";
    await pane.refresh();
    vi.useFakeTimers();
    handoff.mockReturnValueOnce(new Promise(() => {}));
    void root.all().find(n => n.className.includes("cc-handoff"))!.handlers.get("click")!();
    await vi.advanceTimersByTimeAsync(10001);
    expect(alert(root).hidden).toBe(false);
    await pane.stop();
    expect(alert(root).hidden).toBe(true);
    pane.dispose();
  });
});

describe("local computer control", () => {
  it.each(["stop", "allowlist"])("refreshes when %s completes before a delayed return", async operation => {
    vi.stubGlobal("localStorage", { getItem: (k: string) => (k === OUTSIDE || k === TRIAL || k === TRAIL ? null : "1") });
    const { state, pane, root, handoff } = await setup();
    Object.assign(state.session!, { controlId: "paused", manual: true });
    await pane.refresh();
    const wait = deferred<void>();
    handoff.mockReturnValueOnce(wait.promise);
    const pending = root.all().find(n => n.className.includes("cc-handoff"))!.handlers.get("click")!();
    const start = () => root.all().some(n => n.textContent === "Start session");
    if (operation === "stop") {
      await pane.stop();
      await vi.waitFor(() => expect(start()).toBe(true));
    } else {
      const box = root.all().find(n => n.tag === "input" && n.checked)!;
      box.checked = false;
      box.handlers.get("change")!();
      await vi.waitFor(() => expect(state.allowApps).toEqual([]));
    }
    wait.resolve();
    await pending;
    if (operation === "stop") expect(start()).toBe(true);
    else {
      expect(pane.session.id).toBe("paused");
      expect(root.all().some(n => n.tag === "input" && !n.checked)).toBe(true);
    }
    pane.dispose();
  });
  it("keeps handoff hidden by default", async () => {
    const { state, pane, root } = await setup();
    state.session!.controlId = "one";
    await pane.refresh();
    expect(root.all().some(n => n.className.includes("cc-handoff"))).toBe(false);
    pane.dispose();
  });
  it.each(["approval", "capture"])("retires a pending %s across takeover and explicit return", async stage => {
    vi.stubGlobal("localStorage", { getItem: (key: string) => key.endsWith("computerHandoff") ? "1" : null });
    const { state, pane, root, dispatch, shot, gate, handoff } = await setup();
    state.session!.controlId = "one";
    await pane.refresh();
    const approval = deferred<typeof approved>();
    const capture = deferred<typeof image>();
    if (stage === "approval") gate.mockReturnValueOnce(approval.promise);
    else dispatch.mockReturnValueOnce(capture.promise);
    const pending = pane.screenshot(app);
    if (stage === "capture") await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
    const change = () => root.all().find(n => n.className.includes("cc-handoff"))!.handlers.get("click")!();
    await change();
    expect(state.session!.manual).toBe(true);
    expect(shot.hidden).toBe(true);
    await pane.screenshot(app);
    expect(gate).toHaveBeenCalledOnce();
    handoff.mockRejectedValueOnce(new Error("declined"));
    await change();
    expect(state.session!.manual).toBe(true);
    await change();
    expect(pane.session.id).toBe("returned");
    approval.resolve(approved);
    capture.resolve(image);
    await pending;
    expect(dispatch).toHaveBeenCalledTimes(stage === "approval" ? 0 : 1);
    expect(shot.src).toBeUndefined();
    await pane.screenshot(app);
    expect(gate).toHaveBeenCalledTimes(2);
    expect(shot.hidden).toBe(false);
    pane.dispose();
  });
});

describe("supervised preview step", () => {
  async function preview(revision = 1, history = false) {
    vi.stubGlobal("localStorage", { getItem: (key: string) => (history && key !== TRAIL) || key.endsWith("computerStep") ? "1" : null });
    const ctx = await setup();
    const review = ctx.root.all().find(n => n.className === "cc-review");
    const text = () => review!.all().map(n => n.textContent).join(" ");
    const choose = (key: string) => review!.all().find(n => n.textContent === makeT("en")("review." + key))!.handlers.get("click")!();
    const transfer = () => ctx.root.all().find(n => n.className.includes("cc-handoff"))!.handlers.get("click")!();
    if (history) {
      ctx.state.session!.controlId = "one";
      await ctx.pane.refresh();
      choose("start");
    }
    ctx.state.session!.actions = 1;
    ctx.state.session!.remainingSecs = 120;
    const frame = { ...image, width: 800, height: 400, pointsWidth: 400, pointsHeight: 200, revision };
    ctx.dispatch.mockResolvedValueOnce(frame);
    await ctx.pane.screenshot(app);
    Object.assign(ctx.shot, { complete: true, naturalWidth: 800,
      getBoundingClientRect: () => ({ left: 10, top: 20, width: 200, height: 100 }) });
    const handler = ctx.shot.handlers.get("click")! as unknown as (event: Partial<MouseEvent>) => Promise<void>;
    const down = ctx.shot.handlers.get("pointerdown")! as unknown as (event: Partial<PointerEvent>) => void;
    return { ...ctx, text, choose, transfer, click: (clientX = 60, trusted = true, press = true) => {
      if (press) down({ isTrusted: trusted, isPrimary: true, button: 0 });
      return handler({ isTrusted: trusted, button: 0, clientX, clientY: 45 });
    } };
  }

  it("binds a click to the revision of this session, not to a count another session can repeat", async () => {
    const f = await preview(1);
    f.state.session!.revision = 900_001;
    const bound = { ...image, width: 800, height: 400, pointsWidth: 400, pointsHeight: 200, revision: 900_001 };
    f.dispatch.mockResolvedValueOnce(bound);
    await f.pane.screenshot(app);
    expect(f.shot.hidden).toBe(false);
    // Another revision under the same count: the picture is gone.
    f.state.session!.revision = 900_002;
    await f.pane.refresh();
    expect(f.shot.src).toBeUndefined();
    const sent = f.dispatch.mock.calls.length;
    await f.click();
    expect(f.dispatch).toHaveBeenCalledTimes(sent);
  });
  // BIL-07
  it.each([
    [undefined, "Click sent"],
    [NOT_BEHIND, "This step cannot be done in the background."],
    [MENU_OPEN, "A menu is open in Notes. Nothing was done on this Mac."],
    [COVERED, "Another window lies over that point in Notes, for example a notification. Nothing was done on this Mac."],
    [`${COVERED}: macOS would give the click to another one`, "Another window lies over that point in Notes, for example a notification. Nothing was done on this Mac."],
    [UNSEEN, "It is not known whether the step happened."],
    ["com.example.notes took focus during a background action; background control stopped for this session", "It is not known whether the step happened."],
  ])("a click on the picture in the background asks once and tells how it ended: %s", async (error, text) => {
    const f = await preview(1, true);
    const look = async (behind: boolean) => {
      // The pane draws the box anew after each picture.
      const box = f.root.all().find(n => n.tag === "label" && n.children.some(c => c.textContent === "Work in the background"))!.children.find(n => n.tag === "input")!;
      box.checked = behind; box.handlers.get("change")!();
      f.dispatch.mockResolvedValueOnce({ ...image, width: 800, height: 400, pointsWidth: 400, pointsHeight: 200, revision: 1 } as never);
      await f.pane.screenshot(app);
    };
    await look(true);
    const [asked, sent] = [f.gate.mock.calls.length, f.dispatch.mock.calls.length];
    if (error) f.dispatch.mockRejectedValueOnce(error);
    await f.click();
    expect([f.gate.mock.calls.length, f.dispatch.mock.calls.length]).toEqual([asked + 1, sent + 1]);
    expect((f.gate.mock.calls as unknown[][])[asked][1]).toMatchObject({ interactKind: "click", background: true });
    expect(f.root.all().some(n => n.textContent.includes(text))).toBe(true);
    if (error) expect(f.root.all().some(n => n.textContent.includes("Click sent"))).toBe(false);
    f.pane.dispose();
  });
  // A native call that never answers, then a Stop.
  it.each([
    ["stopped", "Stopped. Nothing was done on this Mac."],
    [UNSEEN, "It is not known whether the step happened."],
  ])("a Stop while a click hangs says at once that it may have run, and native's late word (%s) counts", async (late, text) => {
    const f = await preview(1, true);
    const answer = deferred<never>();
    f.dispatch.mockReturnValueOnce(answer.promise);
    const shown = (what: string) => f.root.all().some(n => n.textContent.includes(what));
    const sent = f.dispatch.mock.calls.length;
    const click = f.click();
    await vi.waitFor(() => expect(f.dispatch).toHaveBeenCalledTimes(sent + 1));
    expect(await f.pane.stop()).toBe(true);
    await f.pane.refresh();
    expect(shown("It is not known whether the step happened.")).toBe(true);
    answer.resolve(Promise.reject(late) as never);
    await click;
    expect(shown(text)).toBe(true);
    expect(shown("Click sent")).toBe(false);
    f.pane.dispose();
  });
  it("reviews ordered outcomes across verified handoffs without replay or sensitive payloads", async () => {
    const f = await preview(1, true);
    expect(f.text()).toContain("1 / 1 · Preview shown");
    await f.click();
    expect(f.text()).toContain("2 / 2 · Click sent");
    f.choose("redact");
    await f.transfer();
    expect(f.text()).toContain("3 / 3 · You took control");
    expect(f.shot.src).toBeUndefined();
    f.handoff.mockRejectedValueOnce(Error("synthetic denial"));
    await f.transfer();
    expect(f.text()).toContain("4 / 4 · Control unchanged");
    await f.transfer();
    expect(f.text()).toContain("5 / 5 · Control returned to the agent");
    for (const label of ["Control unchanged", "You took control", "Result hidden", "Preview shown"]) {
      f.choose("prev");
      expect(f.text()).toContain(label);
      expect(f.text()).not.toMatch(/synthetic|com.example|Click sent|data:image|Notes|paused/i);
    }
    f.choose("next");
    expect(f.text()).toContain("2 / 5 · Result hidden");
    expect(f.dispatch).toHaveBeenCalledTimes(2);
    expect(f.handoff).toHaveBeenCalledTimes(3);
    f.choose("erase");
    f.choose("start");
    expect(f.text()).toContain("Waiting for an action");
    f.pane.dispose();
  });

  it.each(["erase", "dispose", "chat", "scope", "stop"])("drops a late click after %s", async boundary => {
    const f = await preview(1, true);
    const wait = deferred<typeof image>();
    f.dispatch.mockReturnValueOnce(wait.promise);
    const action = f.click();
    await vi.waitFor(() => expect(f.dispatch).toHaveBeenCalledTimes(2));
    if (boundary === "erase") { f.choose("erase"); f.choose("start"); }
    if (boundary === "dispose") f.pane.dispose();
    if (boundary === "chat") f.pane.discardPreview();
    if (boundary === "stop") await f.pane.stop();
    if (boundary === "scope") { f.state.allowApps.push("other"); await f.pane.refresh(); }
    wait.resolve(image);
    await action;
    expect(f.text()).not.toMatch(/Preview shown|Click sent|Click not confirmed/);
    f.pane.dispose();
  });

  it.each(["cancel", "mismatch", "timeout"])("shows exactly one unconfirmed click on %s", async reason => {
    vi.useFakeTimers();
    const f = await preview(1, true);
    const wait = deferred<typeof approved>();
    if (reason === "mismatch") f.dispatch.mockRejectedValueOnce("preview changed");
    else f.gate.mockReturnValueOnce(wait.promise);
    const action = f.click();
    if (reason === "cancel") f.root.all().find(n => n.className.includes("cc-delete"))!.handlers.get("click")!();
    if (reason === "timeout") vi.advanceTimersByTime(60_000);
    wait.resolve(approved);
    await action;
    expect(f.text()).toContain("2 / 2 · Click not confirmed");
    expect(f.dispatch).toHaveBeenCalledTimes(reason === "mismatch" ? 2 : 1);
    f.pane.dispose();
  });

  it.each(["session", "scope", "chat", "dispose", "stop", "expiry"])("does not restore history after handoff crosses %s", async boundary => {
    vi.useFakeTimers();
    const f = await preview(1, true);
    const wait = deferred<void>();
    f.handoff.mockReturnValueOnce(wait.promise);
    const action = f.transfer();
    expect(f.text()).not.toContain("Preview shown");
    Object.assign(f.state.session!, { controlId: "paused", manual: true });
    if (boundary === "session") f.state.session!.id = "replacement";
    if (boundary === "scope") f.state.allowApps.push("other");
    if (boundary === "chat") f.pane.discardPreview();
    if (boundary === "dispose") f.pane.dispose();
    if (boundary === "stop") await f.pane.stop();
    if (boundary === "expiry") vi.advanceTimersByTime(120_000);
    wait.resolve();
    await action;
    expect(f.text()).not.toMatch(/Preview shown|You took control/);
    if (boundary === "expiry") expect(f.pane.session.id).toBe("");
    f.pane.dispose();
  });

  it("starts a replacement session before an expired handoff settles", async () => {
    vi.useFakeTimers();
    const f = await preview(1, true);
    const wait = deferred<void>();
    f.handoff.mockReturnValueOnce(wait.promise);
    const action = f.transfer();
    vi.advanceTimersByTime(120_000);
    Object.assign(f.state.session!, { id: "new", controlId: "second", actions: 0 });
    await f.root.all().find(n => n.textContent === "Start session")!.handlers.get("click")!();
    expect(f.pane.session.id).toBe("second");
    f.choose("start");
    const calls = f.status.mock.calls.length;
    wait.resolve();
    await action;
    expect(f.status).toHaveBeenCalledTimes(calls);
    expect(f.pane.session.id).toBe("second");
    expect(f.text()).toContain("Waiting for an action");
    f.pane.dispose();
  });

  it("never displays a superseded frame", async () => {
    const f = await preview(2);
    expect(f.shot.src).toBeUndefined();
    await f.click();
    expect(f.gate).toHaveBeenCalledOnce();
    f.pane.dispose();
  });

  it.each(["visible", "approval"])("expires the supervised frame while %s", async phase => {
    vi.useFakeTimers();
    const f = await preview();
    expect(f.root.all().some(n => n.textContent.includes("60 seconds"))).toBe(true);
    expect(f.shot.src).toContain("synthetic");
    vi.advanceTimersByTime(59_999);
    expect(f.shot.hidden).toBe(false);
    const wait = deferred<typeof approved>();
    f.gate.mockReturnValueOnce(wait.promise);
    const action = phase === "approval" ? f.click() : undefined;
    vi.advanceTimersByTime(1);
    expect(f.shot.src).toBeUndefined();
    wait.resolve(approved);
    await action;
    await f.click();
    expect(f.dispatch).toHaveBeenCalledOnce();
    expect(f.pane.session.id).toBe("one");
    f.pane.dispose();
  });

  it.each(["cancel", "new revision", "scope"])("drops pending approval on %s", async reason => {
    const f = await preview();
    const wait = deferred<typeof approved>();
    f.gate.mockReturnValueOnce(wait.promise);
    const action = f.click();
    const cancel = f.root.all().find(n => n.className.includes("cc-delete"))!;
    expect(cancel.hidden).toBe(false);
    expect(cancel.textContent).toBe("Cancel");
    if (reason === "cancel") cancel.handlers.get("click")!();
    else {
      if (reason === "scope") f.state.allowApps.push("example.other");
      else f.state.session!.actions++;
      await f.pane.refresh();
    }
    expect(cancel.hidden).toBe(true);
    wait.resolve(approved);
    await action;
    expect(f.dispatch).toHaveBeenCalledOnce();
    expect(f.shot.src).toBeUndefined();
    f.pane.dispose();
  });

  it.each(["delete", "scope", "end"])("drops supervised PNG awaiting status after %s", async reason => {
    const f = await preview();
    const wait = deferred<ComputerStatus>();
    f.status.mockReturnValueOnce(wait.promise);
    const next = { ...image, pointsWidth: 20, pointsHeight: 10, revision: 2 };
    f.dispatch.mockResolvedValueOnce(next);
    const pending = f.pane.screenshot(app);
    await vi.waitFor(() => expect(f.status).toHaveBeenCalledTimes(3));
    f.state.session!.actions = 2;
    if (reason === "delete") f.root.all().find(n => n.textContent === "Delete preview")!.handlers.get("click")!();
    if (reason === "scope") f.state.generation = "8";
    if (reason === "end") f.pane.dispose();
    wait.resolve(f.state);
    await pending;
    expect(f.shot.src).toBeUndefined();
    f.pane.dispose();
  });

  it("maps scaled points, binds the capture and requires one approval even with read access", async () => {
    const { pane, gate, dispatch, click, shot } = await preview();
    pane.session.readGranted = true;
    await click(60, false);
    await click(60, true, false);
    await click(210);
    await click(NaN);
    expect(gate).toHaveBeenCalledOnce();
    await Promise.all([click(), click()]);
    expect(gate).toHaveBeenCalledTimes(2);
    expect(gate).toHaveBeenLastCalledWith("computer.interact", expect.objectContaining({
      app: app.bundleId, selector: "one", interactKind: "click", value: "1", x: 100, y: 50,
    }), expect.any(AbortSignal), undefined);
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(shot.src).toBeUndefined();
    pane.dispose();
  });

  it.each(["preview changed", "preview changed: the window moved during the check"])("requires a new preview and approval after a host content mismatch: %s", async (why) => {
    const { pane, gate, dispatch, click, shot, root } = await preview();
    dispatch.mockRejectedValueOnce(why);
    await click();
    expect(root.all().some(n => n.textContent.includes("Capture a new preview and approve again"))).toBe(true);
    expect(shot.src).toBeUndefined();
    await click();
    expect(gate).toHaveBeenCalledTimes(2);
    expect(dispatch).toHaveBeenCalledTimes(2);
    pane.dispose();
  });

  it.each(["stop", "delete", "reject", "permission"])("blocks delayed or repeated clicks after %s", async reason => {
    const { pane, gate, dispatch, click, state } = await preview();
    const wait = deferred<typeof approved>();
    if (reason === "reject") gate.mockRejectedValueOnce(new Error("declined"));
    else gate.mockReturnValueOnce(wait.promise);
    const pending = click();
    if (reason === "stop") await pane.stop();
    if (reason === "delete") pane.discardPreview();
    if (reason === "permission") { state.accessibility = false; await pane.refresh(); }
    wait.resolve(approved);
    await pending;
    await click();
    expect(dispatch).toHaveBeenCalledOnce();
    pane.dispose();
  });
});

describe("one supervised computer turn (synthetic only)", () => {
  async function fixture() {
    vi.useFakeTimers();
    vi.stubGlobal("localStorage", { getItem: (k: string) => (k === OUTSIDE || k === TRIAL || k === TRAIL ? null : "1") });
    const f = await setup();
    Object.assign(f.state.session!, { controlId: "one", manual: false, remainingSecs: 120 });
    await f.pane.refresh();
    const transfer = () => f.root.all().find(n => n.className.includes("cc-handoff"))!.handlers.get("click")!();
    const parent = new AbortController();
    const active = new AbortController();
    const proof = { confirmed: true as const, approvalId: "a", actionHash: "hash", connectionId: "link" };
    const apply = vi.fn(() => ({ ...proof, applied: true }));
    const verifyLocal = vi.fn(async (): Promise<typeof proof | null> => proof);
    const wait = deferred<void>();
    const ready = deferred<void>();
    const start = (control = "one") => {
      const target = { computerSessionId: control, bundleId: app.bundleId, connectionId: "link" };
      const ticket = { approvalId: "a", original: { actionHash: "hash" }, step: {
        ...target, assignment: { connectionId: "link" }, capturedAtMs: Date.now(), expiresAtMs: Date.now() + 60000,
      } };
      return f.pane.supervise(app.bundleId, {
        signal: parent.signal, apply, verifyLocal,
        async run(driver) {
          const confirmation = await driver.verifyLocal(ticket, target, active.signal);
          ready.resolve();
          await wait.promise;
          // Deliberately try a late callback even after cancellation or missing proof.
          const receipt = await driver.dispatch(ticket, new AbortController().signal);
          if (!confirmation) throw Error("missing proof");
          await expect(driver.dispatch(ticket, driver.signal)).rejects.toThrow();
          return { applied: Number(receipt.applied) };
        },
      });
    };
    const select = (value = app.bundleId) => {
      const picker = f.root.all().find(n => n.tag === "select")!;
      picker.value = value;
      picker.handlers.get("change")!();
    };
    return { ...f, select, start, ready, wait, parent, active, transfer, apply, verifyLocal };
  }
  // BIL-02 c, d. Fake native host; the real checks are in computer_executor.rs and computer_dispatch.rs.
  it.each([["1", "released", "applied"], [null, "released", "denied"], ["1", "refused", "denied"], ["1", "stopped", "denied"]])("applies a signed dispatch only with its flag (%s) and work native has %s", async (flag, native, want) => {
    const f = await fixture();
    vi.setSystemTime(vector.work.proof.issuedAtMs);
    vi.stubGlobal("localStorage", { getItem: (k: string) => (k === "bv.flags.computerEffect" ? flag : k === OUTSIDE || k === TRIAL || k === TRAIL ? null : "1") });
    const work = structuredClone(vector.work);
    work.step.input.app = app.bundleId;
    const calls: string[] = [];
    const asked = vi.fn();
    const active = new AbortController();
    const pane = createComputerPane({ t: makeT("en"), gate: vi.fn(), invoke: async (cmd, args) => {
      if (cmd === "computer_status") return f.state;
      calls.push(cmd);
      if (cmd === "computer_executor_recover") throw Error("no platform dispatch key is pinned in this build");
      if (cmd === "computer_executor_next") {
        asked(args);
        if (native === "refused") throw Error("no platform dispatch key is pinned in this build");
        if (native === "stopped") active.abort();
        return { computerId: work.computerId, connectionId: "link", startWithinMs: 15_000, work };
      }
      return cmd === "computer_effect_apply" ? { approvalId: work.grant.approvalId, actionHash: `v1:${work.effectHash}`, applied: true, outcome: "applied" } : undefined;
    } });
    await pane.refresh();
    expect(await pane.applyDispatch(app.bundleId, STEP, active.signal)).toBe(want);
    const stop = "computer_executor_stop";
    const then = { released: ["computer_effect_arm", "computer_effect_apply"], refused: [], stopped: [stop, stop] }[native]!;
    expect(calls).toEqual(flag ? ["computer_executor_recover", "computer_executor_recover", "computer_executor_next", ...then] : []);
    if (flag) expect(asked.mock.calls).toEqual([[{ controlId: "one", step: STEP }]]);
    pane.dispose();
    f.pane.dispose();
  });
  const wait = async (check: () => void) => { for (let i = 0; i < 50; i++) { await vi.advanceTimersByTimeAsync(0); try { check(); return; } catch { /* not yet */ } } check(); };
  it("a step started late in a session does not make the session longer", async () => {
    const answer = deferred<unknown>();
    const w = await workPane([], cmd => (cmd === "computer_executor_next" ? answer.promise : undefined));
    w.press("Check for tasks");
    await w.shows("Type a text in Mail.");
    const until = Date.now() + 120_000;
    await vi.advanceTimersByTimeAsync(90_000);
    w.press("Start on this Mac");
    await w.shows("Waiting for your approval on the phone.");
    await vi.advanceTimersByTimeAsync(until - Date.now() - 2_000);
    expect(w.pane.session.id).toBe("one");
    await vi.advanceTimersByTimeAsync(2_001);
    expect(w.pane.session.id).toBe("");
    w.end();
  });
  // MOB-05: the computer slept while the phone was asked; the frozen timers are the only sign.
  it.each([[[], true], [["bv.flags.sleepSignal"], false]])("a step does not go on after a sleep, with the flag (off: %j)", async (off, stops) => {
    const answer = deferred<unknown>();
    const w = await workPane(off, cmd => (cmd === "computer_executor_next" ? answer.promise : undefined));
    w.press("Check for tasks");
    await w.shows("Type a text in Mail.");
    w.press("Start on this Mac");
    await w.shows("Waiting for your approval on the phone.");
    vi.setSystemTime(Date.now() + 40_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(w.calls.includes("computer_executor_stop")).toBe(stops);
    w.end();
  });
  it("no step can be started once the session ended", async () => {
    const w = await workPane();
    w.press("Check for tasks");
    await w.shows("Type a text in Mail.");
    expect(w.button("Start on this Mac")!.disabled).toBe(false);
    await vi.advanceTimersByTimeAsync(120_001);
    expect(w.button("Start on this Mac")!.disabled).toBe(true);
    w.end();
  });
  async function workPane(off: string[] = [], over: (cmd: string) => unknown = () => undefined) {
    const f = await fixture();
    vi.setSystemTime(vector.work.proof.issuedAtMs);
    vi.stubGlobal("localStorage", { getItem: (k: string) => (off.includes(k) || k === OUTSIDE || k === TRIAL || k === TRAIL ? null : "1") });
    const other = { bundleId: "com.example.mail", name: "Mail", blocked: null };
    f.state.apps.push(other);
    f.state.allowApps = [app.bundleId, other.bundleId];
    const work = structuredClone(vector.work);
    work.step.input.app = other.bundleId;
    const calls: string[] = [];
    // Native tells the main window what the phone was asked, before it hands anything over.
    let tell: (e: { payload: unknown }) => void = () => undefined;
    vi.stubGlobal("__TAURI__", { event: { listen: async (_name: string, on: typeof tell) => { tell = on; return () => { tell = () => undefined; }; } } });
    const sent: Array<[string, Record<string, unknown>]> = [];
    const gate = vi.fn(async (..._args: unknown[]) => approved);
    const pane = createComputerPane({ t: makeT("en"), gate, invoke: async (cmd, args) => {
      if (cmd === "computer_status") return over(cmd) ?? structuredClone(f.state);
      const part = args?.input ?? args?.step;
      // Arm and apply carry no choice of their own: native uses the one the phone approved.
      if (part && !cmd.startsWith("computer_effect_")) sent.push([cmd, part as Record<string, unknown>]);
      if (cmd !== "computer_executor_recover") calls.push(cmd);
      if (cmd === "computer_executor_next") tell({ payload: { kind: "computer.input.v1", app: other.bundleId, op: "type", value: "Milk\nBread", x: null, y: null, target: { appName: "Mail", windowId: 3, windowTitle: "New message", field: { role: "text area", label: "Body" } } } });
      const special = over(cmd);
      if (special !== undefined) return special;
      if (cmd === "computer_executor_offers") return [{ runId: "r", stepId: "s", task: "Send the note", step: "Type it", app: other.bundleId, op: "type" }];
      if (cmd === "computer_executor_next") return { computerId: work.computerId, connectionId: "link", startWithinMs: 15_000, work };
      return cmd === "computer_effect_apply" ? { approvalId: work.grant.approvalId, actionHash: `v1:${work.effectHash}`, applied: true, outcome: "applied" } : undefined;
    } });
    await pane.refresh();
    const root = pane.element as unknown as NodeStub;
    const button = (text: string) => root.all().find(n => n.tag === "button" && n.textContent === text);
    const press = (text: string) => button(text)!.handlers.get("click")!();
    const shows = (text: string) => wait(() => expect(root.all().some(n => n.textContent.includes(text))).toBe(true));
    const box = () => {
      const label = root.all().find(n => n.tag === "label" && n.children.some(c => c.textContent === "Work in the background"));
      return label?.children.find(n => n.tag === "input");
    };
    const behind = (on: boolean) => { box()!.checked = on; box()!.handlers.get("change")!(); };
    return { f, pane, calls, sent, gate, box, behind, button, press, shows, end: () => { pane.dispose(); f.pane.dispose(); } };
  }
  it("starts a waiting step from the start screen in the app the step names", async () => {
    const w = await workPane();
    expect(w.calls).toEqual([]); // nothing is asked before the user asks
    w.press("Check for tasks");
    await w.shows("Type a text in Mail.");
    w.press("Start on this Mac");
    await w.shows("Sent to Mail once. Whether it had any effect was not checked: look there.");
    expect(w.calls).toEqual(["computer_executor_offers", "computer_executor_next", "computer_effect_arm", "computer_effect_apply"]);
    w.end();
  });
  // BIL-02 f: a click an agent asked for.
  async function clickPane(over: (cmd: string) => unknown = () => undefined, before: (w: Awaited<ReturnType<typeof workPane>>) => void = () => undefined, off: string[] = []) {
    const mail = "com.example.mail";
    const row = { runId: "r", stepId: "look", task: "Send the note", step: "Press send", app: mail, op: "look" };
    let asked = false;
    const w = await workPane(off, cmd => {
      const special = over(cmd);
      if (special !== undefined) return special;
      if (cmd === "computer_dispatch") return { ...image, width: 800, height: 400, pointsWidth: 400, pointsHeight: 200, revision: 1 };
      if (cmd === "computer_executor_look") { asked = true; return { app: mail, x: 3, y: 4 }; }
      if (cmd === "computer_executor_offers") return [asked ? { ...row, stepId: "click", op: "click" } : row];
      return undefined;
    });
    w.f.state.session!.actions = 1;
    w.press("Check for tasks");
    await w.shows("One click in Mail.");
    before(w);
    w.press("Start on this Mac");
    return w;
  }
  // A native call that never answers, then "Stop waiting": nothing here waits for it.
  it.each(["computer_dispatch", "computer_executor_look", "computer_executor_offers", "computer_executor_next"])("ends a click step at once while %s never answers", async (hangs) => {
    const answer = deferred<unknown>();
    let lists = 0;
    const w = await clickPane(cmd => (cmd !== hangs || (cmd === "computer_executor_offers" && !lists++) ? undefined : answer.promise));
    await wait(() => expect(w.calls.filter(c => c === hangs)).toHaveLength(hangs === "computer_executor_offers" ? 2 : 1));
    w.press("Stop waiting");
    await w.shows("Stopped. Nothing was done on this Mac.");
    expect(w.button("Stop waiting")!.hidden).toBe(true);
    // Native hears it in every phase: also a picture that is being taken ends there, and brings no app forward.
    expect(w.calls).toContain("computer_executor_stop");
    // The late answer leads to nothing.
    const work = structuredClone(vector.work);
    work.step.input.app = "com.example.mail";
    answer.resolve({ computerId: work.computerId, connectionId: "link", startWithinMs: 15_000, work, ...image, app: "com.example.mail", x: 3, y: 4 });
    await vi.advanceTimersByTimeAsync(20);
    expect(w.calls.filter(c => c.startsWith("computer_effect_"))).toEqual([]);
    await w.shows("Stopped. Nothing was done on this Mac.");
    w.end();
  });
  it("takes the question for the picture away with the step, and a late yes on it takes none", async () => {
    const yes = deferred<typeof approved>();
    let signal: AbortSignal | undefined;
    const w = await clickPane(undefined, w => { w.gate.mockImplementation((...args: unknown[]) => { signal = args[2] as AbortSignal; return yes.promise; }); });
    await wait(() => expect(signal).toBeDefined());
    expect(signal!.aborted).toBe(false);
    w.press("Stop waiting");
    expect(signal!.aborted).toBe(true);
    await w.shows("Stopped. Nothing was done on this Mac.");
    yes.resolve(approved);
    await vi.advanceTimersByTimeAsync(20);
    expect(w.calls).not.toContain("computer_dispatch");
    expect(w.calls).not.toContain("computer_executor_look");
    w.end();
  });
  // BIL-07: front or background is said to the gate, to native with the picture, and to the phone with each step.
  it.each([true, false])("says in every request whether the click runs in the background: %s", async (on) => {
    const w = await clickPane(undefined, w => { expect(w.box()!.checked).toBe(false); if (on) w.behind(true); });
    await w.shows(on ? "Done. The step was carried out once." : "Sent to Mail once."); // done only where native read the change back
    expect(w.sent.map(([cmd, part]) => [cmd, part.background])).toEqual(
      ["computer_dispatch", "computer_executor_look", "computer_executor_next"].map(cmd => [cmd, on || undefined]));
    expect(w.gate.mock.calls.map(c => (c[1] as { background?: boolean }).background)).toEqual([on || undefined]);
    w.end();
  });
  it.each([true, false])("says to native and the phone whether a text is typed in the background: %s", async (on) => {
    const w = await workPane();
    w.behind(on);
    w.press("Check for tasks");
    await w.shows("Type a text in Mail.");
    w.press("Start on this Mac");
    await w.shows("Sent to Mail once."); // a text is read back nowhere
    expect(w.sent.map(([cmd, part]) => [cmd, part.background])).toEqual([["computer_executor_next", on || undefined]]);
    w.end();
  });
  // What does not work in the background is asked of nobody, and the same step can be done in front.
  it("refuses a shortcut in the background before anybody is asked, and offers to do it in front", async () => {
    const row = { runId: "r", stepId: "s", task: "Send the note", step: "Do it", app: "com.example.mail", op: "key" };
    const w = await workPane([], cmd => (cmd === "computer_executor_offers" ? [row] : undefined));
    const offered = () => w.button("Bring the app to the front and start")!;
    w.behind(true);
    w.press("Check for tasks");
    await w.shows("Do it");
    expect(offered().hidden).toBe(true);
    w.press("Start on this Mac");
    await w.shows("This step cannot be done in the background.");
    expect([w.calls, w.sent, w.gate.mock.calls]).toEqual([["computer_executor_offers"], [], []]);
    expect([offered().hidden, w.box()!.checked]).toEqual([false, true]);
    offered().handlers.get("click")!();
    offered().handlers.get("click")!(); // a double press is one start
    await wait(() => expect(w.sent.length).toBe(1));
    expect(w.sent[0][0]).toBe("computer_executor_next");
    expect(w.sent[0][1]).not.toHaveProperty("background");
    expect([offered().hidden, w.box()!.checked]).toEqual([true, false]);
    w.end();
  });
  it("a change of mind while a step runs is for the next step", async () => {
    const answer = deferred<unknown>();
    const w = await workPane([], cmd => (cmd === "computer_executor_next" ? answer.promise : undefined));
    w.behind(true);
    w.press("Check for tasks");
    await w.shows("Type a text in Mail.");
    w.press("Start on this Mac");
    await wait(() => expect(w.calls).toContain("computer_executor_next"));
    w.behind(false);
    expect(w.sent.map(([cmd, part]) => [cmd, part.background])).toEqual([["computer_executor_next", true]]);
    w.end();
  });
  it("without its flag there is no choice and nothing says background", async () => {
    const w = await clickPane(undefined, w => expect(w.box()).toBeUndefined(), ["bv.flags.computerBackground"]);
    await w.shows("Sent to Mail once.");
    expect(JSON.stringify([w.sent, w.gate.mock.calls])).not.toContain("background");
    w.end();
  });
  it("keeps the choice when the pane is drawn again", async () => {
    const w = await workPane();
    w.behind(true);
    await w.pane.refresh();
    expect(w.box()!.checked).toBe(true);
    w.end();
  });
  // The box belongs to one session: whoever starts the next one is asked anew.
  it.each(["Stop here", "a Stop that did not go through this pane", "the end of its time"])("a new session starts without the background after %s", async (how) => {
    const w = await workPane();
    w.behind(true);
    if (how === "Stop here") {
      const before = w.f.state.session;
      w.f.state.session = null;
      await w.pane.stop();
      w.f.state.session = before; // whatever the host calls the next one
    } else {
      if (how === "the end of its time") {
        await vi.advanceTimersByTimeAsync(120_001);
        expect(w.box()).toBeUndefined();
      }
      w.f.state.session = { ...w.f.state.session!, id: "next", controlId: "next" };
    }
    await w.pane.refresh();
    expect(w.box()!.checked).toBe(false);
    w.press("Check for tasks");
    await w.shows("Type a text in Mail.");
    w.press("Start on this Mac");
    await wait(() => expect(w.sent.length).toBe(1));
    expect(w.sent[0][1]).not.toHaveProperty("background");
    w.end();
  });
  it("keeps the choice when control was taken and given back in the same session", async () => {
    const w = await workPane();
    w.behind(true);
    w.f.state.session = { ...w.f.state.session!, controlId: "mine", manual: true };
    await w.pane.refresh();
    expect(w.box()).toBeUndefined();
    w.f.state.session = { ...w.f.state.session!, controlId: "back", manual: false };
    await w.pane.refresh();
    expect(w.box()!.checked).toBe(true);
    w.end();
  });
  it("takes its picture first for a click an agent asked for, then runs the click like any other", async () => {
    const w = await clickPane();
    await w.shows("Sent to Mail once.");
    expect(w.calls).toEqual(["computer_executor_offers", "computer_dispatch", "computer_executor_look", "computer_executor_offers", "computer_executor_next", "computer_effect_arm", "computer_effect_apply"]);
    w.end();
  });
  it("asks the phone nothing when there is no picture", async () => {
    const w = await clickPane(cmd => (cmd === "computer_dispatch" ? { ok: false, error: "preview changed" } : undefined));
    await w.shows("There is no fresh picture of Mail.");
    expect(w.calls).not.toContain("computer_executor_look");
    w.end();
  });
  it("says what kept the app from the front instead of only that there is no picture", async () => {
    const w = await clickPane(cmd => { if (cmd === "computer_dispatch") throw "the app did not come to the front; the action was cancelled"; return undefined; });
    await w.shows("Mail did not come to the front: another app stayed there, or Mail is no longer running.");
    expect(w.calls).not.toContain("computer_executor_look");
    w.end();
  });
  it("says so when the pane was read again after the yes to the point, and ends the turn", async () => {
    let lists = 0;
    let slow = false; // the state asked for by the focus has not come yet
    const second = deferred<unknown>();
    const w = await clickPane(cmd => (slow && cmd === "computer_status" ? new Promise(() => {})
      : cmd === "computer_executor_offers" && lists++ ? second.promise : undefined));
    await wait(() => expect(lists).toBe(2));
    slow = true;
    w.f.focus();
    second.resolve([{ runId: "r", stepId: "click", task: "Send the note", step: "Press send", app: "com.example.mail", op: "click" }]);
    await w.shows("There is no fresh picture of Mail.");
    expect(w.calls).toContain("computer_executor_stop");
    expect(w.calls).not.toContain("computer_executor_next");
    w.end();
  });
  it("Stop while the phone is asked about the point ends it before any click", async () => {
    let lists = 0;
    const w = await clickPane(cmd => (cmd === "computer_executor_offers" && lists++ ? [] : undefined)); // no yes yet
    await w.shows("first whether 3, 4 in Mail is the right place");
    void w.pane.stop();
    await w.shows("Stopped. Nothing was done on this Mac.");
    expect(w.calls).toContain("computer_executor_stop");
    expect(w.calls).not.toContain("computer_executor_next");
    w.end();
  });
  it("a first session can start for a trial while no app is allowed yet", async () => {
    for (const available of [true, false]) {
      const f = await setup();
      vi.stubGlobal("localStorage", { getItem: (key: string) => (key === TRIAL ? "1" : null) });
      const status = { ...structuredClone(f.state), allowApps: [], session: null };
      const pane = createComputerPane({ t: makeT("en"), gate: vi.fn(), now: () => 5,
        invoke: async (cmd: string) => cmd === "computer_status" ? structuredClone(status) : cmd === "app_trial_status" ? { available, network: false, run: null, ended: null } : null });
      await pane.refresh();
      await new Promise(r => setTimeout(r)); // the first answer about trials is read beside it
      const start = (pane.element as unknown as NodeStub).all().find(n => n.tag === "button" && n.textContent === makeT("en")("computer.start"))!;
      expect(start.disabled).toBe(!available);
      pane.dispose();
      f.pane.dispose();
    }
  });
  it("an app that is allowed only by its trial is never sent back as the user's choice", async () => {
    const f = await setup();
    const other = { bundleId: "com.example.other", name: "Other", blocked: null };
    const demo = { bundleId: "com.acme.demo", name: "Demo", blocked: null };
    const status = { ...structuredClone(f.state), apps: [...f.state.apps, other, demo], allowApps: [app.bundleId, demo.bundleId], trialApp: demo.bundleId };
    const invoke = vi.fn(async (cmd: string, _args?: unknown) => cmd === "computer_status" ? structuredClone(status) : null);
    const pane = createComputerPane({ t: makeT("en"), gate: vi.fn(), invoke, now: () => 5 });
    await pane.refresh();
    const boxes = (pane.element as unknown as NodeStub).all().filter(n => n.className === "cc-app").map(n => n.children[0]!);
    const at = (i: number) => boxes[i]!;
    expect([at(2).checked, at(2).disabled]).toEqual([true, true]);
    at(1).checked = true;
    at(1).handlers.get("change")!();
    expect(invoke).toHaveBeenCalledWith("computer_set_allow", { apps: [app.bundleId, other.bundleId] });
    pane.dispose();
    f.pane.dispose();
  });
  it.each([true, false])("the app trial is there only with its flag, and starts in the running session: %s", async (flag) => {
    const f = await setup();
    vi.stubGlobal("localStorage", { getItem: (key: string) => (flag && key === TRIAL ? "1" : null) });
    const invoke = vi.fn(async (cmd: string, _args?: unknown) => cmd === "computer_status" ? structuredClone(f.state) : cmd === "app_trial_status" ? { available: true, network: false, run: null, ended: null } : null);
    const pane = createComputerPane({ t: makeT("en"), gate: vi.fn(), invoke, now: () => 5 });
    await pane.refresh();
    const start = (pane.element as unknown as NodeStub).all().find(n => n.textContent === "Choose an app and start");
    expect(!!start).toBe(flag);
    expect(invoke.mock.calls.some(c => c[0].startsWith("app_trial"))).toBe(flag);
    if (start) {
      expect(start.disabled).toBe(false);
      start.handlers.get("click")!();
      expect(invoke).toHaveBeenCalledWith("app_trial_start", { controlId: "one", ts: 5 });
    }
    pane.dispose();
    f.pane.dispose();
  });
  it.each(["bv.flags.computerEffect", "bv.flags.computerStep", "bv.flags.computerHandoff"])("shows no start screen without %s", async (flag) => {
    const w = await workPane([flag]);
    expect(w.button("Check for tasks")).toBeUndefined();
    expect(w.calls).toEqual([]);
    w.end();
  });
  it("Stop ends the wait for the phone, and the late work is dropped", async () => {
    const answer = deferred<unknown>();
    const w = await workPane([], cmd => (cmd === "computer_executor_next" ? answer.promise : undefined));
    w.press("Check for tasks");
    await w.shows("Type a text in Mail.");
    w.press("Start on this Mac");
    await w.shows("Waiting for your approval on the phone.");
    await wait(() => expect(w.calls).toContain("computer_executor_next"));
    for (const part of ["Milk", "↵", "Bread", "New message", "Body"]) await w.shows(part);
    void w.pane.stop();
    expect(w.calls).toContain("computer_executor_stop");
    answer.resolve({ computerId: "c", connectionId: "link", startWithinMs: 15_000, work: {} });
    await w.shows("Stopped. Nothing was done on this Mac.");
    expect(w.calls).not.toContain("computer_effect_arm");
    await expect(w.shows("Bread")).rejects.toThrow(); // it may be private: gone with the wait
    w.end();
  });
  it("the choice of an app for a step leaves one session timer, not two", async () => {
    const answer = deferred<unknown>();
    const w = await workPane([], cmd => (cmd === "computer_executor_next" ? answer.promise : undefined));
    w.press("Check for tasks");
    await w.shows("Type a text in Mail.");
    const before = vi.getTimerCount();
    w.press("Start on this Mac");
    await w.shows("Waiting for your approval on the phone.");
    expect(vi.getTimerCount()).toBe(before);
    w.end();
  });
  it("stops waiting for a dispatch when the pane goes away, and waits for one at a time", async () => {
    const f = await fixture();
    vi.stubGlobal("localStorage", { getItem: (k: string) => (k === OUTSIDE || k === TRIAL || k === TRAIL ? null : "1") });
    const calls: string[] = [];
    const answer = deferred<unknown>();
    const pane = createComputerPane({ t: makeT("en"), gate: vi.fn(), invoke: async (cmd) => {
      if (cmd === "computer_status") return f.state;
      if (cmd !== "computer_executor_recover") calls.push(cmd);
      return cmd === "computer_executor_next" ? answer.promise : undefined;
    } });
    await pane.refresh();
    const step = STEP;
    const pending = pane.applyDispatch(app.bundleId, step, new AbortController().signal);
    expect(await pane.applyDispatch(app.bundleId, step, new AbortController().signal)).toBe("denied");
    pane.dispose();
    expect(calls).toEqual(["computer_executor_next", "computer_executor_stop"]);
    answer.resolve({ computerId: "c", connectionId: "link", startWithinMs: 15_000, work: {} });
    expect(await pending).toBe("denied");
    expect(calls).not.toContain("computer_effect_arm");
    f.pane.dispose();
  });
  it("raises the agent alert when a turn stalls and clears it on session end", async () => {
    const f = await fixture();
    const alert = () => f.root.all().find(n => n.className.includes("cc-stall"))!;
    const pending = f.pane.supervise(app.bundleId, { signal: new AbortController().signal, apply: f.apply, verifyLocal: f.verifyLocal, run: () => new Promise(() => {}) });
    await vi.advanceTimersByTimeAsync(60001);
    expect(await pending).toBe("stalled");
    expect(alert().hidden).toBe(false);
    expect(alert().textContent).toContain("did not finish in time");
    await f.pane.stop();
    expect(alert().hidden).toBe(true);
    f.pane.dispose();
  });
  it("requires fresh authority after takeover and native return", async () => {
    const f = await fixture();
    const pending = f.start();
    await f.ready.promise;
    await f.transfer();
    expect(await f.start()).toBe("denied");
    await f.transfer();
    f.wait.resolve();
    expect(await pending).toBe("denied");
    expect(await f.start()).toBe("denied");
    expect(f.apply).not.toHaveBeenCalled();
    expect(await f.start("returned")).toBe("denied");
    f.select();
    expect(await f.start("returned")).toBe("applied");
    expect(f.apply).toHaveBeenCalledOnce();
    expect(f.dispatch).not.toHaveBeenCalled();
    f.pane.dispose();
  });
  it("does not inherit a rotated control when mounting a new pane", async () => {
    const f = await fixture();
    f.state.session!.controlId = "returned";
    await f.pane.refresh();
    f.select();
    f.wait.resolve();
    expect(await f.start("returned")).toBe("denied");
    expect(f.verifyLocal).not.toHaveBeenCalled();
    f.pane.dispose();
  });
  it("cannot infer an acknowledged return from refreshed status", async () => {
    const f = await fixture();
    await f.transfer();
    f.handoff.mockImplementationOnce(async () => {
      Object.assign(f.state.session!, { manual: false, controlId: "returned" });
      throw Error("reply lost");
    });
    await f.transfer();
    await f.pane.refresh();
    f.select();
    f.wait.resolve();
    expect(await f.start("returned")).toBe("denied");
    expect(f.apply).not.toHaveBeenCalled();
    f.pane.dispose();
  });
  it.each(["picker", "expiry", "stop", "cancel", "approval", "session", "missing", "wrong", "stall", "chat", "dispose"])("blocks dispatch after %s", async cause => {
    const f = await fixture();
    if (cause === "missing") f.verifyLocal.mockResolvedValueOnce(null);
    if (cause === "wrong") f.verifyLocal.mockResolvedValueOnce({ confirmed: true, approvalId: "b", actionHash: "hash", connectionId: "link" });
    if (cause === "expiry") { f.state.session!.remainingSecs = 2; await f.pane.refresh(); }
    const pending = f.start();
    await f.ready.promise;
    if (cause === "picker") { f.select(""); f.select(); }
    if (cause === "expiry") await vi.advanceTimersByTimeAsync(2000);
    if (cause === "stop") await f.pane.stop();
    if (cause === "cancel") f.parent.abort();
    if (cause === "approval") f.active.abort();
    if (cause === "session") { f.state.session!.id = "other"; await f.pane.refresh(); }
    if (cause === "stall") await vi.advanceTimersByTimeAsync(60000);
    if (cause === "chat") f.pane.discardPreview();
    if (cause === "dispose") f.pane.dispose();
    f.wait.resolve();
    expect(await pending).toBe(cause === "stall" ? "stalled" : "denied");
    expect(f.apply).not.toHaveBeenCalled();
    expect(f.dispatch).not.toHaveBeenCalled();
    f.pane.dispose();
  });
});

describe("programs outside this app (BIL-11)", () => {
  const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
  const CALL = "b".repeat(32);
  const request = (over: Record<string, unknown> = {}) => ({
    version: "external-computer.v1", requestId: `r${Math.random()}`.replace(".", ""), issuedAtMs: Date.now(), source: { kind: "sdk", label: "Agent SDK" },
    sessionId: "two", app: { bundleId: app.bundleId }, action: { op: "screenshot" }, ...over,
  });
  async function outside(flags: string[] = [OUTSIDE], host: Partial<ComputerStatus> = { externalSource: true }, answers: Record<string, () => unknown> = {}) {
    const focus = new EventTarget();
    vi.stubGlobal("addEventListener", focus.addEventListener.bind(focus));
    vi.stubGlobal("removeEventListener", focus.removeEventListener.bind(focus));
    vi.stubGlobal("document", { createElement: (tag: string) => new NodeStub(tag) });
    vi.stubGlobal("localStorage", { getItem: (k: string) => (flags.includes(k) ? "1" : null) });
    const on = new Map<string, (e: { payload: unknown }) => void>();
    vi.stubGlobal("__TAURI__", { event: { listen: async (name: string, act: (e: { payload: unknown }) => void) => { on.set(name, act); return () => { on.delete(name); }; } } });
    const state: ComputerStatus = {
      generation: "7", supported: true, accessibility: true, screenRecording: true, apps: [{ ...app, blocked: null }], allowApps: [app.bundleId],
      session: { id: "one", controlId: "two", manual: false, actions: 0, maxActions: 50, remainingSecs: 30, readGranted: true }, ...host,
    };
    const calls: Array<[string, Record<string, unknown> | undefined]> = [];
    const gate = vi.fn(async () => approved);
    const pane = createComputerPane({ t: makeT("en"), gate, invoke: async (cmd, args) => {
      if (cmd === "computer_status") return structuredClone(state);
      calls.push([cmd, args]);
      if (cmd === "computer_external_sources") return [];
      if (answers[cmd]) return answers[cmd]();
      return cmd === "computer_dispatch" ? image : undefined;
    } });
    await pane.refresh();
    await flush();
    const ask = async (over: Record<string, unknown> = {}) => {
      on.get("computer-external-request")?.({ payload: { callId: CALL, request: request(over) } });
      await flush();
      return calls.filter(c => c[0] === "computer_external_reply").at(-1)?.[1]?.outcome as Record<string, unknown> | undefined;
    };
    const listens = () => calls.filter(c => c[0] === "computer_external_listen").map(c => c[1]?.on);
    const root = pane.element as unknown as NodeStub;
    return { pane, state, calls, gate, on, ask, listens, focus: () => focus.dispatchEvent(new Event("focus")), shows: (text: string) => root.all().some(n => n.textContent.includes(text)) };
  }

  it("OFF: nothing is shown, asked of native or listened to", async () => {
    const w = await outside([]);
    expect(w.calls).toEqual([]);
    expect(w.on.size).toBe(0);
    expect(w.shows("Programs outside this app")).toBe(false);
    w.pane.dispose();
    await flush();
    expect(w.calls).toEqual([]);
  });

  it("ON: listens with the session, asks for a screenshot although the session may read, and stops with it", async () => {
    const w = await outside();
    expect(w.shows("Programs outside this app") && w.shows("Programs on this list can ask now.")).toBe(true);
    expect(await w.ask()).toMatchObject({ ok: true, result: { png: "synthetic" } });
    expect(w.gate).toHaveBeenCalledOnce();
    expect((w.gate.mock.calls[0] as unknown[]).slice(0, 2)).toMatchObject(["computer.read", { app: app.bundleId, selector: "two", externalSource: { kind: "sdk", label: "Agent SDK" } }]);
    w.state.session = null;
    await w.pane.stop();
    await flush();
    expect(w.listens()).toEqual([true, false]);
    expect(w.on.size).toBe(0);
    w.pane.dispose();
  });

  it("asks nobody when the host does not name the source, the user has control or the session is over", async () => {
    const old = await outside([OUTSIDE], {});
    expect(await old.ask()).toMatchObject({ code: "host-unready" });
    expect(old.gate).not.toHaveBeenCalled();
    old.pane.dispose();
    const w = await outside();
    w.state.session!.manual = true;
    await w.pane.refresh();
    await flush();
    expect(w.listens()).toEqual([true, false]);
    w.pane.dispose();
    const none = await outside([OUTSIDE], { externalSource: true, session: null });
    expect(none.listens()).toEqual([]);
    none.pane.dispose();
  });

  it("a step is asked about on this Mac first, and the phone only after a yes, also when the focus comes back shortly after it", async () => {
    const step = { action: { op: "step", runId: "r", stepId: "s" } };
    const flags = [OUTSIDE, "bv.flags.computerEffect", "bv.flags.computerStep", "bv.flags.computerHandoff", "bv.flags.computerBackground"];
    const offers = () => [{ runId: "r", stepId: "s", task: "Send", step: "Type it", app: app.bundleId, op: "type" }];
    for (const yes of [true, false]) {
      const w: Awaited<ReturnType<typeof outside>> = await outside(flags, { externalSource: true, session: { id: "two", controlId: "two", manual: false, actions: 0, maxActions: 50, remainingSecs: 30, readGranted: true } }, {
        computer_executor_offers: offers,
        computer_external_step: () => { if (!yes) throw "the user said no on this computer"; setTimeout(() => w.focus(), 20); },
        computer_executor_next: () => { throw "no phone is connected to approve the step"; },
      });
      // The question on this Mac does not name the background mode, so a step from outside never uses it.
      const box = (w.pane.element as unknown as NodeStub).all().find(n => n.tag === "label" && n.children.some(c => c.textContent === "Work in the background"))!.children.find(n => n.tag === "input")!;
      box.checked = true;
      box.handlers.get("change")!();
      void w.ask(step);
      await vi.waitFor(() => expect(w.calls.some(c => c[0] === "computer_external_reply")).toBe(true), 3_000);
      const names = w.calls.map(c => c[0]).filter(c => c === "computer_external_step" || c === "computer_executor_next");
      expect(names).toEqual(yes ? ["computer_external_step", "computer_executor_next"] : ["computer_external_step"]);
      const source = { kind: "sdk", label: "Agent SDK" };
      for (const name of names) expect(w.calls.find(c => c[0] === name)?.[1]).toMatchObject({ controlId: "two", step: { runId: "r", stepId: "s" }, externalSource: source });
      expect(JSON.stringify(w.calls)).not.toContain("background");
      w.pane.dispose();
    }
  });

  it("Cancel takes the question on this Mac back, and the phone is not asked", async () => {
    let no: (why: string) => void = () => undefined;
    const w = await outside([OUTSIDE, "bv.flags.computerEffect", "bv.flags.computerStep", "bv.flags.computerHandoff"], { externalSource: true, session: { id: "two", controlId: "two", manual: false, actions: 0, maxActions: 50, remainingSecs: 30, readGranted: true } }, {
      computer_executor_offers: () => [{ runId: "r", stepId: "s", task: "Send", step: "Type it", app: app.bundleId, op: "type" }],
      computer_external_step: () => new Promise((_, reject) => { no = reject; }),
      computer_executor_stop: () => no("stopped"),
    });
    void w.ask({ action: { op: "step", runId: "r", stepId: "s" } });
    await vi.waitFor(() => expect(w.calls.some(c => c[0] === "computer_external_step")).toBe(true), 3_000);
    expect(w.calls.some(c => c[0] === "computer_executor_stop")).toBe(false);
    (w.pane.element as unknown as NodeStub).all().find(n => n.tag === "button" && n.textContent === "Stop waiting")!.handlers.get("click")!();
    await vi.waitFor(() => expect(w.calls.some(c => c[0] === "computer_external_reply")).toBe(true), 3_000);
    expect(w.calls.some(c => c[0] === "computer_executor_stop")).toBe(true);
    expect(w.calls.some(c => c[0] === "computer_executor_next")).toBe(false);
    w.pane.dispose();
  });

  it.each(["Stop", "a takeover by hand", "the end of its time"])("after %s the program reads that control stopped, in the next session too, and never that the user refused", async (how) => {
    const w = await outside();
    w.gate.mockImplementationOnce(() => new Promise<never>(() => undefined));
    void w.ask();
    await vi.waitFor(() => expect(w.gate).toHaveBeenCalledOnce());
    const session = w.state.session!;
    w.state.session = how === "a takeover by hand" ? { ...session, manual: true } : null;
    if (how === "Stop") await w.pane.stop(); else await w.pane.refresh();
    await flush();
    w.state.session = { ...session, id: "next", controlId: "next" };
    await w.pane.refresh();
    await flush();
    expect(await w.ask({ sessionId: "next" })).toMatchObject({ ok: false, code: "busy", reason: "computer control just stopped; wait" });
    expect(w.gate).toHaveBeenCalledOnce();
    w.pane.dispose();
  });

  it("a step for the phone needs the other flags too, and goes away with the pane", async () => {
    const step = { action: { op: "step", runId: "r", stepId: "s" } };
    const off = await outside();
    expect(await off.ask(step)).toMatchObject({ code: "off" });
    off.pane.dispose();
    const w = await outside([OUTSIDE, "bv.flags.computerEffect", "bv.flags.computerStep", "bv.flags.computerHandoff"]);
    expect(await w.ask(step)).toMatchObject({ code: "denied" }); // nothing is offered by this fake host
    expect(w.calls.some(c => c[0] === "computer_executor_offers")).toBe(true);
    expect(w.gate).not.toHaveBeenCalled();
    w.pane.dispose();
    await flush();
    expect(w.listens().at(-1)).toBe(false);
  });
});
