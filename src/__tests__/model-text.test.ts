import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { DIRECT_PROVIDERS, directChat } from "../direct";
import { withSpendHold } from "../direct-holds";
import { ollamaChat } from "../local";
import { modelQuestion, modelTextMaskingEnabled } from "../model-text";
import { personalDataMask } from "../personal-data";

const on = () => vi.stubEnv("VITE_BRAAVO_MODEL_TEXT_MASKING", "1");
afterEach(() => vi.unstubAllEnvs());
const PERSONAL = ["ada@x.com", "0532 123 45 67", "TR330006100519786457841326", "4111 1111 1111 1111", "10000000146"];
const question = `Write to ${PERSONAL.join(", ")}`;
const marks = "Write to [EMAIL_1], [PHONE_1], [IBAN_1], [CARD_1], [ID_1]";
const reply = (body: unknown, status = 200) => ({ status, ok: status < 400, statusText: "", json: async () => body, headers: { get: () => null } });

it("ships OFF, also for any other value of the switch", () => {
  for (const value of ["", "0", "true"]) {
    vi.stubEnv("VITE_BRAAVO_MODEL_TEXT_MASKING", value);
    expect(modelTextMaskingEnabled()).toBe(false);
    const sent = modelQuestion(question);
    expect(sent).toMatchObject({ question, messages: [{ role: "user", content: question }] });
    expect(sent).not.toHaveProperty("system");
    expect(sent.restore("[EMAIL_1]")).toBe("[EMAIL_1]");
  }
});

it("ON without personal data: nothing changes; a mark that already stands there keeps its own meaning", () => {
  on();
  expect(modelQuestion("hi").messages).toEqual([{ role: "user", content: "hi" }]);
  const sent = modelQuestion("[EMAIL_1] is not ada@x.com");
  const mark = /\[EMAIL_[0-9a-f]{8}_1\]/.exec(sent.question)![0];
  expect(sent.restore(`[EMAIL_1] ${mark}`)).toBe("[EMAIL_1] ada@x.com");
  expect(modelQuestion("[EMAIL_1] is not ada@x.com").question).toBe(sent.question);
});

it("finds what the platform finds, and leaves a value whose end is unclear", () => {
  const one = (text: string) => personalDataMask([text]).mask(text);
  expect(one("<şule@örnek.com> (415) 555-2671; +49 30 1234567")).toBe("<[EMAIL_1]> [PHONE_1]; [PHONE_2]");
  for (const text of ["o'brien@x.com", "+49 30 1234 5678", "5368709120", "icon@2x.png", "4111111111111112"]) expect(one(text)).toBe(text);
});

it.each(DIRECT_PROVIDERS)("Direct, %s: values leave as marks and come back in the answer", async provider => {
  const apiKey = randomUUID();
  const run = async () => {
    let body = "";
    const res = await directChat(provider, apiKey, "m", question, { fetchImpl: async (_url, init) => {
      body = init.body;
      return reply(provider === "anthropic" ? { content: [{ type: "text", text: "To [EMAIL_1]" }] } : { choices: [{ message: { content: "To [EMAIL_1]" } }] });
    } });
    return { body, content: res.content };
  };
  const off = await run();
  expect(off.content).toBe("To [EMAIL_1]");
  expect(JSON.parse(off.body)).toEqual({ model: "m", ...(provider === "anthropic" ? { max_tokens: 4096 } : {}), messages: [{ role: "user", content: question }] });
  on();
  const { body, content } = await run();
  for (const value of PERSONAL) expect(body).not.toContain(value);
  expect(body).toContain(marks);
  expect(provider === "anthropic" ? JSON.parse(body).system : JSON.parse(body).messages[0].content).toContain("such as [EMAIL_1]");
  expect(content).toBe("To ada@x.com");
});

it("Local: the same", async () => {
  on();
  let body = "";
  const res = await ollamaChat("http://localhost:11434", "m", question, { fetchImpl: async (_url, init) => {
    body = init.body;
    return reply({ message: { role: "assistant", content: "To [EMAIL_1]" }, done: true });
  } });
  for (const value of PERSONAL) expect(body).not.toContain(value);
  expect(JSON.parse(body).messages.map((m: { role: string }) => m.role)).toEqual(["system", "user"]);
  expect(res.content).toBe("To ada@x.com");
});

it("a reservation is measured on what leaves and holds none of the text", async () => {
  on();
  const asked: any[] = [], sent: any[] = [];
  const result = await withSpendHold({
    cfg: { apiUrl: "https://braavolabs.com/api/v1", token: randomUUID(), refreshToken: randomUUID() } as never, provider: "openai", model: "gpt-4o-mini", question,
    fetchImpl: (async (_url: string, init: any) => { asked.push(JSON.parse(init.body)); return reply({ status: "reserved", maximumMicros: "9" }, 201); }) as never, wait: async () => {},
  }, maxOutputTokens => directChat("openai", randomUUID(), "gpt-4o-mini", question, { maxOutputTokens, fetchImpl: async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return reply({ choices: [{ message: { content: "To [EMAIL_1]" } }] });
  } }));
  expect(result.content).toBe("To ada@x.com");
  expect(asked[0]).toMatchObject({ messageCount: 2, inputBytes: new TextEncoder().encode(JSON.stringify(sent[0].messages)).length });
  for (const value of PERSONAL) expect(JSON.stringify([asked, sent])).not.toContain(value);
});
