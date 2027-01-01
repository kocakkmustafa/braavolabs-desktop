/**
 * ILK-01: the first-run setup as a whole. Each path ends in a working setup or a plain message, and
 * the person can always leave. A made-up host, vault and server stand behind it.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeT } from "../i18n";
import { isSetupDone } from "../setup";
import { mountSetup, type SetupDeps } from "../setup-view";
import { installScreen, type Screen } from "./fixtures/journey-screen";

const t = makeT("en");
const flush = () => new Promise<void>(done => setTimeout(done, 0));
let screen: Screen;
beforeEach(() => { screen = installScreen(); });
afterEach(() => vi.unstubAllGlobals());

const mac = { supported: true, platform: { os: "macos" }, accessibility: false, screenRecording: false };
const mic = { permissions: { query: async () => ({ state: "granted" }) } };

async function open(over: Partial<SetupDeps> = {}) {
  const closed = vi.fn();
  const add = vi.fn(async (_provider: string, _key: string) => {});
  const setup = mountSetup({ t, vault: { list: async () => [], add } as never, providers: ["anthropic"], onClose: closed, ...over });
  screen.root.append(setup.element as never);
  await setup.ready;
  return { closed, add };
}
const step = () => screen.all(".setup-step.cur")[0]!.textContent.replace(/^.*· /, "");
const press = async (label: string) => { screen.click(label); await flush(); };
const finish = async (closed: ReturnType<typeof vi.fn>) => {
  await press(t("setup.finish"));
  expect(closed).toHaveBeenCalledOnce();
  expect(screen.all(".setup-card")).toHaveLength(0);
};
const saveKey = async () => {
  screen.type(screen.all("input")[0]!, "made-up-key");
  await press(t("setup.key.save"));
};

it("allows the permissions, saves a key and finishes; the setup is not shown again", async () => {
  const host = { ...mac };
  const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "computer_request_access") host[args!.kind === "screen" ? "screenRecording" : "accessibility"] = true;
    return { ...host };
  });
  const { closed, add } = await open({ invoke, nav: mic as never });
  expect(step()).toBe(t("setup.step.permissions"));
  for (let i = 0; i < 2; i++) { screen.click(screen.all("button").find(b => b.textContent === t("setup.allow"))!); await flush(); }
  await press(t("setup.next"));
  expect(step()).toBe(t("setup.step.key"));
  await saveKey();
  expect(add).toHaveBeenCalledWith("anthropic", "made-up-key");
  expect(step()).toBe(t("setup.step.ready"));
  expect(screen.text()).toContain(t("setup.sum.perms", { n: 3, total: 3 }));
  expect(screen.text()).toContain(t("setup.sum.keyDone", { provider: "anthropic" }));
  expect(isSetupDone()).toBe(false);
  await finish(closed);
  expect(isSetupDone()).toBe(true);
});

it("goes on without computer control and without a key, and says both", async () => {
  const { closed, add } = await open({ invoke: async () => ({ ...mac }) });
  await press(t("setup.skipComputer"));
  await press(t("setup.key.later"));
  expect(screen.text()).toContain(t("setup.sum.perms", { n: 0, total: 3 }));
  expect(screen.text()).toContain(t("setup.sum.keyLater"));
  expect(screen.text()).toContain(t("setup.perm.footWait"));
  expect(add).not.toHaveBeenCalled();
  await finish(closed);
});

it("says that a key could not be saved, offers to fix it and can still be finished", async () => {
  const add = vi.fn(async () => { throw new Error("locked"); });
  const { closed } = await open({ vault: { list: async () => [], add } as never });
  await saveKey();
  expect(step()).toBe(t("setup.step.key"));
  expect(screen.text()).toContain(t("setup.key.failed"));
  await press(t("setup.key.later"));
  expect(screen.text()).toContain(t("setup.key.failed"));
  await press(t("setup.fix"));
  expect(step()).toBe(t("setup.step.key"));
  await press(t("setup.key.later"));
  await finish(closed);
});

it("names what it cannot read as unknown and can still be finished", async () => {
  const fail = async () => { throw new Error("no host"); };
  const { closed } = await open({ invoke: fail, vault: { list: fail, add: fail } as never });
  await press(t("setup.key.later"));
  expect(screen.text()).toContain(t("common.unknown"));
  await finish(closed);
});

it("says when a permission request or System Settings does not open", async () => {
  const invoke = async (cmd: string) => {
    if (cmd !== "computer_status") throw new Error("refused");
    return { ...mac };
  };
  await open({ invoke });
  const first = (label: string) => screen.all("button").find(b => b.textContent === label)!;
  screen.click(first(t("setup.allow"))); await flush();
  expect(screen.text()).toContain(t("setup.err.request"));
  screen.click(first(t("setup.openSettings"))); await flush();
  expect(screen.text()).toContain(t("setup.err.settings"));
  await press(t("setup.skipComputer"));
  expect(step()).toBe(t("setup.step.key"));
});

it("is one step on another system with a stored key", async () => {
  const { closed } = await open({
    invoke: async () => ({ ...mac, platform: { os: "windows" } }),
    vault: { list: async () => [{ provider: "anthropic" }], add: async () => {} } as never,
  });
  expect(screen.all(".setup-step")).toHaveLength(1);
  expect(screen.text()).toContain(t("setup.sum.keyDone", { provider: "anthropic" }));
  await finish(closed);
});

it("ends in local chat when that is chosen", async () => {
  const onLocalChat = vi.fn();
  const { closed } = await open({ onLocalChat });
  await press(t("setup.key.later"));
  await press(t("setup.localChat"));
  expect(onLocalChat).toHaveBeenCalledOnce();
  expect(closed).toHaveBeenCalledOnce();
  expect(isSetupDone()).toBe(true);
});

it("runs the sample task with a warning that can be passed, then shows what came of it", async () => {
  const id = (c: string) => "c" + c.repeat(24), planHash = "v1:" + "a".repeat(64);
  const steps = ["read", "draft", "summarize"].map(tool => ({ tool, needsApproval: false, risk: "low" }));
  let key = "";
  const jobRequest = async (path: string, _signal: AbortSignal, body?: object) => {
    if (path === "/companies") return [{ id: id("a"), name: "One", status: "ACTIVE" }];
    if (path === "/jobs/plan") return { intent: "job", planHash, card: { risk: "low", warnings: [], approvals: [], budget: { maxUsd: 1 }, steps } };
    if (path.endsWith("/agents")) return [{ name: "Ada", role: "lead", systemPrompt: "", createdAt: "2026-01-01T00:00:00.000Z" }];
    if (path === "/jobs/start") { key = (body as { idempotencyKey: string }).idempotencyKey; return { runId: id("b"), pipelineId: id("d") }; }
    return { id: id("b"), pipelineId: id("d"), workspaceId: id("a"), idempotencyKey: key, input: { source: "jobs/start", planHash },
      status: "COMPLETED", costUsd: "0.02", steps: [{ stepIndex: 0, status: "COMPLETED" }] };
  };
  for (const flag of ["bv.flags.setup", "bv.flags.runCostSource"]) screen.localStorage.setItem(flag, "1");
  const { closed } = await open({ jobRequest });
  await press(t("setup.key.later"));
  await press(t("setup.jobTitle"));
  await press(t("setup.jobPlan"));
  expect(screen.text()).toContain(t("setup.jobNoInstruction", { name: "Ada" }));
  await press(t("setup.jobStart"));
  expect(screen.text()).not.toContain(t("setup.jobNoInstruction", { name: "Ada" }));
  expect(screen.text()).toContain(t("setup.run.state", { state: t("panel.taskStatus.DONE") }));
  expect(screen.text()).toContain(t("setup.run.steps", { done: 1, total: 3 }));
  expect(screen.text()).toContain(t("setup.run.cost", { amount: "$0.02" }));
  await press(t("setup.back"));
  await finish(closed);
});
