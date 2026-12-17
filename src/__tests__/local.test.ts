import { describe, it, expect, vi } from "vitest";
import { applyLocale, getLocale, LOCALES, makeT } from "../i18n";
import {
  DEFAULT_OLLAMA_HOST,
  resolveOllamaHost,
  listOllamaModels,
  ollamaChat,
  resolveOllamaModel,
  OllamaUnreachableError,
} from "../local";

function resp(status: number, body: unknown) {
  return {
    status,
    ok: status >= 200 && status < 300,
    statusText: `status ${status}`,
    json: async () => body,
  };
}

describe("resolveOllamaHost", () => {
  it("defaults to localhost:11434 and strips trailing slashes", () => {
    expect(resolveOllamaHost()).toBe(DEFAULT_OLLAMA_HOST);
    expect(resolveOllamaHost("http://box:11434/")).toBe("http://box:11434");
    expect(resolveOllamaHost("http://box:11434///")).toBe("http://box:11434");
  });
});

describe("listOllamaModels (GET /api/tags)", () => {
  it("recovers on retry after an interrupted model list without exposing response fragments", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => { throw new SyntaxError("private fragment"); } })
      .mockResolvedValueOnce(resp(200, { models: [{ name: "phi3" }] }));
    const discover = () => resolveOllamaModel(DEFAULT_OLLAMA_HOST, undefined, { fetchImpl });
    await expect(discover()).rejects.toBeInstanceOf(OllamaUnreachableError);
    await expect(discover()).resolves.toBe("phi3");
  });

  it("skips invalid entries before choosing the first usable model", async () => {
    const fetchImpl = async () => resp(200, { models: [null, { name: 42 }, { name: "  " }, { name: "phi3" }] });
    await expect(resolveOllamaModel(DEFAULT_OLLAMA_HOST, undefined, { fetchImpl })).resolves.toBe("phi3");
  });

  it("returns installed model names and drops empties", async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      expect(url).toBe("http://localhost:11434/api/tags");
      return resp(200, { models: [{ name: "llama3.1:8b" }, { name: "" }, { name: "qwen2.5:7b" }] });
    });
    expect(await listOllamaModels(DEFAULT_OLLAMA_HOST, { fetchImpl })).toEqual(["llama3.1:8b", "qwen2.5:7b"]);
  });

  it("throws OllamaUnreachableError on a non-ok response", async () => {
    const fetchImpl = vi.fn(async () => resp(500, {}));
    await expect(listOllamaModels(DEFAULT_OLLAMA_HOST, { fetchImpl })).rejects.toBeInstanceOf(OllamaUnreachableError);
  });

  it("throws OllamaUnreachableError when the socket is refused (fetch rejects)", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    await expect(listOllamaModels(DEFAULT_OLLAMA_HOST, { fetchImpl })).rejects.toBeInstanceOf(OllamaUnreachableError);
  });
});

describe("ollamaChat (POST /api/chat, stream:false)", () => {
  it("sends the one-shot non-streamed shape and parses message.content", async () => {
    const calls: any[] = [];
    const fetchImpl = vi.fn(async (url: string, init: any) => {
      calls.push({ url, init });
      return resp(200, { model: "llama3.1:8b", message: { content: "hi there" } });
    });
    const out = await ollamaChat(DEFAULT_OLLAMA_HOST, "llama3.1:8b", "hello", { fetchImpl });
    expect(out).toEqual({ content: "hi there", model: "llama3.1:8b" });
    expect(calls[0].url).toBe("http://localhost:11434/api/chat");
    expect(calls[0].init.method).toBe("POST");
    const body = JSON.parse(calls[0].init.body);
    expect(body.stream).toBe(false);
    expect(body.model).toBe("llama3.1:8b");
    expect(body.messages).toEqual([{ role: "user", content: "hello" }]);
  });

  it.each([
    ["null body", null],
    ["missing message", {}],
    ["missing content", { message: {} }],
    ["empty text", { message: { content: "" } }],
    ["blank text", { message: { content: " \r\n\t " } }],
    ["numeric content", { message: { content: 42 } }],
    ["structured content", { message: { content: { text: "private" } } }],
    ["array content", { message: { content: ["private"] } }],
    ["error with text", { error: "private", message: { content: "partial" } }],
    ["structured error", { error: { detail: "private" }, message: { content: "partial" } }],
    ["invalid role user", { message: { role: "user", content: "private" } }],
    ["invalid role system", { message: { role: "system", content: "private" } }],
    ["invalid role null", { message: { role: null, content: "private" } }],
    ["unfinished reply", { done: false, message: { content: "partial" } }],
    ["invalid completion flag", { done: "true", message: { content: "partial" } }],
  ])("rejects a successful HTTP response with %s without exposing its body", async (_, body) => {
    const fetchImpl = vi.fn(async () => resp(200, body));
    await expect(ollamaChat(DEFAULT_OLLAMA_HOST, "test", "hello", { fetchImpl }))
      .rejects.toMatchObject({ message: makeT(getLocale())("chat.empty") });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("keeps malformed JSON out of the localized error", async () => {
    const previous = getLocale();
    try {
      applyLocale("tr");
      const fetchImpl = async () => new Response("private malformed body");
      await expect(ollamaChat(DEFAULT_OLLAMA_HOST, "test", "hello", { fetchImpl }))
        .rejects.toMatchObject({ message: makeT("tr")("chat.empty") });
    } finally { applyLocale(previous); }
  });

  it("preserves the exact answer and falls back to the requested model for invalid metadata", async () => {
    const content = "  Örnek\n    日本語\n";
    const fetchImpl = async () => resp(200, { done: true, error: null, model: {}, message: { role: "assistant", content } });
    await expect(ollamaChat(DEFAULT_OLLAMA_HOST, "test", "hello", { fetchImpl }))
      .resolves.toEqual({ content, model: "test" });
  });

  it("preserves cancellation during body decoding", async () => {
    const controller = new AbortController();
    const fetchImpl = async () => ({
      ok: true,
      json: async () => { controller.abort(); throw new SyntaxError("private"); },
    });
    await expect(ollamaChat(DEFAULT_OLLAMA_HOST, "test", "hello", { fetchImpl, signal: controller.signal }))
      .rejects.toMatchObject({ name: "AbortError" });
  });

  it("keeps the HTTP status when the error body is interrupted", async () => {
    const fetchImpl = async () => ({ ok: false, status: 503, json: async () => { throw new SyntaxError("private fragment"); } });
    await expect(ollamaChat(DEFAULT_OLLAMA_HOST, "phi3", "x", { fetchImpl })).rejects.toThrow(/^Ollama request failed \(503\)$/);
  });

  it("surfaces the server error string on a non-ok response", async () => {
    const fetchImpl = vi.fn(async () => resp(400, { error: "model 'ghost' not found" }));
    await expect(ollamaChat(DEFAULT_OLLAMA_HOST, "ghost", "x", { fetchImpl })).rejects.toThrow(/not found/);
  });
});

describe("resolveOllamaModel", () => {
  it("honours an explicit choice without hitting the network", async () => {
    const fetchImpl = vi.fn(async () => resp(200, { models: [] }));
    expect(await resolveOllamaModel(DEFAULT_OLLAMA_HOST, "mistral:7b", { fetchImpl })).toBe("mistral:7b");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("falls back to the first installed model", async () => {
    const fetchImpl = vi.fn(async () => resp(200, { models: [{ name: "phi3:mini" }, { name: "llama3.1:8b" }] }));
    expect(await resolveOllamaModel(DEFAULT_OLLAMA_HOST, undefined, { fetchImpl })).toBe("phi3:mini");
  });

  it("throws (never guesses a name) when nothing is installed", async () => {
    const fetchImpl = vi.fn(async () => resp(200, { models: [] }));
    await expect(resolveOllamaModel(DEFAULT_OLLAMA_HOST, undefined, { fetchImpl })).rejects.toThrow(/No local Ollama models/);
  });
});

describe("local chat recovery messages", () => {
  it.each(LOCALES.filter(locale => locale !== "en"))("localizes both errors in %s and preserves command and HTTP code", async locale => {
    const previous = getLocale();
    try {
      applyLocale(locale);
      const t = makeT(locale);
      const command = "ollama pull <model>";
      const missing = t("chat.localNoModels", { command });
      const failed = t("chat.localRequestFailed", { status: "503" });
      await expect(resolveOllamaModel(DEFAULT_OLLAMA_HOST, undefined, {
        fetchImpl: async () => resp(200, { models: [] }),
      })).rejects.toThrow(new Error(missing));
      await expect(ollamaChat(DEFAULT_OLLAMA_HOST, "phi3", "x", {
        fetchImpl: async () => resp(503, {}),
      })).rejects.toThrow(new Error(failed));
      expect(missing).toContain(command);
      expect(failed).toContain("503");
      expect(missing).not.toBe(makeT("en")("chat.localNoModels", { command }));
      expect(failed).not.toBe(makeT("en")("chat.localRequestFailed", { status: "503" }));
    } finally { applyLocale(previous); }
  });
});

it("never auto-selects a remote alias or cloud tag for first local chat", async () => {
  const remote = [{ name: "alias", remote_host: "elsewhere" }, { name: "alias2", remote_model: "external" },
    { name: "vendor:cloud" }, { name: "vendor:7b-cloud" }];
  const fetchImpl = vi.fn().mockResolvedValueOnce(resp(200, { models: [...remote, { name: "local:1" }] }))
    .mockResolvedValueOnce(resp(200, { models: remote }));
  await expect(resolveOllamaModel(DEFAULT_OLLAMA_HOST, undefined, { fetchImpl })).resolves.toBe("local:1");
  await expect(resolveOllamaModel(DEFAULT_OLLAMA_HOST, undefined, { fetchImpl })).rejects.toThrow();
});

it("checks typed chat selections against installed local tags and never substitutes another model", async () => {
  const fetchImpl = vi.fn().mockResolvedValue(resp(200, { models: [
    { name: "other:1" }, { name: "fixture:latest" }, { name: "alias:1", remote_host: "elsewhere" },
  ] }));
  const choose = (name: string) => resolveOllamaModel(DEFAULT_OLLAMA_HOST, name, { fetchImpl, verifyInstalled: true });
  expect(await choose("fixture")).toBe("fixture:latest");
  expect(await choose("other:1")).toBe("other:1");
  await expect(choose("alias:1")).rejects.toThrow();
  await expect(choose("missing")).rejects.toThrow();
});
