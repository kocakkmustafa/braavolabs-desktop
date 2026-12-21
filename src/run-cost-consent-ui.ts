/**
 * MAL-02 desktop: the offer dialog. Shows the upper limit (or that it is
 * unknown), whether it is verified and why not, and returns an Approval only
 * for an explicit click on the approve button of exactly the quote shown.
 * Unknown or unverified limits additionally need an acknowledgement box, and
 * the amount is never rendered for them (null is never shown as zero).
 */
import { getLocale, type Translator } from "./i18n";
import { QUOTE_TTL_MS, localizeDecimal, offerView, type Approval, type CostOffer, type OfferView, type ConsentRefusal } from "./run-cost-consent";

const REASON_KEYS: Readonly<Record<string, string>> = {
  "spend-cap-off": "runCost.reason.capOff",
  "provider-google-thinking-tokens-uncounted": "runCost.reason.google",
  "provider-deepseek-output-may-exceed-max-tokens": "runCost.reason.deepseek",
  "provider-custom-endpoint-unmetered": "runCost.reason.custom",
  "provider-local-remote-base-url": "runCost.reason.localRemote",
  "provider-unknown": "runCost.reason.unknownProvider",
  "provider-proxy-base-url": "runCost.reason.proxy",
};

export function reasonText(code: string, t: Translator): string {
  return t(REASON_KEYS[code] ?? "runCost.reason.other");
}

export function offerHeadline(view: OfferView, t: Translator, locale: string = getLocale()): string {
  if (view.kind === "verified" && view.amount !== null) return t("runCost.verified", { amount: localizeDecimal(view.amount, locale) });
  if (view.kind === "unverified" && view.setBudget !== null) return t("runCost.unverified", { amount: localizeDecimal(view.setBudget, locale) });
  return t("runCost.unbounded");
}

export function refusalText(reason: ConsentRefusal | "stale" | "failed", t: Translator): string {
  switch (reason) {
    case "expired": return t("runCost.expired");
    case "mismatch": return t("runCost.mismatch");
    case "stale": return t("runCost.stale");
    case "not-approved": return t("runCost.mismatch");
    default: return t("runCost.failed");
  }
}

/** Mounts the dialog under `host`; resolves null on Cancel/close and removes itself either way. */
let openDialog: (() => void) | null = null;

export function askRunCostConsent(host: HTMLElement, offer: CostOffer, t: Translator, locale: string = getLocale()): Promise<Approval | null> {
  openDialog?.(); // one offer on screen at a time; the older one resolves to "declined"
  const view = offerView(offer);
  const quoteId = offer.quote.quoteId;
  const upperBoundUsd = offer.quote.upperBoundUsd;
  return new Promise(resolve => {
    const panel = document.createElement("div");
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-labelledby", "run-cost-title");
    panel.setAttribute("tabindex", "-1");
    const title = document.createElement("h2");
    title.setAttribute("id", "run-cost-title");
    title.textContent = t("runCost.title");
    const headline = document.createElement("p");
    headline.style.cssText = "white-space:pre-wrap;overflow-wrap:anywhere";
    headline.textContent = offerHeadline(view, t, locale);
    panel.append(title, headline);
    if (view.reasons.length) {
      const head = document.createElement("p");
      head.textContent = t("runCost.reasonsHead");
      const list = document.createElement("ul");
      for (const code of view.reasons) {
        const li = document.createElement("li");
        li.textContent = reasonText(code, t);
        list.append(li);
      }
      panel.append(head, list);
    }
    const approve = document.createElement("button");
    const verified = view.kind === "verified" && view.amount !== null;
    approve.textContent = verified ? t("runCost.approveVerified", { amount: localizeDecimal(view.amount as string, locale) }) : t("runCost.approveUnverified");
    let ack: HTMLInputElement | null = null;
    if (!verified) {
      ack = document.createElement("input");
      ack.type = "checkbox";
      const label = document.createElement("label");
      label.append(ack, ` ${t("runCost.ack")}`);
      approve.disabled = true;
      ack.addEventListener("change", () => { approve.disabled = !ack?.checked; });
      panel.append(label);
    }
    const cancel = document.createElement("button");
    cancel.textContent = t("runCost.cancel");
    let done = false;
    const previous = (globalThis as { document?: { activeElement?: { focus?: () => void } | null } }).document?.activeElement ?? null;
    const onKey = (e: Event) => { if ((e as KeyboardEvent).key === "Escape") finish(null); };
    const finish = (value: Approval | null) => {
      if (done) return;
      done = true;
      clearTimeout(lapse);
      if (openDialog === close) openDialog = null;
      document.removeEventListener?.("keydown", onKey);
      panel.remove();
      try { previous?.focus?.(); } catch { /* focus restore is best effort */ }
      resolve(value);
    };
    const close = () => finish(null);
    // The offer lapses on screen too, so nobody approves an expired figure.
    const lapse = setTimeout(close, Math.max(0, QUOTE_TTL_MS - (Date.now() - offer.fetchedAt)));
    openDialog = close;
    // Only a real user click approves; a synthetic event cannot.
    approve.addEventListener("click", (e: Event) => {
      if (!e.isTrusted || approve.disabled || (ack && !ack.checked)) return;
      finish({ approved: true, quoteId, upperBoundUsd });
    });
    cancel.addEventListener("click", () => finish(null));
    // Escape works wherever focus is, since the dialog is modal.
    panel.addEventListener("keydown", onKey);
    document.addEventListener?.("keydown", onKey);
    panel.append(approve, cancel);
    host.append(panel);
    (panel as { focus?: () => void }).focus?.();
  });
}
