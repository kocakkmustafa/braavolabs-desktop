// Internal seam for one platform #720 turn. Never expose to IPC or a model.
// #720 owns channel authentication, phone decision and committed spend. Only
// its post-spend callback may invoke dispatch. The native driver is wired in
// computer-native.ts behind a flag and the native dispatch check (no key pinned).
export interface Ticket {
  approvalId: string;
  original: { actionHash: string };
  step: {
    computerSessionId: string;
    bundleId: string;
    capturedAtMs: number;
    expiresAtMs: number;
    assignment?: { connectionId: string };
  };
}
export type Target = {
  computerSessionId: string;
  bundleId: string;
  connectionId: string;
};
export type Proof = {
  confirmed: true;
  approvalId: string;
  actionHash: string;
  connectionId: string;
};
export type Receipt = { applied: boolean; approvalId: string; actionHash: string };

export interface Turn<T extends Ticket, C extends Target> {
  signal: AbortSignal;
  verifyLocal(ticket: T, target: C, active: AbortSignal): Promise<Proof | null>;
  dispatch(ticket: T, delivery: AbortSignal): Promise<Receipt>;
}

export interface Supervisor<T extends Ticket, C extends Target> {
  signal: AbortSignal;
  run(turn: Turn<T, C>): Promise<{ applied: number }>;
  verifyLocal: Turn<T, C>["verifyLocal"];
  // Must atomically recheck native control, frame, target and cancellation
  // at the effect boundary. A renderer status read alone cannot authorize input.
  apply(ticket: T, delivery: AbortSignal): Receipt | Promise<Receipt>;
  // Called once when a started turn ends (applied, cancelled, stalled, unverified), so a host
  // can retire anything it armed. It may run while an apply is still in flight and must never
  // interrupt that effect. Must not throw.
  release?(): void;
}

export function createHandoff(now: () => number) {
  let owner: AbortController | undefined;
  const cancel = () => owner?.abort();

  async function supervise<T extends Ticket, C extends Target>(
    control: string,
    bundle: string,
    remainingMs: number,
    current: () => boolean,
    host: Supervisor<T, C>,
  ) {
    if (owner || host.signal.aborted || !current() || !(remainingMs > 0))
      return "denied";
    const local = new AbortController();
    owner = local;
    const signal = AbortSignal.any([local.signal, host.signal]);
    const start = now();
    const budget = Math.min(60000, remainingMs);
    let stalled = false;
    let timeout = setTimeout(() => {
      stalled = true;
      local.abort();
    }, budget);
    let verifying = false;
    let verified: T | undefined;
    let approval: AbortSignal | undefined;
    let snapshot = "";
    let attempted = false;
    let applied = false;
    let inflight: Promise<unknown> | undefined;
    const valid = (t: T, active: AbortSignal) => {
      const time = now();
      return (
        !signal.aborted &&
        !active.aborted &&
        current() &&
        time >= start &&
        time < start + budget &&
        t.step.computerSessionId === control &&
        t.step.bundleId === bundle &&
        t.step.capturedAtMs >= start &&
        t.step.capturedAtMs <= time &&
        time < t.step.expiresAtMs
      );
    };
    const aborted = new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => resolve(), { once: true }),
    );
    try {
      const result = await Promise.race([
        aborted,
        host.run({
          signal,
          async verifyLocal(ticket, target, active) {
            if (
              verifying ||
              !valid(ticket, active) ||
              target.computerSessionId !== control ||
              target.bundleId !== bundle ||
              !target.connectionId ||
              target.connectionId !== ticket.step.assignment?.connectionId
            )
              return null;
            verifying = true;
            snapshot = JSON.stringify(ticket);
            const proof = await host.verifyLocal(
              ticket,
              target,
              AbortSignal.any([signal, active]),
            );
            if (
              !valid(ticket, active) ||
              snapshot !== JSON.stringify(ticket) ||
              proof?.confirmed !== true ||
              !proof.approvalId ||
              !proof.actionHash ||
              proof.approvalId !== ticket.approvalId ||
              proof.actionHash !== ticket.original.actionHash ||
              proof.connectionId !== ticket.step.assignment?.connectionId
            )
              return null;
            approval = active;
            verified = ticket;
            return proof;
          },
          async dispatch(ticket, delivery) {
            if (
              attempted ||
              !approval ||
              approval.aborted ||
              ticket !== verified ||
              !valid(ticket, delivery) ||
              snapshot !== JSON.stringify(ticket)
            )
              throw new Error("Retired supervised turn");
            attempted = true;
            // The approval limits when the input begins. A long text may take longer than that: it
            // ends with the control session, on Stop, or natively when the approved place is gone.
            clearTimeout(timeout);
            timeout = setTimeout(() => local.abort(), Math.max(0, start + remainingMs - now()));
            const running = Promise.resolve(
              host.apply(ticket, AbortSignal.any([signal, delivery])),
            );
            inflight = running.catch(() => undefined);
            const receipt = await running;
            applied =
              !signal.aborted &&
              !delivery.aborted &&
              current() &&
              snapshot === JSON.stringify(ticket) &&
              receipt.applied === true &&
              receipt.approvalId === ticket.approvalId &&
              receipt.actionHash === ticket.original.actionHash;
            return receipt;
          },
        }),
      ]);
      if (result?.applied === 1 && applied && !signal.aborted && current())
        return "applied";
    } catch {
      /* Never replay an ambiguous effect. */
    } finally {
      clearTimeout(timeout);
      local.abort();
      try {
        host.release?.();
      } catch {
        /* Release is best effort; the native permit also expires. */
      }
      // An effect that is still running keeps ownership until it settles, so
      // a new turn can never overlap an input that is already on its way.
      if (inflight) {
        // Bounded: a host call that never returns must not lock every later turn.
        const free = () => { if (owner === local) owner = undefined; };
        const grace = setTimeout(free, 15000);
        void inflight.then(() => { clearTimeout(grace); free(); });
      } else owner = undefined;
    }
    return attempted ? "unconfirmed" : stalled ? "stalled" : "denied";
  }
  return { cancel, supervise };
}
