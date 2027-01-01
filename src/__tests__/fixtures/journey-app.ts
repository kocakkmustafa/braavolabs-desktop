/**
 * The real workspace on the journey screen. Everything outside the webview is made up: the Braavolabs
 * server, the model providers and the desktop host. Nothing leaves the test.
 */
import { vi } from "vitest";
import type { Config } from "../../config";
import { createMemoryGovernance } from "../../governance";
import { makeT } from "../../i18n";
import { createMemoryKeyVault } from "../../keyvault";
import { resolveMcpBridge } from "../../mcp";
import { resolveSpawnProbe } from "../../spawn";
import { renderLogin, renderWorkspace, type UiDeps } from "../../ui";
import { installScreen } from "./journey-screen";

export const API = "https://journey.invalid/api/v1";

export interface Call { method: string; url: string; path: string; body: any; headers: Record<string, string>; signal?: AbortSignal }
/** An answer of the made-up network: a body (200), or a status with a body. A promise holds it open. */
export type Reply = { status: number; body: unknown } | unknown;
export type Route = (call: Call) => Reply | Promise<Reply>;
export type Host = (cmd: string, args: any) => unknown;

export const status = (code: number, body: unknown) => ({ status: code, body, __status: true });

let mounted: UiDeps | undefined;

export async function startApp(options: { routes?: Record<string, Route>; flags?: string[]; host?: Host; token?: string; channel?: boolean } = {}) {
  const screen = installScreen();
  for (const flag of options.flags ?? []) screen.localStorage.setItem(flag, "1");
  const calls: Call[] = [];
  const routes = options.routes ?? {};

  vi.stubGlobal("fetch", vi.fn(async (input: string, init: any = {}) => {
    const url = String(input);
    const path = url.startsWith(API) ? url.slice(API.length) : url;
    const call: Call = {
      method: init.method ?? "GET", url, path, signal: init.signal ?? undefined,
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      headers: Object.fromEntries(new Headers(init.headers).entries()),
    };
    calls.push(call);
    const route = routes[`${call.method} ${path.split("?")[0]}`];
    const stopped = new Promise<never>((_, reject) => {
      const abort = () => reject(new DOMException("aborted", "AbortError"));
      if (call.signal?.aborted) abort();
      call.signal?.addEventListener("abort", abort, { once: true });
    });
    const answer: any = route ? await Promise.race([Promise.resolve(route(call)), stopped]) : status(404, { error: "Not found" });
    const { status: code, body } = answer?.__status ? answer : { status: 200, body: answer };
    return new Response(JSON.stringify(body), { status: code, headers: { "content-type": "application/json" } });
  }));

  const hostCalls: { cmd: string; args: any }[] = [];
  const listeners = new Map<string, (event: { payload: unknown }) => void>();
  /** An event of the desktop host, as native sends it to the window. */
  const emit = (event: string, payload: unknown) => listeners.get(event)?.({ payload });
  if (options.host) {
    const host = options.host;
    vi.stubGlobal("__TAURI__", {
      core: { invoke: async (cmd: string, args: any) => { hostCalls.push({ cmd, args }); return host(cmd, args); },
        // With it the app can reach the local daemon (`daemon_status`, `daemon_request`).
        ...(options.channel ? { Channel: class { onmessage = null; } } : {}) },
      event: { listen: async (event: string, on: (e: { payload: unknown }) => void) => { listeners.set(event, on); return () => listeners.delete(event); } },
    });
  }

  const cfg: Config = { apiUrl: API, token: options.token ?? "journey-session" };
  const gov = createMemoryGovernance();
  const vault = createMemoryKeyVault();
  const deps: UiDeps = {
    root: screen.root as unknown as HTMLElement,
    cfg, t: makeT("en"), vault, gov, spawn: resolveSpawnProbe(), mcp: resolveMcpBridge(gov),
    persist: () => {}, onSignedOut: () => {},
  };
  mounted = deps;
  await renderWorkspace(deps);

  const t = deps.t;
  /** The first shown element with this class, once it is there. */
  const see = (selector: string) => vi.waitFor(() => {
    const found = screen.all(selector)[0];
    if (!found) throw new Error(`not on the screen: ${selector}`);
    return found;
  });
  const reads = (text: string) => vi.waitFor(() => {
    if (!screen.text().includes(text)) throw new Error(`not on the screen: ${text}`);
  });
  /** Type a message and press Send. */
  const send = async (message: string) => {
    screen.type(screen.all("textarea")[0]!, message);
    screen.click(t("chat.send"));
  };
  const openSettings = (page: string) => {
    screen.click(t("settings.title"));
    screen.click(screen.all(`#set-tab-${page}`)[0]!);
  };
  const posts = () => calls.filter((c) => c.method === "POST");
  return { ...screen, t, deps, cfg, gov, vault, calls, posts, hostCalls, emit, see, reads, send, openSettings };
}

export type App = Awaited<ReturnType<typeof startApp>>;

/** Signing out takes the workspace down, with its timers and listeners; then the made-up world goes. */
export function stopApp() {
  if (mounted) renderLogin(mounted);
  mounted = undefined;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
}
