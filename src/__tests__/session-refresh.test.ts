/** Real boot/session/client source with a delayed synthetic secure store. No Tauri invocation. */
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { onAccountClosed, onSessionEnded, apiFetch, logout } from "../client";
import { DEFAULT_API, setPersist, type Config } from "../config";
import { performSignOut } from "../session";
import { endAccessOnSignOut } from "../local-access";
import * as storeModule from "../store";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
function resp(status: number, body: unknown) {
  return { status, ok: status === 200, statusText: String(status), json: async () => body };
}
const source = ts.createSourceFile("main.ts", readFileSync(new URL("../main.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const bootNode = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "boot");
if (!bootNode) throw Error("Missing real boot source");
const compiled = ts.transpileModule(bootNode.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

async function bootFixture(blockRotationWrite = false, verify = async (_cfg: Config) => false) {
  let state: { token?: string; refreshToken?: string } = { token: "A-old", refreshToken: "A-refresh-old" };
  const writeStarted = deferred<void>(); const writeRelease = deferred<void>();
  const store: storeModule.SecretStore = {
    get: async () => ({ ...state }),
    set: async (value) => {
      const snapshot = { ...value };
      if (blockRotationWrite && value.token === "A-new") { writeStarted.resolve(); await writeRelease.promise; }
      state = snapshot;
    },
    clear: async () => { state = {}; },
  };
  let deps!: { cfg: Config; persist: (cfg: Config) => Promise<void>; onSignedOut: () => void };
  // The background service is gone: what other tools were given is told later, the sign-out goes on.
  const daemon = vi.fn(async (): Promise<never> => { throw Error("unreachable"); });
  const renderLogin = vi.fn(); const revoke = vi.fn(async () => {}); const clearAllSessions = vi.fn(() => true);
  const boot = runInNewContext(`${compiled}\nboot;`, {
    ...storeModule, DEFAULT_API, setPersist,
    document: { getElementById: () => ({}), documentElement: {} },
    resolveTheme: vi.fn(), resolveStore: () => store, loadApiUrl: (fallback: string) => fallback,
    resolveKeyVault: () => ({}), resolveSpawnProbe: () => ({}), resolveGovernance: () => ({}),
    resolveMcpBridge: () => ({}), applyLocale: vi.fn(), detectLocale: () => "en", makeT: () => (key: string) => key,
    onAccountClosed, onSessionEnded, endAccessOnSignOut: () => endAccessOnSignOut({ request: daemon }),
    performSignOut: (c: Parameters<typeof performSignOut>[0], d: Parameters<typeof performSignOut>[1], logoutCall = revoke) => performSignOut(c, d, logoutCall),
    renderWorkspace: (value: typeof deps) => { deps = value; }, renderLogin,
    endLeftSessions: vi.fn(async () => {}), clearAllSessions, verifyHistoryIdentity: vi.fn(verify),
  }) as () => Promise<void>;
  await boot();
  return { deps, state: () => ({ ...state }), writeStarted, writeRelease, renderLogin, revoke, clearAllSessions, daemon };
}

afterEach(() => { setPersist(() => {}); });

describe("actual desktop sign-out with API refresh", () => {
  it("keeps real sign-out cleared after the pending refresh returns", async () => {
    const f = await bootFixture(); const refresh = deferred<ReturnType<typeof resp>>();
    const started = deferred<void>();
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith("/auth/logout")) return resp(200, {});
      if (url.endsWith("/auth/refresh")) { started.resolve(); return refresh.promise; }
      return resp(401, {});
    });
    const result = apiFetch("/billing/savings", { cfg: f.deps.cfg, fetchImpl }).catch(error => error);
    await started.promise;
    performSignOut(f.deps.cfg, f.deps, c => logout(c, { fetchImpl }));
    refresh.resolve(resp(200, { token: "A-new", refreshToken: "A-refresh-new" }));
    const outcome = await result;
    expect(f.deps.cfg.token).toBeUndefined(); expect(f.deps.cfg.refreshToken).toBeUndefined();
    expect(outcome).toMatchObject({ name: "SessionChangedError" });
    await vi.waitFor(() => expect(f.state()).toEqual({}));
    expect(f.renderLogin).toHaveBeenCalledOnce();
    const logoutCall = fetchImpl.mock.calls.find(([url]) => url.endsWith("/auth/logout"));
    expect(logoutCall).toBeDefined();
  });

  it("does not let an already dispatched secret write finish after sign-out cleanup", async () => {
    const f = await bootFixture(true);
    const fetchImpl = vi.fn(async (url: string) => url.endsWith("/auth/refresh")
      ? resp(200, { token: "A-new", refreshToken: "A-refresh-new" }) : resp(401, {}));
    const result = apiFetch("/billing/savings", { cfg: f.deps.cfg, fetchImpl }).catch(error => error);
    await f.writeStarted.promise;
    performSignOut(f.deps.cfg, f.deps, async () => {});
    f.writeRelease.resolve();
    const outcome = await result;
    expect(f.state()).toEqual({});
    expect(outcome).toMatchObject({ name: "SessionChangedError" });
    expect(f.deps.cfg.token).toBeUndefined();
  });

  it.each([false, true])("a closing during an open session signs out once and says why (raw answer: %s)", async (raw) => {
    const f = await bootFixture(); expect(f.renderLogin).not.toHaveBeenCalled();
    const fetchImpl = vi.fn(async () => resp(403, { error: "server sentence", code: "ACCOUNT_CLOSED" }));
    const outcomes = await Promise.all(["/runs", "/billing/savings"].map(path =>
      apiFetch(path, { cfg: f.deps.cfg, fetchImpl, raw }).catch(error => error)));
    for (const outcome of outcomes) expect(outcome).toMatchObject({ name: "SessionChangedError" });
    expect(f.renderLogin).toHaveBeenCalledOnce();
    expect(f.renderLogin.mock.calls[0][1]).toBe("closed");
    expect(f.revoke).toHaveBeenCalledOnce(); expect(f.daemon).toHaveBeenCalledOnce();
    expect(f.deps.cfg.token).toBeUndefined();
    await vi.waitFor(() => expect(f.state()).toEqual({}));
  });

  it("an account closed while the app was shut shows the reason once at the start", async () => {
    const fetchImpl = vi.fn(async () => resp(403, { error: "server sentence", code: "ACCOUNT_CLOSED" }));
    const f = await bootFixture(false, async cfg => { await apiFetch("/users/me", { cfg, fetchImpl }).catch(() => {}); return false; });
    expect(f.deps).toBeUndefined(); // no workspace
    expect(f.renderLogin).toHaveBeenCalledOnce();
    expect(f.renderLogin.mock.calls[0][1]).toBe("closed");
  });

  it("another refusal, or a closed answer to a request without a session, does not sign out", async () => {
    const f = await bootFixture();
    const other = await apiFetch("/runs", { cfg: f.deps.cfg, fetchImpl: async () => resp(403, { error: "no", code: "OTHER" }) }).catch(error => error);
    expect(other).toMatchObject({ name: "ApiError", status: 403, code: "OTHER" });
    const signIn = await apiFetch("/auth/login", { cfg: f.deps.cfg, auth: false, fetchImpl: async () => resp(403, { error: "no", code: "ACCOUNT_CLOSED" }) }).catch(error => error);
    expect(signIn).toMatchObject({ name: "ApiError", code: "ACCOUNT_CLOSED" });
    expect(f.renderLogin).not.toHaveBeenCalled(); expect(f.deps.cfg.token).toBe("A-old");
  });

  it.each([400, 401])("a session ended elsewhere (refresh answers %s) signs out once, says so and sends nothing more", async (refused) => {
    const f = await bootFixture();
    const fetchImpl = vi.fn(async (url: string, _init?: { body?: string }) => resp(url.endsWith("/auth/refresh") ? refused : 401, {}));
    const outcomes = await Promise.all(["/runs", "/billing/savings"].map(path =>
      apiFetch(path, { cfg: f.deps.cfg, fetchImpl }).catch(error => error)));
    for (const outcome of outcomes) expect(outcome).toMatchObject({ name: "SessionChangedError" });
    expect(f.renderLogin).toHaveBeenCalledOnce();
    expect(f.renderLogin.mock.calls[0][1]).toBe("ended");
    // Neither the logout nor a later request carries the refused pair again.
    expect(f.revoke).not.toHaveBeenCalled();
    expect(fetchImpl.mock.calls.filter(([url]) => url.endsWith("/auth/refresh"))).toHaveLength(1);
    await apiFetch("/runs", { cfg: f.deps.cfg, fetchImpl }).catch(() => {});
    expect(fetchImpl.mock.calls.filter(([url]) => url.endsWith("/auth/refresh"))).toHaveLength(1);
    expect(f.renderLogin).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(f.state()).toEqual({}));
    // The conversations stay under this account's own label; an ordinary sign-out clears them.
    expect(f.clearAllSessions).not.toHaveBeenCalled();
    f.deps.onSignedOut();
    expect(f.clearAllSessions).toHaveBeenCalledOnce();
  });

  it("an account closed elsewhere (refresh answers ACCOUNT_CLOSED) says that, and its pair is not sent again", async () => {
    const f = await bootFixture();
    const fetchImpl = vi.fn(async (url: string) => url.endsWith("/auth/refresh")
      ? resp(403, { error: "server sentence", code: "ACCOUNT_CLOSED" }) : resp(401, {}));
    const outcomes = await Promise.all(["/runs", "/billing/savings"].map(path =>
      apiFetch(path, { cfg: f.deps.cfg, fetchImpl }).catch(error => error)));
    for (const outcome of outcomes) expect(outcome).toMatchObject({ name: "SessionChangedError" });
    expect(f.renderLogin).toHaveBeenCalledOnce();
    expect(f.renderLogin.mock.calls[0][1]).toBe("closed");
    expect(f.revoke).not.toHaveBeenCalled();
    expect(fetchImpl.mock.calls.filter(([url]) => url.endsWith("/auth/refresh"))).toHaveLength(1);
    expect(f.deps.cfg.token).toBeUndefined(); expect(f.deps.cfg.refreshToken).toBeUndefined();
  });

  it("another 403 at the renewal signs nobody out", async () => {
    const f = await bootFixture();
    const fetchImpl = vi.fn(async (url: string) => resp(url.endsWith("/auth/refresh") ? 403 : 401, { code: "OTHER" }));
    expect(await apiFetch("/runs", { cfg: f.deps.cfg, fetchImpl }).catch(error => error)).toMatchObject({ status: 401 });
    expect(f.renderLogin).not.toHaveBeenCalled(); expect(f.deps.cfg.token).toBe("A-old");
  });

  it.each([408, 429, 500, 503])("a renewal that fails for now (%s) signs nobody out", async (status) => {
    const f = await bootFixture();
    const fetchImpl = vi.fn(async (url: string) => resp(url.endsWith("/auth/refresh") ? status : 401, {}));
    expect(await apiFetch("/runs", { cfg: f.deps.cfg, fetchImpl }).catch(error => error)).toMatchObject({ status });
    expect(f.renderLogin).not.toHaveBeenCalled(); expect(f.deps.cfg.token).toBe("A-old");
  });

  it("a session that ended while the app was shut shows the reason once at the start", async () => {
    const fetchImpl = vi.fn(async () => resp(401, {}));
    const f = await bootFixture(false, async cfg => { await apiFetch("/users/me", { cfg, fetchImpl }).catch(() => {}); return false; });
    expect(f.deps).toBeUndefined();
    expect(f.renderLogin).toHaveBeenCalledOnce();
    expect(f.renderLogin.mock.calls[0][1]).toBe("ended");
  });

  describe("with the pair in the host", () => {
    afterEach(() => { vi.unstubAllGlobals(); });
    const host = (session: () => Promise<unknown>) => {
      const invoke = vi.fn(async (command: string) => command === "auth_session" ? session()
        : { status: 401, statusText: "401", headers: {}, body: "{}" });
      vi.stubGlobal("__TAURI__", { core: { invoke } });
      return invoke;
    };

    it("signs out once when the host has dropped the pair", async () => {
      const f = await bootFixture(); delete f.deps.cfg.refreshToken;
      host(async () => ({ signedIn: false }));
      const outcomes = await Promise.all(["/runs", "/billing/savings"].map(path => apiFetch(path, { cfg: f.deps.cfg }).catch(error => error)));
      for (const outcome of outcomes) expect(outcome).toMatchObject({ name: "SessionChangedError" });
      expect(f.renderLogin).toHaveBeenCalledOnce();
      expect(f.renderLogin.mock.calls[0][1]).toBe("ended");
      expect(f.revoke).not.toHaveBeenCalled();
    });

    it.each([
      ["the host still has it", async () => ({ signedIn: true })],
      ["the store cannot be read", async () => { throw new Error("locked"); }],
    ])("stays signed in when %s", async (_what, session) => {
      const f = await bootFixture(); delete f.deps.cfg.refreshToken;
      host(session);
      expect(await apiFetch("/runs", { cfg: f.deps.cfg }).catch(error => error)).toMatchObject({ name: "ApiError", status: 401 });
      expect(f.renderLogin).not.toHaveBeenCalled(); expect(f.deps.cfg.token).toBe("A-old");
    });

    it("does not end the session of an account that signed in meanwhile", async () => {
      const f = await bootFixture(); delete f.deps.cfg.refreshToken;
      const asked = deferred<unknown>();
      const invoke = host(() => asked.promise);
      const result = apiFetch("/runs", { cfg: f.deps.cfg }).catch(error => error);
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("auth_session"));
      f.deps.cfg.token = "B-new";
      asked.resolve({ signedIn: false });
      expect(await result).toMatchObject({ name: "SessionChangedError" });
      expect(f.renderLogin).not.toHaveBeenCalled(); expect(f.deps.cfg.token).toBe("B-new");
    });
  });

  it("invalidates old requests even when the same token pair is restored after sign-out", async () => {
    const f = await bootFixture(); const response = deferred<ReturnType<typeof resp>>();
    const result = apiFetch("/billing/savings", { cfg: f.deps.cfg, fetchImpl: async () => response.promise }).catch(error => error);
    performSignOut(f.deps.cfg, f.deps, async () => {});
    f.deps.cfg.token = "A-old"; f.deps.cfg.refreshToken = "A-refresh-old";
    response.resolve(resp(200, { accountAData: true }));
    expect(await result).toMatchObject({ name: "SessionChangedError" });
  });
});
