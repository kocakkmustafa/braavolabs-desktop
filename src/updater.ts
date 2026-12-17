/**
 * Signed in-app update (BRA-UI-11c). Pure state machine over an injected backend; no DOM.
 *
 * Signed builds offer a user-initiated check in About. Only bv.flags.updateBanner = "1" enables checks on mount.
 * Without the Tauri backend only an explicit opt-in can run the manual release notice in update.ts.
 *
 * Flow: check -> available -> (user presses Download) -> downloading -> ready -> (user presses Restart) -> restart.
 * Nothing is downloaded or installed without a press. The signature is checked by the host against the public key in
 * tauri.conf.json and cannot be switched off from here; a signature failure has no "install anyway" path.
 * Error texts never carry the host's raw message (it can hold a URL); only a fixed failure kind is kept.
 */
import { isUpdateAsset } from "./latest-json";
import { compareSemver, parseSemver, UPDATE_DISMISSED_KEY, UPDATE_LAST_KEY, type Storage2 } from "./update";

export interface UpdaterHandle {
  version: string;
  /** Latest.json as the host read it; its version and download links are inspected. */
  rawJson?: Record<string, unknown>;
  download(onProgress: (downloaded: number, total: number | null) => void): Promise<void>;
  install(): Promise<void>;
  /** Release the native update and any outstanding downloaded bytes. */
  close(): Promise<void>;
}
export interface UpdaterBackend {
  /** The newer release, or null when there is none. A missing/unreadable latest.json rejects. */
  check(isActive: () => boolean): Promise<UpdaterHandle | null>;
  restart(isActive: () => boolean): Promise<void>;
}

export type EnginePhase = "idle" | "checking" | "current" | "available" | "downloading" | "ready" | "failed";
/** `signature` = the downloaded file did not verify. `check`/`download`/`install` = anything else, by stage. */
export type FailureKind = "check" | "download" | "install" | "signature";
export interface EngineState {
  phase: EnginePhase;
  version?: string;
  /** 0-100 while the size is known; null while it is not. */
  percent?: number | null;
  failure?: FailureKind;
  lastCheck?: number;
  dismissed: boolean;
}

/** Validate the advertised version and every URL, including entries for other platforms. */
export function downloadLinksOk(raw: unknown, expectedVersion?: string): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  if (expectedVersion !== undefined && r.version !== expectedVersion) return false;
  if ("url" in r) return !("platforms" in r) && isUpdateAsset(r.url, r.version);
  const p = r.platforms;
  if (!p || typeof p !== "object" || Array.isArray(p)) return false;
  if (typeof r.version !== "string") return false;
  const entries = Object.entries(p);
  const suffixes = new Map([
    ["darwin-aarch64", ".app.tar.gz"], ["darwin-x86_64", ".app.tar.gz"],
    ["windows-x86_64", `/Braavolabs_${r.version}_x64-setup.exe`], ["linux-x86_64", `/Braavolabs_${r.version}_amd64.AppImage`],
  ]);
  return entries.length > 0 && entries.every(([platform, entry]) => {
    const suffix = suffixes.get(platform);
    return !!suffix && entry !== null && typeof entry === "object" && !Array.isArray(entry) &&
      typeof entry.url === "string" && isUpdateAsset(entry.url, r.version) && entry.url.endsWith(suffix);
  });
}

/** Only a signature/minisign message counts. A TLS "certificate verify failed" or similar network error is an ordinary failure. */
const isSignatureError = (e: unknown): boolean => /signature|minisign/i.test(e instanceof Error ? e.message : typeof e === "string" ? e : "");

export interface EngineDeps {
  current: string;
  backend: UpdaterBackend;
  storage?: Storage2;
  now?: () => number;
}
export interface UpdateEngine {
  state(): EngineState;
  subscribe(fn: (s: EngineState) => void): () => void;
  /** At every start and for the "Check now" button. Ignored while busy. */
  check(): Promise<void>;
  /** "Download" (also "Try again" after a failed download). */
  download(): Promise<void>;
  /** "Restart": installs the verified download, then restarts. */
  restart(): Promise<void>;
  /** "Later": hide the banner for this version. */
  dismiss(): void;
  /** Stop accepting actions and release resources once any native operation settles. */
  dispose(): void;
}

function store(deps: EngineDeps): Storage2 | undefined {
  try { return deps.storage ?? (globalThis as { localStorage?: Storage2 }).localStorage; } catch { return undefined; }
}
const rd = (s: Storage2 | undefined, k: string): string | null => { try { return s?.getItem(k) ?? null; } catch { return null; } };
const wr = (s: Storage2 | undefined, k: string, v: string): void => { try { s?.setItem(k, v); } catch { /* storage is optional */ } };

export function createUpdateEngine(deps: EngineDeps): UpdateEngine {
  const now = deps.now ?? Date.now;
  const cur = parseSemver(deps.current);
  const subs = new Set<(s: EngineState) => void>();
  let st: EngineState = { phase: "idle", dismissed: false };
  let handle: UpdaterHandle | null = null;
  let busy = false;
  let disposed = false;
  // A lazy plugin import can outlive the UI. Recheck at the native dispatch boundary.
  const isActive = () => !disposed;
  let installed = false; // install() succeeded: a retry after a failed restart must not install again

  const release = () => {
    const previous = handle;
    handle = null;
    // Cleanup is best effort. Never surface a host error or block the next check on it.
    try { void previous?.close().catch(() => {}); } catch { /* host unavailable */ }
  };
  const finish = () => {
    busy = false;
    if (disposed || st.phase === "current" || st.failure === "check" || st.failure === "signature") release();
  };
  const set = (next: Omit<EngineState, "dismissed">) => {
    if (disposed) return;
    st = { ...next, dismissed: !!next.version && rd(store(deps), UPDATE_DISMISSED_KEY) === next.version };
    for (const fn of [...subs]) {
      if (disposed) break;
      try { fn(st); } catch { /* a listener must not break the others */ }
    }
  };

  return {
    state: () => st,
    subscribe(fn) { if (!disposed) subs.add(fn); return () => subs.delete(fn); },
    dispose() {
      disposed = true;
      subs.clear();
      // download() may still attach bytes to this handle, so close only after it settles.
      if (!busy) release();
    },

    async check() {
      if (disposed || busy || st.phase === "downloading" || st.phase === "ready") return;
      busy = true;
      release();
      installed = false;
      const at = now();
      wr(store(deps), UPDATE_LAST_KEY, String(at));
      set({ phase: "checking", lastCheck: at });
      try {
        if (disposed) return;
        handle = await deps.backend.check(isActive);
        if (disposed) return;
        const v = handle && parseSemver(handle.version);
        if (!handle || !v || !cur || compareSemver(v, cur) <= 0) set({ phase: "current", lastCheck: at });
        else if (!downloadLinksOk(handle.rawJson, handle.version)) set({ phase: "failed", failure: "check", lastCheck: at });
        else set({ phase: "available", version: handle.version, lastCheck: at });
      } catch {
        set({ phase: "failed", failure: "check", lastCheck: at });
      } finally {
        finish();
      }
    },

    async download() {
      if (disposed || busy || !handle || (st.phase !== "available" && !(st.phase === "failed" && st.failure === "download"))) return;
      busy = true;
      const { version, lastCheck } = st;
      let active = true; // each retry owns a distinct progress callback
      set({ phase: "downloading", version, percent: null, lastCheck });
      try {
        if (disposed) return;
        await handle.download((done, total) => {
          if (!active || disposed || st.phase !== "downloading") return;
          const pct = total && total > 0 ? Math.max(0, Math.min(100, Math.floor((done / total) * 100))) : null;
          set({ phase: "downloading", version, percent: pct, lastCheck });
        });
        set({ phase: "ready", version, lastCheck });
      } catch (e) {
        set({ phase: "failed", version, failure: isSignatureError(e) ? "signature" : "download", lastCheck });
      } finally {
        active = false;
        finish();
      }
    },

    async restart() {
      if (disposed || busy || (st.phase !== "ready" && !(st.phase === "failed" && st.failure === "install"))) return;
      busy = true;
      const { version, lastCheck } = st;
      try {
        if (!installed) {
          if (!handle) return;
          await handle.install();
          installed = true;
          // Tauri 2.14.1 consumes the bytes on install, but keeps the update resource.
          release();
        }
        if (!disposed) await deps.backend.restart(isActive);
      } catch (e) {
        set({ phase: "failed", version, failure: isSignatureError(e) ? "signature" : "install", lastCheck });
      } finally {
        finish();
      }
    },

    dismiss() {
      if (disposed) return;
      if (st.version) wr(store(deps), UPDATE_DISMISSED_KEY, st.version);
      set({ phase: st.phase, version: st.version, percent: st.percent, failure: st.failure, lastCheck: st.lastCheck });
    },
  };
}

/** The banner shows for a found, downloading, ready or failed (with a known version) update that is not dismissed. A failed check stays silent. */
export const engineBannerVisible = (s: EngineState): boolean =>
  !s.dismissed && !!s.version && (s.phase === "available" || s.phase === "downloading" || s.phase === "ready" || (s.phase === "failed" && s.failure !== "check"));

/** The real backend: the Tauri updater and process plugins, loaded only when this is called. Null outside Tauri. */
export function tauriBackend(): UpdaterBackend | null {
  const inTauri = typeof globalThis === "object" && "__TAURI_INTERNALS__" in globalThis;
  if (!inTauri) return null;
  return {
    async check(isActive) {
      const { check } = await import("@tauri-apps/plugin-updater");
      if (!isActive()) return null;
      const u = await check();
      if (!u) return null;
      return {
        version: u.version,
        rawJson: u.rawJson,
        download: (onProgress) => {
          let done = 0, total: number | null = null;
          return u.download((ev) => {
            if (ev.event === "Started") { total = ev.data.contentLength ?? null; onProgress(0, total); }
            else if (ev.event === "Progress") { done += ev.data.chunkLength; onProgress(done, total); }
          });
        },
        install: () => u.install(),
        close: () => u.close(),
      };
    },
    async restart(isActive) {
      const { relaunch } = await import("@tauri-apps/plugin-process");
      if (isActive()) await relaunch();
    },
  };
}
