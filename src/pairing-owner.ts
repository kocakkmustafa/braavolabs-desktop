/**
 * G05 owner side of delegation v1. Deliberately unmounted until a trusted
 * desktop challenge source, native confirmation and step-up transport exist.
 * Never accept a phone-submitted key as proof or send a client approval flag.
 */
type Decision = "APPROVE" | "DENY";
type Review = Readonly<{
  intentId: string; deviceId: string; keyId: string; fingerprint: string; expiresAtMs: number;
}>;
type Choice = Readonly<{ intentId: string; fingerprint: string; decision: Decision }>;
type Reply = { status: number; body: unknown };
type Outcome = "authorized" | "denied" | "cancelled" | "unconfirmed";

export interface OwnerPorts {
  /** Bound to the original session, tenant, workspace and Stop epoch. */
  current(): boolean;
  /** Locally issued challenge only. Never read this from the phone or clipboard. */
  challenge(): Readonly<{ challengeHash: string; expiresAtMs: number }> | null;
  post(path: string, body: Readonly<{ challengeHash: string }> | Choice, signal: AbortSignal): Promise<Reply>;
  /** Trusted UI must show the target and collect the full fingerprint independently from the phone. */
  confirm(review: Review, signal: AbortSignal): Promise<
    { decision: "APPROVE"; phoneFingerprint: string } | { decision: "DENY" } | null
  >;
  /** Fresh owner authentication for this exact intent and decision.
   * The service verifies and consumes the receipt independently. */
  reauthenticate(review: Review, choice: Choice, signal: AbortSignal): Promise<boolean>;
}

const hex = /^[0-9a-f]{64}$/;
const identifier = /^[A-Za-z0-9_:-]{1,200}$/;
const path = "/device-pairing/v1/delegation/";
function valid(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}
function reviewOf(reply: Reply, expiry: number): Review | null {
  const body = reply.body as Partial<Review> | null;
  if (reply.status !== 200 || !body || Object.keys(body).length !== 5 ||
      !valid(body.intentId, hex) || !valid(body.deviceId, identifier) || !valid(body.keyId, identifier) ||
      !valid(body.fingerprint, hex) || body.expiresAtMs !== expiry) return null;
  return Object.freeze({ intentId: body.intentId, deviceId: body.deviceId, keyId: body.keyId,
    fingerprint: body.fingerprint, expiresAtMs: expiry });
}

/** One controller per originating challenge. A lost decision reply must not be retried. */
export function pairingOwner(ports: OwnerPorts) {
  const controller = new AbortController();
  const { signal } = controller;
  // A native prompt or a network adapter may ignore abort. Drop its result
  // and release the caller immediately even in that case.
  const wait = <T>(pending: Promise<T>) => new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error("cancelled"));
    signal.addEventListener("abort", abort, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
  let used = false;
  return {
    cancel: () => controller.abort(),
    async review(): Promise<Outcome> {
      if (used || signal.aborted) return "cancelled";
      used = true;
      let submitted = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const origin = ports.challenge();
        if (!origin) return "cancelled";
        const { challengeHash, expiresAtMs } = origin;
        const remaining = expiresAtMs - Date.now();
        if (!valid(challengeHash, hex) || !Number.isSafeInteger(expiresAtMs) || remaining <= 0 || remaining > 2147483647) return "cancelled";
        const live = () => {
          if (signal.aborted || !ports.current() || Date.now() >= expiresAtMs) return false;
          const current = ports.challenge();
          return current?.challengeHash === challengeHash && current.expiresAtMs === expiresAtMs;
        };
        if (!live()) return "cancelled";
        timer = setTimeout(() => controller.abort(), remaining);
        const reply = await wait(ports.post(path + "review", { challengeHash }, signal));
        const review = reviewOf(reply, expiresAtMs);
        if (!review || !live()) return "cancelled";
        const answer = await wait(ports.confirm(review, signal));
        if (!answer || !live()) return "cancelled";
        const { decision } = answer;
        if (decision !== "DENY" && (decision !== "APPROVE" || answer.phoneFingerprint !== review.fingerprint)) return "cancelled";
        const choice = Object.freeze({ intentId: review.intentId, fingerprint: review.fingerprint, decision });
        if (await wait(ports.reauthenticate(review, choice, signal)) !== true || !live()) return "cancelled";
        submitted = true;
        const result = await wait(ports.post(path + "decide", choice, signal));
        const body = result.body as { decision?: unknown; validUntil?: unknown } | null;
        if (!live() || result.status !== 200 || body?.decision !== decision) return "unconfirmed";
        if (decision === "DENY") return Object.keys(body).length === 1 ? "denied" : "unconfirmed";
        const until = body.validUntil;
        const now = Date.now();
        return Object.keys(body).length === 2 && typeof until === "number" && Number.isSafeInteger(until) &&
          until > now && until <= expiresAtMs && until <= now + 60_000 ? "authorized" : "unconfirmed";
      } catch { return submitted ? "unconfirmed" : "cancelled"; }
      finally { clearTimeout(timer); controller.abort(); }
    },
  };
}
