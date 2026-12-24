// OTO-06: what the server knows about a run's steps on a person's computer (platform scheduled-host.md).
// "Finished" is the run's own status; "proven" is the signed result of the computer. They stay two words:
// a run never reads as proven because it finished. A server without the contract sends neither field: no line.
const STATES = ["online", "offline", "revoked", "unverified"] as const;
export type ExecutorLine = `executor.${(typeof STATES)[number] | "proven" | "notProven"}`;

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** `live`: the read is recent enough to say that a computer is at work. */
export function executorLines(run: unknown, live = true): ExecutorLine[] {
  if (!object(run)) return [];
  if (run.status === "RUNNING") {
    const state = STATES.find(s => s === run.executorState);
    // "online" stands only beside the assignment the server read with it.
    return state && (state !== "online" || (live && run.executionHost === "computer")) ? [`executor.${state}`] : [];
  }
  const settlement = run.executorSettlement;
  if (!object(settlement)) return [];
  if (run.status === "COMPLETED") return [settlement.successVerified === true ? "executor.proven" : "executor.notProven"];
  // Stopped or failed: say it only where a computer was handed something and never signed for it.
  const open = !Array.isArray(settlement.steps) || settlement.steps.some(s => !object(s) || (s.status !== "succeeded" && s.status !== "failed"));
  return open ? ["executor.notProven"] : [];
}

/** Reads one run and writes its lines. "Online" goes away with the lease the server gave; the proof of a finished run stays. */
export async function showExecutor(label: { textContent: string | null }, runId: string, read: (path: string) => Promise<unknown>,
  current: () => boolean, t: (key: ExecutorLine) => string): Promise<void> {
  try {
    const started = Date.now();
    const run = await read("/runs/" + runId);
    if (!current() || !object(run) || run.id !== runId) return;
    const lease = object(run.executionAssignment) ? Number(run.executionAssignment.ttlMs) : 0;
    const left = lease > 0 && lease <= 15_000 ? started + lease - Date.now() : 0;
    const write = (live: boolean) => { label.textContent = executorLines(run, live).map(k => t(k)).join(" · "); };
    write(left > 0);
    if (run.status === "RUNNING" && left > 0) setTimeout(() => { if (current()) write(false); }, left);
  } catch { /* no line: an unread run is neither proven nor refuted */ }
}
