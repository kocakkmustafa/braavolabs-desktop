// EK1-08: the limits of a playbook, as the server writes them; also the one setting of a job that a team file carries.
import { z } from "zod";

export const playbookCap = z.object({
  maxUsd: z.number().nonnegative().optional(),
  maxTokens: z.number().int().nonnegative().optional(),
  maxSteps: z.number().int().nonnegative().optional(),
  timeoutMs: z.number().int().nonnegative().optional(),
  maxRetries: z.number().int().nonnegative().optional(),
  warnRatio: z.number().gt(0).lt(1),
}).strict();
export type PlaybookCap = z.infer<typeof playbookCap>;

/** The settings of a job in a team file or template: none, or the limits of a playbook. */
export const portableJobConfig = z.object({ playbookCap: playbookCap.optional() }).strict();
/** A playbook only starts by hand. */
export const capNeedsManual = (job: { trigger: string; config: z.infer<typeof portableJobConfig> }) =>
  !job.config.playbookCap || job.trigger === "MANUAL";
