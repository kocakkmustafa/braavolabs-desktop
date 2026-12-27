// ONY-05 (BRA-230): the server's Stop for the whole team, a company or an agent
// (`/governance/scope-stop`). The server decides who may stop and release and when
// running work ends; this client shows its answer. Not the local "Stop everything".
import { ApiError, apiFetch, type RequestOpts } from "./client";
import type { Config } from "./config";

/** Build-time opt-in; the shipped default is OFF: nothing mounts and nothing is sent. */
export const scopeStopEnabled = () => import.meta.env.VITE_BRAAVO_ONY05_SCOPE_STOP === "1";

/** The server's cap for lists without pages. */
const LIST_CAP = 100;

export type StopScope = "tenant" | "company" | "agent";
export interface StopTarget { scope: StopScope; id?: string; name: string }
export interface Latch {
  id: string; scope: StopScope; targetId: string; targetName: string | null;
  reason: string | null; engagedBy: string; engagedByName: string | null; engagedAt: string;
}
/** "off": the server does not offer it (404). */
export type StopList = Latch[] | "off";
export type ChangeResult =
  | { kind: "stopped"; stopped: number; failed: number }
  | { kind: "released"; count: number }
  /** The server said no; nothing changed. Its own words, and its whole answer for the reason in it. */
  | { kind: "refused"; reason: string; body?: unknown }
  /** No clear answer: the change may or may not have happened. */
  | { kind: "unclear" };

const text = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const ids = (v: unknown): v is string[] => Array.isArray(v) && v.every(text);
const orNull = (v: unknown): string | null => (text(v) ? v : null);

/** One entry that cannot be read makes the whole state unknown: a stop must not vanish from the list. */
export function readLatches(body: any): Latch[] {
  if (!Array.isArray(body?.latches)) throw new ApiError(502, "Unexpected list");
  return body.latches.map((l: any) => {
    if (!text(l?.id) || !text(l.targetId) || !text(l.engagedBy) || !text(l.engagedAt) || Number.isNaN(Date.parse(l.engagedAt))
      || !["tenant", "company", "agent"].includes(l.scope)) throw new ApiError(502, "Unexpected entry");
    return { id: l.id, scope: l.scope, targetId: l.targetId, targetName: orNull(l.targetName), reason: orNull(l.reason),
      engagedBy: l.engagedBy, engagedByName: orNull(l.engagedByName), engagedAt: l.engagedAt };
  });
}

export function createScopeStop(o: { cfg: Config; fetchImpl?: RequestOpts["fetchImpl"]; signal?: AbortSignal }) {
  const read = { cfg: o.cfg, fetchImpl: o.fetchImpl, signal: o.signal };

  async function list(): Promise<StopList> {
    const { status, body } = await apiFetch("/governance/scope-stop", { ...read, raw: true }) as { status: number; body: unknown };
    if (status === 404) return "off";
    if (status !== 200) throw new ApiError(status, "No list");
    return readLatches(body);
  }

  /** To choose from. `complete` is false when a part is missing; the whole team can be stopped without any list. */
  async function choices(path: string, scope: StopScope): Promise<{ rows: StopTarget[]; complete: boolean }> {
    try {
      const body = await apiFetch(path, read);
      if (!Array.isArray(body)) return { rows: [], complete: false };
      const rows = body.filter((r: any) => text(r?.id)).map((r: any) => ({ scope, id: r.id, name: text(r.name) ? r.name : r.id }));
      return { rows, complete: body.length < LIST_CAP };
    } catch { return { rows: [], complete: false }; }
  }
  const companies = () => choices("/companies", "company");
  const agents = (companyId: string) => choices(`/companies/${encodeURIComponent(companyId)}/agents`, "agent");

  /** Not tied to the page: closing it must not cut a stop that is on its way. */
  async function change(kind: "stop" | "release", target: StopTarget, reason?: string): Promise<ChangeResult> {
    let answer: { status: number; body: any };
    try {
      answer = await apiFetch(`/governance/scope-stop${kind === "release" ? "/release" : ""}`, {
        cfg: o.cfg, fetchImpl: o.fetchImpl, method: "POST", raw: true,
        body: { scope: target.scope, ...(target.scope === "tenant" ? {} : { id: target.id }), ...(reason ? { reason } : {}) },
      });
    } catch { return { kind: "unclear" }; }
    const { status, body } = answer;
    if (status >= 400 && status < 500 && status !== 408) {
      return { kind: "refused", reason: text(body?.error) ? body.error : text(body?.message) ? body.message : String(status), body };
    }
    if (status !== 200 || body?.scope !== target.scope) return { kind: "unclear" };
    if (kind === "release") return body.success === true && ids(body.released) ? { kind: "released", count: body.released.length } : { kind: "unclear" };
    return text(body.latchId) && ids(body.stopped) && ids(body.failed)
      ? { kind: "stopped", stopped: body.stopped.length, failed: body.failed.length } : { kind: "unclear" };
  }
  return { list, companies, agents, change };
}
