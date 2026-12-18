import { afterEach, expect, it, vi } from "vitest";
import { makeT } from "../i18n";
import { mountLocalAwake } from "../local-awake";

class NodeStub {
  checked = false;
  hidden = false;
  textContent = "";
  children: NodeStub[] = [];
  append(...nodes: NodeStub[]) { this.children.push(...nodes); }
  setAttribute() {}
  change?: (event: { isTrusted: boolean }) => void;
  addEventListener(name: string, fn: NodeStub["change"]) { if (name === "click") this.change = fn; }
}
function setup(flag = "1") {
  const page = Object.assign(new EventTarget(), { hidden: false, createElement: () => new NodeStub() });
  const lock = Object.assign(new EventTarget(), { released: false, release: vi.fn(async () => {}) });
  const request = vi.fn(async () => lock);
  vi.stubGlobal("document", page);
  vi.stubGlobal("navigator", { wakeLock: { request } });
  vi.stubGlobal("localStorage", { getItem: () => flag });
  const control = mountLocalAwake(makeT("en"));
  control?.show(true);
  const choose = (checked = true, isTrusted = true) => {
    const box = (control!.element as unknown as NodeStub).children[0];
    box.checked = checked;
    box.change!({ isTrusted });
  };
  return { page, lock, request, control: control!, choose };
}
afterEach(() => vi.unstubAllGlobals());

it("requires the feature, supported runtime, loopback and explicit selection", () => {
  expect(setup("0").control).toBeNull();
  const { control, choose, request } = setup();
  expect(mountLocalAwake(makeT("en"), "https://example.invalid")).toBeNull();
  expect(control.take()).toBeUndefined();
  choose(true, false);
  expect(control.take()).toBeUndefined();
  expect(request).not.toHaveBeenCalled();
  vi.stubGlobal("navigator", {});
  expect(mountLocalAwake(makeT("en"))).toBeNull();
});

it.each(["done", "abort", "hidden", "withdraw", "reset", "mode"])("releases once on %s", async reason => {
  const { control, choose, request, lock, page } = setup();
  const controller = new AbortController();
  choose();
  const choice = control.take()!;
  const finish = control.start(choice, controller.signal)!;
  await Promise.resolve();
  expect(request).toHaveBeenCalledWith("screen");
  if (reason === "abort") controller.abort();
  if (reason === "done") finish();
  if (reason === "hidden") { page.hidden = true; page.dispatchEvent(new Event("visibilitychange")); }
  if (reason === "withdraw") choose(false);
  if (reason === "reset") control.reset();
  if (reason === "mode") control.show(false);
  expect(lock.release).toHaveBeenCalledOnce();
  finish();
  expect(lock.release).toHaveBeenCalledOnce();
  expect(control.take()).toBeUndefined();
  expect(control.start(choice, controller.signal)).toBeUndefined();
  expect(request).toHaveBeenCalledOnce();
});

it("releases a late grant without cancelling the replacement", async () => {
  const { control, choose, request, lock } = setup();
  let resolve!: (l: typeof lock) => void;
  request.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  choose();
  control.start(control.take()!, new AbortController().signal);
  control.reset();
  choose();
  const finish = control.start(control.take()!, new AbortController().signal)!;
  const old = Object.assign(new EventTarget(), { released: false, release: vi.fn(async () => {}) });
  resolve(old);
  await vi.waitFor(() => expect(old.release).toHaveBeenCalledOnce());
  expect(lock.release).not.toHaveBeenCalled();
  finish();
  expect(lock.release).toHaveBeenCalledOnce();
});

it("does not retry when the request fails", async () => {
  const { control, choose, request } = setup();
  request.mockRejectedValueOnce(new Error("denied"));
  choose();
  control.start(control.take()!, new AbortController().signal);
  await Promise.resolve();
  expect(control.take()).toBeUndefined();
  expect(request).toHaveBeenCalledOnce();
});

it("forgets consent when hidden while model selection is pending", () => {
  const { choose, control, page, request } = setup();
  choose();
  const choice = control.take()!;
  page.hidden = true;
  page.dispatchEvent(new Event("visibilitychange"));
  page.hidden = false;
  control.start(choice, new AbortController().signal);
  expect(request).not.toHaveBeenCalled();
});

it("reports failure to release a late grant after Stop", async () => {
  const { choose, control, lock } = setup();
  lock.release.mockRejectedValueOnce(new Error("failed"));
  choose();
  control.start(control.take()!, new AbortController().signal);
  control.reset();
  await vi.waitFor(() => expect(control.element.children[3].textContent).toContain("release of the earlier screen wake request"));
});

it.each(["revoked", "already released", "denied", "hidden", "withdrawn"])("warns only for the affected reply on %s", async reason => {
  const { choose, page, control, lock, request } = setup();
  const status = control.element.children[2];
  if (reason === "denied") request.mockRejectedValueOnce(new Error("synthetic"));
  if (reason === "already released") lock.released = true;
  choose();
  const finish = control.start(control.take()!, new AbortController().signal)!;
  expect(status.textContent).toContain("Requesting");
  await Promise.resolve();
  if (reason === "revoked") {
    expect(status.textContent).toContain("Keeping");
    lock.released = true;
    lock.dispatchEvent(new Event("release"));
  }
  if (reason === "hidden") {
    page.hidden = true;
    page.dispatchEvent(new Event("visibilitychange"));
    page.hidden = false;
    page.dispatchEvent(new Event("visibilitychange"));
  }
  if (reason === "withdrawn") choose(false);
  expect(status.textContent).toContain("If the device sleeps, this reply may be interrupted");
  expect(request).toHaveBeenCalledOnce();
  finish();
  expect(status.textContent).toBe("");
});

it("does not let a previous release event override a newer reply", async () => {
  const { choose, control, request, lock } = setup();
  choose();
  const old = control.start(control.take()!, new AbortController().signal)!;
  await Promise.resolve();
  old();
  request.mockResolvedValueOnce(Object.assign(new EventTarget(), { released: false, release: vi.fn(async () => {}) }));
  choose();
  const finish = control.start(control.take()!, new AbortController().signal)!;
  await Promise.resolve();
  lock.dispatchEvent(new Event("release"));
  old();
  expect(control.element.children[2].textContent).toContain("Keeping");
  finish();
});
