/**
 * Company panel state (zustand, K9). Framework-free on purpose: the store is a
 * vanilla zustand store driven by an injected PanelApi, so it is unit-tested
 * with a fake transport and React only subscribes to it.
 *
 * Freshness: every mutation is followed by a refresh, and the daemon's
 * `/v1/events` stream (company.changed, agent.status, routine.executed)
 * (plus task.changed) schedules a debounced refresh while the panel is active. A dropped stream
 * reconnects with backoff until the panel is stopped.
 */
import { createStore, type StoreApi } from "zustand/vanilla";
import { DaemonError, type DaemonErrorCode, type DaemonModels, type StreamEvent } from "../daemon-client";
import type { AgentPatch, EventSubscription, Findings, PanelApi } from "./api";
import {
  WORKER_ENGINES, buildHireRequest, displayNote, FINDINGS_ROLES, toCompanies, toConversationRefs, toHireResult, toPanel, toPanelEvent, toSkills, toTasks, toApprovals, toTaskEvents,
  type ApprovalView, type TaskEventView, type CompanyRef, type ConversationRef, type HireForm, type HireResultView, type PanelView, type SkillView, type TaskView,
} from "./map";

export interface PanelError { code: DaemonErrorCode; message: string }

export type RoutineResult = { outcome: string; note: string | null } | { error: PanelError };

export interface PanelData {
  phase: "idle" | "loading" | "offline" | "no-company" | "ready" | "error";
  error: PanelError | null;
  companies: CompanyRef[];
  companyId: string | null;
  panel: PanelView | null;
  models: DaemonModels | null;
  modelsError: PanelError | null;
  selectedAgentId: string | null;
  agentBusy: Record<string, boolean>;
  agentError: Record<string, PanelError>;
  routineBusy: Record<string, boolean>;
  routineResult: Record<string, RoutineResult>;
  createBusy: boolean;
  createError: PanelError | null;
  hireBusy: boolean;
  hireError: PanelError | null;
  hireResult: HireResultView | null;
  wizardOpen: boolean;
  findingsRole: string;
  findings: Findings | null;
  findingsError: PanelError | null;
  /** All of the company's tasks, newest first. */
  tasks: TaskView[];
  workerControls: boolean;
  workerRuns: Record<string, string>;
  workerStops: Record<string, boolean>;
  guideTasks: boolean;
  review: TaskReview | null;
  guidedTask: string | null;
  tasksError: PanelError | null;
  taskBusy: Record<string, boolean>;
  taskError: Record<string, PanelError>;
  createTaskBusy: boolean;
  createTaskError: PanelError | null;
  budgetBusy: boolean;
  budgetError: PanelError | null;
  /** The selected agent's conversations, newest first. */
  agentChats: ConversationRef[];
  chatBusy: boolean;
  chatError: PanelError | null;
  /** Installed SKILL.md skills (plan 5.3); null until loaded. */
  skills: SkillView[] | null;
  skillsError: PanelError | null;
  /** CLI employees' pending approvals (plan 3.1). */
  approvals: ApprovalView[];
  approvalBusy: Record<string, boolean>;
  approvalError: PanelError | null;
  /** Events of tasks the user opened, by task id. */
  taskEvents: Record<string, TaskEventView[]>;
  workerBusy: boolean;
  workerError: PanelError | null;
  /** True while an event subscription is open. */
  live: boolean;
}

export interface NewTask { title: string; body?: string; assignee?: string | null }

export interface PanelActions {
  start(): void;
  stop(): void;
  refresh(): Promise<void>;
  selectCompany(id: string): Promise<void>;
  createAndHire(company: { name: string; mission?: string }, form: HireForm): Promise<boolean>;
  hire(form: HireForm): Promise<boolean>;
  setWizardOpen(open: boolean): void;
  dismissHireResult(): void;
  selectAgent(id: string | null): void;
  updateAgent(id: string, patch: AgentPatch): Promise<boolean>;
  runRoutine(id: string): Promise<void>;
  setFindingsRole(role: string): Promise<void>;
  loadModels(): Promise<void>;
  loadSkills(): Promise<void>;
  decideApproval(id: string, decision: "allow" | "reject"): Promise<void>;
  loadTaskEvents(taskId: string): Promise<void>;
  hireWorker(input: { engine: string; workdir: string; name?: string; approvalPolicy: string }): Promise<boolean>;
  setAgentSkills(agentId: string, skills: string[]): Promise<boolean>;
  setCompanyBudget(usd: number | null): Promise<boolean>;
  createTask(task: NewTask): Promise<boolean>;
  stopWorker(task: TaskView): Promise<void>;
  reviewTask(id: string | null): void;
  runTask(id: string, reviewed?: TaskReview): Promise<void>;
  setTaskStatus(id: string, status: "OPEN" | "CANCELLED"): Promise<void>;
  /** Open the agent's conversation in the chat surface: the given one, or a new one. */
  chatWithAgent(agentId: string, conversationId?: string): Promise<boolean>;
}

export type PanelState = PanelData & PanelActions;
export type PanelStore = StoreApi<PanelState>;

export interface PanelTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface PanelStoreOptions {
  canReview?: () => boolean;
  timers?: PanelTimers;
  /** Debounce for event-driven refreshes. */
  refreshDelayMs?: number;
  /** First reconnect delay; doubles up to `reconnectMaxMs`. */
  reconnectMs?: number;
  reconnectMaxMs?: number;
  /** Seed state (tests / server-rendered previews; zustand's server snapshot is the initial state). */
  initial?: Partial<PanelData>;
  /** Show a daemon conversation in the chat surface (the shell owns it). */
  openConversation?: (conversationId: string) => void;
  /** The panel made this conversation: the shell writes down whose it is, before anything else is done with it. */
  made?: (conversationId: string) => void;
  /** Those of an agent's conversations that the signed-in account may see. */
  mine?: (chats: ConversationRef[]) => ConversationRef[];
}

export function toPanelError(error: unknown): PanelError {
  if (error instanceof DaemonError) return { code: error.code, message: error.message };
  return { code: "unknown", message: String(error instanceof Error ? error.message : error).slice(0, 300) };
}

export function managedWorker(s: PanelData, task: TaskView | undefined) {
  if (!s.workerControls || !task || s.companyId !== s.panel?.company.id) return undefined;
  return s.panel.agents.find(a => a.id === task.assigneeAgentId && WORKER_ENGINES.some(engine => engine === a.engine));
}

function needsReview(s: PanelData, id: string) {
  return s.guideTasks || Boolean(managedWorker(s, s.tasks.find(t => t.id === id)));
}

// A local review of the visible strategy, never an execution grant.
export interface TaskReview { id: string; snapshot: string }
export function taskSnapshot(s: PanelData, id: string): string | null {
  const task = s.tasks.find(t => t.id === id);
  const agent = s.panel?.agents.find(a => a.id === task?.assigneeAgentId);
  if (s.phase !== "ready" || !s.companyId || s.companyId !== s.panel?.company.id ||
      s.tasksError || !task || task.status !== "OPEN" || !agent || s.taskBusy[id] || s.workerStops[id]) return null;
  return JSON.stringify([s.companyId, s.panel.company.mission, task.id, task.title, task.body, task.updatedAt,
    agent.id, agent.name, agent.role, agent.provider, agent.model, agent.engine, agent.effort, agent.workdir,
    agent.skills, agent.approvalPolicy]);
}

const initial = (): PanelData => ({
  phase: "idle", error: null, companies: [], companyId: null, panel: null, models: null, modelsError: null,
  selectedAgentId: null, agentBusy: {}, agentError: {}, routineBusy: {}, routineResult: {},
  createBusy: false, createError: null, hireBusy: false, hireError: null, hireResult: null, wizardOpen: false,
  findingsRole: FINDINGS_ROLES[0], findings: null, findingsError: null,
  workerControls: false, workerRuns: {}, workerStops: {},
  guideTasks: false, review: null, guidedTask: null,
  tasks: [], tasksError: null, taskBusy: {}, taskError: {}, createTaskBusy: false, createTaskError: null,
  budgetBusy: false, budgetError: null, agentChats: [], chatBusy: false, chatError: null, skills: null, skillsError: null,
  approvals: [], approvalBusy: {}, approvalError: null, taskEvents: {}, workerBusy: false, workerError: null, live: false,
});

const without = <T>(map: Record<string, T>, key: string): Record<string, T> => {
  const next = { ...map };
  delete next[key];
  return next;
};

export function createPanelStore(api: PanelApi, options: PanelStoreOptions = {}): PanelStore {
  const timers: PanelTimers = options.timers ?? {
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (h) => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>),
  };
  const refreshDelay = options.refreshDelayMs ?? 300;
  const reconnectBase = options.reconnectMs ?? 2000;
  const reconnectMax = options.reconnectMaxMs ?? 30000;

  let active = false;
  // A stale refresh must never restore an answered or stopped question.
  const consumed = new Set<string>();
  const uncertain = new Set<string>();
  let loadSeq = 0;
  let skillsSeq = 0;
  let subscription: EventSubscription | null = null;
  let refreshTimer: unknown = null;
  let reconnectTimer: unknown = null;
  let reconnectDelay = reconnectBase;

  let generation = 0;
  const store = createStore<PanelState>()((set, get) => {
    const scheduleRefresh = () => {
      if (!active) return;
      if (refreshTimer !== null) timers.clearTimeout(refreshTimer);
      refreshTimer = timers.setTimeout(() => { refreshTimer = null; void get().refresh(); }, refreshDelay);
    };

    const onEvent = ({ event, data }: StreamEvent) => {
      reconnectDelay = reconnectBase;
      const e = toPanelEvent(event, data);
      if (e.kind === "other") return;
      if (e.kind === "company" && get().skills) void get().loadSkills(); // e.g. a skill was revoked
      if (e.kind === "agent") {
        // Show the new state at once; the refresh brings the rest (usage, model).
        const panel = get().panel;
        if (panel?.agents.some(a => a.id === e.agentId)) {
          const patch = (a: PanelView["agents"][number]) => a.id !== e.agentId ? a
            : { ...a, status: e.status, setupNeeded: e.status === "error", ...(e.status === "error" ? { provider: null, model: null } : {}) };
          set({ panel: { ...panel, agents: panel.agents.map(patch), rows: panel.rows.map(r => ({ ...r, agent: patch(r.agent) })) } });
        }
      }
      scheduleRefresh();
    };

    const subscribe = () => {
      if (!active || subscription) return;
      const sub = api.events(onEvent);
      subscription = sub;
      set({ live: true });
      void sub.done.then((reply) => {
        if (subscription !== sub) return;
        subscription = null;
        set({ live: false, approvals: [] });
        if (!active || reply.status === 499) return;
        // Daemon restarted or went away: try again, and resync once back.
        reconnectTimer = timers.setTimeout(() => {
          reconnectTimer = null;
          if (!active) return;
          subscribe();
          void get().refresh();
        }, reconnectDelay);
        reconnectDelay = Math.min(reconnectDelay * 2, reconnectMax);
      });
    };

    const loadFindings = async (companyId: string, panel: PanelView | null, seq: number) => {
      const role = get().findingsRole;
      if (!panel?.agents.some(a => a.role === role)) {
        if (seq === loadSeq) set({ findings: null, findingsError: null });
        return;
      }
      try {
        const findings = await api.findings(companyId, role);
        if (seq === loadSeq && get().findingsRole === role) set({ findings, findingsError: null });
      } catch (error) {
        if (seq === loadSeq) set({ findingsError: toPanelError(error) });
      }
    };

    const loadTasks = async (companyId: string, seq: number) => {
      try {
        const tasks = toTasks(await api.tasks(companyId));
        if (seq === loadSeq) set({ tasks, tasksError: null });
      } catch (error) {
        if (seq === loadSeq) set({ tasksError: toPanelError(error) });
      }
    };

    const loadApprovals = async (companyId: string, seq: number) => {
      try {
        const approvals = toApprovals(await api.approvals(companyId), companyId).filter(a => !consumed.has(a.id));
        if (active && get().live && seq === loadSeq) set({ approvals, approvalError: null });
      } catch (error) {
        // An older daemon has no approval routes: no queue to show.
        if (seq === loadSeq) set({ approvals: [], approvalError: toPanelError(error).code === "not-found" ? null : toPanelError(error) });
      }
    };

    let chatsSeq = 0;
    const loadAgentChats = async (agentId: string | null) => {
      const seq = ++chatsSeq;
      if (!agentId) { set({ agentChats: [], chatError: null }); return; }
      try {
        const chats = toConversationRefs(await api.agentConversations(agentId));
        if (seq === chatsSeq && get().selectedAgentId === agentId) set({ agentChats: options.mine?.(chats) ?? chats });
      } catch (error) {
        if (seq === chatsSeq) set({ chatError: toPanelError(error) });
      }
    };

    return {
      ...initial(),
      ...options.initial,

      start() {
        if (active) return;
        active = true;
        reconnectDelay = reconnectBase;
        if (get().phase === "idle") set({ phase: "loading" });
        subscribe();
        void get().refresh();
        // Keys and local models change outside the app (`braavo keys add`, a pull): re-read on entry.
        void get().loadModels();
        // Skills are folders on disk the user edits outside the app: re-read on entry too.
        void get().loadSkills();
      },

      stop() {
        active = false;
        generation++;
        if (get().guideTasks || get().workerControls) loadSeq++;
        set({ review: null });
        if (refreshTimer !== null) { timers.clearTimeout(refreshTimer); refreshTimer = null; }
        if (reconnectTimer !== null) { timers.clearTimeout(reconnectTimer); reconnectTimer = null; }
        const sub = subscription;
        subscription = null;
        set({ live: false, approvals: [] });
        if (sub) void sub.close();
      },

      async refresh() {
        const seq = ++loadSeq;
        try {
          const companies = toCompanies(await api.companies());
          if (seq !== loadSeq) return;
          if (!companies.length) {
            set({ approvals: [], review: null, guidedTask: null, tasks: [], phase: "no-company", error: null, companies, companyId: null, panel: null, selectedAgentId: null });
            return;
          }
          const current = get().companyId;
          const companyId = companies.some(c => c.id === current) ? current! : companies[0].id;
          const panel = toPanel(await api.panel(companyId));
          if (seq !== loadSeq) return;
          if (!panel) throw new DaemonError(0, "unknown", "the daemon sent an unreadable panel");
          const selected = get().selectedAgentId;
          set({
            ...(companyId !== current ? { approvals: [], review: null, guidedTask: null, tasks: [] } : {}),
            phase: "ready", error: null, companies, companyId, panel,
            selectedAgentId: selected && panel.agents.some(a => a.id === selected) ? selected : null,
            // A company with nobody hired yet opens on the wizard.
            wizardOpen: get().wizardOpen || panel.agents.length === 0,
          });
          await Promise.all([loadFindings(companyId, panel, seq), loadTasks(companyId, seq), loadAgentChats(get().selectedAgentId), loadApprovals(companyId, seq)]);
          // Keep the opened tasks' event lists current (a CLI employee may still be working).
          await Promise.all(Object.keys(get().taskEvents).map(taskId => get().loadTaskEvents(taskId)));
        } catch (error) {
          if (seq !== loadSeq) return;
          const e = toPanelError(error);
          set({ phase: e.code === "not-running" ? "offline" : "error", error: e });
        }
      },

      async selectCompany(id) {
        if (id === get().companyId) return;
        set({ approvals: [], review: null, guidedTask: null, companyId: id, selectedAgentId: null, findings: null, hireResult: null, wizardOpen: false, tasks: [], agentChats: [] });
        await get().refresh();
      },

      async createAndHire(company, form) {
        const name = company.name.trim();
        if (!name) { set({ createError: { code: "invalid", message: "name is required" } }); return false; }
        set({ createBusy: true, createError: null, hireError: null });
        let companyId: string;
        try {
          const created = (await api.createCompany({ name, ...(company.mission?.trim() ? { mission: company.mission.trim() } : {}) })) as { company?: { id?: unknown } };
          if (typeof created?.company?.id !== "string") throw new DaemonError(0, "unknown", "the daemon did not return a company id");
          companyId = created.company.id;
        } catch (error) {
          set({ createBusy: false, createError: toPanelError(error) });
          return false;
        }
        set({ approvals: [], review: null, guidedTask: null, tasks: [], createBusy: false, companyId, wizardOpen: true });
        const ok = await get().hire(form);
        if (!ok) await get().refresh();
        return ok;
      },

      async hire(form) {
        const companyId = get().companyId;
        if (!companyId) return false;
        set({ hireBusy: true, hireError: null });
        try {
          const result = toHireResult(await api.hire(companyId, buildHireRequest(form)));
          set({ hireBusy: false, hireResult: result, wizardOpen: false });
          await get().refresh();
          return true;
        } catch (error) {
          set({ hireBusy: false, hireError: toPanelError(error) });
          return false;
        }
      },

      setWizardOpen(open) { set({ wizardOpen: open, hireError: null }); },
      dismissHireResult() { set({ hireResult: null }); },
      selectAgent(id) {
        set({ selectedAgentId: id, agentChats: [], chatError: null });
        void loadAgentChats(id);
      },

      async updateAgent(id, patch) {
        set(s => ({ agentBusy: { ...s.agentBusy, [id]: true }, agentError: without(s.agentError, id) }));
        try {
          await api.updateAgent(id, patch);
          set(s => ({ agentBusy: without(s.agentBusy, id) }));
          await get().refresh();
          return true;
        } catch (error) {
          set(s => ({ agentBusy: without(s.agentBusy, id), agentError: { ...s.agentError, [id]: toPanelError(error) } }));
          return false;
        }
      },

      async runRoutine(id) {
        if (get().routineBusy[id]) return;
        set(s => ({ routineBusy: { ...s.routineBusy, [id]: true }, routineResult: without(s.routineResult, id) }));
        let result: RoutineResult;
        try {
          const r = await api.runRoutine(id);
          result = { outcome: typeof r?.outcome === "string" ? r.outcome : "unknown", note: displayNote(r?.note) };
        } catch (error) {
          result = { error: toPanelError(error) };
        }
        set(s => ({ routineBusy: without(s.routineBusy, id), routineResult: { ...s.routineResult, [id]: result } }));
        await get().refresh();
      },

      async setFindingsRole(role) {
        set({ findingsRole: role, findings: null, findingsError: null });
        const { companyId, panel } = get();
        if (companyId) await loadFindings(companyId, panel, loadSeq);
      },

      async setCompanyBudget(usd) {
        const companyId = get().companyId;
        if (!companyId) return false;
        set({ budgetBusy: true, budgetError: null });
        try {
          await api.setCompanyBudget(companyId, usd);
          set({ budgetBusy: false });
          await get().refresh();
          return true;
        } catch (error) {
          set({ budgetBusy: false, budgetError: toPanelError(error) });
          return false;
        }
      },

      async createTask(task) {
        const companyId = get().companyId;
        const title = task.title.trim();
        if (!companyId) return false;
        if (!title) { set({ createTaskError: { code: "invalid", message: "title is required" } }); return false; }
        set({ createTaskBusy: true, createTaskError: null });
        try {
          await api.createTask(companyId, { title, ...(task.body?.trim() ? { body: task.body.trim() } : {}), assignee: task.assignee ?? null });
          set({ createTaskBusy: false });
          await get().refresh();
          return true;
        } catch (error) {
          set({ createTaskBusy: false, createTaskError: toPanelError(error) });
          return false;
        }
      },

      reviewTask(id) {
        const snapshot = active && options.canReview?.() !== false && id && needsReview(get(), id) ? taskSnapshot(get(), id) : null;
        set({ review: id && snapshot ? { id, snapshot } : null });
      },

      async runTask(id, reviewed) {
        const epoch = generation;
        const { review, companyId } = get();
        const worker = managedWorker(get(), get().tasks.find(t => t.id === id));
        const guideTasks = needsReview(get(), id);
        if (get().workerControls) {
          const s = get();
          const task = s.tasks.find(t => t.id === id);
          const agent = s.panel?.agents.find(a => a.id === task?.assigneeAgentId);
          if (!active || options.canReview?.() === false || s.companyId !== s.panel?.company.id ||
              s.phase !== "ready" || s.tasksError || s.workerStops[id] || !agent?.engineDeclared || (!worker && agent.engine !== "native") ||
              task?.status !== "OPEN" || (reviewed && !guideTasks)) return;
        }
        if (get().taskBusy[id]) return;
        if (guideTasks && (!active || options.canReview?.() === false || !reviewed || reviewed !== review || reviewed.id !== id ||
            reviewed.snapshot !== taskSnapshot(get(), id))) return;
        set(s => ({ review: null,
          ...(worker ? { workerRuns: { ...s.workerRuns, [id]: worker.id } } : {}),
          taskBusy: { ...s.taskBusy, [id]: true }, taskError: without(s.taskError, id) }));
        try {
          await api.runTask(id);
          // An acknowledged mutation makes the old row unsafe until the next readback.
          set(s => ({ taskBusy: without(s.taskBusy, id), workerRuns: without(s.workerRuns, id),
            ...(guideTasks && companyId === s.companyId ? { tasks: s.tasks.filter(t => t.id !== id) } : {}),
            ...(guideTasks && epoch === generation && active && companyId === s.companyId ? { guidedTask: id } : {}) }));
        } catch (error) {
          set(s => ({ taskBusy: without(s.taskBusy, id), workerRuns: without(s.workerRuns, id),
            ...(epoch === generation && companyId === s.companyId ? { taskError: { ...s.taskError, [id]: toPanelError(error) } } : {}) }));
        }
        if (!guideTasks || (active && get().companyId === companyId)) await get().refresh();
      },

      // The daemon holds POST /run until exit. Its task-scoped cancellation must
      // remain available during that request, even before a RUNNING event.
      async stopWorker(task) {
        const s = get();
        const worker = managedWorker(s, task);
        const { id } = task;
        if (!active || options.canReview?.() === false || s.phase !== "ready" || !worker ||
            s.tasksError || !s.tasks.includes(task) || s.workerStops[id] ||
            !(task.status === "RUNNING" || (task.status === "OPEN" && s.workerRuns[id] === worker.id))) return;
        for (const a of s.approvals) if (a.taskId === id) consumed.add(a.id);
        set({ approvals: s.approvals.filter(a => a.taskId !== id), workerStops: { ...s.workerStops, [id]: true }, taskError: without(s.taskError, id) });
        try {
          await api.updateTask(id, { status: "CANCELLED" });
        } catch (error) {
          if (get().companyId === s.companyId) set(now => ({ taskError: { ...now.taskError, [id]: toPanelError(error) } }));
        } finally {
          if (active && get().companyId === s.companyId) await get().refresh();
          set(now => ({ workerStops: without(now.workerStops, id) }));
        }
      },

      async setTaskStatus(id, status) {
        if (get().workerControls && (!active || get().tasksError || get().phase !== "ready" ||
            get().companyId !== get().panel?.company.id || get().workerStops[id] || get().workerRuns[id])) return;
        if (get().guideTasks && get().taskBusy[id]) return;
        if (get().review?.id === id) set({ review: null });
        if (status === "OPEN" && get().guidedTask === id) set({ guidedTask: null });
        set(s => ({ taskBusy: { ...s.taskBusy, [id]: true }, taskError: without(s.taskError, id) }));
        try {
          await api.updateTask(id, { status });
          set(s => ({ taskBusy: without(s.taskBusy, id), ...(needsReview(s, id) ? { tasks: s.tasks.filter(t => t.id !== id) } : {}) }));
        }
        catch (error) { set(s => ({ taskBusy: without(s.taskBusy, id), taskError: { ...s.taskError, [id]: toPanelError(error) } })); }
        await get().refresh();
      },

      async chatWithAgent(agentId, conversationId) {
        if (!options.openConversation || get().chatBusy) return false;
        set({ chatBusy: true, chatError: null });
        try {
          let id = conversationId;
          if (!id) {
            const created = (await api.createAgentConversation(agentId)) as { conversation?: { id?: unknown } };
            if (typeof created?.conversation?.id !== "string") throw new DaemonError(0, "unknown", "the daemon did not return a conversation id");
            id = created.conversation.id;
            options.made?.(id);
          }
          set({ chatBusy: false });
          options.openConversation(id);
          return true;
        } catch (error) {
          set({ chatBusy: false, chatError: toPanelError(error) });
          return false;
        }
      },

      async decideApproval(id, decision) {
        const s = get();
        const question = s.approvals.find(a => a.id === id);
        const task = s.tasks.find(t => t.id === question?.taskId);
        const agent = s.panel?.agents.find(a => a.id === question?.agentId);
        if (!active || !s.live || options.canReview?.() === false || s.phase !== "ready" ||
            !s.companyId || s.companyId !== s.panel?.company.id || s.tasksError || !question ||
            !task || task.status !== "RUNNING" || s.workerStops[task.id] || !agent ||
            agent.id !== task.assigneeAgentId || !WORKER_ENGINES.some(engine => engine === agent.engine) ||
            s.approvalBusy[id] || consumed.has(id) || (decision === "allow" && uncertain.has(id))) return;
        const epoch = generation;
        set({ approvalBusy: { ...s.approvalBusy, [id]: true }, approvalError: null });
        let managedRefusal = false;
        try {
          await api.decideApproval(id, decision);
          consumed.add(id);
        }
        catch (error) {
          // ENT-11: a managed computer refuses an allow from here for certain. The question still waits and can be rejected.
          managedRefusal = error instanceof DaemonError && error.code === "managed_approval";
          // Never retry an uncertain allow. A new pending read may still be rejected explicitly.
          if (!managedRefusal) uncertain.add(id);
          if (active && generation === epoch && get().companyId === s.companyId) set({ approvalError: toPanelError(error) });
        } finally {
          set(now => ({ approvalBusy: without(now.approvalBusy, id), approvals: managedRefusal ? now.approvals : now.approvals.filter(a => a.id !== id) }));
        }
        if (active && generation === epoch && get().companyId === s.companyId && !get().approvalError) await get().refresh();
      },

      async loadTaskEvents(taskId) {
        try {
          const events = toTaskEvents(await api.taskEvents(taskId));
          set(s => ({ taskEvents: { ...s.taskEvents, [taskId]: events } }));
        } catch { set(s => ({ taskEvents: { ...s.taskEvents, [taskId]: [] } })); }
      },

      async hireWorker(input) {
        const companyId = get().companyId;
        if (!companyId) return false;
        set({ workerBusy: true, workerError: null });
        try {
          await api.hireWorker(companyId, input);
          set({ workerBusy: false });
          await get().refresh();
          return true;
        } catch (error) {
          set({ workerBusy: false, workerError: toPanelError(error) });
          return false;
        }
      },

      async loadSkills() {
        const seq = ++skillsSeq;
        try {
          const skills = toSkills(await api.skills());
          if (seq === skillsSeq) set({ skills, skillsError: null });
        } catch (error) { if (seq === skillsSeq) set({ skillsError: toPanelError(error) }); }
      },

      async setAgentSkills(agentId, skills) {
        set(s => ({ agentBusy: { ...s.agentBusy, [agentId]: true }, agentError: without(s.agentError, agentId) }));
        try {
          await api.setAgentSkills(agentId, skills);
          set(s => ({ agentBusy: without(s.agentBusy, agentId) }));
          await get().refresh();
          return true;
        } catch (error) {
          set(s => ({ agentBusy: without(s.agentBusy, agentId), agentError: { ...s.agentError, [agentId]: toPanelError(error) } }));
          void get().loadSkills(); // the list may be older than the folders
          return false;
        }
      },

      async loadModels() {
        try { set({ models: await api.models(), modelsError: null }); }
        catch (error) { set({ modelsError: toPanelError(error) }); }
      },
    };
  });
  store.subscribe((state, previous) => {
    if (state.companyId !== previous.companyId) generation++;
    if (state.review && state.review.snapshot !== taskSnapshot(state, state.review.id)) {
      store.setState({ review: null });
    }
  });
  return store;
}
