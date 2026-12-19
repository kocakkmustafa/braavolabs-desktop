import { z } from "zod";
import { apiFetch, captureSession, isCurrentSession } from "./client";
import type { Config } from "./config";
import { createLibraryFetch } from "./host-api";
import type { Translator } from "./i18n";
import { withinRequestBudget } from "./request-budget";

const file = z.strictObject({
  protocol: z.literal("braavo.decision-download"),
  version: z.literal(1),
  receiptRef: z.string().length(32).regex(/^[a-f0-9]+$/),
  decision: z.enum(["APPROVED", "REJECTED"]),
  decidedAtMs: z.number().int().positive().max(8_640_000_000_000_000),
});

// An explicit lookup only. Never infer an approval ID from the local ledger.
export function mountAuditDownload(t: Translator, cfg: Config, current: () => boolean) {
  const root = document.createElement("section");
  const input = document.createElement("input");
  input.autocomplete = "off";
  input.spellcheck = false;
  input.placeholder = t("receipt.id");
  input.setAttribute("aria-label", input.placeholder);
  const button = document.createElement("button");
  button.type = "button";
  button.className = "set-btn";
  button.textContent = t("receipt.download");
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  root.append(input, button, status);
  let pending: AbortController | undefined;
  function abort() {
    pending?.abort();
    pending = undefined;
    status.textContent = input.value = "";
    button.disabled = input.disabled = false;
  }
  button.onclick = async event => {
    if (!event.isTrusted || pending || !current() || !root.isConnected) return;
    const approvalId = input.value.trim();
    const owner = captureSession(cfg);
    const controller = pending = new AbortController();
    const live = () => pending === controller && root.isConnected && current() && isCurrentSession(cfg, owner);
    button.disabled = input.disabled = true;
    status.textContent = input.value = "";
    try {
      if (!/^p16_[a-f0-9-]{36}$/.test(approvalId) || !owner.token || new URL(owner.apiUrl).protocol !== "https:") {
        throw new Error("Unavailable");
      }
      const reply = await withinRequestBudget(async signal => {
        const transport = await createLibraryFetch(owner.apiUrl);
        if (!transport || !live() || signal.aborted) throw new Error("Unavailable");
        return apiFetch("/dashboard/audit/download", {
          cfg, method: "POST", body: { approvalId }, raw: true, signal, fetchImpl: transport,
        });
      }, { signal: controller.signal, timeoutMs: 10000 });
      if (!live()) return;
      const result = file.safeParse(reply.body);
      if (reply.status !== 200 || !result.success) throw new Error("Unavailable");
      const url = URL.createObjectURL(new Blob([JSON.stringify(result.data)], { type: "application/json" }));
      try {
        const link = document.createElement("a");
        link.href = url;
        link.download = "braavo-decision.json";
        link.click();
      } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
    } catch {
      if (live()) status.textContent = t("receipt.failed");
    } finally {
      if (pending === controller) {
        pending = undefined;
        button.disabled = input.disabled = false;
      }
    }
  };
  return { root, abort };
}
