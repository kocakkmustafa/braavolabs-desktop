/**
 * Entry point — hydrate config from the secure store, register the persister,
 * pick a locale, then mount either the login or workspace view. All the heavy
 * lifting is delegated to the tested modules; this file is glue.
 */
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "./styles.css";
import { resolveTheme } from "./theme";
import { type Config, DEFAULT_API, setPersist } from "./config";
import { resolveStore, loadApiUrl, hydrateConfig, createConfigPersister, isReleaseBuild } from "./store";
import { resolveKeyVault } from "./keyvault";
import { resolveSpawnProbe } from "./spawn";
import { resolveGovernance } from "./governance";
import { resolveMcpBridge } from "./mcp";
import { detectLocale, makeT, applyLocale } from "./i18n";
import { renderLogin, renderWorkspace, type UiDeps } from "./ui";
import { onAccountClosed, onSessionEnded, verifyHistoryIdentity } from "./client";
import { performSignOut, retrySignOutClear } from "./session";
import { endAccessOnSignOut, payOwedEnd } from "./local-access";
import { clearAllSessions } from "./sessions";
import { endLeftSessions } from "./agent-inventory";

async function boot(): Promise<void> {
  resolveTheme();
  const root = document.getElementById("app");
  if (!root) return;
  await endLeftSessions((globalThis as Record<string, any>).__TAURI__?.core?.invoke);

  const store = resolveStore();
  const cfg: Config = { apiUrl: loadApiUrl(DEFAULT_API, { production: isReleaseBuild() }) };
  await hydrateConfig(cfg, store);

  // Route the client's post-refresh save through the secure store (never disk
  // in plaintext / never localStorage for the token).
  const persist = createConfigPersister(store);
  setPersist(persist);

  const locale = detectLocale();
  applyLocale(locale);
  const t = makeT(locale);
  const gov = resolveGovernance();
  const deps: UiDeps = {
    root,
    cfg,
    t,
    vault: resolveKeyVault(),
    spawn: resolveSpawnProbe(),
    gov,
    mcp: resolveMcpBridge(gov),
    defaultApiUrl: DEFAULT_API,
    persist,
    onSignOutError: (message) => {
      const warning = document.createElement("p");
      warning.setAttribute("role", "alert");
      warning.textContent = t("common.signOutWarning");
      void message;
      const retry = document.createElement("button");
      retry.textContent = t("common.retryClear");
      retry.addEventListener("click", async () => {
        if (cfg.token || cfg.refreshToken) return;
        retry.disabled = true;
        try {
          if (!await retrySignOutClear(cfg, persist)) { retry.disabled = false; return; }
          if (!cfg.token && !cfg.refreshToken) { warning.remove(); retry.remove(); }
        } catch {
          // Keep the sanitized warning and retry action; never display backend details.
        } finally { retry.disabled = false; }
      });
      root.prepend(warning, retry);
    },
    onSignedOut: (reason) => {
      // Transcripts + the cached account email are plain user content, but they
      // are THIS user's content — the next account on this machine must not
      // find them in the sidebar. renderLogin() also tears the workspace down
      // (companion bridge + governance decorator), see runWorkspaceTeardown.
      // A session that ended elsewhere is different: the person did not leave, so what they wrote stays under
      // their own account's label, which no other account opens.
      const historyCleared = reason === "ended" || clearAllSessions();
      renderLogin(deps, reason);
      if (!historyCleared) {
        const warning = document.createElement("p"); warning.setAttribute("role", "alert");
        warning.textContent = t("sessions.clearFailed"); root.prepend(warning);
      }
    },
  };
  let left = false; // shown the sign-in already, with the reason
  onAccountClosed(cfg, (refused) => {
    left = true;
    void endAccessOnSignOut();
    performSignOut(cfg, { ...deps, onSignedOut: () => deps.onSignedOut("closed") }, refused ? async () => {} : undefined);
  });
  onSessionEnded(cfg, () => {
    left = true;
    // The server refused this session, so there is nothing to revoke.
    performSignOut(cfg, { ...deps, onSignedOut: () => deps.onSignedOut("ended") }, async () => {});
  });

  const invoke = (globalThis as any).__TAURI__?.core?.invoke;
  let nativeLocaleFailed = false;
  if (typeof invoke === "function") {
    try { await invoke("set_ui_locale", { locale }); } catch { nativeLocaleFailed = true; }
  }
  if (cfg.token) {
    root.textContent = t("sessions.verifying");
    await verifyHistoryIdentity(cfg, { save: persist });
    if (cfg.token) await renderWorkspace(deps); else if (!left) renderLogin(deps);
  } else renderLogin(deps);
  if (nativeLocaleFailed) {
    const warning = document.createElement("p"); warning.setAttribute("role", "status");
    warning.textContent = t("native.syncFailed"); root.prepend(warning);
  }
}

void boot();
// EK1-06: a sign-out the background service did not hear is told as soon as it runs; without one nothing is asked.
void payOwedEnd(); setInterval(() => void payOwedEnd(), 30_000);
