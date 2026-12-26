import { describe, expect, it } from "vitest";
import {
  CHAT_CONVERSATIONS_FLAG_KEY, conversationDisplay, createChatConversation, isChatConversationsEnabled,
  microUsdToDollars, parseConversationClosed, parseConversationId, parseConversationUsage,
} from "../conversation-usage";
import { chatConversationUsage, closeChatConversation, cascade, openChatConversation } from "../client";
import type { Config } from "../config";

const ID = "11111111-2222-4333-8444-555555555555";
const matched = (over: Record<string, unknown> = {}) => ({
  version: "conversation-usage.v1", conversationId: ID, closed: true, status: "matched", final: true,
  openCalls: 0, totalMicroUsd: "12300", calls: 2, cancelled: 0, tokens: null, ...over,
});

describe("flag", () => {
  it("is OFF unless exactly 1", () => {
    const st = (v: string | null) => ({ getItem: (k: string) => (k === CHAT_CONVERSATIONS_FLAG_KEY ? v : null) });
    expect(isChatConversationsEnabled(st(null))).toBe(false);
    for (const v of ["", "0", "true"]) expect(isChatConversationsEnabled(st(v))).toBe(false);
    expect(isChatConversationsEnabled(st("1"))).toBe(true);
    expect(isChatConversationsEnabled({ getItem() { throw new Error("blocked"); } })).toBe(false);
  });
});

describe("parsers", () => {
  it("id and close", () => {
    expect(parseConversationId({ id: ID })).toBe(ID);
    for (const bad of [null, {}, { id: 5 }, { id: "x" }]) expect(parseConversationId(bad)).toBeNull();
    expect(parseConversationClosed({ id: ID, closed: true }, ID)).toBe(true);
    expect(parseConversationClosed({ id: ID, closed: false }, ID)).toBe(false);
    expect(parseConversationClosed({ id: "o", closed: true }, ID)).toBe(false);
  });
  it("micro USD is exact", () => {
    expect(microUsdToDollars("12300")).toBe("$0.0123");
    expect(microUsdToDollars("1")).toBe("$0.000001");
    expect(microUsdToDollars("1500000")).toBe("$1.50");
    expect(microUsdToDollars("0")).toBe("$0.00");
    for (const bad of ["", "-1", "1.5", "1e6", "x"]) expect(microUsdToDollars(bad)).toBeNull();
  });
  it("usage: total only when closed, final, matched; else unknown, never zero", () => {
    expect(parseConversationUsage(matched(), ID)).toEqual({ kind: "total", usd: "$0.0123", calls: 2 });
    const u = (reason: string) => ({ version: "conversation-usage.v1", conversationId: ID, closed: true, status: "unknown", reason, openCalls: 1, totalMicroUsd: null, calls: null, tokens: null });
    expect(parseConversationUsage(u("call-open"), ID)).toEqual({ kind: "unknown", reason: "call-open" });
    expect(parseConversationUsage(u("open"), ID)).toEqual({ kind: "unknown", reason: "open" });
    const unk = { kind: "unknown", reason: "unreadable" };
    for (const bad of [null, "x", {}, matched({ version: "v2" }), matched({ conversationId: "o" }), matched({ closed: false }),
      matched({ final: false }), matched({ openCalls: 1 }), matched({ totalMicroUsd: null }), matched({ totalMicroUsd: 5 }),
      matched({ totalMicroUsd: "-5" }), matched({ calls: "2" }), matched({ calls: -1 }), u("weird")]) expect(parseConversationUsage(bad, ID)).toEqual(unk);
  });
  it("display keys", () => {
    expect(conversationDisplay({ kind: "total", usd: "$1.00", calls: 1 })).toEqual({ key: "chat.convTotal", vars: { usd: "$1.00", calls: 1 } });
    expect(conversationDisplay({ kind: "unknown", reason: "open" })).toEqual({ key: "chat.convUnknown" });
    expect(conversationDisplay("failed")).toEqual({ key: "chat.convFailed" });
  });
});

describe("controller", () => {
  const api = (over: Partial<Record<"open" | "close" | "usage", (id?: string) => Promise<unknown>>> = {}) => {
    const calls: string[] = [];
    return {
      calls,
      api: {
        open: async () => { calls.push("open"); return over.open ? over.open() : { id: ID }; },
        close: async (id: string) => { calls.push("close"); return over.close ? over.close(id) : { id, closed: true }; },
        usage: async (id: string) => { calls.push("usage"); return over.usage ? over.usage(id) : matched(); },
      },
    };
  };
  it("opens once, then closes and shows the total", async () => {
    const h = api(); const c = createChatConversation(h.api);
    expect(await c.ensure()).toBe(ID); expect(await c.ensure()).toBe(ID);
    expect(await c.closeAndTotal()).toEqual({ kind: "total", usd: "$0.0123", calls: 2 });
    expect(h.calls).toEqual(["open", "close", "usage"]); expect(c.id()).toBeNull();
  });
  it("a failed open sends no id; a failed close is retryable and keeps the id", async () => {
    const bad = createChatConversation(api({ open: async () => { throw new Error("404"); } }).api);
    expect(await bad.ensure()).toBeNull();
    const c = createChatConversation(api({ close: async () => { throw new Error("net"); } }).api);
    await c.ensure();
    expect(await c.closeAndTotal()).toBe("failed"); expect(c.id()).toBe(ID);
  });
  it("a usage failure after close is unknown, not zero and not failed", async () => {
    const c = createChatConversation(api({ usage: async () => { throw new Error("net"); } }).api);
    await c.ensure();
    expect(await c.closeAndTotal()).toEqual({ kind: "unknown", reason: "unreadable" });
  });
});

describe("client calls", () => {
  const cfg = { apiUrl: "https://api.example.test/api/v1", token: "t", refreshToken: "r" } as unknown as Config;
  const seen: Array<{ url: string; method: string; body: string | null }> = [];
  const fetchImpl = (async (url: string, init: any) => {
    seen.push({ url: String(url), method: init?.method ?? "GET", body: init?.body ?? null });
    return new Response(JSON.stringify({ id: ID, closed: true }), { status: 200, headers: { "content-type": "application/json" } });
  }) as any;
  it("carries the id on cascade only when given, and hits the three routes", async () => {
    await openChatConversation(cfg, { fetchImpl, save: () => {} });
    await cascade(cfg, { prompt: "q", conversationId: ID }, { fetchImpl, save: () => {} });
    await cascade(cfg, { prompt: "q" }, { fetchImpl, save: () => {} });
    await closeChatConversation(cfg, ID, { fetchImpl, save: () => {} });
    await chatConversationUsage(cfg, ID, { fetchImpl, save: () => {} });
    expect(seen.map(s => `${s.method} ${new URL(s.url).pathname}`)).toEqual([
      "POST /api/v1/research/conversations", "POST /api/v1/research/cascade", "POST /api/v1/research/cascade",
      `POST /api/v1/research/conversations/${ID}/close`, `GET /api/v1/research/conversations/${ID}/usage`,
    ]);
    expect(JSON.parse(seen[1].body!)).toEqual({ prompt: "q", conversationId: ID });
    expect(JSON.parse(seen[2].body!)).toEqual({ prompt: "q" });
  });
});

describe("asked again", () => {
  it("only a question without an answer goes when it is repeated in the same conversation", async () => {
    const c = createChatConversation({ open: async () => ({ id: ID }), close: async id => ({ id, closed: true }), usage: async () => matched() });
    const first = c.begin(); first.id = await c.ensure(); first.answered = true;
    c.begin(first);
    expect(c.row()).toEqual({ kind: "open", closing: false, failed: false }); // the answer still stands there
    const failed = c.begin(); failed.id = await c.ensure();
    const again = c.begin(failed); again.id = await c.ensure(); again.answered = true;
    await c.closeAndTotal();
    expect(c.row()).toMatchObject({ kind: "closed", partial: true }); // the repeat above that never went out
  });
});

describe("close in flight", () => {
  it("a send during a close goes out without an id", async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const c = createChatConversation({
      open: async () => ({ id: ID }), close: async id => { await gate; return { id, closed: true }; }, usage: async () => matched(),
    });
    await c.ensure();
    const pending = c.closeAndTotal();
    expect(await c.ensure()).toBeNull();
    release(); await pending;
  });
});
