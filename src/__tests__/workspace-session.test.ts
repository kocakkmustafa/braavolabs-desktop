import { chatUsageParts } from "../sessionUsage";
import { settleWithin } from "../hard-stop";
import { HoldRefused, spendRefusal, withSpendHold, type HeldCall } from "../direct-holds";
import { formatUsd, makeT, type Locale } from "../i18n";
import { conversationDisplay, createChatConversation } from "../conversation-usage";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { daemonConversationsFor, labelDaemonConversations, noteDaemonAccount, readDaemonConversations } from "../daemon-owners";
import { createPanelApi } from "../company-panel/api";
import { createPanelStore } from "../company-panel/store";
import ts from "typescript";
import { afterAll, describe, expect, it, vi } from "vitest";
import * as client from "../client";
import { DirectApiError } from "../direct";
import * as refusal from "../refusal";
import type { Config } from "../config";
import { performSignOut } from "../session";
import { createMemoryStore, createConfigPersister } from "../store";
import { createSessionStore } from "../sessions";
import { createTauriGovernance } from "../governance";
import { toCascadeView, toCompareView } from "../render";
import { composeWire, createTray, splitWire, wireExceeds } from "../attachments";
import { compareMotion } from "../brand-motion";
import { DaemonError } from "../daemon-client";

noteDaemonAccount("A-label");

// Execute the actual UI closures. Only paint, native confirmation and provider
// transport are synthetic; owner checks and transcript persistence are real.
const source = ts.createSourceFile("ui.ts", readFileSync(new URL("../ui.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const workspace = source.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === "mountWorkspace")!;
function local(name: string) {
  let found: string | undefined;
  const visit = (n: ts.Node) => {
    if (ts.isVariableStatement(n) && n.declarationList.declarations.some(d => d.name.getText(source) === name)) found = n.getText(source);
    ts.forEachChild(n, visit);
  };
  visit(workspace);
  if (!found) throw Error(`Missing actual workspace closure ${name}`);
  return found;
}
const gates = ["gateAction", "gateForToken"].map(name => source.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === name)!.getText(source)).join("\n");
const compiled = ts.transpileModule(`${gates}\nlet mode='cascade', dispatching=false, chatMotionVersion=0, workspaceDisposed=false, activeSession=null, nextDispatchRemote=false, daemonTurn=null, activeDaemonConv=null, daemonOnline=true, voiceCurrent=0, voiceChat=null;\n${local("onItsWay")}
${local("draft")}
${local("dispatchController")}
${local("compareOperation")}\n${local("clearCompareOperation")}\n${local("stopDaemonTurn")}\n${local("stopDispatch")}
${local("syncChatTotal")}
${local("cancelCurrentCompare")}\n${local("record")}\n${local("daemonLoadVersion")}\n${local("loadDaemonConversation")}\n${local("startNewSession")}\n${local("loadSession")}\n${local("daemonErrorText")}\n${local("runDaemonTurn")}\n${local("run")}\n${local("retryLast")}\n${local("seeDetails")}\n({ run, draft, typed:()=>run(undefined,undefined,true), retry:retryLast, seeDetails, cancel:cancelCurrentCompare, newChat:startNewSession, load:loadSession, loadDaemon:loadDaemonConversation, stop:stopDispatch, setStopping:n=>{stopsRunning=n}, setVoice:v=>{voiceChat=v}, dispose:()=>{workspaceDisposed=true;clearCompareOperation()}, setMode:(value)=>{mode=value} });`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
function delayed<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function element() {
  return { style: {} as Record<string, string>, value: "", textContent: "", disabled: false, append: vi.fn(), remove: vi.fn(), replaceChildren: vi.fn(), focus: vi.fn() };
}
/** `budgetCompany`: MAL-01, false in the shipped build. */
function fixture(mode = "cascade", extra: (cfg: Config, fetchImpl: any) => Record<string, unknown> = () => ({}), budgetCompany = false) {
  const values = new Map<string, string>();
  const sessionStore = createSessionStore({ getItem: key => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); } }, () => "synthetic-session");
  const cfg: Config = { apiUrl: "https://api.example.invalid/api/v1", token: "A-token", refreshToken: "A-refresh" };
  const persist = createConfigPersister(createMemoryStore());
  const grant = { decision: "auto-allow", token: "synthetic-grant", actionId: "synthetic-action" };
  const native = vi.fn(async (command: string) => command === "request_action" ? grant : command === "consume_action" ? true : {});
  const gov = createTauriGovernance(native);
  const fetchImpl = vi.fn(async (_url: string, _init?: any) => ({ ok: true, status: 200, json: async () => ({ answer: "A-answer", attempts: [] }) }));
  const cascade = vi.fn((c: Config, p: client.CascadeParams) => client.cascade(c, p, { fetchImpl }));
  const localReply = { content: "A-answer", model: "synthetic-model" };
  const resolveOllamaModel = vi.fn(async () => "synthetic-model");
  const ollamaChat = vi.fn(async () => localReply);
  const directChat = vi.fn(async () => localReply);
  const get = vi.fn(async () => "synthetic-key-placeholder");
  const startCompare = vi.fn(async (_cfg: Config, _params: client.CompareParams, _opts: Parameters<typeof client.startCompare>[2]) => ({ id: "synthetic-research", status: "PENDING" }));
  const pollCompare = vi.fn(async (_cfg: Config, _id: string, _options: Parameters<typeof client.pollCompare>[2]): Promise<any> => ({ status: "COMPLETED", findings: { multiModel: { finalAnswer: "A-answer", synthesisParsed: true } } }));
  const cancelCompare = vi.fn(async (_cfg: Config, _id: string, _options: Parameters<typeof client.cancelCompare>[2]) => ({ success: true as const, status: "CANCELLED" as "CANCELLED" | "COMPLETED" | "FAILED" }));
  const cancelBtn = element(), hint = element();
  const renderCascadeAnswer = vi.fn(), renderPlainAnswer = vi.fn(), renderCompareAnswer = vi.fn();
  const refreshSavings = vi.fn(async () => {}), sendBtn = element();
  const compareControls = { read: vi.fn((): client.CompareParams["selections"] => undefined) };
  const companyInput = { value: "A-company" };
  const ta = { value: "A-prompt", focus() {} };
  const deps = { cfg, gov, vault: { get }, persist, t: (key: string) => key };
  // Local braavo daemon (plan 1.3) — the client is the tested daemon-client
  // surface; here only its transport outcome is synthetic.
  const daemon = {
    getConversation: vi.fn(),
    createConversation: vi.fn(async (input: { title?: string; provider: string; model: string }) => ({ id: "cv_A", title: input.title ?? "", provider: input.provider, model: input.model })),
    updateConversation: vi.fn(async (id: string, patch: { provider: string; model: string }) => ({ id, title: "", ...patch })),
    sendMessage: vi.fn(async (_id: string, _text: string, handlers: { onDelta?: (chunk: string, full: string) => void }): Promise<any> => {
      handlers.onDelta?.("A-", "A-"); return { text: "A-answer", stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 2 } };
    }),
    abort: vi.fn(async () => true),
    cancelStream: vi.fn(async () => true),
  };
  const renderStatusCard = vi.fn(), showTab = vi.fn(), changesPathInput = { value: "" };
  const retries: Array<undefined | (() => boolean)> = [];
  const renderErrorCard = vi.fn(), renderStoppedAnswer = vi.fn(), refreshDaemonConversations = vi.fn(async () => {});
  const readDaemonModel = vi.fn((): { provider: string; model: string } | { error: string } => ({ provider: "OLLAMA", model: "synthetic-model" }));
  const showDaemonHint = vi.fn();
  // BRA-UI-09: the real tray and composeWire; the sent-chip row is a spy (DOM only).
  const attachTray = createTray(), renderSentChips = vi.fn(() => element());
  const voice = { abortDictation: vi.fn(), stopSpeaking: vi.fn() };
  const computerPane = { discardPreview: vi.fn() };
  const releaseAwake = vi.fn();
  const localAwake = { take: vi.fn((): symbol | undefined => undefined), start: vi.fn(() => releaseAwake), reset: vi.fn(), clearPending: vi.fn() };
  const awakeEnd = vi.fn(), keepAwake = { begin: vi.fn((_signal: AbortSignal) => awakeEnd) };
  const ui = runInNewContext(compiled, {
    relayReceipts: false, setCompTurn() {},
    draftOwner: "A-label", usageReports: undefined, scopeStop: undefined, daemonConversationsFor, labelDaemonConversations,
    localAwake, keepAwake,
    computerPane, showDaemonModel: vi.fn(), applyMode: vi.fn(),
    micBtn: null, voice, settleWithin, STOP_STEP_TIMEOUT_MS: 100,
    stopsRunning: 0, stopEpoch: 0, setupUi: null, localModels: { reset: vi.fn() }, companyPanel: { discardReview: vi.fn() }, builder: { reset: vi.fn() },
    ...client, ...refusal, deps, cfg, sessionStore, t: deps.t,
    ta, companyInput, compareControls,
    localModelInput: { value: "synthetic-model" }, directProviderSel: { value: "synthetic-provider" }, directModelInput: { value: "synthetic-model" },
    updateStorageNotice() {}, redactSummary: (value: string) => value,
    AbortController, hint, sendBtn, cancelBtn, scroll: Object.assign(element(), { querySelector: () => null }), inspectorBody: element(), surface: "chat",
    document: { createTextNode: (text: string) => ({ textContent: text }) }, thinkingMotions: new Map(),
    el: element, scrollToEnd() {}, setChatMotion() {}, syncCrumb() {}, refreshSessionList() {}, trackMotion() {},
    createOwnedBrandMotion: () => null, answerMotion: () => "success", compareMotion, compareProgressMotion: () => "thinking",
    renderErrorCard: (_scroll: unknown, message: string, retry?: () => boolean, detail?: string) => { retries.push(retry); renderErrorCard(...(detail ? [message, detail] : [message])); }, renderCascadeAnswer, renderStoppedAnswer: (_s: unknown, answer: unknown) => renderStoppedAnswer(answer), renderCascadeInspector() {}, renderPlainAnswer, renderCompareAnswer, renderCompareInspector() {}, renderSourceInspector() {}, speakButton: () => null,
    renderStatusCard: (_s: unknown, _t: unknown, detail: string, see: unknown) => renderStatusCard(detail, see), changesPathInput, showTab,
    bumpActivity() {}, refreshSavings, removeThinking: (row: ReturnType<typeof element>) => row.remove(),
    isChatConversationsEnabled: () => false, chatConversation: createChatConversation({ open: async () => null, close: async () => null, usage: async () => null }), renderConversationControl() {}, ApiError: client.ApiError,
    toCascadeView, toCompareView, cascade, startCompare, pollCompare, cancelCompare,
    resolveOllamaHost: () => "http://localhost:11434", resolveOllamaModel, ollamaChat,
    isDirectProvider: () => true, resolveDirectModel: () => "synthetic-model", directChat,
    // The real reservation over the synthetic transport.
    budgetCompany, HoldRefused, spendRefusal,
    withSpendHold: (c: HeldCall, send: Parameters<typeof withSpendHold>[1]) => withSpendHold({ ...c, fetchImpl: fetchImpl as never, wait: async () => {} }, send),
    OllamaUnreachableError: class extends Error {}, DirectApiError,
    isolated: (text: string) => text, daemon, DaemonError, readDaemonModel, showDaemonHint, connectDaemon: vi.fn(async () => {}),
    attachTray, composeWire, wireExceeds, renderSentChips, chatUsageParts, usageLine: element, getLocale: () => "en",
    deriveTitle: (text: string) => text, kv: element, historySearch: element(), refreshDaemonConversations,
    ...extra(cfg, fetchImpl),
  }) as { draft(): { owner: string; text: string } | null; run(): Promise<void>; typed(): Promise<void>; retry(text: string, mode: string): boolean; seeDetails: { target(): string; label(target: string): string; open(target: string): void }; cancel(): void; newChat(): void; load(id: string): void; loadDaemon(id: string): Promise<void>; stop(hard?: boolean): Promise<string> | undefined; setStopping(n: number): void; setVoice(v: unknown): void; dispose(): void; setMode(mode: string): void };
  ui.setMode(mode);
  const switchOwner = (boundary: "logout" | "B" | "base" | "dispose" | "same-pair") => {
    if (boundary === "dispose") { ui.dispose(); return; }
    if (boundary === "base") { cfg.apiUrl = "https://other.example.invalid/api/v1"; return; }
    performSignOut(cfg, { persist, onSignedOut: () => { ui.dispose(); sessionStore.clearMemory(); values.clear(); } }, async () => {});
    if (boundary === "B" || boundary === "same-pair") {
      client.invalidateSession(cfg); cfg.token = boundary === "B" ? "B-token" : "A-token"; cfg.refreshToken = boundary === "B" ? "B-refresh" : "A-refresh";
      void persist(cfg);
    }
  };
  return { ...ui, localAwake, releaseAwake, keepAwake, awakeEnd, computerPane, voice, attachTray, renderSentChips, retries, renderStatusCard, showTab, changesPathInput, daemon, renderErrorCard, refreshDaemonConversations, readDaemonModel, showDaemonHint, renderStoppedAnswer, cfg, deps, native, companyInput, compareControls, ta, grant, fetchImpl, cascade, resolveOllamaModel, ollamaChat, directChat, get, startCompare, pollCompare, cancelCompare, cancelBtn, hint, renderCascadeAnswer, renderPlainAnswer, renderCompareAnswer, refreshSavings, sessionStore, sendBtn, switchOwner };
}

describe("what a person was writing when the session ended elsewhere", () => {
  it.each(["cascade", "compare"])("a message on its way (%s) and the next one in the box are both kept", async mode => {
    const f = fixture(mode), response = delayed<any>();
    const work = mode === "cascade" ? f.cascade : f.startCompare;
    work.mockImplementation(() => response.promise);
    expect(f.draft()).toEqual({ owner: "A-label", text: "A-prompt", usage: "", stop: "", files: [] });
    const pending = f.run(); await vi.waitFor(() => expect(work).toHaveBeenCalled());
    expect(f.ta.value).toBe("");
    expect(f.draft()?.text).toBe("A-prompt");
    f.ta.value = "next";
    expect(f.draft()?.text).toBe("A-prompt\n\nnext");
    response.reject(new Error("offline")); await pending;
    // Once it is answered or failed it stands in the conversation, not in the box.
    expect(f.draft()?.text).toBe("next");
    f.ta.value = " ";
    expect(f.draft()).toBeNull();
  });

  it("the typed reasons and the waiting files count too", () => {
    const view = (text: string) => ({ typed: () => text });
    const f = fixture("cascade", () => ({ usageReports: view("read from the bill"), scopeStop: view(" ") }));
    f.ta.value = "";
    expect(f.draft()).toMatchObject({ text: "", usage: "read from the bill", stop: "" });
    const g = fixture(); g.ta.value = "";
    const file = { id: 1, name: "a.txt", size: 1, content: "a" };
    g.attachTray.add(file);
    expect(g.draft()).toMatchObject({ text: "", files: [file] });
  });

  it("the next workspace of the same account puts each back in its place", () => {
    const code = workspace.getText(source);
    expect(code).toContain("const returned = takeBack(draftOwner);");
    expect(code).toContain("for (const file of returned?.files ?? []) attachTray.add(file);");
    expect(code).toContain("mountUsageReports({ t, cfg, reason: returned?.usage,");
    expect(code).toContain("mountScopeStop({ t, cfg, reason: returned?.stop,");
    expect(code).toContain("ta.value = returned.text;");
  });
});

describe("actual workspace operation ownership", () => {
  it.each(["cascade", "local", "direct", "compare"])("Kill aborts %s and ignores its late result", async mode => {
    const f = fixture(mode), response = delayed<any>();
    const work = mode === "cascade" ? f.cascade : mode === "local" ? f.ollamaChat : mode === "direct" ? f.directChat : f.startCompare;
    work.mockImplementation(() => response.promise);
    const pending = f.run(); await vi.waitFor(() => expect(work).toHaveBeenCalled());
    const args = work.mock.calls[0] as unknown[];
    const options = args[args.length - 1] as { signal: AbortSignal };
    expect(options.signal.aborted).toBe(false); f.stop(); expect(options.signal.aborted).toBe(true);
    response.resolve(mode === "compare" ? { id: "late", status: "PENDING" } : { content: "late", answer: "late", model: "test" });
    await pending; expect(f.sessionStore.list()[0]?.entries.map(entry => entry.role)).toEqual(["user"]);
    expect(f.sendBtn.disabled).toBe(false);
  });
  // MOB-05
  it.each(["cascade", "local", "direct", "compare"])("counts %s as work only after the question to the person, and until it ends", async mode => {
    const f = fixture(mode), gate = delayed<any>(), response = delayed<any>();
    const work = mode === "cascade" ? f.cascade : mode === "local" ? f.ollamaChat : mode === "direct" ? f.directChat : f.startCompare;
    work.mockImplementation(() => response.promise);
    f.native.mockImplementation(async command => command === "request_action" ? gate.promise : true);
    const pending = f.run(); await vi.waitFor(() => expect(f.native).toHaveBeenCalled());
    expect(f.keepAwake.begin).not.toHaveBeenCalled();
    gate.resolve(f.grant); await vi.waitFor(() => expect(work).toHaveBeenCalled());
    expect(f.keepAwake.begin).toHaveBeenCalledOnce(); expect(f.awakeEnd).not.toHaveBeenCalled();
    // Stop ends it through this signal, before the late answer.
    const signal = f.keepAwake.begin.mock.calls[0]![0];
    f.stop(); expect(signal.aborted).toBe(true);
    response.reject(new Error("synthetic")); await pending;
    expect(f.awakeEnd).toHaveBeenCalledOnce();
  });
  it("captures company/model/effort before confirmation and forwards the exact selection", async () => {
    const f = fixture("compare"), gate = delayed<any>();
    f.compareControls.read.mockReturnValue([{ provider: "CEREBRAS", model: "gpt-oss-120b", reasoningEffort: "high" }]);
    f.native.mockImplementation(async command => command === "request_action" ? gate.promise : true);
    const pending = f.run();
    f.companyInput.value = "B-company";
    f.compareControls.read.mockReturnValue([{ provider: "OPENAI", model: "other" }]);
    gate.resolve(f.grant); await pending;
    expect(f.startCompare).toHaveBeenCalledWith(f.cfg, { companyId: "A-company", query: "A-prompt",
      selections: [{ provider: "CEREBRAS", model: "gpt-oss-120b", reasoningEffort: "high" }] }, { signal: expect.any(AbortSignal), retainAck: expect.any(Function) });
  });
  it("blocks unready explicit choices before governance, network or clearing the draft", async () => {
    const f = fixture("compare"); f.compareControls.read.mockImplementation(() => { throw Error("Load models"); });
    await f.run(); expect(f.native).not.toHaveBeenCalled(); expect(f.startCompare).not.toHaveBeenCalled();
    expect(f.ta.value).toBe("A-prompt"); expect(f.sessionStore.list()).toEqual([]);
  });
  it.each(["cascade", "compare", "local", "direct"])("keeps the current %s operation working", async mode => {
    const f = fixture(mode); await f.run();
    expect(f.sessionStore.list()[0]?.entries.map(e => e.role)).toEqual(["user", "assistant"]);
    expect(f.sendBtn.disabled).toBe(false);
  });
  it.each(["logout", "B", "base", "dispose", "same-pair"] as const)("does not dispatch a prompt after %s while native confirmation waits", async boundary => {
    const f = fixture(), gate = delayed<any>();
    f.native.mockImplementation(async command => command === "request_action" ? gate.promise : true);
    const pending = f.run(); await vi.waitFor(() => expect(f.native).toHaveBeenCalled());
    f.switchOwner(boundary); gate.resolve(f.grant); await pending;
    expect(f.fetchImpl).not.toHaveBeenCalled(); expect(f.refreshSavings).not.toHaveBeenCalled();
  });
  it.each(["cascade", "compare", "local", "direct", "daemon"])("retires late %s approval requests after an API owner change", async mode => {
    const f = fixture(mode), gate = delayed<{ decision: string; actionId: string }>();
    f.native.mockImplementation(async command => command === "request_action" ? gate.promise : true);
    const pending = f.run();
    await vi.waitFor(() => expect(f.native).toHaveBeenCalledWith("request_action", expect.anything()));
    f.switchOwner("base");
    gate.resolve({ decision: "require-approval", actionId: "old-owner" });
    await pending;
    expect(f.native).toHaveBeenCalledWith("reject_action", expect.objectContaining({ actionId: "old-owner" }));
    expect(f.native).not.toHaveBeenCalledWith("consume_action", expect.anything());
  });
  it("keeps the submitted lane fixed while confirmation waits", async () => {
    const f = fixture(), gate = delayed<any>();
    f.native.mockImplementation(async command => command === "request_action" ? gate.promise : true);
    const pending = f.run(); f.setMode("compare"); gate.resolve(f.grant); await pending;
    expect(f.cascade).toHaveBeenCalledOnce(); expect(f.startCompare).not.toHaveBeenCalled();
    expect(f.sessionStore.list()[0]?.entries.every(e => e.mode === "cascade")).toBe(true);
  });
  it("stops local transport after ownership changes during model lookup", async () => {
    const f = fixture("local"), model = delayed<string>(); f.resolveOllamaModel.mockImplementation(async () => model.promise);
    const pending = f.run(); await vi.waitFor(() => expect(f.resolveOllamaModel).toHaveBeenCalledOnce());
    f.switchOwner("B"); model.resolve("synthetic-model"); await pending; expect(f.ollamaChat).not.toHaveBeenCalled();
  });
  it("stops direct transport after a cancelled confirmation", async () => {
    const f = fixture("direct"), gate = delayed<any>();
    f.native.mockImplementation(async command => command === "request_action" ? gate.promise : true);
    const pending = f.run(); f.switchOwner("B"); gate.resolve(f.grant); await pending;
    expect(f.get).not.toHaveBeenCalled(); expect(f.directChat).not.toHaveBeenCalled();
  });
  it("stops direct transport after ownership changes during the native read", async () => {
    const f = fixture("direct"), key = delayed<string>(); f.get.mockImplementation(async () => key.promise);
    const pending = f.run(); await vi.waitFor(() => expect(f.get).toHaveBeenCalledOnce());
    f.switchOwner("B"); key.resolve("synthetic-key-placeholder"); await pending; expect(f.directChat).not.toHaveBeenCalled();
  });
  it("discards the API result even if the client completed just before the UI boundary", async () => {
    const f = fixture();
    f.cascade.mockImplementation(async (cfg, params) => {
      const result = await client.cascade(cfg, params, { fetchImpl: f.fetchImpl });
      f.newChat(); f.switchOwner("B"); return result;
    });
    await f.run(); expect(f.fetchImpl).toHaveBeenCalledOnce();
    expect(f.sessionStore.list()).toEqual([]); expect(f.renderCascadeAnswer).not.toHaveBeenCalled();
    expect(f.refreshSavings).not.toHaveBeenCalled();
  });
  it.each(["local", "direct"])("discards a late %s result without recreating a cleared transcript", async mode => {
    const f = fixture(mode), reply = delayed<{ content: string; model: string }>();
    const transport = mode === "local" ? f.ollamaChat : f.directChat;
    transport.mockImplementation(async () => reply.promise);
    const pending = f.run(); await vi.waitFor(() => expect(transport).toHaveBeenCalledOnce());
    f.newChat(); f.switchOwner("B"); reply.resolve({ content: "A-answer", model: "synthetic-model" }); await pending;
    expect(f.sessionStore.list()).toEqual([]); expect(f.renderPlainAnswer).not.toHaveBeenCalled();
  });
  it("drops a late provider failure after the workspace is replaced", async () => {
    const f = fixture(), reply = delayed<any>(); f.cascade.mockImplementation(async () => reply.promise);
    const pending = f.run(); await vi.waitFor(() => expect(f.cascade).toHaveBeenCalledOnce());
    f.newChat(); f.switchOwner("B"); reply.reject(Error("synthetic old failure")); await pending;
    expect(f.sessionStore.list()).toEqual([]); expect(f.refreshSavings).not.toHaveBeenCalled();
  });
  it("keeps a new empty chat clear when the previous operation finishes", async () => {
    const f = fixture(), reply = delayed<any>(); f.cascade.mockImplementation(async () => reply.promise);
    const pending = f.run(); await vi.waitFor(() => expect(f.cascade).toHaveBeenCalledOnce());
    f.newChat(); expect(f.sendBtn.disabled).toBe(false);
    reply.resolve({ answer: "A-answer", attempts: [] }); await pending;
    expect(f.sessionStore.list()[0]?.entries.map(e => e.role)).toEqual(["user"]);
    expect(f.renderCascadeAnswer).not.toHaveBeenCalled(); expect(f.refreshSavings).not.toHaveBeenCalled();
  });
});

describe("compare polling owner continuity", () => {
  it("does not make a second request after a new session begins in onTick", async () => {
    const cfg: Config = { apiUrl: "https://api.example.invalid/api/v1", token: "A", refreshToken: "A-r" };
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ status: "RUNNING" }) }));
    await expect(client.pollCompare(cfg, "A-research", { fetchImpl, intervalMs: 0, maxAttempts: 2, onTick: () => { client.invalidateSession(cfg); cfg.token = "B"; cfg.refreshToken = "B-r"; } })).rejects.toBeInstanceOf(client.SessionChangedError);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
  it("stops polling when its UI is replaced under the same account", async () => {
    const cfg: Config = { apiUrl: "https://api.example.invalid/api/v1", token: "A" };
    let mounted = true;
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ status: "RUNNING" }) }));
    await expect(client.pollCompare(cfg, "A-research", { fetchImpl, intervalMs: 0, isCurrent: () => mounted, onTick: () => { mounted = false; } })).rejects.toBeInstanceOf(client.SessionChangedError);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
  it("keeps polling through a normal same-owner refresh", async () => {
    const cfg: Config = { apiUrl: "https://api.example.invalid/api/v1", token: "A", refreshToken: "A-r" };
    let gets = 0;
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith("/auth/refresh")) return { ok: true, status: 200, json: async () => ({ token: "A2", refreshToken: "A-r2" }) };
      gets++;
      if (gets === 1) return { ok: false, status: 401, json: async () => ({ error: "expired" }) };
      return { ok: true, status: 200, json: async () => ({ status: gets === 2 ? "RUNNING" : "COMPLETED" }) };
    });
    const save = vi.fn();
    await expect(client.pollCompare(cfg, "A-research", { fetchImpl, save, intervalMs: 0 })).resolves.toMatchObject({ status: "COMPLETED" });
    expect(cfg.token).toBe("A2"); expect(save).toHaveBeenCalledOnce(); expect(gets).toBe(3);
  });
});

describe("current server Compare terminal outcomes in the actual workspace", () => {
  const partial = {
    finalAnswer: "paid candidate fallback", synthesis: "untrusted synthesis",
    synthesisParsed: false, synthesisStatus: "invalid_structured",
    synthesizerError: "Invalid structured synthesis: finalAnswer must be a string",
    perModel: [{ provider: "synthetic", model: "candidate", answer: "paid candidate fallback", costUsd: 0.002 }],
    consensus: ["untrusted consensus"], disagreements: ["untrusted disagreement"], totalCostUsd: 0.003,
  };
  it.each(["FAILED", "COMPLETED"])("never records malformed synthesis as an assistant answer or a successful spend (%s)", async status => {
    const f = fixture("compare");
    f.pollCompare.mockResolvedValue({ status, findings: { multiModel: partial } });
    await f.run();
    const entries = f.sessionStore.list()[0]!.entries;
    expect(entries.map(e => e.role)).toEqual(["user", "error"]);
    expect(entries[1]!.text).toBe(`refusal.general ${partial.synthesizerError}`);
    const settled = f.native.mock.calls.filter(([command]) => command === "settle_action");
    expect(settled).toHaveLength(1);
    expect(settled[0]).toEqual(["settle_action", expect.objectContaining({ kind: "server.dispatch", outcome: "error" })]);
    const view = f.renderCompareAnswer.mock.calls[0]![1];
    expect(view).toMatchObject({ status: "FAILED", finalAnswer: "", synthesis: "", consensus: [], disagreements: [], totalCostUsd: 0.003 });
    expect(view.perModel[0].answer).toBe(partial.perModel[0]!.answer);
    expect(f.startCompare).toHaveBeenCalledOnce();
    expect(f.pollCompare).toHaveBeenCalledOnce();
    expect(f.sendBtn.disabled).toBe(false);
  });

  it.each(["FAILED", "CANCELLED"])("keeps a terminal %s without findings out of the assistant transcript", async status => {
    const f = fixture("compare");
    f.pollCompare.mockResolvedValue({ status, error: "synthetic terminal failure" });
    await f.run();
    expect(f.sessionStore.list()[0]!.entries[1]).toMatchObject({ role: "error", text: status === "CANCELLED" ? "chat.cancelled" : "refusal.general synthetic terminal failure" });
    expect(f.native.mock.calls.filter(([command]) => command === "settle_action")[0]).toEqual([
      "settle_action", expect.objectContaining({ outcome: "error" }),
    ]);
  });

  it.each(["structured", "plain_text", "budget_skipped", "unavailable"])("preserves the current server's usable %s answer", async synthesisStatus => {
    const f = fixture("compare");
    f.pollCompare.mockResolvedValue({ status: "COMPLETED", findings: { multiModel: {
      finalAnswer: "usable answer", synthesisStatus, synthesisParsed: synthesisStatus === "structured",
    } } });
    await f.run();
    expect(f.sessionStore.list()[0]!.entries[1]).toMatchObject({ role: "assistant", text: "usable answer" });
    expect(f.native.mock.calls.filter(([command]) => command === "settle_action")[0]).toEqual([
      "settle_action", expect.objectContaining({ outcome: "success" }),
    ]);
  });

  it("does not audit an empty completed payload as a usable answer", async () => {
    const f = fixture("compare");
    f.pollCompare.mockResolvedValue({ status: "COMPLETED", findings: { multiModel: { finalAnswer: "  " } } });
    await f.run();
    expect(f.sessionStore.list()[0]!.entries[1]!.role).toBe("error");
    expect(f.native.mock.calls.filter(([command]) => command === "settle_action")[0]).toEqual([
      "settle_action", expect.objectContaining({ outcome: "error" }),
    ]);
  });

  it("renders paid partial candidates with an explicit failure, without a final-answer or raw-fallback badge", () => {
    const renderer = source.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === "renderCompareAnswer")!.getText(source);
    const nodes = source.statements.find(n => ts.isVariableStatement(n) && n.getText(source).includes("const saidNodes"))!.getText(source);
    const compiledRenderer = ts.transpileModule(`${nodes}\n${renderer}\nrenderCompareAnswer;`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    function node(_tag: string, _class?: string, text = "") {
      return { text, children: [] as any[], style: {} as Record<string, string>, append(...children: any[]) { this.children.push(...children); } };
    }
    const render = runInNewContext(compiledRenderer, { ...refusal, formatUsd, speakButton: () => null, el: node, document: { createTextNode: (text: string) => node("text", undefined, text) } });
    const scroll = node("section");
    render(scroll, toCompareView({ status: "FAILED", findings: { multiModel: partial } }), (key: string) => key);
    const text = (n: ReturnType<typeof node>): string => [n.text, ...n.children.map(text)].join(" ");
    const painted = text(scroll);
    expect(painted).toContain("paid candidate fallback");
    expect(painted).toContain(formatUsd(0.002));
    expect(painted).toContain("chat.statusNoFinal");
    expect(painted).not.toContain("FAILED"); // the server's code is no word for a person
    expect(painted).toContain(partial.synthesizerError);
    expect(painted).not.toContain("chat.finalAnswer");
    expect(painted).not.toContain("chat.unparsed");
    expect(painted).not.toContain("untrusted synthesis");
    expect(painted).not.toContain("untrusted consensus");
  });
});

describe("workspace hard stop", () => {
  it.each(["cascade", "direct", "local", "compare", "daemon"])("refuses %s while Stop is pending without clearing the draft", async mode => {
    const f = fixture(mode), draft = f.ta.value;
    f.setStopping(1);
    await f.run();
    expect(f.ta.value).toBe(draft);
    expect(f.native).not.toHaveBeenCalled();
    expect(f.startCompare).not.toHaveBeenCalled();
    expect(f.daemon.sendMessage).not.toHaveBeenCalled();
  });
  it("ends voice rather than rearming the mic and stops read-aloud", () => {
    const f = fixture(), vc = { active: true, end: vi.fn(), cancelTurn: vi.fn() };
    f.setVoice(vc);
    f.stop(true);
    expect(vc.end).toHaveBeenCalledOnce();
    expect(vc.cancelTurn).not.toHaveBeenCalled();
    expect(f.voice.abortDictation).toHaveBeenCalledWith("dictation");
    expect(f.voice.stopSpeaking).toHaveBeenCalledOnce();
  });
  it.each(["CANCELLED", "COMPLETED", "error"] as const)("reports Compare %s independently of the poll signal", async status => {
    const f = fixture("compare"), polling = delayed<any>();
    f.pollCompare.mockImplementation(() => polling.promise);
    if (status === "error") f.cancelCompare.mockRejectedValue(new Error("offline"));
    else f.cancelCompare.mockResolvedValue({ success: true, status });
    const run = f.run();
    await vi.waitFor(() => expect(f.pollCompare).toHaveBeenCalledOnce());
    const poll = f.pollCompare.mock.calls[0][2]!.signal!;
    const stopped = f.stop(true);
    expect(poll.aborted).toBe(true);
    expect(f.cancelCompare).toHaveBeenCalledOnce();
    expect(f.cancelCompare.mock.calls[0][1]).toBe("synthetic-research");
    expect(f.cancelCompare.mock.calls[0][2]!.signal).not.toBe(poll);
    expect(await stopped).toBe(status === "error" ? "unknown" : status === "CANCELLED" ? "cancelled" : "finished");
    polling.resolve({ status: "COMPLETED" });
    await run;
    expect(f.renderCompareAnswer).not.toHaveBeenCalled();
  });
  it("never refreshes or replays a stopped Compare start on late 401", async () => {
    const f = fixture("compare"), starting = delayed<any>();
    const fetchImpl = vi.fn(async () => starting.promise);
    f.startCompare.mockImplementation((cfg, params, opts) => client.startCompare(cfg, params, { ...opts, fetchImpl }));
    const run = f.run();
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());
    await f.stop(true);
    starting.resolve({ ok: false, status: 401 });
    await run;
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(f.cancelCompare).not.toHaveBeenCalled();
  });
  it.each([false, true])("only cancels a late job for its original account (switched=%s)", async switched => {
    const f = fixture("compare"), starting = delayed<any>();
    f.startCompare.mockImplementation((cfg, params, opts) => client.startCompare(cfg, params, {
      ...opts, fetchImpl: async () => starting.promise,
    }));
    const run = f.run();
    await vi.waitFor(() => expect(f.startCompare).toHaveBeenCalledOnce());
    expect(await f.stop(true)).toBe("unknown");
    if (switched) f.switchOwner("B");
    starting.resolve({ ok: true, status: 200, json: async () => ({ id: "late", status: "PENDING" }) });
    await run;
    expect(f.cancelCompare).toHaveBeenCalledTimes(switched ? 0 : 1);
    expect(f.pollCompare).not.toHaveBeenCalled();
  });
});

describe("actual Compare cancel handler", () => {
  it("waits for the server cancellation response, then aborts polling and records its soft-cancel notice", async () => {
    const f = fixture("compare"), polling = delayed<any>(), cancellation = delayed<any>();
    f.pollCompare.mockImplementation(() => polling.promise);
    f.cancelCompare.mockImplementation(() => cancellation.promise);
    const pending = f.run();
    await vi.waitFor(() => expect(f.pollCompare).toHaveBeenCalledOnce());
    expect(f.cancelBtn.style.display).toBe(""); expect(f.sendBtn.disabled).toBe(true);
    const signal = f.pollCompare.mock.calls[0][2]!.signal!;
    f.cancel(); f.cancel();
    expect(f.cancelCompare).toHaveBeenCalledExactlyOnceWith(f.cfg, "synthetic-research", expect.objectContaining({ signal }));
    expect(f.cancelBtn.disabled).toBe(true); expect(signal.aborted).toBe(false);
    cancellation.resolve({ success: true, status: "CANCELLED" }); await pending;
    expect(signal.aborted).toBe(true); expect(f.sendBtn.disabled).toBe(false); expect(f.cancelBtn.style.display).toBe("none");
    expect(f.sessionStore.list()[0]!.entries.map(entry => [entry.role, entry.text])).toEqual([["user", "A-prompt"], ["error", "chat.cancelled"]]);
    polling.resolve({ status: "COMPLETED", findings: { multiModel: { finalAnswer: "late answer" } } });
    await Promise.resolve(); expect(f.sessionStore.list()[0]!.entries).toHaveLength(2);
  });
  it("allows another cancel attempt after a failure while the original compare keeps running", async () => {
    const f = fixture("compare"), polling = delayed<any>();
    f.pollCompare.mockImplementation(() => polling.promise);
    f.cancelCompare.mockRejectedValueOnce(new client.ApiError(503, "RAW_PRIVATE_DETAIL"));
    const pending = f.run(); await vi.waitFor(() => expect(f.pollCompare).toHaveBeenCalledOnce());
    f.cancel(); await vi.waitFor(() => expect(f.cancelBtn.disabled).toBe(false));
    expect(f.sendBtn.disabled).toBe(true); expect(f.sessionStore.list()[0]!.entries).toHaveLength(1);
    f.cancel(); await pending;
    expect(f.cancelCompare).toHaveBeenCalledTimes(2);
    expect(f.sessionStore.list()[0]!.entries[1]!.text).toBe("chat.cancelled");
  });
  it.each(["COMPLETED", "FAILED"] as const)("preserves a %s result when completion races cancellation", async status => {
    const f = fixture("compare"), polling = delayed<any>();
    f.pollCompare.mockImplementation(() => polling.promise);
    f.cancelCompare.mockResolvedValue({ success: true, status });
    const pending = f.run(); await vi.waitFor(() => expect(f.pollCompare).toHaveBeenCalledOnce());
    f.cancel(); await vi.waitFor(() => expect(f.cancelCompare).toHaveBeenCalledOnce());
    await Promise.resolve();
    expect(f.pollCompare.mock.calls[0][2]!.signal!.aborted).toBe(false);
    polling.resolve(status === "COMPLETED" ? { status, findings: { multiModel: { finalAnswer: "completed before cancel", synthesisParsed: true } } } : { status, error: "failed before cancel" });
    await pending;
    expect(f.sessionStore.list()[0]!.entries[1]).toMatchObject({ role: status === "COMPLETED" ? "assistant" : "error", text: status === "COMPLETED" ? "completed before cancel" : "refusal.general failed before cancel" });
  });
  it.each(["new chat", "dispose", "account", "api"])("discards delayed cancellation feedback after %s", async boundary => {
    const f = fixture("compare"), polling = delayed<any>(), cancellation = delayed<any>();
    f.pollCompare.mockImplementation(() => polling.promise); f.cancelCompare.mockImplementation(() => cancellation.promise);
    const pending = f.run(); await vi.waitFor(() => expect(f.pollCompare).toHaveBeenCalledOnce());
    f.cancel();
    if (boundary === "new chat") f.newChat();
    if (boundary === "dispose") f.dispose();
    if (boundary === "account") f.switchOwner("B");
    if (boundary === "api") f.switchOwner("base");
    cancellation.resolve({ success: true, status: "CANCELLED" });
    polling.resolve({ status: "COMPLETED", findings: { multiModel: { finalAnswer: "old account answer" } } });
    await pending; expect(f.renderCompareAnswer).not.toHaveBeenCalled();
    for (const session of f.sessionStore.list()) expect(session.entries.every(entry => entry.role === "user")).toBe(true);
  });
  it("restores send controls and records API errors in the active transcript", async () => {
    const f = fixture("compare"); f.startCompare.mockRejectedValue(new client.ApiError(503, "synthetic unavailable"));
    await f.run(); expect(f.sendBtn.disabled).toBe(false); expect(f.cancelBtn.style.display).toBe("none");
    expect(f.sessionStore.list()[0]!.entries[1]).toMatchObject({ role: "error", text: "refusal.noWords 503 · synthetic unavailable" });
    expect(f.pollCompare).not.toHaveBeenCalled(); expect(f.cancelCompare).not.toHaveBeenCalled();
  });
});

describe("reviewed Compare cancellation feedback races", () => {
  it("keeps the soft-cancel notice when polling observes CANCELLED before the cancel acknowledgement", async () => {
    const f = fixture("compare"), polling = delayed<any>(), cancellation = delayed<any>();
    f.pollCompare.mockImplementation(() => polling.promise); f.cancelCompare.mockImplementation(() => cancellation.promise);
    const pending = f.run(); await vi.waitFor(() => expect(f.pollCompare).toHaveBeenCalledOnce());
    f.cancel(); polling.resolve({ status: "CANCELLED" }); await pending;
    expect(f.renderCompareAnswer.mock.calls[0]![1]).toMatchObject({ status: "CANCELLED", error: "chat.cancelled" });
    expect(f.sessionStore.list()[0]!.entries[1]).toMatchObject({ role: "error", text: "chat.cancelled" });
    expect(f.pollCompare.mock.calls[0][2]!.signal!.aborted).toBe(true);
    cancellation.resolve({ success: true, status: "CANCELLED" }); await Promise.resolve();
    expect(f.sessionStore.list()[0]!.entries).toHaveLength(2); expect(f.hint.style.display).toBe("none");
  });
  it("clears the failed-cancel notice as soon as retry begins and keeps it cleared after acknowledgement", async () => {
    const f = fixture("compare"), polling = delayed<any>(), cancellation = delayed<any>();
    f.pollCompare.mockImplementation(() => polling.promise);
    f.cancelCompare.mockRejectedValueOnce(new client.ApiError(503, "synthetic failure")).mockImplementationOnce(() => cancellation.promise);
    const pending = f.run(); await vi.waitFor(() => expect(f.pollCompare).toHaveBeenCalledOnce());
    f.cancel(); await vi.waitFor(() => expect(f.cancelBtn.disabled).toBe(false));
    expect(f.hint).toMatchObject({ textContent: "chat.cancelFailed", style: { display: "block" } });
    f.cancel(); expect(f.hint.style.display).toBe("none"); expect(f.hint.textContent).toBe("");
    cancellation.resolve({ success: true, status: "CANCELLED" }); await pending;
    expect(f.hint.style.display).toBe("none"); expect(f.hint.textContent).toBe("");
  });
  it.each(["COMPLETED", "FAILED", "CANCELLED"] as const)("clears failed-cancel feedback when polling finishes %s", async status => {
    const f = fixture("compare"), polling = delayed<any>(); f.pollCompare.mockImplementation(() => polling.promise);
    f.cancelCompare.mockRejectedValueOnce(new client.ApiError(503, "synthetic failure"));
    const pending = f.run(); await vi.waitFor(() => expect(f.pollCompare).toHaveBeenCalledOnce());
    f.cancel(); await vi.waitFor(() => expect(f.cancelBtn.disabled).toBe(false)); expect(f.hint.style.display).toBe("block");
    polling.resolve({ status, findings: { multiModel: { finalAnswer: "terminal answer", perModel: [{ provider: "synthetic", model: "synthetic", answer: "paid partial", costUsd: 0.002 }], totalCostUsd: 0.002 } } });
    await pending; expect(f.hint.style.display).toBe("none"); expect(f.hint.textContent).toBe("");
    if (status === "CANCELLED") {
      expect(f.renderCompareAnswer.mock.calls[0]![1]).toMatchObject({ error: "chat.cancelled", totalCostUsd: 0.002, perModel: [{ answer: "paid partial" }] });
      expect(f.sessionStore.list()[0]!.entries[1]!.text).toBe("chat.cancelled");
    }
  });
  it.each(["new chat", "load session"])("clears failed-cancel feedback on %s and ignores the later poll result", async boundary => {
    const f = fixture("compare"), polling = delayed<any>(); f.pollCompare.mockImplementation(() => polling.promise);
    f.cancelCompare.mockRejectedValueOnce(new client.ApiError(503, "synthetic failure"));
    const pending = f.run(); await vi.waitFor(() => expect(f.pollCompare).toHaveBeenCalledOnce());
    f.cancel(); await vi.waitFor(() => expect(f.cancelBtn.disabled).toBe(false)); expect(f.hint.style.display).toBe("block");
    if (boundary === "new chat") f.newChat(); else f.load(f.sessionStore.list()[0]!.id);
    expect(f.hint.style.display).toBe("none"); expect(f.hint.textContent).toBe(""); expect(f.cancelBtn.style.display).toBe("none");
    polling.resolve({ status: "CANCELLED" }); await pending;
    expect(f.hint.style.display).toBe("none"); expect(f.renderCompareAnswer).not.toHaveBeenCalled();
  });
});

describe("daemon chat lane (plan 1.3)", () => {
  it("creates the conversation in the daemon, streams the turn and keeps no local transcript", async () => {
    const f = fixture("daemon"); await f.run();
    expect(f.daemon.createConversation).toHaveBeenCalledWith({ title: "A-prompt", provider: "OLLAMA", model: "synthetic-model" });
    expect(f.daemon.sendMessage).toHaveBeenCalledWith("cv_A", "A-prompt", expect.any(Object));
    expect(f.sessionStore.list()).toEqual([]);
    expect(JSON.stringify(f.native.mock.calls.find(call => call[0] === "request_action"))).toContain("local.dispatch");
    expect(f.renderErrorCard).not.toHaveBeenCalled();
    expect(f.refreshDaemonConversations).toHaveBeenCalled();
    expect(f.sendBtn.disabled).toBe(false);
  });
  it("blocks a daemon turn without a usable model before governance or clearing the draft", async () => {
    const f = fixture("daemon");
    f.readDaemonModel.mockReturnValue({ error: "chat.daemonNoModels" });
    await f.run();
    expect(f.showDaemonHint).toHaveBeenCalledWith("chat.daemonNoModels");
    expect(f.native).not.toHaveBeenCalled(); expect(f.daemon.createConversation).not.toHaveBeenCalled();
    expect(f.ta.value).toBe("A-prompt");
  });
  it("Kill aborts the daemon turn (abort + disconnect) and ignores its late result", async () => {
    const f = fixture("daemon"), response = delayed<any>();
    f.daemon.sendMessage.mockImplementation(() => response.promise);
    const pending = f.run(); await vi.waitFor(() => expect(f.daemon.sendMessage).toHaveBeenCalled());
    f.stop();
    expect(f.daemon.abort).toHaveBeenCalledWith("cv_A");
    expect(f.daemon.cancelStream).toHaveBeenCalledWith("cv_A");
    response.resolve({ text: "late", stopReason: "aborted" }); await pending;
    expect(f.renderErrorCard).not.toHaveBeenCalled();
    expect(f.sessionStore.list()).toEqual([]);
    expect(f.sendBtn.disabled).toBe(false);
  });
  it("Stop asks the daemon to abort gracefully and keeps the stream open for the partial answer", async () => {
    const f = fixture("daemon"), response = delayed<any>();
    f.daemon.sendMessage.mockImplementation(() => response.promise);
    const pending = f.run(); await vi.waitFor(() => expect(f.daemon.sendMessage).toHaveBeenCalled());
    f.cancel();
    expect(f.daemon.abort).toHaveBeenCalledWith("cv_A");
    expect(f.daemon.cancelStream).not.toHaveBeenCalled();
    response.resolve({ text: "partial", stopReason: "aborted" }); await pending;
    expect(f.renderErrorCard).not.toHaveBeenCalled();
  });
  it.each([
    [new DaemonError(409, "busy", "a turn is already streaming"), "chat.daemonBusy"],
    [new DaemonError(400, "missing-key", "no anthropic key; run: braavo keys add anthropic"), "chat.daemonMissingKey"],
    [new DaemonError(0, "not-running", "daemon-not-running"), "chat.daemonOffline"],
  ])("maps %s to an honest error card", async (error, key) => {
    const f = fixture("daemon");
    f.daemon.sendMessage.mockImplementation(async () => { throw error; });
    await f.run();
    expect(f.renderErrorCard).toHaveBeenCalledWith(key);
    expect(f.sendBtn.disabled).toBe(false);
  });
});

describe("UI-02 sohbet durum/hata kartları (gerçek kapanışlar)", () => {
  it("direct modda tek durum kartı, model adıyla", async () => {
    const f = fixture("direct");
    await f.run();
    expect(f.renderStatusCard).toHaveBeenCalledTimes(1);
    expect(f.renderStatusCard).toHaveBeenCalledWith("synthetic-model", expect.objectContaining({ target: expect.any(Function), open: expect.any(Function) }));
  });
  it("Değişiklikleri gör yalnız çalışma yolu varken Değişiklikler sekmesini açar", () => {
    const f = fixture("cascade");
    expect(f.seeDetails.target()).toBe("detail");
    expect(f.seeDetails.label("detail")).toBe("chat.seeDetails");
    f.changesPathInput.value = "/repo";
    expect(f.seeDetails.target()).toBe("changes");
    expect(f.seeDetails.label("changes")).toBe("chat.seeChanges");
    f.seeDetails.open("changes");
    expect(f.showTab).toHaveBeenCalledWith("changes");
  });
  it("yeniden dene: başka tur sürerken false döner ve kartı korur", async () => {
    const f = fixture("daemon"), response = delayed<any>();
    f.daemon.sendMessage.mockImplementation(async () => response.promise);
    const pending = f.run(); await vi.waitFor(() => expect(f.daemon.sendMessage).toHaveBeenCalled());
    expect(f.retry("baska", "daemon")).toBe(false);
    response.resolve({ text: "ok", stopReason: "end_turn" }); await pending;
  });
  it("yeniden dene: taslağı korur, kartın kendi isteğini ve modunu kullanır, kullanıcı mesajını çoğaltmaz", async () => {
    const f = fixture("local");
    f.ollamaChat.mockImplementationOnce(async () => { throw new Error("gecici"); });
    await f.run();
    expect(f.renderErrorCard).toHaveBeenCalledTimes(1);
    const retry = f.retries[f.retries.length - 1]!;
    f.setMode("cascade"); // kullanıcı o arada başka moda geçti
    f.ta.value = "yazdigim taslak";
    expect(retry()).toBe(true);
    await vi.waitFor(() => expect(f.ollamaChat).toHaveBeenCalledTimes(2));
    expect((f.ollamaChat.mock.calls[1] as unknown[])[2]).toBe("A-prompt"); // hata anındaki istek, mod local
    await vi.waitFor(() => expect(f.sendBtn.disabled).toBe(false));
    expect(f.ta.value).toBe("yazdigim taslak");
    const entries = f.sessionStore.list()[0].entries;
    expect(entries.filter(e => e.role === "user")).toHaveLength(1);
  });
  it("BRA-UI-09: ek, gerçek run() kapanışında tek istekle gider; sohbet kaydı yalnız yazılan metni tutar; yeniden dene eki korur", async () => {
    const f = fixture("local");
    f.attachTray.add({ id: 1, name: "satis.csv", size: 7, content: "a,b\n1,2" });
    f.ollamaChat.mockImplementationOnce(async () => { throw new Error("gecici"); });
    await f.run();
    const wire = (f.ollamaChat.mock.calls[0] as unknown[])[2] as string;
    expect(wire).toContain("a,b\n1,2");
    expect(splitWire(wire)).toEqual({ text: "A-prompt", files: [{ name: "satis.csv", size: 7 }] });
    expect(f.attachTray.items()).toHaveLength(0); // gönderimle boşaldı
    expect(f.renderSentChips).toHaveBeenCalledTimes(1);
    expect((f.renderSentChips.mock.calls[0] as unknown[])[0]).toEqual([expect.objectContaining({ name: "satis.csv" })]);
    expect(f.sessionStore.list()[0].entries.filter(e => e.role === "user").map(e => e.text)).toEqual(["A-prompt"]); // içerik kaydedilmez
    const retry = f.retries[f.retries.length - 1]!;
    expect(retry()).toBe(true);
    await vi.waitFor(() => expect(f.ollamaChat).toHaveBeenCalledTimes(2));
    expect((f.ollamaChat.mock.calls[1] as unknown[])[2]).toBe(wire); // aynı istek, ek dahil
    await vi.waitFor(() => expect(f.sendBtn.disabled).toBe(false));
    expect(f.renderSentChips).toHaveBeenCalledTimes(1); // yeniden denemede balon/çip çoğalmaz
  });
  it("BRA-UI-09: sesli tur bekleyen eki götürmez; yazılı gönderim götürür", async () => {
    const f = fixture("local");
    f.attachTray.add({ id: 1, name: "a.txt", size: 1, content: "ICERIK" });
    await (f.run as unknown as (retry?: unknown, voice?: { text: string; token: number }) => Promise<void>)(undefined, { text: "sesle sordum", token: 1 });
    expect((f.ollamaChat.mock.calls[0] as unknown[])[2]).toBe("sesle sordum");
    expect(f.attachTray.items()).toHaveLength(1);
    await f.run();
    expect((f.ollamaChat.mock.calls[1] as unknown[])[2]).toContain("ICERIK");
    expect(f.attachTray.items()).toHaveLength(0);
  });
  it("BRA-UI-09: ek varken boş metin ipucu verir ve gitmez; tel boyutu aşılırsa açık hata verir ve ek silinmez", async () => {
    const f = fixture("local");
    f.attachTray.add({ id: 1, name: "a.txt", size: 1, content: "x" });
    f.ta.value = "";
    await f.run();
    expect(f.ollamaChat).not.toHaveBeenCalled();
    expect(f.hint).toMatchObject({ textContent: "attach.needText", style: { display: "block" } });
    f.ta.value = "A-prompt";
    f.attachTray.take();
    f.attachTray.add({ id: 2, name: "big.txt", size: 100, content: "\"\n".repeat(80_000) }); // 160k chars, 320k bytes escaped
    await f.run();
    expect(f.ollamaChat).not.toHaveBeenCalled();
    expect(f.hint).toMatchObject({ textContent: "attach.errWireTooBig", style: { display: "block" } });
    expect(f.attachTray.items()).toHaveLength(1);
    expect(f.sendBtn.disabled).toBe(false);
  });
  it("BRA-UI-09: daemon kipinde wire 100.000 karakteri aşarsa reddedilir, ek tepside kalır; aynı içerik local kipte gider", async () => {
    const big = { id: 1, name: "big.txt", size: 100, content: "x".repeat(100_000) };
    const d = fixture("daemon");
    d.attachTray.add(big);
    await d.run();
    expect(d.daemon.sendMessage).not.toHaveBeenCalled();
    expect(d.daemon.createConversation).not.toHaveBeenCalled();
    expect(d.hint).toMatchObject({ textContent: "attach.errWireTooBig", style: { display: "block" } });
    expect(d.attachTray.items()).toHaveLength(1);
    expect(d.sendBtn.disabled).toBe(false);
    const l = fixture("local");
    l.attachTray.add(big);
    await l.run();
    expect(l.ollamaChat).toHaveBeenCalledTimes(1);
    expect(l.attachTray.items()).toHaveLength(0);
  });
  it("BRA-UI-09: reddedilen gönderim (ön denetim) ekleri tutar", async () => {
    const f = fixture("compare");
    f.companyInput.value = "";
    f.attachTray.add({ id: 1, name: "a.txt", size: 1, content: "x" });
    await f.run();
    expect(f.startCompare).not.toHaveBeenCalled();
    expect(f.attachTray.items()).toHaveLength(1);
  });
  it("kayıtlı oturumdaki hata kartında yeniden dene yoktur", () => {
    const f = fixture("cascade");
    const session = f.sessionStore.create();
    f.sessionStore.append(session.id, { role: "user", mode: "cascade", text: "eski", at: 1 });
    f.sessionStore.append(session.id, { role: "error", mode: "cascade", text: "eski hata", at: 2 });
    f.load(session.id);
    expect(f.retries[f.retries.length - 1]).toBeUndefined();
  });
  it("yeniden dene: daemon çevrimdışıyken dağıtım olmaz, false döner (kart kalır)", async () => {
    const f = fixture("daemon");
    f.daemon.sendMessage.mockImplementation(async () => { throw new DaemonError(0, "not-running", "daemon-not-running"); });
    await f.run();
    const retry = f.retries[f.retries.length - 1]!;
    f.readDaemonModel.mockImplementation(() => ({ error: "model yok" }));
    const calls = f.daemon.sendMessage.mock.calls.length;
    expect(retry()).toBe(false);
    expect(f.daemon.sendMessage.mock.calls.length).toBe(calls);
    expect(f.sendBtn.disabled).toBe(false);
  });
  it("yeniden dene: compare'de şirket kimliği boşsa false döner (kart kalır)", async () => {
    const f = fixture("local");
    f.ollamaChat.mockImplementationOnce(async () => { throw new Error("gecici"); });
    await f.run();
    const retry = f.retries[f.retries.length - 1]!;
    f.setMode("compare");
    f.companyInput.value = "";
    const calls = f.startCompare.mock.calls.length;
    // kart kendi modunu (local) kullanır; compare'e geçilmiş olması etkilemez → dağıtım olur
    expect(retry()).toBe(true);
    await vi.waitFor(() => expect(f.sendBtn.disabled).toBe(false));
    expect(f.startCompare.mock.calls.length).toBe(calls);
  });
  it("yeniden dene: compare kartı şirket kimliği boşken dağıtmaz, false döner", async () => {
    const f = fixture("compare");
    f.pollCompare.mockImplementation(async () => { throw new Error("gecici"); });
    await f.run();
    const retry = f.retries[f.retries.length - 1];
    expect(retry).toBeDefined();
    f.companyInput.value = "";
    const calls = f.startCompare.mock.calls.length;
    expect(retry!()).toBe(false);
    expect(f.startCompare.mock.calls.length).toBe(calls);
  });
});

describe("budget of a chat or direct call, switch ON (MAL-01)", () => {
  const answer = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
  it("chat sends the named company, and only a named one", async () => {
    const f = fixture("cascade", undefined, true);
    await f.run();
    expect(f.cascade.mock.calls[0][1]).toEqual({ prompt: "A-prompt", companyId: "A-company" });
    f.companyInput.value = " "; f.ta.value = "again";
    await f.run();
    expect(f.cascade.mock.calls[1][1]).toEqual({ prompt: "again" });
  });
  it.each([["SPEND_COMPANY_NEEDED", 409, "company"], ["SPEND_STOPPED", 402, "budget"]] as const)("chat explains the refusal %s", async (code, status, text) => {
    for (const on of [true, false]) {
      const f = fixture("cascade", undefined, on);
      f.fetchImpl.mockImplementation(async () => answer(status, { error: "server text", code }) as never);
      await f.run();
      expect(JSON.stringify(f.renderErrorCard.mock.calls).includes(`spendHold.${text}`)).toBe(on && text !== "budget");
      // Without the switch the code alone has a sentence too, and the server's English is not shown. A reached limit never says "not sent".
      if (!on || text === "budget") expect(f.renderErrorCard.mock.calls).toEqual([[text === "budget" ? "refusal.limitReached" : "refusal.company"]]);
    }
  });
  it("a reason beside the code speaks for itself: no text says then that nothing was sent", async () => {
    for (const on of [true, false]) {
      const f = fixture("cascade", undefined, on);
      f.fetchImpl.mockImplementation(async () => answer(402, { error: "Spend limit reached", code: "SPEND_STOPPED", errorReason: { code: "SPEND_STOPPED", params: { scope: "company" } } }) as never);
      await f.run();
      expect(f.renderErrorCard.mock.calls).toEqual([["refusal.limitReached refusal.of.company"]]);
      expect(f.sessionStore.list()[0]!.entries[1]).toMatchObject({ role: "error", text: "refusal.limitReached refusal.of.company" });
      expect(f.retries.at(-1)).toBeTypeOf("function");
    }
  });
  it.each([["SPEND_UNAVAILABLE", 503, "unreadable"], ["SPEND_HALTED", 409, "halted"], ["SPEND_COMPANY_UNKNOWN", 404, "company"], ["SPEND_COMPANY_INACTIVE", 409, "company"], ["SPEND_BUDGET_UNREADABLE", 409, "unreadable"]] as const)("%s names its own cause, not a budget that is too small", async (code, status, key) => {
    const f = fixture("cascade", undefined, true);
    f.fetchImpl.mockImplementation(async () => answer(status, { error: "raw", code }) as never);
    await f.run();
    expect(f.renderErrorCard.mock.calls).toEqual([[`refusal.${key}`]]);
  });
  it("the refusal of a provider on the direct way has a sentence and its own text below", async () => {
    const f = fixture("direct");
    f.directChat.mockRejectedValue(new DirectApiError("openai", 429, "Rate limit reached"));
    await f.run();
    expect(f.renderErrorCard.mock.calls).toEqual([["refusal.provider", "429 · Rate limit reached"]]);
    expect(f.sessionStore.list()[0]!.entries[1]).toMatchObject({ role: "error", text: "refusal.provider 429 · Rate limit reached" });
  });
  it("direct reserves before the send and settles after it", async () => {
    const f = fixture("direct", undefined, true), sentBefore: number[] = [];
    f.fetchImpl.mockImplementation(async () => { sentBefore.push(f.directChat.mock.calls.length); return answer(201, { status: "reserved" }) as never; });
    f.directChat.mockImplementation(async () => ({ content: "A-answer", model: "synthetic-model", usage: { inputTokens: 5, outputTokens: 2 } }) as never);
    await f.run();
    expect(sentBefore).toEqual([0, 1]);
    expect(f.fetchImpl.mock.calls.map(c => c[0].split("/").at(-1))).toEqual(["session-holds", "settle"]);
    expect(f.sessionStore.list()[0]!.entries.map(e => e.role)).toEqual(["user", "assistant"]);
  });
  it("direct is not sent when the budget does not cover it", async () => {
    const f = fixture("direct", undefined, true);
    f.fetchImpl.mockImplementation(async () => answer(200, { status: "refused", reason: "budget" }) as never);
    await f.run();
    expect(f.directChat).not.toHaveBeenCalled();
    expect(f.sessionStore.list()[0]!.entries[1]).toMatchObject({ role: "error", text: "spendHold.budget" });
  });
});

it("drops delayed composer dictation after a global Stop", () => {
  const start = source.text.indexOf('micBtn.addEventListener("click"');
  const end = source.text.indexOf("\n    });", start);
  const js = ts.transpileModule(source.text.slice(start, end + 8), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  let click!: () => void;
  let handlers!: { onText(text: string): void; onEnd(): void };
  const ctx = {
    micBtn: { addEventListener: (_: string, handler: () => void) => { click = handler; } },
    voice: { dictate: (_: string, _draft: string, h: typeof handlers) => { handlers = h; return false; } },
    stopEpoch: 0, stopsRunning: 0, workspaceDisposed: false, getLocale: () => "en",
    cfg: {}, workspaceOwner: {}, isCurrentSession: () => true, idle: vi.fn(),
    ta: { value: "draft", dispatchEvent: vi.fn() }, Event,
  };
  runInNewContext(js, ctx);
  click();
  handlers.onText("live");
  expect(ctx.ta.value).toBe("live");
  ctx.stopEpoch++;
  ctx.ta.value = "new";
  handlers.onText("late");
  handlers.onEnd();
  expect(ctx.ta.value).toBe("new");
  expect(ctx.idle).not.toHaveBeenCalled();
});

it.each(["status", "import", "lists", "success", "open chat", "open daemon chat"])("guards the daemon probe across %s", async phase => {
  const wait = delayed<void>();
  const entered = delayed<void>();
  const open = phase.startsWith("open");
  const hold = async (step: string) => {
    if (phase === step) { entered.resolve(); await wait.promise; }
  };
  const ctx = {
    cfg: {}, workspaceOwner: {}, workspaceDisposed: false, stopsRunning: 0, stopEpoch: 0,
    draftOwner: "A-label", daemonConversationsFor, labelDaemonConversations, readDaemonConversations,
    isCurrentSession: vi.fn(() => true), activeSession: phase === "open chat" ? { id: "s1" } : null, activeDaemonConv: phase === "open daemon chat" ? { id: "cv_1" } : null, sessionStore: {},
    daemonOnline: false, daemonConversations: [], modeChosenByUser: false, dispatching: false, mode: "cascade",
    daemon: {
      status: async () => { await hold("status"); return { running: true }; },
      listConversations: async () => { await hold("lists"); return [{ id: "1" }]; },
      models: async () => { await hold("lists"); return []; },
    },
    migrateLocalSessions: vi.fn(async () => { await hold("import"); return {}; }),
    historySearch: element(), searchBtn: element(), applyMode: vi.fn(), fillDaemonModels: vi.fn(),
    modelOptions: () => [], updateStorageNotice: vi.fn(), refreshSessionList: vi.fn(),
  };
  const code = ["refreshDaemonConversations", "refreshDaemonModels", "daemonProbe", "connectDaemon"].map(local).join("\n");
  const probe = runInNewContext(ts.transpileModule(code + "\nconnectDaemon();", {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText, ctx);
  if (phase !== "success" && !open) {
    await entered.promise;
    if (phase === "import") ctx.isCurrentSession.mockReturnValue(false);
    else ctx.stopEpoch++;
    wait.resolve();
  }
  await probe;
  const success = phase === "success" || open;
  expect(ctx.daemonOnline).toBe(success);
  expect(ctx.daemonConversations).toEqual(success ? [{ id: "1" }] : []);
  expect(ctx.fillDaemonModels).toHaveBeenCalledTimes(Number(success));
  // An open chat goes on where it is: only the person changes its mode.
  expect(ctx.applyMode).toHaveBeenCalledTimes(Number(phase === "success"));
  expect(ctx.migrateLocalSessions).toHaveBeenCalledTimes(Number(phase !== "status"));
});

describe("daemon conversations of another account", () => {
  const conversation = (id: string) => ({ id, title: id, provider: "OLLAMA", model: "synthetic-model", updatedAt: "2026-01-01T00:00:00.000Z" });
  /** The account signs in, and its app reads the list with these in it. */
  const comes = async (label: string, ...ids: string[]) => { noteDaemonAccount(label); await readDaemonConversations(async () => ids.map(conversation), label, () => true); };
  afterAll(() => comes("A-label"));

  it("one made here is not opened by the next account; one from the terminal only by the account it was made under", async () => {
    const a = fixture("daemon"); await a.run();
    await comes("B-label", "cv_A", "cv_earlier");
    const b = fixture("daemon", () => ({ draftOwner: "B-label" }));
    b.daemon.getConversation.mockImplementation(async (id: string) => ({ conversation: conversation(id), messages: [] }));
    await b.loadDaemon("cv_terminal"); expect(b.daemon.getConversation).toHaveBeenCalledExactlyOnceWith("cv_terminal");
    expect(b.showDaemonHint).not.toHaveBeenCalled();
    await b.loadDaemon("cv_A"); expect(b.daemon.getConversation).toHaveBeenCalledOnce();
    await b.loadDaemon("cv_earlier"); expect(b.daemon.getConversation).toHaveBeenCalledOnce();
    expect(b.showDaemonHint).toHaveBeenNthCalledWith(2, "panel.err.not-found");
    await a.loadDaemon("cv_terminal"); expect(a.daemon.getConversation).not.toHaveBeenCalled();
    a.daemon.getConversation.mockResolvedValue({ conversation: conversation("cv_A"), messages: [] });
    await a.loadDaemon("cv_A"); expect(a.daemon.getConversation).toHaveBeenCalledOnce();
  });

  it.each([true, false])("a new chat with an agent opens for the account that made it, the list read before: %s", async (read) => {
    noteDaemonAccount("B-label"); noteDaemonAccount("E-label"); if (read) await comes("E-label");
    const id = `cv_agent_${read}`, f = fixture("daemon", () => ({ draftOwner: "E-label" }));
    f.daemon.getConversation.mockResolvedValue({ conversation: conversation(id), messages: [] });
    // The company panel as the shell mounts it.
    const text = workspace.getText(source), made = text.match(/^\s+made: (\(id\) => .+),\r?$/m)![1]!;
    const shell = runInNewContext(`(${made})`, { labelDaemonConversations, draftOwner: "E-label" });
    const transport = { request: async () => ({ status: 201, body: { conversation: { id } } }) };
    let opened: Promise<void> | undefined;
    const store = createPanelStore(createPanelApi(transport as never), { made: shell, openConversation: (own) => { opened = f.loadDaemon(own); } });
    expect(await store.getState().chatWithAgent("ag_1")).toBe(true); await opened;
    expect(f.daemon.getConversation).toHaveBeenCalledExactlyOnceWith(id);
    expect(f.showDaemonHint).not.toHaveBeenCalled();
    // It is in the list too, whenever that is read.
    expect((await readDaemonConversations(async () => [conversation(id), conversation("cv_before")], "E-label", () => true))!.map(c => c.id)).toContain(id);
  });

  it("the account is noted before anything of the daemon is read, and the panel asks the same question", () => {
    const text = workspace.getText(source), noted = text.indexOf("noteDaemonAccount(draftOwner);");
    expect(noted).toBeGreaterThan(text.indexOf("const draftOwner = "));
    expect(noted).toBeLessThan(text.indexOf("daemon.listConversations("));
    expect(text).toContain("mine: (chats) => daemonConversationsFor(chats, draftOwner, c => c.id),");
  });

  it("one created while its account was already leaving keeps that label", async () => {
    const f = fixture("daemon", () => ({ draftOwner: "C-label" })), made = delayed<any>();
    f.daemon.createConversation.mockImplementation(() => made.promise);
    const pending = f.run(); await vi.waitFor(() => expect(f.daemon.createConversation).toHaveBeenCalled());
    f.switchOwner("B"); made.resolve(conversation("cv_C")); await pending;
    expect(daemonConversationsFor(["cv_C"], "B-label", id => id)).toEqual([]);
    expect(daemonConversationsFor(["cv_C"], "C-label", id => id)).toEqual(["cv_C"]);
  });

  it("moved ones are labelled at once, and list and search leave them out for another account", async () => {
    const run = async (draftOwner: string, imported: string[]) => {
      let input!: () => void;
      const ctx = {
        cfg: {}, workspaceOwner: {}, workspaceDisposed: false, stopsRunning: 0, stopEpoch: 0, draftOwner, daemonConversationsFor, labelDaemonConversations, readDaemonConversations,
        isCurrentSession: () => true, activeSession: null, activeDaemonConv: null, sessionStore: {}, daemonOnline: true, daemonConversations: [] as any[], modeChosenByUser: true, dispatching: false, mode: "cascade",
        daemon: {
          status: async () => ({ running: true }), models: async () => [], getConversation: vi.fn(),
          importConversations: async () => ({ imported: imported.length, skipped: 0, ids: imported }),
          listConversations: async () => ["cv_moved", "cv_shell", "cv_shell_B"].map(conversation),
          search: async () => [{ conversationId: "cv_moved" }, { conversationId: "cv_shell" }, { conversationId: "cv_shell_B" }],
        },
        migrateLocalSessions: async (importer: any) => { await importer.importConversations("desktop-localstorage", []); return {}; },
        historySearch: { ...element(), value: "word", addEventListener: (_: string, f: () => void) => { input = f; } },
        searchBtn: element(), applyMode() {}, modelOptions: () => [], fillDaemonModels() {}, updateStorageNotice() {}, refreshSessionList() {},
        setTimeout: (f: () => void) => { f(); return 1; }, clearTimeout() {}, searchResults: null as any,
      };
      const listener = (workspace as ts.FunctionDeclaration).body!.statements.find(n => n.getText(source).startsWith('historySearch.addEventListener("input"'))!.getText(source);
      const code = [...["refreshDaemonConversations", "refreshDaemonModels", "daemonProbe", "connectDaemon", "searchTimer", "searchVersion"].map(local), listener].join("\n");
      await runInNewContext(ts.transpileModule(`${code}\nconnectDaemon();`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, ctx);
      input(); await vi.waitFor(() => expect(ctx.searchResults).not.toBeNull());
      return { listed: ctx.daemonConversations.map(c => c.id), found: ctx.searchResults.map((r: any) => r.conversationId) };
    };
    await comes("B-label"); expect(daemonConversationsFor(["cv_shell_B"], "B-label", id => id)).toHaveLength(1);
    await comes("D-label", "cv_shell_B");
    expect(await run("D-label", ["cv_moved"])).toEqual({ listed: ["cv_moved", "cv_shell"], found: ["cv_moved", "cv_shell"] });
    noteDaemonAccount("B-label");
    expect(await run("B-label", [])).toEqual({ listed: ["cv_shell_B"], found: ["cv_shell_B"] });
  });
});

it("retires computer previews on local chat changes", () => {
  const f = fixture();
  f.load("missing");
  expect(f.computerPane.discardPreview).not.toHaveBeenCalled();
  f.load(f.sessionStore.create().id);
  f.newChat();
  expect(f.computerPane.discardPreview).toHaveBeenCalledTimes(2);
});

it.each(["new", "local", "daemon"])("only the current %s chat can retire the preview", async choice => {
  const f = fixture();
  const reply = delayed<unknown>();
  f.daemon.getConversation.mockReturnValueOnce(reply.promise);
  const pending = f.loadDaemon("old");
  if (choice === "new") f.newChat();
  if (choice === "local") f.load(f.sessionStore.create().id);
  expect(f.computerPane.discardPreview).toHaveBeenCalledTimes(choice === "daemon" ? 0 : 1);
  reply.resolve({ conversation: { id: "old" }, messages: [] });
  await pending;
  expect(f.computerPane.discardPreview).toHaveBeenCalledOnce();
});

it.each(["success", "error", "stop"])("limits the awake request to local inference on %s", async outcome => {
  const f = fixture("local"), response = delayed<any>();
  const choice = Symbol();
  f.localAwake.take.mockReturnValueOnce(choice);
  f.ollamaChat.mockImplementationOnce(() => response.promise);
  const pending = f.typed();
  await vi.waitFor(() => expect(f.ollamaChat).toHaveBeenCalledOnce());
  expect(f.localAwake.start).toHaveBeenCalledWith(choice, expect.any(AbortSignal));
  expect(f.releaseAwake).not.toHaveBeenCalled();
  if (outcome === "stop") {
    f.stop();
    expect(f.localAwake.reset).toHaveBeenCalledOnce();
  }
  if (outcome === "error") response.reject(new Error("synthetic failure"));
  else response.resolve({ content: "ok" });
  await pending;
  expect(f.releaseAwake).toHaveBeenCalledOnce();
});

it("never starts a wake lock before a local model is available", async () => {
  const f = fixture("local");
  f.localAwake.take.mockReturnValueOnce(Symbol());
  f.resolveOllamaModel.mockRejectedValueOnce(new Error("missing"));
  await f.typed();
  expect(f.localAwake.start).not.toHaveBeenCalled();
  expect(f.localAwake.clearPending).toHaveBeenCalledOnce();
});

it("never uses the choice for a programmatic dispatch", async () => {
  const f = fixture("local");
  await f.run();
  expect(f.localAwake.take).not.toHaveBeenCalled();
  expect(f.localAwake.start).not.toHaveBeenCalled();
});

// EK1-04: a chat, its close and its total with the real send closure, the real control under the answer, the real
// conversation controller and client calls. The server is synthetic and the flag is ON.
class Node {
  children: Node[] = []; parent: Node | null = null; attrs: Record<string, string> = {}; style: Record<string, string> = {};
  disabled = false; hidden = false; type = ""; textContent = ""; private handlers = new Map<string, () => void>();
  constructor(readonly tag: string, public className = "") {}
  append(...c: Node[]) { for (const x of c) { x.parent?.drop(x); x.parent = this; this.children.push(x); } }
  drop(x: Node) { this.children = this.children.filter(c => c !== x); }
  set innerHTML(_: string) { this.children = []; }
  get lastElementChild(): Node | null { return this.children.at(-1) ?? null; }
  replaceChildren() { this.children = []; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(x => x !== this); this.parent = null; }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  addEventListener(n: string, h: () => void) { this.handlers.set(n, h); }
  click() { this.handlers.get("click")!(); }
  all(): Node[] { return [this, ...this.children.flatMap(c => c.all?.() ?? [])]; } // a text node has no children
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
  querySelectorAll(selector: string) { return this.all().filter(n => n.className?.split(" ").includes(selector.slice(1))); }
  /** What a person can read here: nothing that is hidden. */
  read(): string[] { return this.hidden ? [] : [this.textContent, ...this.children.flatMap(c => c.read?.() ?? [c.textContent])].filter(Boolean); }
}
const makeNode = (tag: string, cls?: string, text?: string) => { const n = new Node(tag, cls); if (text !== undefined) n.textContent = text; return n; };
const controlSource = source.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === "renderConversationControl")!.getText(source);
const control = runInNewContext(`${ts.transpileModule(controlSource, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText}\nrenderConversationControl;`,
  { el: makeNode, conversationDisplay }) as unknown;
const inspectorNames = ["renderCascadeInspector", "renderCompareInspector", "renderSourceInspector", "usageLine"];
const inspectors = (locale: Locale) => runInNewContext(`${ts.transpileModule(source.statements.filter(n => ts.isFunctionDeclaration(n) && inspectorNames.includes(n.name!.text)).map(n => n.getText(source)).join("\n"),
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText}\n({ renderCascadeInspector, renderCompareInspector, renderSourceInspector, usageLine });`,
  { el: makeNode, kv: () => makeNode("div"), chatUsageParts, getLocale: () => locale, formatNumber: String, formatUsd: String }) as Record<string, unknown>;
const FIRST = "11111111-1111-4111-8111-111111111111", SECOND = "22222222-2222-4222-8222-222222222222";

function chatFixture(locale: Locale = "en", budgetCompany = false) {
  const ids = [FIRST, SECOND];
  const server = { calls: 2, unknown: false, closeFails: false, closed: null as string | null, openFails: false, gone: false, closing: Promise.resolve(), reading: Promise.resolve() };
  const sent: any[] = [];
  const scroll = new Node("div"), inspectorBody = new Node("div");
  const f = fixture("cascade", (cfg, fetchImpl) => {
    const o = { fetchImpl, save: () => {} };
    const answer = (body: unknown, status = 200) => ({ ok: status < 300, status, json: async () => body });
    let opened = 0;
    fetchImpl.mockImplementation(async (url: string, init: any) => {
      const path = new URL(url).pathname.replace("/api/v1", "");
      const body = init?.body ? JSON.parse(init.body) : undefined;
      if (path === "/research/conversations") return server.openFails ? answer({ error: "unavailable" }, 503) : answer({ id: ids[opened++] }, 201);
      const [, id, action] = /^\/research\/conversations\/([^/]+)\/(close|usage)$/.exec(path) ?? [];
      if (action === "close") await server.closing;
      if (action === "usage") await server.reading;
      if (action === "close" && server.gone) return answer({ error: "Conversation not found" }, 404);
      if (action === "close") return server.closeFails ? answer({ error: "unavailable" }, 500) : answer({ id, closed: true });
      if (action === "usage") return answer(server.unknown
        ? { version: "conversation-usage.v1", conversationId: id, closed: true, status: "unknown", reason: "call-open", openCalls: 1, totalMicroUsd: null, calls: null, tokens: null }
        : { version: "conversation-usage.v1", conversationId: id, closed: true, status: "matched", final: true, openCalls: 0, totalMicroUsd: "12300", calls: server.calls, cancelled: 0, tokens: null });
      sent.push(body);
      if (server.closed && body.conversationId === server.closed) return answer({ error: "Conversation is closed" }, 409);
      return answer({ answer: "A-answer", attempts: [] });
    });
    return {
      t: makeT(locale), el: makeNode, scroll, inspectorBody, getLocale: () => locale, ...inspectors(locale), isChatConversationsEnabled: () => true, renderConversationControl: control,
      chatConversation: createChatConversation({ open: () => client.openChatConversation(cfg, o),
        close: id => client.closeChatConversation(cfg, id, o), usage: id => client.chatConversationUsage(cfg, id, o) }),
    };
  }, budgetCompany);
  const rows = () => scroll.querySelectorAll(".conv-row");
  const button = () => scroll.all().find(n => n.tag === "button" && !n.hidden && n.textContent === makeT(locale)("chat.convClose"));
  const line = () => rows()[0]!.all().find(n => n.attrs.role === "status")!;
  const close = async () => { button()!.click(); await vi.waitFor(() => expect(line().textContent).not.toBe("")); };
  const send = async (mode: string, text = "again") => { f.setMode(mode); f.ta.value = text; await f.run(); };
  /** Everything a person reads about the total of this chat, beside the answers and in the panel. */
  const said = () => [...rows().flatMap(n => n.read()), ...inspectorBody.read()].join(" | ");
  return { ...f, server, sent, scroll, rows, button, line, close, send, said };
}

describe("actual chat total", () => {
  it("sends in one conversation, closes it and says the total in a status line that was already there", async () => {
    const f = chatFixture();
    await f.run(); f.ta.value = "again"; await f.run();
    expect(f.sent.map(b => b.conversationId)).toEqual([FIRST, FIRST]);
    expect(f.rows()).toHaveLength(1);
    expect(f.line().textContent).toBe(""); // the live region exists before its text, so a screen reader says it
    await f.close();
    expect(f.line().textContent).toBe("Chat total: $0.0123 (2 calls)");
    expect(f.button()).toBeUndefined();
  });
  it.each([["en", 1, "Chat total: $0.0123 (1 call)"], ["de", 1, "Chat-Summe: $0.0123 (1 Aufruf)"], ["de", 3, "Chat-Summe: $0.0123 (3 Aufrufe)"],
    ["fr", 1, "Total du chat : $0.0123 (1 appel)"], ["es-419", 1, "Total del chat: $0.0123 (1 llamada)"], ["pt-BR", 1, "Total do chat: $0.0123 (1 chamada)"],
    ["it", 1, "Totale della chat: $0.0123 (1 chiamata)"], ["ar", 1, "إجمالي المحادثة: $0.0123، استدعاء واحد (1)"], ["ar", 2, "إجمالي المحادثة: $0.0123، استدعاءان (2)"],
    ["tr", 1, "Sohbet toplamı: $0.0123 (1 çağrı)"]] as const)("counts the calls in %s: %i", async (locale, calls, text) => {
    const f = chatFixture(locale);
    f.server.calls = calls;
    await f.run(); await f.close();
    expect(f.line().textContent).toBe(text);
  });
  it("an unknown total says so without promising it later", async () => {
    const f = chatFixture();
    f.server.unknown = true;
    await f.run(); await f.close();
    expect(f.line().textContent).toBe("Chat total: unknown. The cost could not be confirmed.");
  });
  it("a failed close is said and can be tried again", async () => {
    const f = chatFixture();
    f.server.closeFails = true;
    await f.run(); await f.close();
    expect(f.line().textContent).toBe("Could not close the chat. Try again.");
    expect(f.button()!.disabled).toBe(false);
  });
  it("a conversation the server closed meanwhile takes its button along; retry sends the question in a new one", async () => {
    const f = chatFixture();
    await f.run();
    f.server.closed = FIRST;
    f.ta.value = "A-prompt";
    await f.run();
    expect(f.renderErrorCard).toHaveBeenCalledWith("The server’s message:", "409 · Conversation is closed");
    expect(f.rows()).toHaveLength(0); // its close could only fail from now on
    expect(f.retries.at(-1)!()).toBe(true);
    await vi.waitFor(() => expect(f.rows()).toHaveLength(1));
    expect(f.sent.at(-1)).toEqual({ prompt: "A-prompt", conversationId: SECOND });
  });

  const TOTAL = "Chat total: $0.0123", PARTIAL = "Not every message above is counted in this total.", UNKNOWN = "Cost and tokens unknown";
  it("a total that holds every answer says nothing more", async () => {
    const f = chatFixture();
    await f.run(); await f.send("cascade"); await f.close();
    expect(f.said()).toBe("Chat total: $0.0123 (2 calls)");
  });
  it("close, send, close: the second total does not hold the first answer", async () => {
    const f = chatFixture(); f.server.calls = 1;
    await f.run(); await f.close(); await f.send("cascade"); await f.close();
    expect(f.sent.map(b => b.conversationId)).toEqual([FIRST, SECOND]);
    expect(f.said()).toBe(`${TOTAL} (1 call)\n${PARTIAL}`);
  });
  it("the next conversation does not open: the total stands under the new answer and does not claim it", async () => {
    const f = chatFixture();
    await f.run(); await f.close(); f.server.openFails = true;
    await f.send("cascade");
    expect(f.sent.at(-1).conversationId).toBeUndefined();
    expect(f.said()).toBe(`${TOTAL} (2 calls)\n${PARTIAL}`);
    expect(f.scroll.lastElementChild).toBe(f.rows()[0]);
  });
  it.each(["compare", "local", "direct", "daemon"])("cascade, %s, close: the other answer is not in the total", async mode => {
    const f = chatFixture();
    await f.run(); await f.send(mode); await f.close();
    expect(f.said()).toContain(TOTAL); expect(f.said()).toContain(PARTIAL); expect(f.said()).not.toContain(UNKNOWN);
  });
  it.each(["compare", "local", "direct", "daemon"])("cascade, close, %s: the total stays, says what it leaves out, and nothing beside it says unknown", async mode => {
    const f = chatFixture();
    await f.run(); await f.close(); await f.send(mode);
    expect(f.said()).toContain(TOTAL); expect(f.said()).toContain(PARTIAL); expect(f.said()).not.toContain(UNKNOWN);
    if (mode === "daemon") expect(f.said()).toMatch(/Last request.*1 \/ 2/); // its own figures stay
  });
  it("a saved chat is opened, one question sent, closed: the old answers are not in the total", async () => {
    const f = chatFixture();
    await f.run();
    f.load("synthetic-session");
    expect(f.rows()).toHaveLength(0);
    await f.send("cascade"); await f.close();
    expect(f.said()).toContain(TOTAL); expect(f.said()).toContain(PARTIAL);
  });
  it.each(["closing", "reading"] as const)("a question sent while the chat is closing (%s) loses neither the total nor leaves a dead button", async step => {
    const f = chatFixture(), held = delayed<void>();
    await f.run();
    f.server[step] = held.promise;
    f.button()!.click();
    await f.send("cascade");
    expect(f.sent.map(b => b.conversationId)).toEqual([FIRST, undefined]);
    held.resolve();
    await vi.waitFor(() => expect(f.said()).toBe(`${TOTAL} (2 calls)\n${PARTIAL}`));
    expect(f.button()).toBeUndefined();
    expect(f.rows()).toHaveLength(1);
  });
  it("a new chat begun while the old one closes gets its own conversation and never the old total", async () => {
    const f = chatFixture(), held = delayed<void>();
    await f.run();
    f.server.closing = held.promise;
    f.button()!.click(); f.newChat();
    await f.send("cascade");
    expect(f.sent.map(b => b.conversationId)).toEqual([FIRST, SECOND]);
    held.resolve(); await new Promise(done => setTimeout(done, 5));
    expect(f.said()).toBe("Close chat and show total");
    await f.close();
    expect(f.said()).toBe(`${TOTAL} (2 calls)`);
  });
  it("a conversation the server no longer has cannot be closed again: the total is unknown and the button goes", async () => {
    const f = chatFixture(); f.server.gone = true;
    await f.run(); await f.close();
    expect(f.said()).toBe("Chat total: unknown. The cost could not be confirmed.");
  });
  it("without a total in the chat the panel says unknown, and says it again when the total is gone", async () => {
    const f = chatFixture();
    await f.send("compare");
    expect(f.said()).toBe(`Chat total · ${UNKNOWN}`);
    await f.send("cascade");
    expect(f.said()).toBe("Close chat and show total");
    f.server.closed = FIRST; await f.send("cascade");
    expect(f.said()).toBe(`Chat total · ${UNKNOWN}`);
  });
  it("a question that got no answer brings no button of its own", async () => {
    const f = chatFixture(); f.cascade.mockRejectedValueOnce(new Error("offline"));
    await f.run();
    expect(f.rows()).toHaveLength(0);
  });
  it("a question that got no answer is not said to be in the total; asked again it is there once", async () => {
    for (const again of [false, true]) {
      const f = chatFixture();
      await f.run();
      f.cascade.mockRejectedValueOnce(new Error("offline"));
      await f.send("cascade");
      if (again) { expect(f.retries.at(-1)!()).toBe(true); await vi.waitFor(() => expect(f.sent).toHaveLength(2)); await vi.waitFor(() => expect(f.sendBtn.disabled).toBe(false)); }
      await f.close();
      expect(f.said()).toBe(again ? `${TOTAL} (2 calls)` : `${TOTAL} (2 calls)\n${PARTIAL}`);
    }
  });
  it("a question asked again keeps its first call outside a total that does not hold it", async () => {
    const f = chatFixture(); f.server.openFails = true;
    f.cascade.mockRejectedValueOnce(new Error("offline"));
    await f.run(); f.server.openFails = false;
    expect(f.retries.at(-1)!()).toBe(true);
    await vi.waitFor(() => expect(f.button()).toBeDefined()); await vi.waitFor(() => expect(f.sendBtn.disabled).toBe(false));
    await f.close();
    expect(f.said()).toBe(`${TOTAL} (2 calls)\n${PARTIAL}`);
  });
  it("a failed close is not said again under another conversation, and is said anew when it fails anew", async () => {
    const f = chatFixture(), held = delayed<void>();
    f.server.closeFails = true;
    await f.run(); await f.close();
    f.server.closing = held.promise; f.button()!.click();
    expect(f.line().textContent).toBe(""); // so that the same words are news to a screen reader
    held.resolve(); await vi.waitFor(() => expect(f.line().textContent).toBe("Could not close the chat. Try again."));
    f.server.closed = FIRST; await f.send("cascade");
    expect(f.retries.at(-1)!()).toBe(true);
    await vi.waitFor(() => expect(f.rows()).toHaveLength(1));
    expect(f.said()).toBe("Close chat and show total");
  });
  it("a refused question does not cost the chat its conversation", async () => {
    const f = chatFixture();
    await f.run();
    f.cascade.mockRejectedValueOnce(new client.ApiError(400, "Invalid input"));
    await f.send("cascade"); await f.send("cascade");
    expect(f.sent.map(b => b.conversationId)).toEqual([FIRST, FIRST]);
  });
  it.each([["SPEND_HALTED", 409], ["SPEND_COMPANY_UNKNOWN", 404], ["SPEND_BUDGET_UNREADABLE", 409], ["SPEND_COMPANY_INACTIVE", 409], ["SPEND_STOPPED", 402]] as const)("nor does the refusal %s of a budget", async (code, status) => {
    const f = chatFixture("en", true);
    await f.run();
    f.cascade.mockRejectedValueOnce(new client.ApiError(status, "raw", code));
    await f.send("cascade"); await f.send("cascade");
    expect(f.sent.map(b => b.conversationId)).toEqual([FIRST, FIRST]);
  });
});

describe("a Stop after an earlier model had answered", () => {
  const stop = { error: "Synthetic stop", code: "SCOPE_STOPPED", errorReason: { code: "SCOPE_STOPPED", params: { mayHaveCost: 1 } } };
  const ask = async (body: object, status = 409) => {
    const f = fixture();
    f.fetchImpl.mockImplementation(async () => ({ ok: false, status, json: async () => body }) as never);
    await f.run();
    return f;
  };
  it("hands the answer over marked, keeps it marked, and offers no button that pays again", async () => {
    const f = await ask({ ...stop, stoppedAnswer: { text: "Early", provider: "A", model: "small" } });
    expect(f.renderStoppedAnswer).toHaveBeenCalledExactlyOnceWith({ text: "Early", by: "A · small" });
    expect(f.renderCascadeAnswer).not.toHaveBeenCalled();
    expect(f.renderErrorCard).toHaveBeenCalledTimes(1);
    expect(f.retries).toEqual([undefined]);
    expect(f.fetchImpl).toHaveBeenCalledTimes(1);
    const kept = f.sessionStore.get(f.sessionStore.list()[0].id)!.entries;
    expect(kept.map(e => e.role)).toEqual(["user", "error", "error"]);
    expect(kept[1].text).toBe("refusal.stoppedAnswer (A · small)\nrefusal.stoppedAnswerNote\n\nEarly");
  });
  it("a further model that failed: the same, kept with the word that it failed, and asked once", async () => {
    const f = await ask({ error: "A further model failed", stoppedAnswer: { text: "Early", provider: "A", model: "small", failed: true } }, 500);
    expect(f.renderStoppedAnswer).toHaveBeenCalledExactlyOnceWith({ text: "Early", by: "A · small", failed: true });
    expect(f.renderCascadeAnswer).not.toHaveBeenCalled();
    expect(f.retries).toEqual([undefined]);
    expect(f.fetchImpl).toHaveBeenCalledTimes(1);
    const kept = f.sessionStore.get(f.sessionStore.list()[0].id)!.entries;
    expect(kept.map(e => e.role)).toEqual(["user", "error", "error"]);
    expect(kept[1].text).toBe("refusal.stoppedAnswer (A · small)\nrefusal.failedAnswerNote\n\nEarly");
  });
  it("an older server sends none: the reason alone, with its button as before", async () => {
    const f = await ask(stop);
    expect(f.renderStoppedAnswer).not.toHaveBeenCalled();
    expect(f.retries).toEqual([expect.any(Function)]);
  });
});

it("an answer that ended at the length limit still says so when the chat is opened again", async () => {
  const f = fixture("direct");
  f.directChat.mockResolvedValue({ content: "Half an ans", model: "synthetic-model", cut: true } as never);
  await f.run();
  const [saved] = f.sessionStore.list();
  expect(saved!.entries.at(-1)).toMatchObject({ role: "assistant", mode: "direct:cut", text: "Half an ans" });
  f.renderPlainAnswer.mockClear();
  f.load(saved!.id);
  expect(f.renderPlainAnswer.mock.calls.map(c => [c[1], c[3]])).toEqual([["Half an ans", true]]);
});

it("a whole answer opened again carries no such note", async () => {
  const f = fixture("direct");
  await f.run();
  const [saved] = f.sessionStore.list();
  expect(saved!.entries.at(-1)!.mode).toBe("direct");
  f.renderPlainAnswer.mockClear();
  f.load(saved!.id);
  expect(f.renderPlainAnswer.mock.calls.map(c => c[3])).toEqual([false]);
});
