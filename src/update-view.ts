/**
 * New-version banner and the "About" page (BRA-UI-11). Plain DOM; versions, dates and links come from validated
 * values (update.ts) and go in through `textContent`. The link is opened by the host in the system browser, and only
 * when it is a https link under the project's own GitHub account (checked here and again in the host).
 * Status is glyph + word + colour (colour only touches the glyph).
 */
import {
  bannerVisible, createUpdateChecker, isReleaseUrl, updateMode,
  type FlagStorage, type Storage2, type UpdateChecker, type UpdateState,
} from "./update";
import { createUpdateEngine, engineBannerVisible, tauriBackend, type EngineState, type UpdateEngine, type UpdaterBackend } from "./updater";
import { ltr } from "./bidi";

type Translate = (key: string, vars?: Record<string, string | number>) => string;
type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

function make<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

/** Asks the host to open a release page. Refuses any other link. */
export function openReleasePage(invoke: Invoke | undefined, url: unknown): Promise<boolean> {
  if (!invoke || !isReleaseUrl(url)) return Promise.resolve(false);
  return invoke("open_release_page", { url }).then(() => true, () => false);
}

export interface UpdateUiDeps {
  t: Translate;
  /** Running version, e.g. "1.1.0". */
  version: string;
  invoke?: Invoke;
  storage?: Storage2;
  fetchFn?: Parameters<typeof createUpdateChecker>[0]["fetchFn"];
  now?: () => number;
  /** Date/time for "last check"; defaults to the active locale's short format. */
  formatDate?: (ms: number) => string;
  /** The signed in-app updater. Omitted = the Tauri plugins when running inside Tauri; null = none (manual notice only). */
  backend?: UpdaterBackend | null;
}
export interface UpdateUi { checker: UpdateChecker; engine: UpdateEngine | null; banner: HTMLElement; about(): HTMLElement; dispose(): void }
type Disposable<T> = T & { dispose(): void };

/** Manual mode is only for the signed native updater and never checks on mount. */
export function mountUpdate(deps: UpdateUiDeps, flagStorage?: FlagStorage): UpdateUi | null {
  const mode = updateMode(flagStorage);
  if (mode === "off") return null;
  const { t } = deps;
  const checker = createUpdateChecker({ current: deps.version, storage: deps.storage, fetchFn: deps.fetchFn, now: deps.now });
  const backend = deps.backend === undefined ? tauriBackend() : deps.backend;
  if (mode === "manual" && !backend) return null;
  const engine = backend ? createUpdateEngine({ current: deps.version, backend, storage: deps.storage, now: deps.now }) : null;
  const fmt = deps.formatDate ?? ((ms: number) => { try { return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(ms); } catch { return new Date(ms).toISOString(); } });

  const banner = make("div", "update-banner");
  banner.setAttribute("role", "status");
  banner.tabIndex = -1;
  banner.hidden = true;
  const paintBanner = (s: UpdateState) => {
    const show = bannerVisible(s);
    banner.hidden = !show;
    if (!show) { banner.replaceChildren(); return; }
    const text = make("span", "update-banner-text");
    text.append(make("b", undefined, t("update.banner.title", { version: s.version! })), make("span", undefined, ` · ${t("update.banner.hint")}`));
    const acts = make("span", "update-banner-acts");
    const dl = make("button", "set-btn", t("update.download")); dl.type = "button";
    dl.addEventListener("click", () => void openReleasePage(deps.invoke, s.url));
    const later = make("button", "set-btn", t("update.later")); later.type = "button";
    later.setAttribute("aria-label", t("update.laterLabel", { version: s.version! }));
    later.addEventListener("click", () => checker.dismiss());
    acts.append(dl, later);
    banner.replaceChildren(make("span", "update-glyph", "↓"), text, acts);
  };
  let lastProgress: EngineState | undefined;
  const paintEngineBanner = (s: EngineState) => {
    const show = engineBannerVisible(s);
    // Each native chunk triggers a callback, including when the total is unknown.
    const progress = show && s.phase === "downloading" ? s : undefined;
    if (progress && lastProgress && progress.version === lastProgress.version && progress.percent === lastProgress.percent) return;
    lastProgress = progress;
    banner.hidden = !show;
    if (!show) { banner.replaceChildren(); return; }
    const version = s.version!;
    const btn = (label: string, on: () => void) => { const b = make("button", "set-btn", label); b.type = "button"; b.addEventListener("click", on); return b; };
    const later = btn(t("update.later"), () => engine!.dismiss());
    later.setAttribute("aria-label", t("update.laterLabel", { version }));
    const acts = make("span", "update-banner-acts");
    let glyph = "↓", title: string, hint: string;
    if (s.phase === "downloading") {
      title = s.percent == null ? t("update.eng.downloadingNoPct", { version }) : t("update.eng.downloading", { version, percent: s.percent });
      hint = t("update.eng.hint");
    } else if (s.phase === "ready") {
      glyph = "✓"; title = t("update.eng.ready", { version }); hint = t("update.eng.readyHint");
      acts.append(btn(t("update.eng.restart"), () => void engine!.restart()), later);
    } else if (s.phase === "failed") {
      glyph = "■";
      if (s.failure === "signature") { title = t("update.eng.sigFailed"); hint = t("update.eng.sigFailedHint"); acts.append(later); }
      else {
        title = t("update.eng.failed"); hint = t("update.eng.failedHint");
        acts.append(btn(t("update.retry"), () => void (s.failure === "install" ? engine!.restart() : engine!.download())), later);
      }
    } else {
      title = t("update.banner.title", { version }); hint = t("update.eng.hint");
      acts.append(btn(t("update.download"), () => void engine!.download()), later);
    }
    const text = make("span", "update-banner-text");
    text.append(make("b", undefined, title), make("span", undefined, ` · ${hint}`));
    // Keep the keyboard position when the action disappears. Restart must
    // still require a deliberate move from the status to the new button.
    const losingFocus = document.activeElement !== banner && banner.contains(document.activeElement);
    banner.replaceChildren(make("span", "update-glyph", glyph), text, acts);
    if (losingFocus) banner.focus();
  };
  const unsubBanner = engine ? engine.subscribe(paintEngineBanner) : checker.subscribe(paintBanner);
  if (mode === "auto") void (engine ? engine.check() : checker.auto());

  const abouts: Array<() => void> = [];
  const about = () => { const a = buildAbout(deps, checker, fmt, engine); abouts.push(a.dispose); return a; };
  return { checker, engine, banner, about, dispose: () => { engine?.dispose(); unsubBanner(); for (const d of abouts.splice(0)) d(); } };
}

/** The "About" settings page. Without a checker (flag off) it shows the version and the manual-install note only. */
export function buildAbout(deps: Pick<UpdateUiDeps, "t" | "version" | "invoke">, checker: UpdateChecker | null, fmt: (ms: number) => string, engine: UpdateEngine | null = null): Disposable<HTMLElement> {
  const { t } = deps;
  const root = make("div", "sheet-sec about-sec");
  const list = make("div", "about-list");
  const row = (label: string, ...value: HTMLElement[]) => {
    const r = make("div", "about-row");
    const v = make("span", "about-value");
    v.append(...value);
    r.append(make("span", "about-label", label), v);
    return { r, v };
  };
  const mono = (s: string) => ltr(make("span", "mono", s));
  list.append(row(t("about.version"), mono(deps.version)).r);

  // Keep the live region mounted across checks, progress events and retries.
  const glyph = make("span", "update-glyph");
  glyph.setAttribute("aria-hidden", "true");
  const word = make("span");
  const tag = make("span");
  tag.append(glyph, word);
  const update = row(t("about.update"), tag);
  update.v.setAttribute("role", "status");
  update.v.setAttribute("aria-atomic", "true");
  update.v.tabIndex = -1;
  if (engine || checker) list.append(update.r);
  const setStatus = (tone: "done" | "wait" | "err", symbol: string, text: string) => {
    tag.className = `update-tag tone-${tone}`;
    if (glyph.textContent !== symbol) glyph.textContent = symbol;
    // The native updater may report many chunks at the same percentage.
    if (word.textContent !== text) word.textContent = text;
  };
  let previousAction: HTMLElement | null = null;
  let lastValue: HTMLElement | undefined;
  const setAction = (action: HTMLElement | null, lastCheck: number | undefined, checkFailed: boolean) => {
    const wasOnAction = previousAction && document.activeElement === previousAction;
    previousAction?.remove();
    if (action) update.r.append(action);
    previousAction = action;
    // Never pull focus back from another tab or a closed sheet.
    if (wasOnAction || (action && document.activeElement === update.v)) (action ?? update.v).focus();
    if (lastCheck) {
      if (!lastValue) {
        lastValue = make("span");
        list.append(row(t("about.lastCheck"), lastValue).r);
      }
      lastValue.textContent = checkFailed ? t("update.lastFailed", { when: fmt(lastCheck) }) : fmt(lastCheck);
    }
  };
  const btn = (label: string, cls: string, on: () => void, disabled = false) => {
    const b = make("button", `set-btn ${cls}`.trim(), label); b.type = "button"; b.disabled = disabled;
    b.addEventListener("click", on);
    return b;
  };
  const note = make("p", "about-note", t(engine ? "about.engine" : "about.manual"));
  root.append(make("p", "about-name", t("app.name")), list, note);

  const paintEngine = (s: EngineState) => {
    let action: HTMLElement | null = null;
    if (s.phase === "checking") setStatus("wait", "○", t("update.checking"));
    else if (s.phase === "available") {
      setStatus("done", "↓", t("update.available", { version: s.version! }));
      action = btn(t("update.download"), "primary", () => void engine!.download());
    } else if (s.phase === "downloading") {
      setStatus("wait", "○", s.percent == null ? t("update.eng.downloadingNoPct", { version: s.version! }) : t("update.eng.downloading", { version: s.version!, percent: s.percent }));
    } else if (s.phase === "ready") {
      setStatus("done", "✓", t("update.eng.ready", { version: s.version! }));
      action = btn(t("update.eng.restart"), "primary", () => void engine!.restart());
    } else if (s.phase === "failed") {
      setStatus("err", "■", s.failure === "signature" ? t("update.eng.sigFailed") : s.failure === "check" ? t("update.failed") : t("update.eng.failed"));
      if (s.failure !== "signature") action = btn(t("update.retry"), "primary", () => void (s.failure === "check" ? engine!.check() : s.failure === "install" ? engine!.restart() : engine!.download()));
    } else if (s.phase === "current") {
      setStatus("done", "✓", t("update.current"));
      action = btn(t("update.checkNow"), "", () => void engine!.check());
    } else {
      setStatus("wait", "○", t("update.notChecked"));
      action = btn(t("update.checkNow"), "", () => void engine!.check());
    }
    setAction(action, s.lastCheck, s.phase === "failed" && s.failure === "check");
  };

  const paint = (s?: UpdateState) => {
    if (checker && s) {
      let action: HTMLElement | null = null;
      if (s.phase === "checking") setStatus("wait", "○", t("update.checking"));
      else if (s.phase === "newer") {
        setStatus("done", "↓", t("update.available", { version: s.version! }));
        action = btn(t("update.download"), "primary", () => void openReleasePage(deps.invoke, s.url));
      } else if (s.phase === "current") {
        setStatus("done", "✓", t("update.current"));
        action = btn(t("update.checkNow"), "", () => void checker.manual());
      } else if (s.phase === "failed") {
        setStatus("err", "■", t("update.failed"));
        action = btn(t("update.retry"), "primary", () => void checker.manual());
      } else {
        setStatus("wait", "○", t("update.notChecked"));
        action = btn(t("update.checkNow"), "", () => void checker.manual());
      }
      setAction(action, s.lastCheck, s.phase === "failed");
    }
  };
  const unsub = engine ? engine.subscribe(paintEngine) : checker ? checker.subscribe(paint) : () => {};
  if (engine) paintEngine(engine.state()); else paint(checker?.state());
  return Object.assign(root, { dispose: unsub });
}
