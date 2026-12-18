import { afterEach, expect, it, vi } from "vitest";
import { mountService } from "../background-service";
import { makeT } from "../i18n";

function fixture(responses: unknown[], enabled = true) {
  let disposed = false;
  const clicks: ((event: { isTrusted: boolean }) => void)[] = [];
  vi.stubGlobal("document", {
    createElement: () => ({
      setAttribute() {},
      addEventListener(_: string, fn: (typeof clicks)[number]) {
        clicks.push(fn);
      },
    }),
  });
  const invoke = vi.fn(
    async (_command: string, _args: Record<string, unknown>) => {
      const value = responses.shift();
      if (value instanceof Error) throw value;
      return value;
    },
  );
  const reconnect = vi.fn(async () => {});
  const ui = mountService(
    makeT("en"),
    invoke,
    enabled,
    () => disposed,
    reconnect,
  );
  return {
    ui,
    invoke,
    reconnect,
    click: (trusted = true) => clicks[0]({ isTrusted: trusted }),
    refresh: () => clicks[1]({ isTrusted: true }),
    dispose: () => {
      disposed = true;
    },
    actions: () => invoke.mock.calls.map(([, a]) => a.action),
  };
}
afterEach(() => vi.unstubAllGlobals());

it("is off by default and never launches on status, refresh or an untrusted click", async () => {
  expect(fixture([], false).ui).toBeNull();
  const f = fixture(["off", "off"]);
  expect(f.actions()).toEqual([]);
  await f.ui!.probe();
  f.click(false);
  f.refresh();
  await Promise.resolve();
  expect(f.actions()).toEqual(["status", "status"]);
});

it("starts and stops explicitly, rechecks both results and reconnects the existing daemon", async () => {
  const f = fixture(["off", "running", "running", "off", "off"]);
  await f.ui!.probe();
  f.click();
  f.click();
  await vi.waitFor(() => expect(f.ui!.button.textContent).toBe("Stop"));
  f.click();
  await vi.waitFor(() =>
    expect(f.ui!.button.textContent).toBe("Start service"),
  );
  expect(f.actions()).toEqual(["status", "start", "status", "stop", "status"]);
  expect(f.reconnect).toHaveBeenCalledTimes(2);
});

it.each(["external", "unavailable", null, new Error("private path")])(
  "does not control an external or unavailable daemon",
  async (value) => {
    const f = fixture([value]);
    await f.ui!.probe();
    expect(f.ui!.button.hidden).toBe(true);
    expect(f.ui!.status.textContent).not.toContain("private path");
    f.click();
    expect(f.actions()).toEqual(["status"]);
  },
);

it("honors cancelled consent without a retry", async () => {
  const f = fixture(["off", "cancelled", "off"]);
  await f.ui!.probe();
  f.click();
  await vi.waitFor(() => expect(f.ui!.button.disabled).toBe(false));
  expect(f.actions()).toEqual(["status", "start", "status"]);
  expect(f.reconnect).not.toHaveBeenCalled();
});

it("does not claim clean shutdown when readback disagrees", async () => {
  const f = fixture(["running", "off", "stopping"]);
  await f.ui!.probe();
  f.click();
  await vi.waitFor(() =>
    expect(f.ui!.status.textContent).toContain("Could not confirm"),
  );
  expect(f.ui!.button.textContent).toBe("Stop");
});

it("does not reconnect on a late response after workspace disposal", async () => {
  const f = fixture(["off", "running"]);
  await f.ui!.probe();
  f.click();
  f.dispose();
  await Promise.resolve();
  expect(f.actions()).toEqual(["status", "start"]);
  expect(f.reconnect).not.toHaveBeenCalled();
});
