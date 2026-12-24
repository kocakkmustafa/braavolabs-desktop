import { personalDataMask } from "./personal-data";

/**
 * EK1-06: a question that goes from this page to a model without the server leaves with marks in place of personal data, and
 * the answer gets the values back. The server does the same for its own calls, the command line for its own and the daemon's.
 * Used by both ways out of the page, direct.ts and local.ts, and by direct-holds.ts for the size.
 * Limits: docs/model-text-masking.md.
 */

/** Build-time opt-in; the shipped default is OFF: every request is byte for byte what it was. */
export const modelTextMaskingEnabled = () => import.meta.env.VITE_BRAAVO_MODEL_TEXT_MASKING === "1";

const note = (mark: string) => `Some personal data in this conversation is replaced by marks such as ${mark}. Where you mean such a value, in an answer or in a tool call, write its mark exactly as it stands. Never guess the value behind a mark.`;

export interface ModelMessage { role: "system" | "user"; content: string }
export interface ModelQuestion {
  /** Only when something was replaced: how the model is to use the marks. */
  system?: string;
  question: string;
  /** Both as chat messages. */
  messages: ModelMessage[];
  restore(answer: string): string;
}

/** The same question gives the same marks: a reservation is measured on it before it is sent. */
export function modelQuestion(question: string): ModelQuestion {
  const same: ModelQuestion = { question, messages: [{ role: "user", content: question }], restore: answer => answer };
  if (!modelTextMaskingEnabled()) return same;
  const data = personalDataMask([question]);
  const masked = data.mask(question);
  if (!data.example) return same;
  const system = note(data.example);
  return { system, question: masked, messages: [{ role: "system", content: system }, { role: "user", content: masked }], restore: data.restore };
}
