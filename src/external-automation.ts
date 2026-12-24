import { z } from "zod";
import type { PlatformApproval } from "./inbox";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const review = z.object({
  approvalId: id, runId: id, userId: id, connectionId: id, targetId: id,
  action: z.enum(["PAUSE", "RESUME", "RETRY", "STOP"]), revision: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

// The inbox displays description. Bind it to exactly what is echoed on decide.
// A review is never a provider credential or a local execution capability.
export function n8nReview(row: PlatformApproval) {
  const parsed = review.safeParse(row.controlReview);
  if (!parsed.success) return null;
  const r = parsed.data;
  if (row.type !== "EXTERNAL_CONTROL" || row.status !== "PENDING" ||
      row.id !== r.approvalId || row.runId !== r.runId ||
      // The platform pins Make pause and resume the same way under its switch MAKE_RUN_AUTHORITY (ENT-10).
      !["N8N", "MAKE"].some(platform => row.description === `${r.action} ${platform} · ${r.connectionId} · ${r.targetId} · ${r.runId}`)) return null;
  return r;
}

/** OTO-03: the platform refuses to stop a live execution without a written reason. */
export function needsStopReason(row: PlatformApproval): boolean {
  return n8nReview(row)?.action === "STOP";
}

/** Make repeats an old execution on the scenario as it is today; the person has to know that before saying yes. */
export function isMakeReplay(row: PlatformApproval): boolean {
  return n8nReview(row)?.action === "RETRY" && !!row.description?.startsWith("RETRY MAKE ");
}

// Preserve the existing opaque webhook trigger path. Ambiguous legacy
// approvals cannot be treated as n8n reviews.
export function isWebhookTrigger(row: PlatformApproval) {
  if (row.controlReview !== undefined) return false;
  return z.object({
    dataTransferStructured: z.object({
      kind: z.literal("external_control"), action: z.literal("TRIGGER"),
      connectionId: id, targetId: z.string().regex(/^wh_[a-f0-9]{16}_[a-f0-9]{16}$/),
    }),
  }).safeParse(row.details).success;
}
