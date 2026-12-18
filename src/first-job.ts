import { z } from "zod";
import type { Translator } from "./i18n";
import { observedSources } from "./run-attribution";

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

export type JobRequest = (path: string, signal: AbortSignal, body?: object, auditFailed?: () => void) => Promise<unknown>;

// Lifetime is exactly one setup mount. An ambiguous POST is never repeated.
export function firstJob(request: JobRequest, current: () => boolean, t: Translator) {
  let preview: { workspaceId: string; planHash: string; name: string; budget: number } | undefined;
  let receipt: { runId: string; pipelineId: string; key: string } | undefined;
  let pending: AbortController | undefined;
  let attempted = false;
  let labels: string[] = [];
  let failed = false;
  let auditFailed = false;
  let verified = false;

  function view() {
    const lines = [message];
    if (receipt && verified) lines.push("Run ID · " + receipt.runId, ...(labels.length ? labels : [t("common.unknown")]));
    const action = pending ? "loading" : receipt ? "refresh" :
      attempted ? undefined : preview ? "start" : "plan";
    return { lines, action, failed, auditFailed, budget: preview && { name: preview.name, usd: preview.budget } } as const;
  }

  async function advance(action: string, update: () => void) {
    if (!action || !current() || pending || view().action !== action) return;
    const task = pending = new AbortController();
    const live = () => pending === task && current();
    const { signal } = task;
    failed = false;
    labels = [];
    verified = false;
    update();
    try {
      if (!preview) {
        const [workspace] = z.tuple([company]).parse(await request("/companies", signal));
        if (!live()) return;
        const result = plan.parse(await request("/jobs/plan", signal, { message, workspaceId: workspace.id }));
        if (live()) preview = { workspaceId: workspace.id, name: workspace.name,
          budget: result.card.budget.maxUsd, planHash: result.planHash };
        return;
      }
      if (!receipt) {
        const key = crypto.randomUUID();
        attempted = true;
        const result = started.parse(await request("/jobs/start", signal, {
          message, workspaceId: preview.workspaceId, planHash: preview.planHash, idempotencyKey: key,
        }, () => {
          auditFailed = true;
          if (current()) update();
        }));
        if (!live()) return;
        receipt = { ...result, key };
      }
      const row = z.object({
        id: z.literal(receipt.runId), pipelineId: z.literal(receipt.pipelineId),
        workspaceId: z.literal(preview.workspaceId), idempotencyKey: z.literal(receipt.key),
        input: z.object({ source: z.literal("jobs/start"), planHash: z.literal(preview.planHash) }),
        costAttribution: z.unknown().optional(),
      }).parse(await request("/runs/" + receipt.runId, signal));
      if (live()) {
        verified = true;
        labels = observedSources(row.costAttribution, t);
      }
    } catch {
      if (live()) failed = true;
    } finally {
      if (pending === task) {
        pending = undefined;
        if (current()) update();
      }
    }
  }

  return { view, advance, cancel() {
    pending?.abort();
    pending = undefined;
    labels = [];
    if (attempted && !receipt) failed = true;
    if (!attempted) preview = undefined;
  } };
}
