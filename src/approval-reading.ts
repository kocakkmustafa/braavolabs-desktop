/**
 * KOD-02: what a person can read of a waiting approval. The same rule as on the phone and the web (`lib/approvalReading.ts`
 * there): nobody approves content of which only the beginning is here, and an input value that the server keeps to itself is
 * named, never shown. Rejecting is always possible.
 */
import type { PlatformApproval } from "./inbox";

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

/** The content of the approval itself. A draft that is only guessed to belong to it is not: older servers say so by the source alone. */
export function ownContent(a: PlatformApproval): { title: string | null; body: string | null; raw: Record<string, unknown> } | null {
  const raw = a.artifact;
  if (!isObj(raw) || raw.guessed || raw.source === "draft") return null;
  return { title: text(raw.title), body: text(raw.body), raw };
}

/** The input fields whose values the server keeps to itself; `more`: how many it does not even name. Null: none. */
export function hiddenFields(a: PlatformApproval): { names: string[]; more: number } | null {
  if (!isObj(a.details)) return null;
  const structured = a.details.dataTransferStructured;
  const raw = isObj(structured) && structured.kind === "input_fields" && Array.isArray(structured.fields) ? structured.fields : [];
  const named = raw.filter((field): field is string => typeof field === "string" && field.length > 0);
  const own = ownContent(a);
  // An older server does not say which fields it took. With two of a kind it can be either: then neither counts as shown.
  const first = (fields: string[]) => { const found = fields.filter(field => named.includes(field)); return found.length === 1 ? found[0]! : ""; };
  const shown: unknown[] = !own ? [] : Array.isArray(own.raw.shows) ? own.raw.shows
    : [own.title ? first(["subject", "title"]) : "", first(["body", "content", "message", "post", "text", "prompt", "draftBody"])];
  const names = named.filter(field => !shown.includes(field));
  // A field that is shown but not named was counted with the unnamed ones.
  const more = typeof a.details.unlistedFields === "number"
    ? a.details.unlistedFields - shown.filter(field => typeof field === "string" && field && !named.includes(field)).length : 0;
  return names.length || more > 0 ? { names, more: Math.max(0, more) } : null;
}

const cutBehind = (value: unknown, length: number) => typeof value === "string" && value.length > length && value.endsWith("…");

/** Something of what would be approved is not here: no yes is offered. An older server only ends a text with a sign, behind a fixed length. */
export function contentCut(a: PlatformApproval): boolean {
  if (a.descriptionCut) return true;
  // What an escape would reach is not here at all: a stored target that the server could not read.
  if (a.type === "SANDBOX_ESCAPE" && !escapeTexts(a).target) return true;
  if (cutBehind(a.additionalText, 2_000) || (typeof a.additionalText === "string" && a.additionalText.length === 200)) return true;
  const own = ownContent(a);
  return !!own && (!!own.raw.cut || (!own.raw.shows && (cutBehind(own.body, 8_000) || cutBehind(own.title, 300))));
}

/** What a sandbox escape reaches, in full, and the words the agent added: the description carries only a shortened line. */
export function escapeTexts(a: PlatformApproval): { target: string | null; agentText: string | null } {
  const structured = isObj(a.details) ? a.details.dataTransferStructured : null;
  return { target: isObj(structured) && structured.kind === "sandbox_escape" ? text(structured.target) : null, agentText: text(a.additionalText) };
}

/** The lines below the question, as plain text. */
export function readingLines(a: PlatformApproval, t: (key: string, values?: Record<string, string | number>) => string, usd: (n: number) => string): string[] {
  const own = ownContent(a), hidden = hiddenFields(a), { target, agentText } = escapeTexts(a);
  const amount = a.amountUsd === null || a.amountUsd === undefined ? null : Number(a.amountUsd);
  return [
    amount === null ? null : t("inbox.amount", { value: Number.isFinite(amount) ? usd(amount) : String(a.amountUsd) }),
    own?.title, own?.body,
    target && `${t("inbox.target")}: ${target}`,
    agentText && `${t("inbox.agentText")}: ${agentText}`,
    hidden?.names.length ? `${t("inbox.valuesHidden")} ${hidden.names.join(", ")}` : null,
    hidden && hidden.more > 0 ? t("inbox.valuesUnnamed", { n: hidden.more }) : null,
    contentCut(a) ? t("inbox.cut") : null,
  ].filter((line): line is string => !!line);
}
