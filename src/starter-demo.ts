import { apiFetch, captureSession, isCurrentSession } from "./client";
import type { Config } from "./config";
import { createHostFetch } from "./host-api";
import { withinRequestBudget } from "./request-budget";
import { z } from "zod";

// Offline snapshot of #643 content-studio. No tenant, template ID, prompts,
// executable actions, remote fallback or path to the company creator.
const text = z.string().trim().min(1).max(500).refine(value =>
  !/[\p{Cf}\p{Zl}\p{Zp}]/u.test(value)
  && !Array.from(value).some(c => c !== "\n" && /\p{Cc}/u.test(c)));
const role = z.string().regex(/^[a-z_]{1,60}$/);
const schema = z.object({
  version: z.literal("starter-demo.v1"), mode: z.literal("demo"),
  readOnly: z.literal(true), simulated: z.literal(true), label: text, message: text,
  company: z.object({
    name: text, agents: z.array(z.object({ name: text, role }).strict()).min(1).max(12),
  }).strict(),
  sampleRun: z.object({
    name: text, brief: text, costUsd: z.literal(0), trialRunsUsed: z.literal(0),
    steps: z.array(z.object({ name: text, agentRole: role, output: text }).strict()).min(1).max(12),
  }).strict(),
}).strict();

const example = {
  version: "starter-demo.v1", mode: "demo", simulated: true, readOnly: true,
  label: "Demo · Sample company",
  message: "These are sample results. Nothing is saved or sent. No money or trial runs are used.",
  company: {
    name: "Demo · Content Studio",
    agents: [
      { name: "Idea Scout", role: "trend_scout" },
      { name: "Content Writer", role: "content_writer" },
      { name: "Editor", role: "editor" },
    ],
  },
  sampleRun: {
    name: "Daily Post", brief: "Introduce a neighborhood bakery's Saturday bread class.",
    costUsd: 0, trialRunsUsed: 0,
    steps: [
      { name: "Suggest angles", agentRole: "trend_scout", output: "Show the first loaf coming out of the oven. Lead with the feeling of making it yourself." },
      { name: "Write post", agentRole: "content_writer", output: "Make your first sourdough loaf this Saturday. Bring an apron and take home your own starter." },
      { name: "Polish + save", agentRole: "editor", output: "Your first loaf starts here. Join our Saturday bread class and leave with fresh sourdough and a starter for next time." },
    ],
  },
};

export function readStarterDemo(value: unknown = example) {
  const result = schema.safeParse(value);
  if (!result.success) return null;
  const { company, sampleRun } = result.data;
  const roles = new Set(company.agents.map(agent => agent.role));
  if (roles.size !== company.agents.length || sampleRun.steps.some(step => !roles.has(step.agentRole))) return null;
  return result.data;
}

const entry = z.object({
  id: z.string().min(1).max(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  name: text.refine(value => value.length <= 60 && !value.includes("\n")),
  demoAvailable: z.boolean(),
});
const catalog = z.object({ templates: z.array(entry).max(50) });
export type DemoChoice = z.infer<typeof entry>;


// Only the configured host transport may read this public catalog. No bearer,
// browser fallback, writable route, automatic retry or request body.
export function starterSource(cfg: Config, transport = createHostFetch(cfg.apiUrl)) {
  if (!transport) return undefined;
  const owner = captureSession(cfg);
  const read = (path: string, signal: AbortSignal) => withinRequestBudget(async bounded => {
    if (!isCurrentSession(cfg, owner)) throw Error();
    return apiFetch(path, { cfg, auth: false, signal: bounded, fetchImpl: transport });
  }, { signal, timeoutMs: 10_000 });
  let advertised: DemoChoice[] = [];
  return {
    async list(signal: AbortSignal) {
      advertised = [];
      const { templates } = catalog.parse(await read("/starters", signal));
      if (new Set(templates.map(row => row.id)).size !== templates.length ||
          new Set(templates.map(row => row.name.toLowerCase())).size !== templates.length) throw Error();
      advertised = templates.filter(row => row.demoAvailable);
      return advertised.map(row => ({ ...row }));
    },
    async preview(choice: DemoChoice, signal: AbortSignal) {
      const match = advertised.find(row => row.id === choice.id && row.name === choice.name);
      if (!match) throw Error();
      const raw = await read(`/starters/${match.id}/demo`, signal);
      const demo = readStarterDemo(raw ?? null);
      if (!demo || demo.company.name !== `Demo · ${match.name}`) throw Error();
      return demo;
    },
  };
}
