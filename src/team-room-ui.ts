import { apiFetch, captureSession, isCurrentSession } from "./client";
import type { Config } from "./config";
import { createLibraryFetch } from "./host-api";
import type { Translator } from "./i18n";
import { withinRequestBudget } from "./request-budget";
import { roomSession, type View } from "./team-room";

export function mountRoom(t: Translator, cfg: Config, current: () => boolean) {
  const root = document.createElement("section");
  const title = document.createElement("h3");
  title.textContent = t("room.title");
  const body = document.createElement("div");
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  root.append(title, status, body);
  let lifetime: AbortController | undefined;
  let session: ReturnType<typeof roomSession> | undefined;
  function button(label: string, run: () => void) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "set-btn";
    b.textContent = label;
    b.onclick = event => {
      if (event.isTrusted && current() && body.contains(b)) run();
    };
    body.append(b);
  }
  function reset(failed = false) {
    lifetime?.abort();
    session?.stop();
    session = undefined;
    status.textContent = failed ? t("room.failed") : "";
    body.replaceChildren();
    button(t("room.join"), () => void choose());
  }
  function render(view: View | null, failed: boolean) {
    if (!view) return reset(failed);
    status.textContent = failed ? t("room.failed") : "";
    body.replaceChildren();
    const owner = view.control.controllerUserId;
    for (const member of view.participants) {
      const name = member.userName.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "") + " (" + member.userId + ")";
      const line = document.createElement("p");
      line.textContent = (owner === member.userId ? t("room.owner") + " · " : "") + name;
      body.append(line);
      if (owner === view.viewerUserId && owner !== member.userId) {
        button(t("room.transfer") + " " + name, () => session?.command(view, "transfer", member.userId));
      }
    }
    if (owner === null) button(t("room.claim"), () => session?.command(view, "claim"));
    if (owner === view.viewerUserId) button(t("room.release"), () => session?.command(view, "release"));
    button(t("room.leave"), () => session?.command(view, "leave"));
  }
  async function choose() {
    body.replaceChildren();
    status.textContent = "";
    lifetime = new AbortController();
    const { signal } = lifetime;
    const owner = captureSession(cfg);
    const live = () => !signal.aborted && current() && isCurrentSession(cfg, owner);
    try {
      if (!owner.token || new URL(owner.apiUrl).protocol !== "https:") throw new Error("Sign in");
      // Reuse the host's epoch-bound fetch to prevent dispatch after account changes.
      const transport = await createLibraryFetch(owner.apiUrl);
      if (!transport) throw new Error("Host unavailable");
      const request = async (path: string, body?: object) => {
        if (!live()) throw new Error("Session ended");
        return withinRequestBudget(bounded => apiFetch(path, {
          cfg, fetchImpl: transport, signal: bounded, method: body ? "POST" : "GET", body,
        }), { signal, timeoutMs: 10000 });
      };
      const rows = await request("/companies");
      if (!live()) return;
      if (!Array.isArray(rows) || !rows.length) throw new Error("No workspaces");
      for (const item of rows) {
        if (typeof item?.id !== "string" || !/^[\w-]{1,64}$/.test(item.id) ||
            typeof item.name !== "string") throw new Error("Invalid workspace");
        button(t("room.join") + " · " + item.name + " (" + item.id + ")", () => {
          if (!live()) return;
          body.replaceChildren();
          session = roomSession(item.id, request, live, render);
          void session.join();
        });
      }
      button(t("panel.cancel"), () => reset());
    } catch {
      if (live()) reset(true);
    }
  }
  reset();
  return { root, abort: () => reset() };
}
