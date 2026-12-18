import { z } from "zod";

// Offline snapshot of #643 content-studio. No tenant, template ID, prompts,
// executable actions, remote fallback or path to the company creator.
const text = z.string().trim().min(1).max(500);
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
