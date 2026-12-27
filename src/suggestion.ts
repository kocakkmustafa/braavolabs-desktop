import { createLibraryFetch, hostHoldsCredentials } from "./host-api";
import { z } from "zod";
import { apiFetch, captureSession, isCurrentSession } from "./client";
import type { Config } from "./config";

const schema = z.strictObject({
  name: z.string().min(1).max(80),
  role: z.string().max(40).regex(/^[a-z][a-z0-9_]*$/),
  systemPrompt: z.string().min(20).max(8000),
  tools: z.array(z.string()).max(20),
});
type Translate = (key: string) => string;

export function openSuggestion(host: HTMLElement, cfg: Config, t: Translate, read: () => string, current: () => boolean) {
  const description = read().trim();
  const owner = captureSession(cfg);
  const native = hostHoldsCredentials();
  const pinned = native ? createLibraryFetch(cfg.apiUrl).catch(() => null) : undefined;
  const dialog = document.createElement("dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.className = "approve-card";
  dialog.style.color = "var(--text-1)";
  dialog.setAttribute("aria-label", t("instruction.open"));
  dialog.addEventListener("keydown", event => event.stopPropagation());
  const company = document.createElement("input");
  company.className = "company-input";
  company.placeholder = t("chat.companyId");
  company.setAttribute("aria-label", company.placeholder);
  const detail = document.createElement("pre");
  detail.className = "approve-detail";
  detail.style.whiteSpace = "pre-wrap";
  detail.style.overflowWrap = "anywhere";
  detail.textContent = description;
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  status.textContent = t("instruction.notice");
  const actions = document.createElement("div");
  actions.className = "approve-btns";
  function button(key: string, action: () => void) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "set-btn";
    b.textContent = t(key);
    b.onclick = action;
    actions.append(b);
    return b;
  }
  const close = button("gov.rejectBtn", () => dialog.close());
  dialog.onclose = () => dialog.remove();
  const live = () => dialog.open && dialog.isConnected && current() && isCurrentSession(cfg, owner)
    && !!cfg.token && read().trim() === description;
  function finish(key: string) {
    status.textContent = t(key);
    actions.replaceChildren(close);
    close.textContent = t("chat.dismiss");
    close.focus();
  }
  const preview = button("instruction.preview", async () => {
    if (preview.disabled) return;
    if (!live()) return finish("instruction.failed");
    const id = company.value.trim();
    if (!/^[a-zA-Z0-9_-]+$/.test(id) || description.length < 10 || description.length > 4000) {
      status.textContent = t("instruction.invalid");
      return;
    }
    company.disabled = preview.disabled = true;
    close.focus();
    status.textContent = t("company.loading");
    const path = "/companies/" + id + "/agents/compose/";
    try {
      const fetchImpl = (await pinned) ?? undefined;
      if (!live() || (native && !fetchImpl)) return finish("instruction.failed");
      const result = await apiFetch(path + "draft", { cfg, fetchImpl, method: "POST", paid: true, body: { description } });
      if (!live()) return finish("instruction.failed");
      const draft = schema.parse(result.draft);
      detail.textContent = JSON.stringify({ companyId: id, ...draft }, null, 2);
      status.textContent = t("instruction.review");
      preview.remove();
      close.focus();
      let decided = false;
      const reviewed = document.createElement("input");
      reviewed.type = "checkbox";
      const label = document.createElement("label");
      label.textContent = t("instruction.checked");
      label.append(reviewed);
      actions.append(label);
      const save = button("instruction.save", async () => {
        if (!reviewed.checked) return;
        if (decided) return;
        decided = true;
        if (!live() || company.value.trim() !== id) return finish("instruction.failed");
        actions.replaceChildren();
        status.textContent = t("company.loading");
        try {
          // Disable renderer refresh. Native transport stays bound to the draft account.
          const saved = await apiFetch(path + "confirm", {
            fetchImpl, cfg: { apiUrl: cfg.apiUrl, token: cfg.token }, method: "POST", body: { confirmed: true, draft },
          });
          if (!live()) return finish("instruction.unknown");
          const agent = saved.agent;
          if (!agent.id || agent.companyId !== id || agent.systemPrompt !== draft.systemPrompt ||
              agent.name !== draft.name || agent.role !== draft.role || !Array.isArray(agent.tools) ||
              !agent.tools.every((tool: unknown) => typeof tool === "string" && draft.tools.includes(tool))) {
            return finish("instruction.unknown");
          }
          detail.textContent = JSON.stringify({ companyId: id, ...draft, tools: agent.tools }, null, 2);
          finish("instruction.saved");
        } catch { finish("instruction.unknown"); }
      });
      save.disabled = true;
      reviewed.onchange = () => { save.disabled = !reviewed.checked; };
    } catch { finish("instruction.failed"); }
  });
  dialog.append(company, detail, status, actions);
  host.append(dialog);
  dialog.showModal();
}
