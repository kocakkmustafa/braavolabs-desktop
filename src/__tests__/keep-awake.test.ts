import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeT } from "../i18n";
import { mountKeepAwake } from "../keep-awake";

const t = makeT("en");
type Press = (event: { isTrusted: boolean }) => void;
type Say = (event: { payload: unknown }) => void;
const view = (state: string, battery = false) => ({ supported: true, state, battery });
const settled = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };

function fixture(saved: string | null = null, options: { supported?: boolean; full?: boolean; refuse?: boolean } = {}) {
  vi.stubGlobal("document", { createElement: () => {
    const classes = new Set<string>();
    const attributes = new Map<string, string>();
    let press: Press = () => {};
    return {
      attributes, classes, hidden: false, disabled: false, textContent: "",
      setAttribute: (name: string, value: string) => attributes.set(name, value),
      classList: { toggle: (name: string, on: boolean) => { if (on) classes.add(name); else classes.delete(name); } },
      addEventListener: (_: string, listener: Press) => { press = listener; },
      press: (isTrusted = true) => press({ isTrusted }),
    };
  } });
  const kept = new Map<string, string>(saved === null ? [] : [["bv.prefs.keepAwake", saved]]);
  const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { if (options.full) throw new Error("full"); kept.set(key, value); } };
  let on = false;
  let disposed = false;
  let say!: Say;
  const stopped = vi.fn();
  const invoke = vi.fn(async (command: string, args: Record<string, unknown>) => {
    if (command !== "keep_awake") return null;
    if (options.refuse && args.on !== null) throw new Error("no");
    if (args.on !== null) on = args.on as boolean;
    return { ...view(on ? "idle" : "off"), supported: options.supported ?? true };
  });
  const mounted = mountKeepAwake(t, invoke, async (_, listener) => { say = listener; return stopped; }, () => storage, () => disposed)!;
  const toggle = mounted.toggle as unknown as { press(isTrusted?: boolean): void; classes: Set<string>; attributes: Map<string, string> };
  return { mounted, toggle, invoke, kept, stopped, say: (payload: unknown) => say({ payload }), dispose: () => { disposed = true; mounted.dispose(); },
    busy: () => invoke.mock.calls.filter(([command]) => command === "keep_awake_page").map(([, args]) => args.busy) };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("is off by default: it only asks, and an answer on its way is not reported", async () => {
  const f = fixture();
  await settled();
  expect(f.invoke.mock.calls).toEqual([["keep_awake", { on: null }]]);
  expect(f.mounted.root.hidden).toBe(false);
  expect(f.toggle.attributes.get("aria-pressed")).toBe("false");
  expect(f.mounted.status.textContent).toBe("");
  expect(f.mounted.chip.hidden).toBe(true);
  f.mounted.begin(new AbortController().signal)();
  vi.advanceTimersByTime(300_000);
  expect(f.busy()).toEqual([]);
});

it("stays hidden where the system cannot do it, and without a native side", async () => {
  const f = fixture(null, { supported: false });
  expect(f.mounted.root.hidden).toBe(true);
  await settled();
  expect(f.mounted.root.hidden).toBe(true);
  expect(mountKeepAwake(t, undefined, async () => () => {}, () => localStorage, () => false)).toBeNull();
});

it("a click turns it on and is saved; a click that is not the person's does nothing", async () => {
  const f = fixture();
  await settled();
  f.toggle.press(false);
  await settled();
  expect(f.kept.size).toBe(0);
  f.toggle.press();
  await settled();
  expect(f.invoke).toHaveBeenLastCalledWith("keep_awake", { on: true });
  expect(f.kept.get("bv.prefs.keepAwake")).toBe("1");
  expect(f.mounted.status.textContent).toBe(t("keepAwake.idle"));
  expect(f.mounted.chip.hidden).toBe(true);
  f.toggle.press();
  await settled();
  expect(f.kept.get("bv.prefs.keepAwake")).toBe("0");
  expect(f.mounted.status.textContent).toBe("");
});

it("the saved setting is told to the app at the start", async () => {
  const f = fixture("1");
  await settled();
  expect(f.invoke.mock.calls).toEqual([["keep_awake", { on: true }]]);
  expect(f.toggle.classes.has("on")).toBe(true);
});

it("a refusal is said and not saved; a setting that cannot be saved is said too", async () => {
  const refused = fixture(null, { refuse: true });
  await settled();
  refused.toggle.press();
  await settled();
  expect(refused.mounted.status.textContent).toBe(t("keepAwake.failed"));
  expect(refused.kept.size).toBe(0);
  expect(refused.toggle.attributes.get("aria-pressed")).toBe("false");
  const full = fixture(null, { full: true });
  await settled();
  full.toggle.press();
  await settled();
  expect(full.mounted.unsaved.textContent).toBe(t("settings.preferenceUnsaved"));
});

it("shows that the Mac is held awake only while it is, and names the battery", async () => {
  const f = fixture("1");
  await settled();
  f.say(view("awake"));
  expect(f.mounted.chip.hidden).toBe(false);
  expect(f.mounted.status.textContent).toBe(t("keepAwake.awake"));
  f.say(view("awake", true));
  expect(f.mounted.status.textContent).toContain(t("keepAwake.battery"));
  f.say(view("failed"));
  expect(f.mounted.chip.hidden).toBe(true);
  expect(f.mounted.status.textContent).toBe(t("keepAwake.failed"));
  f.say({ state: "awake" });
  expect(f.mounted.chip.hidden).toBe(true);
  // One that was on its way when the person turned it off.
  f.toggle.press();
  await settled();
  f.say(view("awake"));
  expect(f.mounted.chip.hidden).toBe(true);
  expect(f.toggle.attributes.get("aria-pressed")).toBe("false");
});

it("what the app says while it is asked is not lost", async () => {
  const f = fixture("1");
  f.say(view("awake"));
  await settled();
  expect(f.mounted.chip.hidden).toBe(false);
});

it("says an answer on its way again and again, until the last one ends or Stop comes", async () => {
  const f = fixture("1");
  await settled();
  const stop = new AbortController();
  const first = f.mounted.begin(stop.signal);
  const second = f.mounted.begin(new AbortController().signal);
  expect(f.busy()).toEqual([true]);
  vi.advanceTimersByTime(120_000);
  expect(f.busy()).toEqual([true, true, true]);
  second();
  second();
  expect(f.busy()).toEqual([true, true, true]);
  stop.abort();
  first();
  expect(f.busy()).toEqual([true, true, true, false]);
  vi.advanceTimersByTime(600_000);
  expect(f.busy()).toHaveLength(4);
  f.mounted.begin(stop.signal)();
  expect(f.busy()).toHaveLength(4);
});

it("turned on in the middle of an answer it counts at once, and a page that ends takes its word back", async () => {
  const f = fixture();
  await settled();
  f.mounted.begin(new AbortController().signal);
  f.toggle.press();
  await settled();
  expect(f.busy()).toEqual([true]);
  f.dispose();
  vi.advanceTimersByTime(600_000);
  expect(f.busy()).toEqual([true, false]);
  expect(f.stopped).toHaveBeenCalledOnce();
});
