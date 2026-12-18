import { afterEach, expect, it, vi } from "vitest";
import { makeT } from "../i18n";
import { mountSessionMenu } from "../session-menu";

function fixture(flag = "1", initial: unknown = false) {
  let disposed = false;
  let click!: (event: { isTrusted: boolean }) => void;
  vi.stubGlobal("document", { createElement: () => ({
    setAttribute() {},
    addEventListener(_: string, listener: typeof click) { click = listener; },
  }) });
  vi.stubGlobal("localStorage", { getItem: () => flag });
  const invoke = vi.fn(async (_cmd: string, args: Record<string, unknown>) => args.enabled ?? initial);
  const menu = mountSessionMenu(makeT("en"), invoke, () => disposed);
  return { menu, invoke, press: (isTrusted = true) => click({ isTrusted }), dispose: () => { disposed = true; } };
}

afterEach(() => vi.unstubAllGlobals());

it("creates no UI or request by default or without native support", () => {
  const { menu, invoke } = fixture("0");
  expect(menu).toBeNull();
  expect(invoke).not.toHaveBeenCalled();
  expect(mountSessionMenu(makeT("en"), undefined, () => false)).toBeNull();
});

it("only queries at mount and toggles the icon on a trusted selection", async () => {
  const { menu, press, invoke } = fixture();
  await Promise.resolve();
  expect(menu!.button.textContent).toBe("Show icon");
  press(false);
  expect(invoke.mock.calls).toEqual([["session_menu", { enabled: null }]]);
  press();
  press();
  await Promise.resolve();
  expect(menu!.button.textContent).toBe("Remove icon");
  press();
  await Promise.resolve();
  expect(invoke.mock.calls).toEqual([null, true, false].map(enabled => ["session_menu", { enabled }]));
});

it("does not re-enable an existing menu on remount or accept clicks after disposal", async () => {
  const { menu, press, invoke, dispose } = fixture("1", true);
  await Promise.resolve();
  expect(menu!.button.textContent).toBe("Remove icon");
  dispose();
  press();
  expect(invoke).toHaveBeenCalledOnce();
});

it("leaves the ordinary window alone when menu creation fails", async () => {
  const { menu, press, invoke } = fixture();
  await Promise.resolve();
  invoke.mockRejectedValueOnce(new Error("private details"));
  press();
  await Promise.resolve();
  expect(menu!.button.textContent).toBe("Show icon");
  expect(menu!.status.textContent).toBe("Menu controls unavailable.");
  expect(menu!.button.disabled).toBe(false);
});

it("does not guess whether an unsupported platform has a menu", async () => {
  const { menu, press, invoke } = fixture("1", "unknown");
  await Promise.resolve();
  expect(menu!.button.hidden).toBe(true);
  press();
  expect(invoke).toHaveBeenCalledOnce();
});
