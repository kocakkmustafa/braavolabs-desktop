import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { DIRECT_DEFAULT_MODEL, DIRECT_PROVIDERS, directChat } from "../direct";
import { LOCALES, MESSAGES } from "../i18n";
import { isRetiredModel } from "../retired-models";
import { observedSources } from "../run-attribution";

const refusal = (status: number, message: string) => async () =>
  ({ status, ok: false, statusText: "", json: async () => ({ error: { message } }), headers: { get: () => null } });
const ask = (provider: (typeof DIRECT_PROVIDERS)[number], model: string, fetchImpl: unknown) =>
  directChat(provider, randomUUID(), model, "q", { fetchImpl: fetchImpl as never }).catch((error) => error);

it("tells the refusal of an ended model from every other refusal", async () => {
  expect(await ask("openai", "gpt-4o-mini", refusal(404, "The model does not exist"))).toMatchObject({ status: 404, retiredModel: "gpt-4o-mini" });
  expect(await ask("groq", "llama-3.1-8b-instant", refusal(400, "The model has been decommissioned"))).toMatchObject({ retiredModel: "llama-3.1-8b-instant" });
  const anthropic = async () => ({ status: 404, ok: false, statusText: "", headers: { get: () => null },
    json: async () => ({ type: "error", error: { type: "not_found_error", message: "model: claude-sonnet-4-20250514" } }) });
  expect(await ask("anthropic", "claude-sonnet-4-20250514", anthropic)).toMatchObject({ status: 404, retiredModel: "claude-sonnet-4-20250514" });
  for (const [model, fetchImpl] of [["gpt-4o-mini", refusal(429, "x")], ["gpt-4o-mini", refusal(404, "Invalid URL")], ["gpt-6-luna", refusal(404, "x")]] as const) {
    expect((await ask("openai", model, fetchImpl)).retiredModel).toBeUndefined();
  }
});

it("asks GPT-6 for an answer without thinking, so that the output limit is left for the answer", async () => {
  const bodies: any[] = [];
  const fetchImpl = async (_url: string, init: any) => {
    bodies.push(JSON.parse(init.body));
    return { status: 200, ok: true, json: async () => ({ choices: [{ message: { content: "ok" } }] }), headers: { get: () => null } };
  };
  for (const model of [DIRECT_DEFAULT_MODEL.openai, "gpt-4o-mini"]) {
    await directChat("openai", randomUUID(), model, "q", { fetchImpl: fetchImpl as never, maxOutputTokens: 5 });
  }
  expect(bodies[0]).toMatchObject({ model: "gpt-6-luna", max_completion_tokens: 5, reasoning_effort: "none" });
  expect(bodies[1]).not.toHaveProperty("reasoning_effort");
});

it("shows the sentence with the model's name in every language", () => {
  const texts = LOCALES.map((locale) => (MESSAGES[locale] as Record<string, string>)["direct.modelRetired"]);
  for (const text of texts) expect(text).toContain("{model}");
  expect(new Set(texts).size).toBe(LOCALES.length);
  expect(readFileSync(new URL("../ui.ts", import.meta.url), "utf8")).toContain('t("direct.modelRetired", { model: e.retiredModel })');
});

it("no default is a model that its provider has ended", () => {
  for (const provider of DIRECT_PROVIDERS) expect(isRetiredModel(provider, DIRECT_DEFAULT_MODEL[provider]), provider).toBe(false);
});

it("the README names the defaults that are sent", () => {
  const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
  for (const provider of DIRECT_PROVIDERS) expect(readme.split(/\r?\n/).find((line) => line.startsWith(`| \`${provider}\` |`)), provider).toContain(`| \`${DIRECT_DEFAULT_MODEL[provider]}\` |`);
});

it("names the current models and the ended ones of old runs on the cost lines, and no other text", () => {
  const read = (model: string) => observedSources(
    { version: "run-cost-source.v1", status: "observed", sources: [{ model, keySource: "byok-default", payer: "tenant" }] },
    ((key: string, values?: Record<string, string>) => `${key} ${values?.model ?? ""}`) as never,
  );
  for (const model of ["gpt-6-sol", "gpt-6-luna", "gemini-3.5-flash-lite", "mistral-small-latest", "openai/gpt-oss-120b", "deepseek-flash", "qwen4-max", "gpt-4o", "gemini-1.5-pro", "deepseek-chat"]) {
    expect(read(model).join(), model).toContain(model);
  }
  expect(read("gpt-6-sol-private")).toEqual([]);
});
