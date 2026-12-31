/**
 * Company panel (plan 2.5, D1/D2) — pure mappers from the daemon's raw JSON to
 * display-ready views. Same rule as company.ts: never invent a value. A field
 * the daemon did not send stays null and the view says so.
 *
 * Display rule: an agent in `error`
 * has no usable model yet. Its stored provider/model is a placeholder from the
 * hire step, so the view marks it `setupNeeded` and never presents it as the
 * agent's model.
 */

export const TEMPLATE_IDS = [
  "ceo", "market-analyst", "content-social", "customer-voice", "finance-tracker", "tech-lead", "release-tracker",
] as const;
export type TemplateId = (typeof TEMPLATE_IDS)[number];

/** Routine keys that need URLs (`needsUrls`), as the daemon's hire request names them. */
export const URL_KEYS = { competitors: "market-analyst/watch-competitors", releases: "release-tracker/watch-releases" } as const;

/** Roles whose routines append to `memory/<companyId>/findings/<role>.md`. */
export const FINDINGS_ROLES = ["market-analyst", "release-tracker"] as const;

export type AgentStatus = "idle" | "running" | "error" | "paused" | "unknown";
/** Efforts the agent card offers; null = the model's default. */
export const EFFORT_CHOICES = [null, "low", "medium", "high"] as const;

export interface MonthUsage { inputTokens: number; outputTokens: number; usd: number; runs: number }

export interface AgentView {
  id: string;
  name: string;
  role: string;
  title: string | null;
  /** Null when the agent needs setup: the stored value is only a placeholder. */
  provider: string | null;
  model: string | null;
  effort: string | null;
  status: AgentStatus;
  setupNeeded: boolean;
  reportsToAgentId: string | null;
  budgetUsdMonthly: number | null;
  /** Share of the monthly budget used (1 = used up); null without a budget. */
  budgetRatio: number | null;
  /** SKILL.md skills the agent uses, in order (plan 5.3). */
  skills: string[];
  /** "native" (a model through the daemon) or a CLI employee engine (plan 3.1). */
  engine: string;
  engineDeclared: boolean;
  workdir: string | null;
  approvalPolicy: "ask" | "edits" | "readonly";
  month: MonthUsage;
}

export interface OrgRow { agent: AgentView; depth: number }

export interface RoutineView {
  id: string;
  name: string;
  agentId: string;
  agentName: string | null;
  rrule: string;
  timezone: string;
  enabled: boolean;
  nextFireAt: string | null;
  preflight: string;
  last: { at: string | null; outcome: string; note: string | null } | null;
}

export interface ActivityView { actor: string; verb: string; summary: string; at: string }

export const TASK_STATUSES = ["OPEN", "RUNNING", "DONE", "FAILED", "CANCELLED"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number] | "UNKNOWN";

export interface TaskView {
  id: string;
  title: string;
  body: string;
  status: TaskStatus;
  assigneeAgentId: string | null;
  /** Why it waits or failed, as the daemon wrote it. */
  note: string | null;
  /** The answer of a finished task. */
  result: string | null;
  conversationId: string | null;
  updatedAt: string | null;
}

export interface TaskCounts { open: number; running: number; done: number; failed: number }

// ── CLI employees (plan 3.1) ─────────────────────────────────────────────────

export const WORKER_ENGINES = ["claude-code", "codex", "gemini"] as const;
/** What can be hired. No codex yet (MAL-10: the daemon refuses it); one hired before stays an employee. */
export const HIRE_ENGINES = WORKER_ENGINES.filter(engine => engine !== "codex");
export const APPROVAL_POLICIES = ["ask", "edits", "readonly"] as const;

export interface ApprovalView { id: string; agentId: string | null; taskId: string | null; title: string; tool: string; paths: string[]; createdAt: string | null }

export function toApprovals(raw: unknown, companyId?: string): ApprovalView[] {
  const rows = list(obj(raw).approvals).map(obj);
  return rows.filter(a => companyId === undefined
    ? str(a.id) && (a.status === undefined || a.status === "pending")
    : a.company_id === companyId && a.status === "pending" && str(a.task_id) && str(a.agent_id) &&
      /^ap_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(str(a.id)) &&
      rows.filter(row => row.id === a.id).length === 1).map(a => ({
    id: str(a.id), agentId: strOrNull(a.agent_id), taskId: strOrNull(a.task_id), title: str(a.title) || str(a.tool),
    tool: str(a.tool) || "other", paths: list(a.paths).map(str).filter(Boolean), createdAt: strOrNull(a.created_at),
  }));
}

/** Who settled a managed permission (CLI daemon, ENT-11). `phone` carries the paired session label; `org` is a decision the daemon accepted with the organization's signature. */
export type DecisionSourceView = { kind: "policy" | "local" | "org" | "timeout" | "stop" | "unverified" } | { kind: "phone"; session: string };

/**
 * Daemon `source` → display value. Display only: this never grants anything and is no proof of a platform-signed
 * authority. An absent value (older daemon) stays null; anything unrecognised shows as unverified, never guessed.
 */
export function toDecisionSource(v: unknown): DecisionSourceView | null {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string") return { kind: "unverified" };
  if (v === "policy" || v === "local" || v === "timeout" || v === "stop" || v === "unverified") return { kind: v };
  if (/^org:[A-Za-z0-9_-]{8,64}$/.test(v)) return { kind: "org" };
  const m = /^phone:([A-Za-z0-9_-]{1,8})$/.exec(v);
  return m ? { kind: "phone", session: m[1] } : { kind: "unverified" };
}

/**
 * A source that contradicts the event's own `by`/`decision` (timeout or stop that allowed, a person's `by` with a
 * rule/timeout/stop source, `by` naming timeout/stop with another source) cannot be the one that settled it: show it unverified.
 */
export function consistentSource(src: DecisionSourceView | null, decision: "allow" | "reject", by: string): DecisionSourceView | null {
  if (!src || src.kind === "unverified") return src;
  const k = src.kind;
  const bad =
    ((k === "timeout" || k === "stop") && (decision === "allow" || by !== k)) ||
    ((by === "timeout" || by === "stop") && k !== by) ||
    (by === "user" && k === "policy") ||
    (by === "policy" && (k === "local" || k === "phone" || k === "org") && decision === "allow") ||
    // Only an allow is ever signed; an allow the agent could not take is recorded as a policy reject.
    (k === "org" && decision === "reject" && by === "user");
  return bad ? { kind: "unverified" } : src;
}

/** Approval id as the daemon writes it; anything outside the id charset is dropped rather than shown. */
export function toApprovalId(v: unknown): string | null {
  return typeof v === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(v) ? v : null;
}

export type TaskEventView =
  | { seq: number; kind: "tool_call"; tool: string; title: string; paths: string[] }
  | { seq: number; kind: "tool_update"; status: string; text: string | null }
  | { seq: number; kind: "diff"; path: string; added: number; removed: number; isNew: boolean; newText: string }
  | { seq: number; kind: "permission"; tool: string; title: string; decision: "allow" | "reject"; by: string; source: DecisionSourceView | null; approvalId: string | null }
  | { seq: number; kind: "plan"; entries: Array<{ content: string; done: boolean }> }
  | { seq: number; kind: "message"; text: string };

/** Daemon task events → display rows; unknown kinds are dropped, never guessed. */
export function toTaskEvents(raw: unknown): TaskEventView[] {
  const out: TaskEventView[] = [];
  for (const e of list(obj(raw).events).map(obj)) {
    const seq = num(e.seq); const d = obj(e.data);
    switch (str(e.kind)) {
      case "tool_call": out.push({ seq, kind: "tool_call", tool: str(d.tool) || "other", title: str(d.title), paths: list(d.paths).map(str).filter(Boolean) }); break;
      case "tool_update": out.push({ seq, kind: "tool_update", status: str(d.status), text: strOrNull(d.text) }); break;
      case "diff": {
        const oldLines = typeof d.oldText === "string" ? d.oldText.split("\n").length : 0;
        const newLines = str(d.newText).split("\n").length;
        out.push({ seq, kind: "diff", path: str(d.path), added: newLines, removed: oldLines, isNew: d.oldText === null || d.oldText === undefined, newText: str(d.newText) });
        break;
      }
      case "permission": out.push({ seq, kind: "permission", tool: str(d.tool), title: str(d.title), decision: d.decision === "allow" ? "allow" : "reject", by: str(d.by), source: consistentSource(toDecisionSource(d.source), d.decision === "allow" ? "allow" : "reject", str(d.by)), approvalId: toApprovalId(d.approvalId) }); break;
      case "plan": out.push({ seq, kind: "plan", entries: list(d.entries).map(obj).map(x => ({ content: str(x.content), done: x.status === "completed" })) }); break;
      case "message": out.push({ seq, kind: "message", text: str(d.text) }); break;
    }
  }
  return out;
}

/** What the computer can prove about a skill from the registry (ENT-03); absent for the user's own skills. */
export interface SkillVerdict { verdict: "verified" | "changed" | "revoked" | "unchecked"; version: string; publisher: string }
export interface SkillView { name: string; description: string; source: "user" | "project"; community?: SkillVerdict }

const VERDICTS = ["verified", "changed", "revoked", "unchecked"] as const;
export function toSkills(raw: unknown): SkillView[] {
  // The daemon puts the verdict on the skill whose folder it checked. An older one sends none: then nothing is said.
  const toVerdict = (c: Record<string, unknown>): SkillVerdict => {
    const verdict = VERDICTS.find(v => v === c.verdict) ?? "unchecked";
    return { verdict, version: verdict === "verified" ? str(c.version) : "", publisher: verdict === "verified" ? str(c.publisher) : "" };
  };
  const skills: SkillView[] = list(obj(raw).skills).map(obj).filter(s => str(s.name)).map(s => ({
    name: str(s.name), description: str(s.description), source: s.source === "project" ? "project" : "user",
    ...(s.community ? { community: toVerdict(obj(s.community)) } : {}),
  }));
  // The daemon no longer offers a revoked skill; it is still named, so that it does not vanish without a word.
  for (const c of list(obj(raw).community).map(obj)) {
    const name = str(c.name);
    if (name && c.verdict === "revoked" && !skills.some(s => s.name === name)) skills.push({ name, description: "", source: "user", community: toVerdict(c) });
  }
  return skills;
}

export interface ConversationRef { id: string; title: string; createdAt?: string; updatedAt: string | null; messageCount: number }

export interface PanelView {
  company: { id: string; name: string; mission: string | null; monthlyBudgetUsd: number | null };
  agents: AgentView[];
  /** Org chart flattened pre-order (manager before reports) with depth. */
  rows: OrgRow[];
  routines: RoutineView[];
  /** Newest first, as the daemon sends it. */
  activity: ActivityView[];
  /** USD counts priced calls only; `unpricedCalls` are the rest (never guessed). */
  month: { inputTokens: number; outputTokens: number; usd: number; unpricedCalls: number; budgetRatio: number | null };
  tasks: TaskCounts;
}

export interface CompanyRef { id: string; name: string }

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const strOrNull = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
const numOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

const STATUSES = new Set<AgentStatus>(["idle", "running", "error", "paused"]);
export function toStatus(v: unknown): AgentStatus {
  return STATUSES.has(v as AgentStatus) ? (v as AgentStatus) : "unknown";
}

/**
 * Routine notes end with the absolute findings path (`… · /Users/…/market-analyst.md`);
 * the panel shows findings itself, so the path segment is dropped (as the phone does).
 */
export function displayNote(note: unknown): string | null {
  if (typeof note !== "string" || !note.trim()) return null;
  const kept = note.split(" · ").filter(part => !/^(\/|[A-Za-z]:\\)/.test(part.trim()));
  return kept.join(" · ").trim() || null;
}

export function toCompanies(raw: unknown): CompanyRef[] {
  return list(obj(raw).companies)
    .map(obj)
    .filter(c => str(c.id))
    .map(c => ({ id: str(c.id), name: str(c.name) || str(c.id) }));
}

export function toAgent(raw: unknown): AgentView | null {
  const a = obj(raw);
  const id = str(a.id);
  if (!id) return null;
  const status = toStatus(a.status);
  const setupNeeded = status === "error";
  const m = obj(a.month);
  return {
    id,
    name: str(a.name) || id,
    role: str(a.role),
    title: strOrNull(a.title),
    provider: setupNeeded ? null : strOrNull(a.provider),
    model: setupNeeded ? null : strOrNull(a.model),
    effort: strOrNull(a.effort),
    status,
    setupNeeded,
    reportsToAgentId: strOrNull(a.reportsToAgentId),
    budgetUsdMonthly: numOrNull(a.budgetUsdMonthly),
    budgetRatio: numOrNull(a.budgetRatio),
    skills: list(a.skills).map(str).filter(Boolean),
    engine: str(a.engine) || "native",
    engineDeclared: typeof a.engine === "string" && a.engine.length > 0,
    workdir: strOrNull(a.workdir),
    approvalPolicy: a.approvalPolicy === "edits" || a.approvalPolicy === "readonly" ? a.approvalPolicy : "ask",
    month: { inputTokens: num(m.inputTokens), outputTokens: num(m.outputTokens), usd: num(m.usd), runs: num(m.runs) },
  };
}

/**
 * Flatten the daemon's `tree` pre-order. Agents the tree does not mention (an
 * older daemon, a race with a hire) are appended as roots rather than hidden;
 * ids in the tree with no agent are skipped; a repeated id is shown once.
 */
export function flattenTree(tree: unknown, agents: AgentView[]): OrgRow[] {
  const byId = new Map(agents.map(a => [a.id, a]));
  const seen = new Set<string>();
  const rows: OrgRow[] = [];
  const walk = (nodes: unknown, depth: number) => {
    if (depth > 32) return;
    for (const n of list(nodes).map(obj)) {
      const id = str(n.id);
      const agent = byId.get(id);
      if (!agent || seen.has(id)) continue;
      seen.add(id);
      rows.push({ agent, depth });
      walk(n.children, depth + 1);
    }
  };
  walk(tree, 0);
  for (const a of agents) if (!seen.has(a.id)) rows.push({ agent: a, depth: 0 });
  return rows;
}

export function toPanel(raw: unknown): PanelView | null {
  const p = obj(raw);
  const c = obj(p.company);
  if (!str(c.id)) return null;
  const agents = list(p.agents).map(toAgent).filter((a): a is AgentView => a !== null);
  const names = new Map(agents.map(a => [a.id, a.name]));
  const routines: RoutineView[] = list(p.routines).map(obj).filter(r => str(r.id)).map(r => {
    const last = r.last && typeof r.last === "object" ? obj(r.last) : null;
    return {
      id: str(r.id),
      name: str(r.name) || str(r.id),
      agentId: str(r.agentId),
      agentName: names.get(str(r.agentId)) ?? null,
      rrule: str(r.rrule),
      timezone: str(r.timezone) || "UTC",
      enabled: r.enabled !== false,
      nextFireAt: strOrNull(r.nextFireAt),
      preflight: str(r.preflight) || "none",
      last: last ? { at: strOrNull(last.at), outcome: str(last.outcome) || "unknown", note: displayNote(last.note) } : null,
    };
  });
  const activity = list(p.activity).map(obj).map(a => ({ actor: str(a.actor), verb: str(a.verb), summary: str(a.summary), at: str(a.at) }));
  const m = obj(p.month);
  const tk = obj(p.tasks);
  return {
    company: { id: str(c.id), name: str(c.name) || str(c.id), mission: strOrNull(c.mission), monthlyBudgetUsd: numOrNull(c.monthlyBudgetUsd) },
    agents,
    rows: flattenTree(p.tree, agents),
    routines,
    activity,
    month: { inputTokens: num(m.inputTokens), outputTokens: num(m.outputTokens), usd: num(m.usd), unpricedCalls: num(m.unpricedCalls), budgetRatio: numOrNull(m.budgetRatio) },
    tasks: { open: num(tk.open), running: num(tk.running), done: num(tk.done), failed: num(tk.failed) },
  };
}

// ── tasks, budgets, agent conversations ──────────────────────────────────────

export function toTask(raw: unknown): TaskView | null {
  const t = obj(raw);
  const id = str(t.id);
  if (!id) return null;
  const status = (TASK_STATUSES as readonly string[]).includes(str(t.status)) ? (str(t.status) as TaskStatus) : "UNKNOWN";
  return {
    id,
    title: str(t.title) || id,
    body: str(t.body),
    status,
    // The list route sends store rows (snake_case); the panel summary sends camelCase.
    assigneeAgentId: strOrNull(t.assigneeAgentId) ?? strOrNull(t.assignee_agent_id),
    note: strOrNull(t.note),
    result: strOrNull(t.result),
    conversationId: strOrNull(t.conversationId) ?? strOrNull(t.conversation_id),
    updatedAt: strOrNull(t.updatedAt) ?? strOrNull(t.updated_at),
  };
}

export function toTasks(raw: unknown): TaskView[] {
  return list(obj(raw).tasks).map(toTask).filter((t): t is TaskView => t !== null);
}

export function toConversationRefs(raw: unknown): ConversationRef[] {
  return list(obj(raw).conversations).map(obj).filter(c => str(c.id)).map(c => ({
    id: str(c.id), title: str(c.title), ...(str(c.createdAt) ? { createdAt: str(c.createdAt) } : {}), updatedAt: strOrNull(c.updatedAt), messageCount: num(c.messageCount),
  }));
}

/**
 * A budget field's text → USD, null (no budget) or "invalid". Empty clears the
 * budget; the daemon caps agents at 100 000 and companies at 1 000 000.
 */
export function parseBudget(text: string, max: number): number | null | "invalid" {
  const s = text.trim().replace(/^\$/, "").replace(",", ".");
  if (!s) return null;
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return "invalid";
  const v = Number(s);
  return v <= max ? v : "invalid";
}

/** Budget meter level: ok below 80%, warn from 80%, over at 100% (the daemon pauses there). */
export function budgetLevel(ratio: number | null): "none" | "ok" | "warn" | "over" {
  if (ratio === null) return "none";
  return ratio >= 1 ? "over" : ratio >= 0.8 ? "warn" : "ok";
}

// ── hire wizard ──────────────────────────────────────────────────────────────

export const MAX_URLS = 20;

/** Split a textarea into http(s) URLs (one per line, or separated by spaces/commas). */
export function parseUrls(text: string): { urls: string[]; invalid: string[] } {
  const urls: string[] = [];
  const invalid: string[] = [];
  for (const token of text.split(/[\s,]+/).map(s => s.trim()).filter(Boolean)) {
    let ok = false;
    try {
      const u = new URL(token);
      ok = (u.protocol === "https:" || u.protocol === "http:") && Boolean(u.hostname);
    } catch { ok = false; }
    if (!ok) invalid.push(token);
    else if (!urls.includes(token)) urls.push(token);
  }
  return { urls: urls.slice(0, MAX_URLS), invalid };
}

export interface HireForm {
  templates: readonly string[];
  competitorUrls: string;
  releaseUrls: string;
  timezone: string;
  /** The app locale; the daemon names agents in tr or en. */
  appLocale: string;
}

export interface HireRequest {
  templates: "all" | string[];
  urls?: Record<string, string[]>;
  timezone?: string;
  locale: "tr" | "en";
}

export function buildHireRequest(form: HireForm): HireRequest {
  const chosen = TEMPLATE_IDS.filter(id => form.templates.includes(id));
  const urls: Record<string, string[]> = {};
  const competitors = parseUrls(form.competitorUrls).urls;
  const releases = parseUrls(form.releaseUrls).urls;
  if (chosen.includes("market-analyst") && competitors.length) urls[URL_KEYS.competitors] = competitors;
  if (chosen.includes("release-tracker") && releases.length) urls[URL_KEYS.releases] = releases;
  const timezone = form.timezone.trim();
  return {
    templates: chosen.length === TEMPLATE_IDS.length ? "all" : [...chosen],
    ...(Object.keys(urls).length ? { urls } : {}),
    ...(timezone ? { timezone } : {}),
    locale: form.appLocale === "tr" ? "tr" : "en",
  };
}

export interface SetupItem { agentId: string; agentName: string; reason: "setup-required" | "model-required" | string; provider: string | null }

export interface HireResultView {
  hired: AgentView[];
  routineCount: number;
  skipped: string[];
  needsSetup: SetupItem[];
  /** Routine keys (`market-analyst/watch-competitors`) still waiting for URLs. */
  needsUrls: string[];
}

export function toHireResult(raw: unknown): HireResultView {
  const r = obj(raw);
  const hired = list(r.agents).map(toAgent).filter((a): a is AgentView => a !== null);
  const names = new Map(hired.map(a => [a.id, a.name]));
  return {
    hired,
    routineCount: list(r.routines).length,
    skipped: list(r.skipped).map(str).filter(Boolean),
    needsSetup: list(r.needsSetup).map(obj).filter(n => str(n.agentId)).map(n => ({
      agentId: str(n.agentId),
      agentName: names.get(str(n.agentId)) ?? str(n.agentId),
      reason: str(n.reason) || "setup-required",
      provider: strOrNull(n.provider),
    })),
    needsUrls: list(r.needsUrls).map(str).filter(Boolean),
  };
}

/** The CLI command that fixes a missing key; provider ids are upper-case in the daemon. */
export function keysAddCommand(provider: string | null): string {
  return `braavo keys add ${provider ? provider.toLowerCase() : "<provider>"}`;
}
export const PULL_MODEL_COMMAND = "braavo models pull qwen3:8b";
export const SETUP_COMMAND = "braavo setup";

/** The template a hire-result routine key belongs to (for a localized label). */
export function urlKeyTemplate(key: string): TemplateId | null {
  const id = key.split("/")[0];
  return (TEMPLATE_IDS as readonly string[]).includes(id) ? (id as TemplateId) : null;
}

// ── events ───────────────────────────────────────────────────────────────────

export type PanelEvent =
  | { kind: "company"; companyId: string }
  | { kind: "agent"; agentId: string; status: AgentStatus }
  | { kind: "routine"; routineId: string; outcome: string }
  | { kind: "task"; taskId: string }
  | { kind: "approval"; approvalId: string }
  | { kind: "other" };

export function toPanelEvent(event: string, data: unknown): PanelEvent {
  const d = obj(data);
  const type = str(d.type) || event;
  if (type === "company.changed" && str(d.companyId)) return { kind: "company", companyId: str(d.companyId) };
  if (type === "agent.status" && str(d.agentId)) return { kind: "agent", agentId: str(d.agentId), status: toStatus(d.status) };
  if (type === "routine.executed" && str(d.routineId)) return { kind: "routine", routineId: str(d.routineId), outcome: str(d.outcome) };
  if ((type === "task.changed" || type === "task.event") && str(d.taskId)) return { kind: "task", taskId: str(d.taskId) };
  if ((type === "approval.requested" || type === "approval.decided") && str(d.approvalId)) return { kind: "approval", approvalId: str(d.approvalId) };
  return { kind: "other" };
}
