import { z } from "zod";
import { ApiError } from "./client";
import { formatUsd, type Translator } from "./i18n";
import { observedSources } from "./run-attribution";
import { buildConsent, isOfferExpired, parseQuoteAnswer, type Approval, type CostOffer, type RunCostConsent } from "./run-cost-consent";

// A fixed deterministic job intent, never the user's local draft or demo.
const message = "Draft a three-item checklist for a project kickoff.";
const id = z.string().regex(/^c[a-z0-9]{24}$/);
const company = z.object({ id, name: z.string().min(1).max(100), status: z.literal("ACTIVE") });
const plan = z.object({
  intent: z.literal("job"), planHash: z.string().regex(/^v1:[a-f0-9]{64}$/),
  card: z.object({
    risk: z.literal("low"), approvals: z.array(z.never()).max(0), warnings: z.array(z.never()).max(0),
    steps: z.array(z.object({ risk: z.literal("low"), needsApproval: z.literal(false), tool: z.string() }))
      .refine(steps => steps.map(s => s.tool).join("/") === "read/draft/summarize" && steps.length === 3),
    budget: z.object({ maxUsd: z.number().finite().positive() }),
  }),
});
const started = z.object({ runId: id, pipelineId: id });
const agents = z.array(z.object({ name: z.string(), role: z.string(), systemPrompt: z.string(), createdAt: z.string() }));

/** The server runs this job with the role of the workspace's oldest agent; the name of one such agent without an instruction. */
function withoutInstruction(raw: unknown): string | undefined {
  const list = agents.safeParse(raw);
  if (!list.success || !list.data.length) return undefined;
  const { role } = list.data.reduce((a, b) => (b.createdAt < a.createdAt ? b : a));
  return list.data.find(a => a.role === role && !a.systemPrompt.trim())?.name;
}

// What the server says about the run. Each part may be missing or unreadable by itself.
const runStates: Record<string, string> = {
  PENDING: "now.queued", RUNNING: "panel.taskStatus.RUNNING", PAUSED: "company.statePaused",
  WAITING_APPROVAL: "setup.state.pending", COMPLETED: "panel.taskStatus.DONE",
  FAILED: "panel.taskStatus.FAILED", CANCELLED: "panel.taskStatus.CANCELLED",
};
const ended = new Set(["COMPLETED", "FAILED", "CANCELLED"]);
const summaryRow = z.object({
  status: z.string().optional().catch(undefined),
  // A recorded amount only: zero is also what a run without a price shows.
  costUsd: z.union([z.number(), z.string().regex(/^\d+(\.\d+)?$/).transform(Number)]).pipe(z.number().finite().positive()).optional().catch(undefined),
  steps: z.array(z.object({ stepIndex: z.number().int(), status: z.string() })).optional().catch(undefined),
});

/** `total` is the previewed plan's: the server writes a step's row only when the step starts. */
function summary(raw: unknown, total: number, t: Translator): string[] {
  const { status, costUsd, steps } = summaryRow.parse(raw);
  const state = status && Object.hasOwn(runStates, status) ? runStates[status] : undefined;
  return [
    t("setup.run.state", { state: t(state ?? "common.unknown") }),
    // A step that was run again has more than one row.
    ...(steps ? [t("setup.run.steps", { done: new Set(steps.filter(s => s.status === "COMPLETED").map(s => s.stepIndex)).size, total })] : []),
    // While the run goes on, the recorded amount is not yet its cost.
    t("setup.run.cost", { amount: status && ended.has(status) && costUsd !== undefined ? formatUsd(costUsd) : t("common.unknown") }),
  ];
}

export type JobRequest = (path: string, signal: AbortSignal, body?: object, auditFailed?: () => void) => Promise<unknown>;

/** MAL-02: shows the cost offer of the previewed plan; null = declined. `live` turns false when the setup ends. */
export type JobCostAsker = (offer: CostOffer, live: () => boolean) => Promise<Approval | null>;

/** The server refused the consent itself, before any run: the only answers to a start that are not ambiguous here. */
const consentRefused = (e: unknown) => e instanceof ApiError && (e.status === 409 || e.status === 400) && !!e.code?.startsWith("cost-consent-");

// Lifetime is exactly one setup mount. An ambiguous POST is never repeated.
// `askCost` is set only with the run-cost-consent flag on; without it the requests are as before.
export function firstJob(request: JobRequest, current: () => boolean, t: Translator, askCost?: JobCostAsker) {
  let preview: { workspaceId: string; planHash: string; name: string; budget: number; steps: number; unsaid?: string } | undefined;
  let receipt: { runId: string; pipelineId: string; key: string } | undefined;
  let pending: AbortController | undefined;
  let attempted = false;
  let labels: string[] = [];
  let outcome: string[] = [];
  let failed = false;
  /** Why nothing was started, when that is certain. */
  let notice: string | undefined;
  let auditFailed = false;
  let verified = false;

  function view() {
    const lines = [message];
    if (!receipt && preview?.unsaid !== undefined) lines.push(t("setup.jobNoInstruction", { name: preview.unsaid }));
    if (receipt && verified) lines.push(t("usage.runId") + " · " + receipt.runId, ...(labels.length ? labels : [t("common.unknown")]), ...outcome);
    const action = pending ? "loading" : receipt ? "refresh" :
      attempted ? undefined : preview ? "start" : "plan";
    return { lines, action, failed, notice, auditFailed, budget: preview && { name: preview.name, usd: preview.budget } } as const;
  }

  async function advance(action: string, update: () => void) {
    if (!action || !current() || pending || view().action !== action) return;
    const task = pending = new AbortController();
    const live = () => pending === task && current();
    const { signal } = task;
    failed = false;
    notice = undefined;
    labels = [];
    verified = false;
    update();
    try {
      if (!preview) {
        const [workspace] = z.tuple([company]).parse(await request("/companies", signal));
        if (!live()) return;
        const result = plan.parse(await request("/jobs/plan", signal, { message, workspaceId: workspace.id }));
        if (!live()) return;
        // Advice only: a list that cannot be read stops nothing.
        const unsaid = withoutInstruction(await request(`/companies/${workspace.id}/agents`, signal).catch(() => undefined));
        if (live()) preview = { workspaceId: workspace.id, name: workspace.name,
          budget: result.card.budget.maxUsd, planHash: result.planHash, steps: result.card.steps.length, unsaid };
        return;
      }
      if (!receipt) {
        const { workspaceId, planHash } = preview;
        let costConsent: RunCostConsent | undefined;
        if (askCost) {
          const answer = parseQuoteAnswer(await request("/jobs/cost-quote", signal, { message, workspaceId, planHash }).catch(e => {
            // The plan changed since the preview: the next click makes a new one.
            if (e instanceof ApiError && e.status === 409 && live()) preview = undefined;
            throw e;
          }), { planHash }, Date.now());
          if (!live()) return;
          if (!answer) { notice = t("runStart.noQuote"); return; }
          if (answer.consentRequired) {
            const approval = await askCost(answer.offer, live);
            if (!live()) return;
            const built = approval && buildConsent(answer.offer, approval, Date.now());
            if (!built?.ok) {
              notice = t(isOfferExpired(answer.offer, Date.now()) ? "runCost.expired" : "runStart.declined");
              return;
            }
            costConsent = built.consent;
          }
        }
        const key = crypto.randomUUID();
        attempted = true;
        const result = started.parse(await request("/jobs/start", signal, {
          message, workspaceId, planHash, idempotencyKey: key, ...(costConsent ? { costConsent } : {}),
        }, () => {
          auditFailed = true;
          if (current()) update();
        }).catch(e => {
          // Nothing was started; a new click reads a new offer and asks again. Never repeated from here.
          if (askCost && consentRefused(e)) {
            attempted = false;
            if (live()) notice = t("runCost.stale");
          }
          throw e;
        }));
        if (!live()) return;
        receipt = { ...result, key };
      }
      const raw = await request("/runs/" + receipt.runId, signal);
      const row = z.object({
        id: z.literal(receipt.runId), pipelineId: z.literal(receipt.pipelineId),
        workspaceId: z.literal(preview.workspaceId), idempotencyKey: z.literal(receipt.key),
        input: z.object({ source: z.literal("jobs/start"), planHash: z.literal(preview.planHash) }),
        costAttribution: z.unknown().optional(),
      }).parse(raw);
      if (live()) {
        verified = true;
        labels = observedSources(row.costAttribution, t);
        outcome = summary(raw, preview.steps, t);
      }
    } catch {
      if (live()) failed = !notice;
    } finally {
      if (pending === task) {
        pending = undefined;
        if (current()) update();
      }
    }
  }

  return { view, advance,
    /** The run this setup started, once the server has named it. */
    started: () => receipt && preview ? { runId: receipt.runId, companyId: preview.workspaceId } : undefined,
    cancel() {
    pending?.abort();
    pending = undefined;
    labels = [];
    outcome = [];
    if (attempted && !receipt) failed = true;
    if (!attempted) preview = undefined;
  } };
}
