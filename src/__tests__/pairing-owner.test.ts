import { describe, expect, it, vi } from "vitest";
import { pairingOwner, type OwnerPorts } from "../pairing-owner";

function fixture() {
  const challengeHash = "a".repeat(64), fingerprint = "b".repeat(64), intentId = "c".repeat(64);
  const origin = { challengeHash, expiresAtMs: Date.now() + 90_000 };
  const row = { intentId, fingerprint, deviceId: "phone", keyId: "key", expiresAtMs: origin.expiresAtMs };
  const post = vi.fn<OwnerPorts["post"]>().mockResolvedValueOnce({ status: 200, body: row })
    .mockResolvedValue({ status: 200, body: { decision: "APPROVE", validUntil: Date.now() + 30_000 } });
  const confirm = vi.fn<OwnerPorts["confirm"]>().mockResolvedValue({ decision: "APPROVE", phoneFingerprint: fingerprint });
  const reauthenticate = vi.fn<OwnerPorts["reauthenticate"]>().mockResolvedValue(true);
  const current = vi.fn(() => true);
  const flow = pairingOwner({ challenge: () => origin, post, current, confirm, reauthenticate });
  return { flow, post, current, origin, row, confirm, reauthenticate };
}

describe("owner delegation v1", () => {
  it("compares all digits and binds fresh authentication to the exact one-shot decision", async () => {
    const f = fixture();
    expect(await Promise.all([f.flow.review(), f.flow.review()])).toEqual(["authorized", "cancelled"]);
    const choice = { decision: "APPROVE", intentId: f.row.intentId, fingerprint: f.row.fingerprint };
    expect(f.post.mock.calls[0].slice(0, 2)).toEqual(["/device-pairing/v1/delegation/review", { challengeHash: f.origin.challengeHash }]);
    expect(f.post.mock.calls[1].slice(0, 2)).toEqual(["/device-pairing/v1/delegation/decide", choice]);
    expect(f.reauthenticate).toHaveBeenCalledWith(f.row, choice, expect.anything());
    expect(Object.isFrozen(f.confirm.mock.calls[0][0])).toBe(true);
  });
  it("requires independent authentication even for rejection", async () => {
    const f = fixture();
    f.confirm.mockResolvedValue({ decision: "DENY" });
    f.post.mockResolvedValue({ status: 200, body: { decision: "DENY" } });
    expect(await f.flow.review()).toBe("denied");
    expect(f.reauthenticate.mock.calls[0][1].decision).toBe("DENY");
  });
  it.each(["mismatch", "missing", "expired", "wrong-id", "stop", "switch", "changed", "unauthenticated"])("blocks %s", async test => {
    const f = fixture();
    if (test === "mismatch") f.confirm.mockResolvedValue({ decision: "APPROVE", phoneFingerprint: "0" + f.row.fingerprint.slice(1) });
    if (test === "missing") f.confirm.mockResolvedValue(null);
    if (test === "expired") f.origin.expiresAtMs = 1;
    if (test === "wrong-id") f.row.intentId = "malformed";
    f.reauthenticate.mockImplementation(async () => {
      if (test === "stop") f.flow.cancel();
      if (test === "switch") f.current.mockReturnValue(false);
      if (test === "changed") f.origin.challengeHash = "d".repeat(64);
      return test !== "unauthenticated";
    });
    expect(await f.flow.review()).toBe("cancelled");
    expect(f.post.mock.calls.length).toBeLessThan(2);
  });
  it.each([403, 503, 200, 0])("never retries an uncertain response %s", async status => {
    const f = fixture();
    if (!status) f.post.mockRejectedValue(Error("lost"));
    else f.post.mockResolvedValue({ status, body: { decision: "APPROVE", validUntil: Date.now() + 180_000 } });
    expect(await f.flow.review()).toBe("unconfirmed");
    expect(await f.flow.review()).toBe("cancelled");
    expect(f.post).toHaveBeenCalledTimes(2);
  });
});

it.each([true, false])("settles even if a port ignores cancellation after submission=%s", async submitted => {
  const f = fixture();
  const hang = () => new Promise<never>(() => {});
  if (submitted) f.post.mockImplementation(hang);
  else f.confirm.mockImplementation(hang);
  const result = f.flow.review();
  await vi.waitFor(() => expect(submitted ? f.post.mock.calls.length === 2 : f.confirm.mock.calls.length === 1).toBe(true));
  f.flow.cancel();
  expect(await result).toBe(submitted ? "unconfirmed" : "cancelled");
});
