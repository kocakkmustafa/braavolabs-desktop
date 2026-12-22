// BIL-02 e: what a person reads before this Mac types, presses keys or scrolls. Native sends it to
// the main window (src-tauri/src/computer_review.rs) as soon as the phone was asked, so both show
// the same. It may be private: it is drawn once and dropped, never logged or stored.
import { z } from "zod";
import type { Translator } from "./i18n";
import { scrollWays, visible } from "./visible-text";

export const REVIEW_EVENT = "computer-step-review";
// Strict: a part this version does not know is a part it could not show.
const schema = z.strictObject({
  kind: z.literal("computer.input.v1"),
  app: z.string().min(1),
  op: z.enum(["type", "key", "scroll"]),
  value: z.string().min(1),
  x: z.number().int().nullable(),
  y: z.number().int().nullable(),
  target: z.strictObject({
    appName: z.string(),
    windowId: z.number().int().positive(),
    windowTitle: z.string(),
    field: z.strictObject({ role: z.string().min(1), label: z.string() }).nullable(),
  }),
});
export type StepReview = z.infer<typeof schema>;
export const stepReview = (raw: unknown): StepReview | null => schema.safeParse(raw).data ?? null;

export type Listen = (event: string, on: (event: { payload: unknown }) => void) => Promise<() => void>;
/** Tauri's own events. Without them nothing can be shown here, and then nothing is done. */
export const tauriListen: Listen = async (event, on) => {
  const listen = (globalThis as { __TAURI__?: { event?: { listen?: Listen } } }).__TAURI__?.event?.listen;
  if (!listen) throw new Error("no events in this window");
  return listen(event, on);
};

export function renderStepReview(t: Translator, review: StepReview): HTMLElement {
  const el = (tag: string, cls: string, content?: string) => {
    const n = document.createElement(tag);
    n.className = cls;
    if (content !== undefined) n.textContent = content;
    return n;
  };
  let marked = false;
  // The direction comes from the text itself, line by line, and nothing in it reaches its surroundings.
  const exact = (value: string, cls: string, dir: "auto" | "ltr" = "auto") => {
    const box = el("div", cls);
    box.dir = dir;
    for (const piece of visible(value)) {
      const part = el(piece.mark ? "bdi" : "span", piece.mark ? "cc-mark" : "", piece.text);
      if (piece.mark) { part.dir = "ltr"; marked = true; }
      box.append(part);
    }
    return box;
  };
  const root = el("div", "cc-perm cc-step-review");
  const row = (key: string, node: HTMLElement) => root.append(el("div", "cp-hint", t(`computer.work.${key}`)), node);
  const plain = (key: string) => el("div", "cc-exact", t(`computer.work.${key}`));

  root.append(el("div", "company-name", t("computer.work.reviewTitle")));
  const ways = review.op === "scroll" ? scrollWays(review.value) : null;
  if (ways) row("reviewScroll", el("div", "cc-exact", ways.map(w => t(`computer.work.${w.way}`, { n: w.by })).join(" · ")));
  else row({ type: "reviewText", key: "reviewKeys", scroll: "reviewScroll" }[review.op], exact(review.value, "cc-exact mono", review.op === "type" ? "auto" : "ltr"));
  const { appName, windowTitle, field } = review.target;
  if (appName) row("reviewApp", exact(appName, "cc-exact"));
  else row("reviewApp", exact(review.app, "cc-exact", "ltr"));
  row("reviewWindow", windowTitle ? exact(windowTitle, "cc-exact") : plain("reviewNoTitle"));
  if (review.op !== "scroll") {
    row("reviewField", field ? exact(field.label || field.role, "cc-exact") : plain("reviewNoField"));
    if (field?.label) row("reviewRole", exact(field.role, "cc-exact"));
  }
  if (review.x !== null && review.y !== null) row("reviewPoint", exact(`${review.x}, ${review.y}`, "cc-exact mono", "ltr"));
  if (marked) root.append(el("p", "cp-hint", t("computer.work.reviewMarks")));
  root.append(el("p", "cp-hint", t("computer.work.reviewUpdate")));
  return root;
}
