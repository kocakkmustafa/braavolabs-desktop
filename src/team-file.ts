import { z } from "zod";
import { capNeedsManual, portableJobConfig } from "./playbook-cap";

export const teamFileLimit = 512 * 1024;
// Only the public starter names may contain spaces.
const publicNames = new Set([
  "Haftalık müşteri e-postası taslağı", "Müşteri Notu Derleyici", "E-posta Taslak Yazarı",
  "Haftalık taslak akışı", "Müşteri kayıtlarını oku", "Haftalık özeti çıkar", "E-posta taslağını yaz",
]);
const text = z.string().max(128).refine(value =>
  !/secret|password|passwd|bearer|authorization|api[-_ ]?key|private[-_ ]?key|cookie|credential|(?:^|[ ._-])token(?:$|[ ._-])|gh[pousr]_|github_pat_|xox[abprs]-|xapp-|whsec_|(?:^|[^a-z0-9])(?:sk|pk|rk)[-_]|AKIA[0-9A-Z]{16}|AIza[\w-]{35}|eyJ[\w-]{5}|[a-f0-9]{32}|c[a-z0-9]{24}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/i.test(value));
const role = text.refine(value => /^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_.-]{0,63}$/u.test(value));
const label = z.union([role, z.string().refine(value => publicNames.has(value))]);
const model = text.refine(value => /^[\w-][\w.-]*(?:\/[\w-][\w.-]*)?(?::[\w.-]+)?$/.test(value));

function portableSchedule(value: string): boolean {
  if (value.length > 160) return false;
  const fields = value.trim().split(/ +/);
  if (fields.length !== 5 && fields.length !== 6) return false;
  const month = /^(jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|jun(e)?|jul(y)?|aug(ust)?|sep(tember)?|oct(ober)?|nov(ember)?|dec(ember)?)$/i;
  const day = /^(sun(day)?|mon(day)?|tue(sday)?|wed(nesday)?|thu(rsday)?|fri(day)?|sat(urday)?)$/i;
  return fields.every((field, index) => field.split(",").every(part => {
    const [range, step, extra] = part.split("/");
    if (extra !== undefined || (step !== undefined && !/^[1-9]\d?$/.test(step))) return false;
    if (range === "*") return true;
    const bounds = range.split("-");
    return bounds.length <= 2 && bounds.every(token => /^\d{1,2}$/.test(token) ||
      (index === fields.length - 2 && month.test(token)) ||
      (index === fields.length - 1 && day.test(token)));
  }));
}

const handle = z.string().regex(/^agent-[1-9]\d*$/);
const step = z.object({
  name: label, agentRole: role, order: z.number(),
  config: z.object({
    needsApproval: z.boolean().optional(), risk: z.enum(["low", "medium", "high"]).optional(),
  }).strict().nullish(),
}).strict();
const team = z.object({
  format: z.literal("braavo.team.v1"),
  snapshot: z.object({
    schemaVersion: z.literal(1), name: label, description: z.null(),
    primitives: z.array(label), memorySeeds: z.array(z.never()).max(0),
    agents: z.array(z.object({
      handle, name: label, role, model, maxTokens: z.number().int().positive(),
      systemPrompt: z.literal("[redacted]"), tools: z.array(z.never()).max(0),
    }).strict()),
    pipelines: z.array(z.object({
      name: label, trigger: z.enum(["MANUAL", "SCHEDULED", "WEBHOOK", "EVENT"]),
      schedule: z.string().refine(portableSchedule).optional(),
      managerAgentHandle: handle.optional(), maxDelegationDepth: z.number().int().min(0).max(10),
      pipelineType: z.enum(["SEQUENTIAL", "HIERARCHICAL"]), steps: z.array(step), config: portableJobConfig,
    }).strict().refine(capNeedsManual)),
  }).strict(),
}).strict();

export function inspectTeamFile(file: unknown) {
  if (typeof file !== "string" || new TextEncoder().encode(file).length > teamFileLimit) throw Error();
  const raw = JSON.parse(file);
  if (JSON.stringify(raw) !== file || !team.safeParse(raw).success) throw Error();
  return file;
}
