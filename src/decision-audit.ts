import { z } from "zod";

// G04 #627. Read-only and intentionally unmounted until the server exposes
// authenticated lookups and independent bindings. Never feed a receipt into
// an approval gate, relay, storage or logs.
const ref = z.string().length(32).regex(/^[0-9a-f]+$/);
const timestamp = z.number().int().positive().max(8_640_000_000_000_000);
const scope = z.strictObject({ tenantRef: ref, runRef: ref, approvalRef: ref, actionRef: ref });
const identity = z.strictObject({
  receiptRef: ref, actorRef: ref, deviceRef: ref, sessionRef: ref, phoneSessionRef: ref,
  decision: z.enum(["APPROVED", "REJECTED"]), scope,
});
const binding = identity.extend({ expiresAtMs: timestamp });
const receipt = identity.extend({
  protocol: z.literal("braavo.decision-audit"), version: z.literal(1), decidedAtMs: timestamp,
});

export interface AuditRead {
  /** Independent authenticated context for this exact action revision.
   * Never derive this from a submitted envelope or the returned receipt. */
  expected: z.input<typeof binding>;
  /** Must include workspace, account, session revision and Stop generation. */
  current(): boolean;
  read(ref: string, signal: AbortSignal): Promise<{ status: number; body: unknown }>;
}

export async function readDecisionAudit(port: AuditRead, signal: AbortSignal) {
  const current = () => !signal.aborted && port.current();
  try {
    if (!current()) return null;
    const parsed = binding.safeParse(port.expected);
    if (!parsed.success) return null;
    const expected = parsed.data;
    if (expected.sessionRef === expected.phoneSessionRef) return null;
    const reply = await port.read(expected.receiptRef, signal);
    if (!current() || reply.status !== 200) return null;
    const result = receipt.safeParse(reply.body);
    if (!result.success) return null;
    const row = result.data;
    if (row.decidedAtMs >= expected.expiresAtMs ||
        row.receiptRef !== expected.receiptRef || row.decision !== expected.decision ||
        row.actorRef !== expected.actorRef || row.deviceRef !== expected.deviceRef ||
        row.sessionRef !== expected.sessionRef || row.phoneSessionRef !== expected.phoneSessionRef ||
        row.scope.tenantRef !== expected.scope.tenantRef || row.scope.runRef !== expected.scope.runRef ||
        row.scope.approvalRef !== expected.scope.approvalRef || row.scope.actionRef !== expected.scope.actionRef) return null;
    return Object.freeze({ ...row, scope: Object.freeze(row.scope) });
  } catch { return null; }
}
