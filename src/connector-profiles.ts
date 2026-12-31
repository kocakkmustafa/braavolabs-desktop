import { getLocale, makeT } from "./i18n";
import { renderSlack } from "./slack-oauth";
import { z } from "zod";
import { apiFetch, captureSession, isCurrentSession } from "./client";
import type { Config } from "./config";
import { createLibraryFetch, hostHoldsCredentials } from "./host-api";

const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{1,60}[a-z0-9]$/);
const profile = z.string().regex(/^[a-z][a-z0-9-]{0,23}$/);
const installed = z.object({
  id: z.string().regex(/^[a-z0-9]+$/),
  connector: z.object({ slug }),
  profile,
  isEnabled: z.boolean(),
  accountRevision: z.string().min(1),
  revokedAt: z.string().nullable(),
  scopes: z.array(z.string()),
  cachedToolsManifest: z.array(z.object({ name: z.string() })),
  // A cap marks a connector whose calls cost money. A value that cannot be read still counts as one.
  spendCapUsd: z.unknown().optional(),
});
type Entry = z.infer<typeof installed>;
type Action = "refresh" | "revoke" | "uninstall";

export function profileSession(cfg: Config, signal: AbortSignal) {
  const owner = captureSession(cfg);
  const native = hostHoldsCredentials();
  const pinned = native ? createLibraryFetch(cfg.apiUrl).catch(() => null) : undefined;
  async function request(path: string, body?: object) {
    try {
      const transport = await pinned;
      if ((native && !transport) || !isCurrentSession(cfg, owner) || signal.aborted) throw new Error();
      return await apiFetch(path, { cfg, signal, body, method: body ? "POST" : "GET", fetchImpl: transport ?? undefined });
    } catch {
      throw new Error("Check connector status before retrying");
    }
  }
  return {
    request,
    async list() {
      const me = await request("/users/me");
      if (!["ADMIN", "OWNER"].includes(me?.role)) throw new Error("Administrator required");
      return installed.array().parse(await request("/marketplace/installed"));
    },
    async install(provider: string, name: string, secret: string, scopes: string[]) {
      if (name === "default" || !secret.trim()) throw new Error("New profile required");
      const credentials = secret.startsWith("{")
        ? z.record(z.string(), z.string()).parse(JSON.parse(secret))
        : { apiKey: secret };
      const result = await request("/marketplace/profiles/" + slug.parse(provider) + "/install",
        { profile: profile.parse(name), credentials, scopes });
      if (result?.profile !== name || result.slug !== provider) throw new Error("Profile mismatch");
    },
    async change(entry: Entry, action: Action) {
      const row = installed.parse(entry);
      const result = await request("/marketplace/profiles/" + row.connector.slug + "/" + action,
        { profile: row.profile, installationId: row.id, accountRevision: row.accountRevision });
      if (result?.success !== true) throw new Error("Check profile");
    },
  };
}

export function mountProfiles(cfg: Config, live: () => boolean, tr: boolean) {
  const root = document.createElement("details");
  const title = document.createElement("summary");
  title.textContent = tr ? "Bağlayıcı hesapları" : "Connector accounts";
  const panel = document.createElement("fieldset");
  const message = document.createElement("p");
  message.setAttribute("role", "status");
  root.append(title, panel, message);
  let active: AbortController | undefined;
  function abort() {
    active?.abort();
    active = undefined;
    panel.replaceChildren();
    message.textContent = "";
    root.open = false;
  }
  root.ontoggle = () => {
    if (!root.open || !live()) return abort();
    active?.abort();
    const controller = new AbortController();
    active = controller;
    const session = profileSession(cfg, controller.signal);
    const slack = document.createElement("div");
    panel.before(slack);
    controller.signal.addEventListener("abort", () => slack.remove(), { once: true });
    const current = () => live() && active === controller && root.open;
    function button(label: string, action: () => void) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.onclick = () => { if (current() && !panel.disabled) action(); };
      return b;
    }
    async function load(write?: () => Promise<void>) {
      panel.disabled = true;
      message.textContent = tr ? "Kontrol ediliyor…" : "Checking…";
      try {
        await write?.();
        if (!current()) return;
        const rows = await session.list();
        if (!current()) return;
        panel.replaceChildren();
        const select = document.createElement("select");
        select.setAttribute("aria-label", title.textContent!);
        select.add(new Option(tr ? "Hesap seç" : "Select account", ""));
        for (const row of rows) {
          const state = row.revokedAt || !row.isEnabled ? (tr ? " (kapalı)" : " (disabled)") : "";
          select.add(new Option(row.connector.slug + " / " + row.profile + state, row.id));
        }
        const controls = document.createElement("div");
        select.onchange = () => {
          controls.replaceChildren();
          const row = rows.find(item => item.id === select.value);
          if (!row) return;
          function offer(action: Action, label: string, item: Entry) {
            controls.append(button(label, () => {
              const confirm = label + " · " + item.connector.slug + " / " + item.profile;
              controls.replaceChildren(button(confirm, () => void load(() => session.change(item, action))),
                button(tr ? "Vazgeç" : "Cancel", () => select.dispatchEvent(new Event("change"))));
            }));
          }
          if (!row.revokedAt && row.isEnabled) {
            offer("refresh", tr ? "Yenile" : "Refresh", row);
            offer("revoke", tr ? "Yetkiyi iptal et" : "Revoke", row);
            const names = document.createElement("p");
            names.style.overflowWrap = "anywhere";
            const prefix = row.profile === "default" ? "mcp_" : "mcp_p_" + row.id + "_";
            names.textContent = row.cachedToolsManifest.filter(t => !row.scopes.length || row.scopes.includes("*") || row.scopes.includes(t.name))
              .map(t => prefix + row.connector.slug + "_" + t.name).join(", ");
            controls.append(names);
            if (row.spendCapUsd != null && Number(row.spendCapUsd) !== 0) {
              const bill = document.createElement("p");
              bill.setAttribute("role", "note");
              bill.textContent = makeT(getLocale())("connectors.outsideBill");
              controls.append(bill);
            }
          }
          offer("uninstall", tr ? "Kaldır" : "Remove", row);
        };
        panel.append(select, controls);
        function input(label: string, type = "text") {
          const el = document.createElement("input");
          el.placeholder = label;
          el.setAttribute("aria-label", label);
          el.type = type;
          el.autocomplete = "off";
          panel.append(el);
          return el;
        }
        const provider = input(tr ? "Bağlayıcı kodu" : "Connector slug");
        const name = input(tr ? "Yeni profil (ör. is)" : "New profile (e.g. work)");
        const scopes = input(tr ? "Araçlar (virgülle, boşsa tümü)" : "Tools (comma-separated, blank grants all)");
        const secret = input(tr ? "API anahtarı veya JSON" : "API key or credentials JSON", "password");
        panel.append(button(tr ? "Hesap ekle" : "Add account", () => {
          const value = secret.value;
          secret.value = "";
          void load(() => session.install(provider.value, name.value, value, scopes.value.split(",").map(x => x.trim()).filter(Boolean)));
        }));
        message.textContent = "";
      } catch {
        if (current()) {
          panel.replaceChildren(button(tr ? "Listeyi yenile" : "Reload accounts", () => void load()));
          message.textContent = tr ? "İşlem doğrulanamadı. Hesabı ve yönetici yetkisini kontrol edin." : "Unconfirmed. Check account and admin access.";
        }
      } finally {
        if (current()) panel.disabled = false;
      }
    }
    if (cfg.apiUrl === "https://braavolabs.com/api/v1" && hostHoldsCredentials()) {
      void renderSlack(slack, session.request, current, tr);
    }
    void load();
  };
  return { root, abort };
}
