import { createLibraryFetch, hostHoldsCredentials } from "./host-api";
import { apiFetch, captureSession, isCurrentSession } from "./client";
import type { Config } from "./config";

const opaque = (id: unknown): id is string =>
  typeof id === "string" && /^wh_[0-9a-f]{16}_[0-9a-f]{16}$/.test(id);

export function webhookSession(cfg: Config, signal?: AbortSignal) {
  const owner = captureSession(cfg);
  // Pin the host account across discovery, confirmation and dispatch.
  const native = hostHoldsCredentials();
  const pinned = native ? createLibraryFetch(cfg.apiUrl).catch(() => null) : undefined;
  const base = "/external-connections";
  async function request(path: string, method = "GET", body?: unknown) {
    if (!isCurrentSession(cfg, owner) || signal?.aborted) throw new Error("Session changed");
    try {
      const transport = await pinned;
      if ((native && !transport) || !isCurrentSession(cfg, owner)) throw new Error();
      return await apiFetch(path, { cfg, signal, method, body, fetchImpl: transport ?? undefined });
    } catch {
      // Neither server errors nor transport exceptions are safe to render.
      throw new Error("Webhook request failed. Check state before retrying.");
    }
  }
  async function connections(): Promise<{ id: string; platform: string }[]> {
    const me = await request("/users/me");
    if (me?.role !== "OWNER" && me?.role !== "ADMIN") throw new Error("Administrator required");
    const rows = await request(base);
    return rows.filter((c: any) => c?.enabled === true &&
      (c.platform === "GENERIC" || c.platform === "ZAPIER") &&
      typeof c.id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(c.id))
      .map(({ id, platform }: any) => ({ id, platform }));
  }
  async function authorized(id: string) {
    if (!(await connections()).some(c => c.id === id)) throw new Error("Unavailable connection");
    return base + "/" + id;
  }
  async function target(id: string): Promise<string | null> {
    const rows = await request(await authorized(id) + "/workflows");
    if (Array.isArray(rows) && !rows.length) return null;
    if (!Array.isArray(rows) || rows.length !== 1 || rows[0]?.active !== true || !opaque(rows[0].id))
      throw new Error("Invalid webhook target");
    return rows[0].id;
  }
  async function bind(id: string, webhookUrl: string | null): Promise<string | null> {
    if (webhookUrl !== null && (!/^https:\/\/\S+$/i.test(webhookUrl) || webhookUrl.length > 2000))
      throw new Error("Expected HTTPS webhook");
    const result = await request(await authorized(id) + "/webhook", "PUT", { webhookUrl });
    if (result?.connectionId !== id || !(webhookUrl === null ? result.targetId === null : opaque(result.targetId)))
      throw new Error("Check webhook registration");
    return result.targetId;
  }
  async function trigger(id: string, targetId: string) {
    if (!opaque(targetId) || await target(id) !== targetId) throw new Error("Refresh webhook target");
    const result = await request(base + "/" + id + "/control", "POST", { type: "TRIGGER", targetId });
    if (result?.ok !== true) throw new Error("Check webhook execution");
  }
  return { connections, target, bind, trigger };
}

export function mountWebhooks(cfg: Config, current: () => boolean) {
  const root = document.createElement("section");
  root.className = "team-library";
  let controller = new AbortController();
  let secret: HTMLInputElement | undefined;
  function clear(message: string) {
    if (secret) secret.value = "";
    secret = undefined;
    root.textContent = message;
  }
  function button(label: string, run: () => void) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "set-btn";
    b.textContent = label;
    b.onclick = event => {
      if (event.isTrusted && root.contains(b) && current()) run();
    };
    root.append(b);
  }
  function abort(message = "") {
    controller.abort();
    controller = new AbortController();
    clear(message);
    button("Webhooks", load);
  }
  function load() {
    const { signal } = controller;
    const api = webhookSession(cfg, signal);
    const live = () => !signal.aborted && current();
    async function busy<T>(task: () => Promise<T>, show: (value: T) => void) {
      if (!live()) return;
      clear("Webhooks…");
      try {
        const value = await task();
        if (live()) show(value);
      } catch {
        if (live()) abort("Check administrator access and webhook state before retrying. ");
      }
    }
    void busy(api.connections, rows => {
      clear(rows.length ? "Select a connection " : "No enabled webhook connections. ");
      for (const { id, platform } of rows) {
        button(platform + " · " + id, () => void busy(() => api.target(id), target => {
          clear(platform + " · " + id + " ");
          const input = secret = document.createElement("input");
          input.type = "password";
          input.autocomplete = "off";
          input.className = "key-input";
          input.placeholder = "HTTPS webhook URL";
          input.setAttribute("aria-label", input.placeholder);
          root.append(input);
          button(target ? "Replace webhook" : "Register webhook", () => {
            const url = input.value;
            void busy(() => api.bind(id, url), () => abort("Webhook registered. "));
          });
          if (target) {
            button("Trigger " + target, () => {
              clear("Trigger " + platform + " · " + id + " · " + target + "? ");
              button("Approve and run", () => void busy(() => api.trigger(id, target), () => abort("Webhook triggered. ")));
              button("Cancel", () => abort());
            });
            button("Revoke", () => {
              clear("Revoke webhook for " + id + "? ");
              button("Confirm revocation", () => void busy(() => api.bind(id, null), () => abort("Webhook revoked. ")));
              button("Cancel", () => abort());
            });
          }
          button("Cancel", () => abort());
        }));
      }
      button("Close", () => abort());
    });
  }
  abort();
  return { root, abort };
}
