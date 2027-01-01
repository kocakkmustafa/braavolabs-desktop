/**
 * KOD-02: what a person can read of a waiting approval. The same rule as on the phone and the web (`lib/approvalReading.ts`
 * there): nobody approves content of which only the beginning is here, and an input value that the server keeps to itself is
 * named, never shown. Rejecting is always possible.
 */
import { waitingLines } from "./approval-open";
import { isolated, ltrText } from "./bidi";
import { getLocale } from "./i18n";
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

/** What this app has a card for. A kind it does not know is never approved here; an older server names no kind at all. */
const KNOWN = new Set(["SPEND", "INPUT", "EXTERNAL_CONTROL", "HANDOFF", "SANDBOX_ESCAPE", "OUTSIDE_ASK"]);
export const unknownKind = (a: PlatformApproval): boolean => a.type !== undefined && a.type !== null && !KNOWN.has(a.type);

/** OTO-02: an outside program (n8n, Make or any program that signs its requests) asks, not an agent. */
export const isOutside = (a: PlatformApproval): boolean => a.type === "OUTSIDE_ASK";
/** Platform names are not translated. */
const PLATFORMS = new Map([["N8N", "n8n"], ["MAKE", "Make"], ["ZAPIER", "Zapier"], ["GENERIC", "REST"]]);
// The server writes these signs out already; here again, so that no text can turn or hide a line of ours. Joins of emoji and of scripts stay.
const UNSEEN = /(?!\n| |\u200c|\u200d|\ufe0f)[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/gu;
const seen = (value: string) => value.replace(UNSEEN, sign => `⟦U+${sign.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟧`);

/** The same for a value on one line: a line break in it would start a line that looks like ours. */
const seenLine = (value: string) => seen(value).replace(/\n/g, "⟦U+000A⟧");

/** Who asks and what, its words whole. Null for an ask that did not arrive whole: then no yes is offered. */
export function outsideAsk(a: PlatformApproval): { program: string; words: string } | null {
  const raw = isOutside(a) ? a.outsideAsk : null;
  if (!isObj(raw)) return null;
  const { program, platform, text: words } = raw;
  if (typeof program !== "string" || !program.trim() || typeof platform !== "string" || typeof words !== "string" || !words.trim()) return null;
  return { program: isolated(`${seen(program.replace(/\s+/g, " ").trim())} (${seen(PLATFORMS.get(platform) ?? platform)})`), words: seen(words) };
}

type Say = (key: string, values?: Record<string, string | number>) => string;
/** The first line of a card. The words of an outside program, or of a kind that is not known here, are never a line of ours. */
export const questionOf = (a: PlatformApproval, t: Say): string =>
  isOutside(a) ? t("inbox.outside.title") : a.siteQuestion ? t("inbox.site.title") : unknownKind(a) ? t("inbox.pending") : a.description ?? a.id;

const CONTROLS = new Set(["PAUSE", "RESUME", "RETRY", "STOP", "TRIGGER"]);
/**
 * ENT-10: what the server's line of an n8n or Make control says ("PAUSE N8N · connection · target · run", "PAUSE MAKE
 * webhook id", 'PAUSE MAKE automation "name"'), as on the web. Null for every other approval and for a form that is not
 * known here: then the line itself is shown.
 */
export function externalControl(a: PlatformApproval): { action: string; platform: string; target: string } | null {
  if (a.type !== "EXTERNAL_CONTROL" || typeof a.description !== "string") return null;
  const [, action, platform, rest] = /^([A-Z]+) ([A-Z0-9]+) (.+)$/s.exec(a.description) ?? [];
  const name = PLATFORMS.get(platform ?? "");
  if (!rest || !name || !CONTROLS.has(action!)) return null;
  const label = /^automation (".+")$/s.exec(rest)?.[1];
  const webhook = /^webhook (.+)$/s.exec(rest)?.[1];
  const target = /^· (.+ · .+) · [^·]+$/s.exec(rest)?.[1] ?? webhook ?? (label && label + idsOf(a));
  return target ? { action: action === "TRIGGER" && webhook ? "TRIGGER_WEBHOOK" : action!, platform: name, target } : null;
}
/** The ids behind a name that somebody gave: two connections can have the same name. */
function idsOf(a: PlatformApproval): string {
  const s = isObj(a.details) ? a.details.dataTransferStructured : null;
  return isObj(s) && s.kind === "external_control" ? [s.connectionId, s.targetId].filter(id => typeof id === "string" && id).map(id => ` · ${id}`).join("") : "";
}
/** The first line of such a control, in words. */
export function controlQuestion(a: PlatformApproval, t: Say): string | null {
  const control = externalControl(a);
  return control && `${t(`inbox.control.${control.action}`)} · ${control.platform}`;
}

/** The same for the system notification, which stands alone: two controls must not read alike. */
export function controlNotice(a: PlatformApproval, t: Say): string | null {
  const control = externalControl(a);
  const title = controlQuestion(a, t);
  return control && title && `${title} · ${isolated(seenLine(control.target).slice(0, Math.max(0, 197 - title.length)))}`;
}

/** The server names the job that carries an outside ask in English: "Outside asks: <name of the connection>". */
export function jobName(name: string | null | undefined, t: Say): string | undefined {
  const label = /^Outside asks: (.+)$/su.exec(name ?? "")?.[1];
  return label ? `${t("inbox.outside.title")}: ${isolated(seenLine(label))}` : name ?? undefined;
}

/** What the system notification says: it can be read on a locked screen, so the program's name at most, never its words. */
export function noticeOf(a: PlatformApproval, t: Say): string {
  const name = outsideAsk(a)?.program;
  return isOutside(a) ? [t("inbox.outside.title"), name].filter(Boolean).join(": ") : a.siteQuestion ? t("inbox.site.title") : unknownKind(a) ? t("inbox.unknownKind") : (a.description ?? a.id).slice(0, 120);
}

/** Server answers (409) that leave the ask open but take no yes: it can still be rejected. */
const ONLY_NO = new Set([
  "outside asks are switched off; this one can only be refused",
  "the outside program is no longer connected; this can only be refused",
  "work of this company is stopped; this can only be refused",
]);
const SETTLED = new Set([
  "approval already decided", "approval was just decided by another admin", "approval expired",
  "approval was closed by the system (the run was stopped or the approval expired)",
]);
/** Server answers (409) while its run does not wait, for example because it is paused. Rolled back: the approval is still open. */
const NOT_WAITING = new Set([
  "run is not waiting for this approval", "the run is not waiting for this yet; try again",
  "run cannot be resumed from its current state", "wait for tool checkpoints and resume explicitly",
]);
/** RUN_NOT_READY is the code of the same, also for a run that changed while the decision was written. */
export const notWaiting = (message: string, code?: unknown): boolean => code === "RUN_NOT_READY" || NOT_WAITING.has(message.trim().toLowerCase());
/** Over, but nobody decided it: it expired or the system closed it. */
export const noLongerWaits = (message: string): boolean => /^approval (expired$|was closed by the system)/i.test(message.trim());
/** Server answers (409) after which the approval no longer waits. */
export const settledElsewhere = (message: string): boolean => SETTLED.has(message.trim().toLowerCase());
export const onlyRefusable = (message: string): boolean => ONLY_NO.has(message.trim().toLowerCase());

const cutBehind = (value: unknown, length: number) => typeof value === "string" && value.length > length && value.endsWith("…");

/** Something of what would be approved is not here: no yes is offered. An older server only ends a text with a sign, behind a fixed length. */
export function contentCut(a: PlatformApproval): boolean {
  // The words of an outside ask stand in a field of their own; its description is not shown, whole or not.
  if (isOutside(a)) return !outsideAsk(a);
  if (a.descriptionCut || unknownKind(a)) return true;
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
export function readingLines(a: PlatformApproval, t: Say, usd: (n: number) => string): string[] {
  // Said first: it explains why a question that was answered stands here again. Above the words of an outside program.
  const again = a.askedAgain === "approver_right_lost" ? [t("inbox.askedAgain")] : [];
  return [...again, ...waitingLines(a, t, getLocale()), ...contentLines(a, t, usd)];
}

/** Why a paused run waits, from its detail. Null: the server names no reason this app knows. */
export function pausedReason(detail: unknown, t: Say): string | null {
  const wait = isObj(detail) && detail.status === "PAUSED" && isObj(detail.waitingFor) ? detail.waitingFor : null;
  if (wait?.kind !== "milestone") return null;
  const name = text(wait.name);
  return name ? t("inbox.waitsMilestone", { name: isolated(seenLine(name).slice(0, 160)) }) : t("inbox.waitsMilestoneUnnamed");
}
function contentLines(a: PlatformApproval, t: Say, usd: (n: number) => string): string[] {
  if (isOutside(a)) {
    const ask = outsideAsk(a);
    // The words come last, below the label that says whose they are: nothing of ours follows them.
    return ask ? [t("inbox.outside.note"), t("inbox.outside.effect"), `${t("inbox.outside.program")}: ${ask.program}`, `${t("inbox.outside.words")}:`]
      : [t("inbox.outside.note"), t("inbox.outside.missing")];
  }
  if (a.siteQuestion) return []; // why there is no yes here is said beside it
  if (unknownKind(a)) return [t("inbox.unknownKind"), ...(a.description ? [a.description] : [])];
  const own = ownContent(a), hidden = hiddenFields(a), { target: escape, agentText } = escapeTexts(a);
  // The name of a connection is the words of whoever gave it, and a target the words of an agent: neither turns our line or hides a sign.
  const control = externalControl(a)?.target;
  const target = escape ? ltrText(seenLine(escape)) : control && isolated(seenLine(control));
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
