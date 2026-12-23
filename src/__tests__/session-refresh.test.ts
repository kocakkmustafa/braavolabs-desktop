/** Real boot/session/client source with a delayed synthetic secure store. No Tauri invocation. */
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { onAccountClosed, apiFetch, logout } from "../client";
import { DEFAULT_API, setPersist, type Config } from "../config";
import { performSignOut } from "../session";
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
  const renderLogin = vi.fn(); const revoke = vi.fn(async () => {});
  const boot = runInNewContext(`${compiled}\nboot;`, {
    ...storeModule, DEFAULT_API, setPersist,
    document: { getElementById: () => ({}), documentElement: {} },
    resolveTheme: vi.fn(), resolveStore: () => store, loadApiUrl: (fallback: string) => fallback,
    resolveKeyVault: () => ({}), resolveSpawnProbe: () => ({}), resolveGovernance: () => ({}),
    resolveMcpBridge: () => ({}), applyLocale: vi.fn(), detectLocale: () => "en", makeT: () => (key: string) => key,
    onAccountClosed, performSignOut: (c: Parameters<typeof performSignOut>[0], d: Parameters<typeof performSignOut>[1]) => performSignOut(c, d, revoke),
    renderWorkspace: (value: typeof deps) => { deps = value; }, renderLogin,
    clearAllSessions: vi.fn(() => true), verifyHistoryIdentity: vi.fn(verify),
  }) as () => Promise<void>;
  await boot();
  return { deps, state: () => ({ ...state }), writeStarted, writeRelease, renderLogin, revoke };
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
    expect(f.revoke).toHaveBeenCalledOnce();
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

  it("invalidates old requests even when the same token pair is restored after sign-out", async () => {
    const f = await bootFixture(); const response = deferred<ReturnType<typeof resp>>();
    const result = apiFetch("/billing/savings", { cfg: f.deps.cfg, fetchImpl: async () => response.promise }).catch(error => error);
    performSignOut(f.deps.cfg, f.deps, async () => {});
    f.deps.cfg.token = "A-old"; f.deps.cfg.refreshToken = "A-refresh-old";
    response.resolve(resp(200, { accountAData: true }));
    expect(await result).toMatchObject({ name: "SessionChangedError" });
  });
});
