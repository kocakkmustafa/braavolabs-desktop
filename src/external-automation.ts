import { z } from "zod";
import type { PlatformApproval } from "./inbox";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const review = z.object({
  approvalId: id, runId: id, userId: id, connectionId: id, targetId: id,
  action: z.enum(["PAUSE", "RESUME"]), revision: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

// The inbox displays description. Bind it to exactly what is echoed on decide.
// A review is never a provider credential or a local execution capability.
export function n8nReview(row: PlatformApproval) {
  const parsed = review.safeParse(row.controlReview);
  if (!parsed.success) return null;
  const r = parsed.data;
  if (row.type !== "EXTERNAL_CONTROL" || row.status !== "PENDING" ||
      row.id !== r.approvalId || row.runId !== r.runId ||
      row.description !== `${r.action} N8N · ${r.connectionId} · ${r.targetId} · ${r.runId}`) return null;
  return r;
}
