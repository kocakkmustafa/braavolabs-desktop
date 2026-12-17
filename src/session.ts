/**
 * Session lifecycle — the load-bearing sign-out logic, extracted from the DOM
 * handler in ui.ts so it is UNIT-TESTED. ui.ts "has no test of its own" (see its
 * header), and the audit C3/#1 bug lived in exactly this handler: sign-out
 * cleared local tokens but never revoked the refresh token server-side. Keeping
 * the decision here (not inline in the untested view) means a regression fails a
 * test instead of silently re-opening the hole.
 */
import { settleWithin } from "./hard-stop";
import type { Config } from "./config";
import { invalidateSession, logout as apiLogout } from "./client";

type SignOutDeps = {
  persist: (c: Config) => Promise<void> | void;
  onSignedOut: () => void;
  onSignOutError?: (message: string) => void;
};

// The logout call is injectable so session.test.ts can assert the ordering
// (invoked-before-clear) without a real network round-trip. Defaults to the
// real API logout, which itself sends the bearer + refresh token in the body.
type DoLogout = (c: Config, o?: { save?: (c: Config) => void }) => Promise<unknown>;

/**
 * Sign the user out. Invariants (pinned by session.test.ts):
 *   1. Revoke server-side (logout) whenever ANY credential is present — gate on
 *      access OR refresh token, because an expired access token with a live
 *      refresh token still needs revoking (audit #4).
 *   2. logout runs BEFORE the local clear, so it still sees the credentials it
 *      must send (audit #2 — the ordering was previously untested).
 *   3. Local creds are cleared + persisted UNCONDITIONALLY, even if logout
 *      rejects or the network is offline — never a half-signed-in state. The
 *      host's logout command clears the keychain itself (after the revoke
 *      attempt); the webview's own persist/clear runs only AFTER the logout
 *      settled (or a short deadline), so it can never race ahead of the revoke
 *      and starve it of the refresh token. It is a backup, not the mechanism.
 *   4. onSignedOut() always fires; failed storage clearing is reported honestly.
 */
const LOGOUT_SETTLE_MS = 8000;

// The host stores login credentials before the webview receives its response.
// Serialize the request itself with the old clear, including manual retries.
const clearing = new WeakMap<Config, Promise<void>>();
const signingIn = new WeakSet<Config>();

function trackClear(cfg: Config, operation: Promise<void>) {
  const pending = operation.catch(() => {});
  clearing.set(cfg, pending);
  void pending.then(() => { if (clearing.get(cfg) === pending) clearing.delete(cfg); });
}

export function beginSignIn(cfg: Config): { ready?: Promise<boolean>; release(): void } | undefined {
  if (signingIn.has(cfg)) return;
  signingIn.add(cfg);
  const pending = clearing.get(cfg);
  return {
    ready: pending && settleWithin(pending, LOGOUT_SETTLE_MS + 4000).then(result => result.ok),
    release() { signingIn.delete(cfg); },
  };
}

export async function retrySignOutClear(cfg: Config, persist: SignOutDeps["persist"]): Promise<boolean> {
  if (signingIn.has(cfg) || clearing.has(cfg) || cfg.token || cfg.refreshToken) return false;
  const operation = Promise.resolve(persist(cfg));
  trackClear(cfg, operation);
  await operation;
  return true;
}

export function performSignOut(
  cfg: Config,
  deps: SignOutDeps,
  doLogout: DoLogout = apiLogout,
): void {
  if (clearing.has(cfg) && !cfg.token && !cfg.refreshToken) return;
  invalidateSession(cfg);
  let revoking: Promise<unknown> | undefined;
  if (cfg.token || cfg.refreshToken) {
    // Best-effort: apiFetch reads cfg.token/refreshToken synchronously when
    // invoked here, so it captures them before the clear below runs. A
    // rejection (offline / already-expired) must not block or revert the
    // local sign-out.
    try {
      revoking = doLogout({ ...cfg }, { save: deps.persist }).catch(() => {});
    } catch {
      revoking = undefined;
    }
  }
  cfg.token = undefined;
  cfg.refreshToken = undefined;
  const reportFailure = () => {
    // Do not replace a newer signed-in account's UI with an old clear failure.
    if (!cfg.token && !cfg.refreshToken) {
      deps.onSignOutError?.("Saved credentials could not be cleared. They may remain on this device. Retry clearing saved credentials before reopening the app.");
    }
  };
  const clearLocal = async () => {
    if (cfg.token || cfg.refreshToken) return;
    try {
      await deps.persist(cfg);
    } catch {
      reportFailure();
    }
  };
  if (revoking) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => { timer = setTimeout(resolve, LOGOUT_SETTLE_MS); });
    trackClear(cfg, Promise.race([revoking, deadline]).then(() => {
      if (timer) clearTimeout(timer);
      return clearLocal();
    }));
  } else {
    trackClear(cfg, clearLocal());
  }
  deps.onSignedOut();
}
