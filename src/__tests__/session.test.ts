import { describe, it, expect, vi } from "vitest";
import { performSignOut } from "../session";
import type { Config } from "../config";

/**
 * Covers the audit C-1 gap: the sign-out logic was previously inline in the
 * untested ui.ts handler, so a regression that dropped the server-side revoke
 * (re-opening C3) would ship green. These tests pin the revoke-then-clear
 * ordering, the OR-gate (#4), and the fail-safe local clear (#2/#3).
 */
const cfg = (over: Partial<Config> = {}): Config => ({ apiUrl: "https://host/api/v1", ...over });

describe("performSignOut", () => {
  it("revokes server-side, then clears + persists + signals out (happy path)", async () => {
    const seen: Array<{ token?: string; refreshToken?: string }> = [];
    const doLogout = vi.fn((c: Config, _o?: { save?: (c: Config) => void }) => {
      // Snapshot SYNCHRONOUSLY at call-time — proves logout ran BEFORE the clear
      // and still saw the credentials it must send (audit #2 ordering).
      seen.push({ token: c.token, refreshToken: c.refreshToken });
      return Promise.resolve();
    });
    const persist = vi.fn();
    const onSignedOut = vi.fn();
    const c = cfg({ token: "acc", refreshToken: "ref" });

    performSignOut(c, { persist, onSignedOut }, doLogout);

    expect(doLogout).toHaveBeenCalledTimes(1);
    expect(seen[0]).toEqual({ token: "acc", refreshToken: "ref" }); // captured pre-clear
    expect(c.token).toBeUndefined(); // cleared after
    expect(c.refreshToken).toBeUndefined();
    expect(onSignedOut).toHaveBeenCalledTimes(1);
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(persist).toHaveBeenCalledWith(c); // runs once the logout settled
    // logout got the persist callback so a rotation mid-logout is saved.
    expect(doLogout.mock.calls[0][1]).toEqual({ save: persist });
  });

  it("still revokes when ONLY a refresh token remains (expired access — audit #4)", () => {
    const doLogout = vi.fn(() => Promise.resolve());
    const c = cfg({ refreshToken: "ref" }); // no access token
    performSignOut(c, { persist: vi.fn(), onSignedOut: vi.fn() }, doLogout);
    expect(doLogout).toHaveBeenCalledTimes(1); // gate is token OR refreshToken
  });

  it("does NOT call logout when there is no credential at all", () => {
    const doLogout = vi.fn(() => Promise.resolve());
    const onSignedOut = vi.fn();
    performSignOut(cfg(), { persist: vi.fn(), onSignedOut }, doLogout);
    expect(doLogout).not.toHaveBeenCalled();
    expect(onSignedOut).toHaveBeenCalledTimes(1); // local sign-out still completes
  });

  it("clears local creds + signals out even if logout REJECTS (offline — no half-signed-in state)", async () => {
    const doLogout = vi.fn(() => Promise.reject(new Error("network down")));
    const persist = vi.fn();
    const onSignedOut = vi.fn();
    const c = cfg({ token: "acc", refreshToken: "ref" });

    // Must not throw despite the rejected logout (the .catch swallows it).
    expect(() => performSignOut(c, { persist, onSignedOut }, doLogout)).not.toThrow();
    // Give the rejected microtask a tick to settle — proves it's swallowed.
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    expect(c.token).toBeUndefined();
    expect(c.refreshToken).toBeUndefined();
    expect(persist).toHaveBeenCalledWith(c);
    expect(onSignedOut).toHaveBeenCalledTimes(1);
  });

  it("the webview-side clear never runs ahead of the logout (no race that starves the revoke)", async () => {
    let settle!: () => void;
    const doLogout = vi.fn(() => new Promise<void>((r) => { settle = r; }));
    const persist = vi.fn();
    const onSignedOut = vi.fn();
    const c = cfg({ token: "acc", refreshToken: "ref" });
    performSignOut(c, { persist, onSignedOut }, doLogout);
    await Promise.resolve(); await Promise.resolve();
    expect(onSignedOut).toHaveBeenCalledTimes(1); // UI signs out immediately
    expect(persist).not.toHaveBeenCalled(); // the clear waits for the revoke
    settle();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it("a logout that never settles cannot keep the credentials past the deadline", async () => {
    vi.useFakeTimers();
    try {
      const doLogout = vi.fn(() => new Promise<void>(() => {}));
      const persist = vi.fn();
      performSignOut(cfg({ token: "acc" }), { persist, onSignedOut: vi.fn() }, doLogout);
      expect(persist).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(8001);
      expect(persist).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
});

it("does not persist a replacement account on behalf of an earlier sign-out", async () => {
  let finish!: () => void;
  const c: Config = { apiUrl: "https://fixture.invalid", token: "old" };
  const persist = vi.fn();
  performSignOut(c, { persist, onSignedOut: vi.fn() }, () => new Promise<void>(resolve => { finish = resolve; }));
  c.token = "new";
  finish();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(persist).not.toHaveBeenCalled();
});
