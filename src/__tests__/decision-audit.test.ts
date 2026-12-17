import { expect, it, vi } from "vitest";
import { readDecisionAudit, type AuditRead } from "../decision-audit";
import examples from "./audit-receipt-v1.json";

// #627 projection vectors. Reference bindings pinned separately. Only the
// outcome and expiry come from #584 proof and proof-rejected payloads.
function fixture(reject = false) {
  const expected: AuditRead["expected"] = {
    decision: reject ? "REJECTED" : "APPROVED", expiresAtMs: 1800000120000,
    actorRef: "b3ea6eb80bf0aea36aa9e2ae06a8f4c0", sessionRef: "7a5bb3267f5e06a7ef154c8796286b5a",
    deviceRef: reject ? "10681e7fb506da748e569c82292a959d" : "be096b57fc631ea82118d5462f0613ea",
    phoneSessionRef: reject ? "b97b211c6fadd64c066f44a1d7e191a5" : "90b58135c47649aecccf9b2ac93c8b35",
    receiptRef: reject ? "4059e2d623691dfd0471a1e28b7d742f" : "c33d2025bbeca226b7f3068083a80811",
    scope: {
      tenantRef: "ca065a8303b4bb785b10acfb91306483", runRef: "a0c0ed64aa0036b8b144f834ad037be3",
      approvalRef: reject ? "1b4fc9756fd915056f13b580fd912058" : "daa467994bd4c1f418327bc2a7286057",
      actionRef: reject ? "91178e7ace337a4f0770fac821d327ee" : "b580f56f1336dd73d61a4d83c2efeaf8",
    },
  };
  const response: { status: number; body: unknown } = { status: 200, body: reject ? examples.rejected : examples.approved };
  const port = { expected, current: vi.fn(() => true), read: vi.fn(async () => response) };
  const controller = new AbortController();
  return { port, controller, response, run: () => readDecisionAudit(port, controller.signal) };
}

it.each([false, true])("accepts the matching immutable audit projection, rejected=%s", async rejected => {
  const f = fixture(rejected);
  const result = await f.run();
  expect(result).toEqual(f.response.body);
  expect(Object.isFrozen(result)).toBe(true);
  expect(Object.isFrozen(result?.scope)).toBe(true);
  expect(f.port.read).toHaveBeenCalledExactlyOnceWith(f.port.expected.receiptRef, f.controller.signal);
});

const other = "f".repeat(32);
it.each([
  ...["actorRef", "deviceRef", "phoneSessionRef", "sessionRef", "receiptRef"].map(key => ({ [key]: other })),
  ...["tenantRef", "approvalRef", "actionRef", "runRef", "signature"].map(key =>
    ({ scope: { ...examples.approved.scope, [key]: other } })),
  { version: 2 }, { protocol: "other" }, { decision: "REJECTED" }, { sessionRef: undefined },
  { nonce: "private" }, { signature: "private" }, { actorRef: "A".repeat(32) },
  { decidedAtMs: 1800000120000 }, { decidedAtMs: 1.5 }, { decidedAtMs: 0 },
])("rejects unexpected or unbound response %#", async patch => {
  const f = fixture();
  f.response.body = { ...examples.approved, ...patch };
  expect(await f.run()).toBeNull();
});

it("requires distinct sessions and valid refs before lookup", async () => {
  const f = fixture();
  f.port.expected.phoneSessionRef = f.port.expected.sessionRef;
  expect(await f.run()).toBeNull();
  f.port.expected.phoneSessionRef = "raw";
  expect(await f.run()).toBeNull();
  expect(f.port.read).not.toHaveBeenCalled();
});

it.each(["cancel", "change", "denied", "error", "envelope", "mutate"])("fails closed on %s", async kind => {
  const f = fixture();
  if (kind === "denied") f.response.status = 403;
  if (kind === "error") f.port.read.mockRejectedValueOnce(Error("private"));
  if (kind === "envelope") f.response.body = { payload: examples.approved, signature: "private" };
  if (kind === "mutate") f.port.expected.scope.actionRef = other;
  const pending = f.run();
  if (kind === "change") f.port.current.mockReturnValue(false);
  if (kind === "cancel") f.controller.abort();
  if (kind === "mutate") f.port.expected.scope.actionRef = examples.approved.scope.actionRef;
  expect(await pending).toBeNull();
});
