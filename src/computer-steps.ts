// BIL-02: the steps that wait for this Mac, as native lists them (computer_executor.rs `Waiting`).
/** "look": a click an agent asked for, before anybody saw where it goes. */
const OPS = ["click", "type", "key", "scroll", "look"] as const;
export interface WaitingStep {
  runId: string;
  stepId: string;
  task: string;
  step: string;
  /** Null: a step this app cannot carry out. */
  app: string | null;
  op: (typeof OPS)[number] | null;
}

const text = (v: unknown): v is string => typeof v === "string";
/** Only well-formed rows are shown; an answer that is no list is an error. */
export function waitingSteps(raw: unknown): WaitingStep[] {
  if (!Array.isArray(raw)) throw new Error("unreadable list");
  return raw.flatMap((r: Record<string, unknown> | null) => {
    if (!r || !text(r.runId) || !text(r.stepId) || !text(r.task) || !text(r.step)) return [];
    const op = OPS.find(o => o === r.op) ?? null;
    return [{ runId: r.runId, stepId: r.stepId, task: r.task, step: r.step, op, app: op && text(r.app) ? r.app : null }];
  });
}
