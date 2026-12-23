// AJS-03 (BRA-233): monthly limits of the server's projects and agents.
// The server decides who may write (billing:budget, ADMIN and above) and what is
// valid; this client only sends the limit the user saw together with the new one
// (compare-and-set), so another administrator's change is not overwritten. Only a
// stored limit that cannot be read cannot be compared; the view reads it again first.
// The daemon's own company budgets (company-panel) are a different thing.
import { ApiError, apiFetch, apiFetchWithHeaders, type RequestOpts } from "./client";
import type { Config } from "./config";
import { parseBudget } from "./company-panel/map";

/** Build-time opt-in; the shipped default is OFF: nothing mounts and nothing is sent. */
export const scopeBudgetsEnabled = () => import.meta.env.VITE_BRAAVO_AJS03_BUDGETS === "1";

export const MAX_SCOPE_BUDGET_USD = 1_000_000;
/** The server's cap for lists without pages. */
const LIST_CAP = 100;

export type ScopeKind = "project" | "agent";
/** `null` = no limit; `"unreadable"` = the stored value is not a valid limit. 0 = paid calls off. */
export type ScopeLimit = number | null | "unreadable";
export interface ScopeRow { kind: ScopeKind; id: string; name: string; limit: ScopeLimit }
export interface ScopeList { rows: ScopeRow[]; truncated: boolean }
export type SaveResult =
  | { kind: "saved"; limit: number | null }
  /** Somebody else changed it first; nothing was written. */
  | { kind: "changed"; limit: ScopeLimit }
  | { kind: "busy" | "forbidden" | "missing" | "invalid" }
  /** No clear answer: the write may or may not have happened. */
  | { kind: "unknown" };

/** A limit as the server stores it: agents as decimal text, projects as a JSON number. */
export function storedLimit(raw: unknown, kind: ScopeKind): ScopeLimit {
  if (raw === null || raw === undefined) return null;
  const n = typeof raw === "number" ? raw
    : kind === "agent" && typeof raw === "string" && /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : NaN;
  if (!(n >= 0 && n <= MAX_SCOPE_BUDGET_USD)) return "unreadable";
  const cents = Math.round(n * 100);
  return Math.abs(n * 100 - cents) <= 1e-6 ? cents / 100 : "unreadable";
}

/** The field's text: an amount, "empty" (never a zero, never "no limit") or "invalid". */
export function typedLimit(text: string): number | "empty" | "invalid" {
  const v = parseBudget(text, MAX_SCOPE_BUDGET_USD);
  return v === null ? (text.trim() ? "invalid" : "empty") : v;
}

const isRow = (r: any): boolean => !!r && typeof r === "object" && typeof r.id === "string" && !!r.id;
const nameOf = (r: any): string => (typeof r.name === "string" && r.name.trim() ? r.name : r.id);
const list = (body: unknown): any[] => {
  if (!Array.isArray(body)) throw new ApiError(502, "Unexpected list");
  return body.filter(isRow);
};

export function createScopeBudgets(o: { cfg: Config; fetchImpl?: RequestOpts["fetchImpl"]; signal?: AbortSignal }) {
  const base = { cfg: o.cfg, fetchImpl: o.fetchImpl, signal: o.signal };

  /** `billing:budget` on the server = ADMIN and above. Only decides what is shown; the server enforces. */
  async function allowed(): Promise<boolean> {
    const me = await apiFetch("/users/me", base);
    return me?.role === "OWNER" || me?.role === "ADMIN";
  }
  // The native proxy does not pass the header on, so a full page counts as cut too.
  const cut = (r: { headers: { get(name: string): string | null }; body: any }) =>
    r.headers.get("X-Result-Truncated") === "true" || r.body?.length >= LIST_CAP;
  async function companies(): Promise<{ rows: { id: string; name: string }[]; truncated: boolean }> {
    const got = await apiFetchWithHeaders("/companies", base);
    return { truncated: cut(got), rows: list(got.body).map(c => ({ id: c.id, name: nameOf(c) })) };
  }
  async function load(companyId: string): Promise<ScopeList> {
    const id = encodeURIComponent(companyId);
    const [projects, agents] = await Promise.all([
      apiFetchWithHeaders(`/pipelines?companyId=${id}`, base),
      apiFetchWithHeaders(`/companies/${id}/agents`, base),
    ]);
    return {
      truncated: cut(projects) || cut(agents),
      rows: [
        ...list(projects.body).map((p): ScopeRow => ({ kind: "project", id: p.id, name: nameOf(p), limit: storedLimit(p.config?.monthlyBudgetUsd, "project") })),
        ...list(agents.body).map((a): ScopeRow => ({ kind: "agent", id: a.id, name: nameOf(a), limit: storedLimit(a.monthlyBudgetUsd, "agent") })),
      ],
    };
  }
  /** `seen` is the limit shown to the user. An unreadable one cannot be compared, so it is left out. */
  async function save(row: Pick<ScopeRow, "kind" | "id">, next: number | null, seen: ScopeLimit): Promise<SaveResult> {
    const path = `/${row.kind === "agent" ? "agents" : "pipelines"}/${encodeURIComponent(row.id)}/budget`;
    const { status, body } = await apiFetch(path, {
      ...base, method: "PATCH", raw: true,
      body: { monthlyBudgetUsd: next, ...(seen === "unreadable" ? {} : { expectedMonthlyBudgetUsd: seen }) },
    }) as { status: number; body: any };
    if (status === 200 && body?.success === true && body.monthlyBudgetUsd === next) return { kind: "saved", limit: next };
    if (status === 409) {
      if (body?.code !== "BUDGET_CHANGED") return { kind: "busy" };
      const d = body.details;
      if (d?.limitReadable === false) return { kind: "changed", limit: "unreadable" };
      // Without the current limit in the answer the user has to load the list again.
      return d && typeof d === "object" && "monthlyBudgetUsd" in d
        ? { kind: "changed", limit: storedLimit(d.monthlyBudgetUsd, "project") } : { kind: "unknown" };
    }
    if (status === 403) return { kind: "forbidden" };
    if (status === 404) return { kind: "missing" };
    if (status === 400) return { kind: "invalid" };
    return { kind: "unknown" };
  }
  return { allowed, companies, load, save };
}
