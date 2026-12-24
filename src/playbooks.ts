// EK1-08 (BRA-445): playbooks of the server. A playbook is a job saved from one approved run; every start stays within
// that run's limits. The server decides what may be saved and started; this client only asks and shows its answer.
import { z } from "zod";
import { apiFetch, ApiError, captureSession, isCurrentSession } from "./client";
import type { Config } from "./config";
import { createLibraryFetch } from "./host-api";
import { formatNumber, formatUsd, type Translator } from "./i18n";
import { playbookCap, type PlaybookCap } from "./playbook-cap";

/** Build-time opt-in; the shipped default is OFF: nothing mounts and nothing is sent. */
export const playbooksEnabled = () => import.meta.env.VITE_BRAAVO_EK108_PLAYBOOKS === "1";

const item = z.object({
  id: z.string().min(1), name: z.string(), stepCount: z.number().int().nonnegative(), imported: z.boolean(),
  cap: playbookCap.nullable(), refusal: z.string().nullable(),
});
export type Playbook = z.infer<typeof item>;
const page = z.object({ items: z.array(item), nextCursor: z.string().nullable() });

const BLOCKED: Record<string, string> = {
  playbook_definition_changed: "steps", playbook_agents_changed: "agents",
  playbook_settings_changed: "settings", playbook_permissions_changed: "permissions",
};
/** Why it cannot be started. A reason this version does not know reads as damaged: it cannot start either way. */
export const blockedKey = (code: string) => `playbook.blocked.${Object.hasOwn(BLOCKED, code) ? BLOCKED[code] : "damaged"}`;

const PREFIX = "playbook_capture_";
const NOT_SAVED: Record<string, string> = {
  not_completed: "unfinished", step_failed: "unfinished", not_by_person: "person", approval_open: "approval",
  delivery_not_approved: "delivery", over_limits: "limits", budget_invalid: "limits",
  job_changed: "changed", agents_changed: "changed", settings_changed: "changed", permissions_changed: "changed",
  is_playbook: "replay", archived: "archived", not_owner: "owner",
};

/** An amount too small for the usual four decimals is never shown as zero. */
const usd = (n: number) => (n > 0 && n < 0.01 ? formatNumber(n, { style: "currency", currency: "USD", maximumSignificantDigits: 2 }) : formatUsd(n));

export function capLines(cap: PlaybookCap | null, t: Translator): string[] {
  if (!cap) return [];
  return [
    cap.maxUsd === undefined ? "" : t("playbook.cap.usd", { value: usd(cap.maxUsd) }),
    cap.maxSteps === undefined ? "" : t("playbook.cap.steps", { value: formatNumber(cap.maxSteps) }),
    cap.maxTokens === undefined ? "" : t("playbook.cap.tokens", { value: formatNumber(cap.maxTokens) }),
    cap.timeoutMs === undefined ? "" : t("playbook.cap.time", { value: formatNumber(cap.timeoutMs / 60_000) }),
    cap.maxRetries === undefined ? "" : t("playbook.cap.retries", { value: formatNumber(cap.maxRetries) }),
  ].filter(Boolean);
}

type Net = { cfg: Config; save?: (c: Config) => void | Promise<void>; fetchImpl?: (url: string, init?: any) => Promise<any>; signal?: AbortSignal };
const ROOT = "/marketplace/templates/playbooks";

/** One page, newest first; null when this server does not offer playbooks. */
export async function listPlaybooks(o: Net, cursor?: string): Promise<z.infer<typeof page> | null> {
  try {
    return page.parse(await apiFetch(ROOT + (cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""), o));
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return null;
    throw e;
  }
}

/** Saves a run; answers with the text key to show. `done` = nothing is left to do for this run. */
export async function savePlaybook(o: Net, runId: string): Promise<{ key: string; done: boolean }> {
  const owner = captureSession(o.cfg);
  try {
    // The desktop host takes a write under this path only from the account it was asked for (library epoch).
    const fetchImpl = o.fetchImpl ?? (await createLibraryFetch(owner.apiUrl)) ?? undefined;
    if (!isCurrentSession(o.cfg, owner)) return { key: "playbook.notSaved.failed", done: false };
    const { status, body } = await apiFetch(`${ROOT}/from-run`, { ...o, fetchImpl, method: "POST", body: { runId }, raw: true });
    if (status === 201) return { key: "playbook.saved", done: true };
    if (status >= 500) return { key: "playbook.notSaved.unknown", done: false };
    const code = typeof body?.code === "string" && body.code.startsWith(PREFIX) ? body.code.slice(PREFIX.length) : "";
    if (code === "already_saved") return { key: "playbook.savedAlready", done: true };
    return { key: `playbook.notSaved.${Object.hasOwn(NOT_SAVED, code) ? NOT_SAVED[code] : "failed"}`, done: false };
  } catch {
    return { key: "playbook.notSaved.unknown", done: false }; // a repeat is safe: a run is saved once
  }
}
