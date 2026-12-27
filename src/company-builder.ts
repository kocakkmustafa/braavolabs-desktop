import { apiFetch, type RequestOpts } from "./client";
import { withinRequestBudget } from "./request-budget";

type Preview = { pattern: string; timeZone: string; nextFireAt: string; nextFireLocal: string };
type Step = { name: string; agentRole: string; order: number };
type Pipeline = { steps: Step[]; name: string; trigger: string; schedule?: string; schedulePreview?: Preview };
type Spec = {
  name: string;
  description: string;
  agents: { name: string; role: string; systemPrompt: string; tools: string[] }[];
  pipelines: Pipeline[];
};
export type Draft = { sessionId: string; turn: number } & (
  | { status: "clarifying"; message: string }
  | { status: "ready"; companySpec: Spec }
);

function label(value: unknown): value is string {
  return typeof value === "string" && !!value.trim();
}

// Validate wire syntax and field limits without calculating a local schedule.
function validPattern(pattern: string) {
  const fields = pattern.split(" ");
  if (pattern.length > 160 || ![5, 6].includes(fields.length)) return false;
  if (fields.length === 5) fields.unshift("0");
  const names = ["", "", "", "", "january february march april may june july august september october november december",
    "sunday monday tuesday wednesday thursday friday saturday"];
  return fields.every((field, i) => field.split(",").every(part => {
    const [range, step, ...extra] = part.split("/");
    if (extra.length || (step !== undefined && !/^[1-9]\d?$/.test(step))) return false;
    if (range === "*") return true;
    const values = range.split("-");
    return values.length <= 2 && values.every(value => {
      if (/^\d{1,2}$/.test(value)) {
        return Number(value) >= [0, 0, 0, 1, 1, 0][i] && Number(value) <= [59, 59, 23, 31, 12, 7][i];
      }
      return value.length >= 3 && names[i].split(" ").some(name =>
        value.toLowerCase() === name || value.toLowerCase() === name.slice(0, 3));
    });
  }));
}

function validPipeline(p: Pipeline) {
  if (!label(p.name) || !Array.isArray(p.steps) || !p.steps.length ||
      !p.steps.every(step => label(step?.name) && label(step.agentRole) && Number.isSafeInteger(step.order))) return false;
  const preview = p.schedulePreview;
  if (p.trigger !== "SCHEDULED") {
    return ["MANUAL", "EVENT", "WEBHOOK"].includes(p.trigger) &&
      p.schedule === undefined && preview === undefined;
  }
  if (!preview || !label(p.schedule) || preview.pattern !== p.schedule ||
      !label(preview.timeZone) || !/^[A-Za-z0-9_+/-]+$/.test(preview.timeZone) || !label(preview.nextFireAt)) return false;
  // The server validates cron semantics. Reject malformed wire values and
  // verify that both representations describe the same future instant.
  if (!validPattern(p.schedule)) return false;
  const at = new Date(preview.nextFireAt);
  if (!(at.getTime() > Date.now()) || at.toISOString() !== preview.nextFireAt) return false;
  const local = new Intl.DateTimeFormat("sv-SE", {
    timeZone: preview.timeZone, dateStyle: "short", timeStyle: "medium", hourCycle: "h23",
  });
  return local.format(at) === preview.nextFireLocal;
}

function checked(draft: Draft, expected?: string): Draft {
  if (label(draft.sessionId) && /^build_[a-f0-9-]{36}$/i.test(draft.sessionId) &&
      (!expected || draft.sessionId === expected) && Number.isSafeInteger(draft.turn)) {
    if (draft.status === "clarifying" && label(draft.message)) return draft;
    if (draft.status === "ready") {
      const spec = draft.companySpec;
      if (label(spec.name) && typeof spec.description === "string" &&
          Array.isArray(spec.agents) && spec.agents.every(a =>
            label(a.name) && label(a.role) && label(a.systemPrompt) && Array.isArray(a.tools) && a.tools.every(label)) &&
          Array.isArray(spec.pipelines) && spec.pipelines.length > 0 && spec.pipelines.every(pipeline =>
            validPipeline(pipeline) && pipeline.steps.every(step =>
              spec.agents.some(agent => agent.role === step.agentRole)))) return draft;
    }
  }
  throw new Error("Invalid company preview");
}

const base = "/companies/build";

export type Transport = Pick<RequestOpts, "cfg" | "save" | "fetchImpl">;

export function advanceBuilder(transport: Transport, signal: AbortSignal, current: () => boolean, text: string, draft?: Draft) {
  return withinRequestBudget(async guard => {
    const ensureCurrent = () => {
      guard.throwIfAborted();
      if (!current()) throw new Error("Inactive workspace");
    };
    ensureCurrent();
    if (draft) checked(draft);
    const path = draft ? base + "/" + draft.sessionId : base;
    const options = { ...transport, signal: guard };
    if (draft?.status === "ready") {
      const latest = checked(await apiFetch(path, options), draft.sessionId);
      ensureCurrent();
      if (latest.status !== "ready" || latest.turn !== draft.turn ||
          JSON.stringify(latest.companySpec) !== JSON.stringify(draft.companySpec)) {
        throw new Error("Preview changed");
      }
      // Confirmation belongs to one preview. Never refresh and replay the POST.
      const { apiUrl, token } = transport.cfg;
      const result = await apiFetch(path + "/confirm", { ...options, cfg: { apiUrl, token }, method: "POST" });
      if (result.sessionId !== draft.sessionId || result.status !== "created" || !label(result.companyId) ||
          JSON.stringify(result.companySpec) !== JSON.stringify(draft.companySpec)) {
        throw new Error("Creation not verified");
      }
      const dropped: unknown = result.droppedTools ?? [];
      if (!Array.isArray(dropped) || !dropped.every(label)) throw new Error("Invalid tool receipt");
      return { status: "created" as const, dropped };
    }
    const value = text.trim();
    if (value.length < (draft ? 1 : 10)) throw new Error("Missing input");
    const response = await apiFetch(draft ? path + "/answer" : path, {
      ...options, method: "POST", paid: true, body: draft ? { answer: value } : { description: value },
    });
    return checked(response, draft?.sessionId);
  }, { signal });
}
