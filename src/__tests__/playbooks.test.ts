import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../config";
import { makeT } from "../i18n";
import { disposeActiveInbox, mountInbox } from "../inbox-ui";
import { blockedKey, capLines, savePlaybook } from "../playbooks";
import { inspectTeamFile } from "../team-file";

// EK1-08: the real jobs panel with the real client against a synthetic server.
class El {
  textContent = ""; className = ""; type = ""; disabled = false; hidden = false; style: Record<string, string> = {};
  attrs: Record<string, string> = {}; children: El[] = []; handlers = new Map<string, (e?: unknown) => unknown>(); parent: El | null = null;
  constructor(readonly tag: string) {}
  append(...c: El[]) { for (const x of c) { x.parent = this; this.children.push(x); } }
  replaceChildren(...c: El[]) { this.children = []; this.append(...c); }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  addEventListener(n: string, h: () => unknown) { this.handlers.set(n, h); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(x => x !== this); this.parent = null; }
  all(): El[] { return [this, ...this.children.filter(c => !c.hidden).flatMap(c => c.all())]; }
  find(text: string) { return this.all().find(e => e.tag === "button" && e.textContent === text); }
  async click(text: string) {
    const b = this.find(text);
    if (!b || b.disabled) throw Error(`no usable button ${text}`);
    b.handlers.get("click")!({ isTrusted: true });
    await flush();
  }
  says(text: string) { return this.all().some(e => e.textContent === text); }
}
const t = makeT("en");
const cfg = (): Config => ({ apiUrl: "http://127.0.0.1:18183/api/v1", token: "t", refreshToken: "r" });
const res = (status: number, body: unknown) => ({ status, ok: status < 300, statusText: String(status), headers: { get: () => null }, json: async () => body });
const flush = async () => { for (let i = 0; i < 4; i++) { for (let j = 0; j < 20; j++) await Promise.resolve(); await new Promise(r => setTimeout(r, 0)); } };
const job = (id: string, more: object = {}) => ({
  id, companyId: "co", name: `Job ${id}`, description: null, createdAt: "2026-12-23T00:00:00.000Z", stepCount: 2, sourceRunId: "r1", imported: false,
  cap: { maxUsd: 0.5, maxSteps: 4, timeoutMs: 90_000, warnRatio: 0.8 }, capSource: "run", refusal: null, ...more,
});
const PATH = "/marketplace/templates/playbooks";

let list: (cursor: string | null) => unknown;
let save: () => unknown;
let start: () => unknown;
let calls: string[];
beforeEach(() => {
  calls = [];
  list = () => res(200, { items: [], nextCursor: null });
  save = () => res(201, { id: "new" });
  start = () => res(201, { id: "r2", status: "PENDING" });
  vi.stubGlobal("document", { createElement: (tag: string) => new El(tag) });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: any) => {
    const u = new URL(url);
    const path = u.pathname.replace("/api/v1", "");
    if (path.startsWith(PATH) || path.startsWith("/pipelines/")) calls.push(`${init.method} ${path}${u.search}`);
    if (path === PATH) return list(u.searchParams.get("cursor"));
    if (path === `${PATH}/from-run`) return save();
    if (path.startsWith("/pipelines/")) return start();
    if (path.includes("/runs")) return res(200, { runs: [{ id: "r1", status: "COMPLETED" }, { id: "r0", status: "RUNNING" }], nextCursor: null });
    return res(200, []);
  }));
});
afterEach(() => { disposeActiveInbox(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

async function open(on = true): Promise<El> {
  if (on) vi.stubEnv("VITE_BRAAVO_EK108_PLAYBOOKS", "1");
  const host = new El("div");
  mountInbox(host as any, cfg(), t).open();
  await flush();
  return host;
}

describe("playbooks in the jobs panel", () => {
  it("build switch off: the panel is as before and nothing is asked", async () => {
    const host = await open(false);
    expect(host.find(t("playbook.title"))).toBeUndefined();
    expect(host.find(t("playbook.save"))).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("a server without playbooks: no entry point", async () => {
    list = () => res(404, { error: "Not found" });
    const host = await open();
    expect(calls).toEqual([`GET ${PATH}`]);
    expect(host.find(t("playbook.title"))).toBeUndefined();
    expect(host.find(t("playbook.save"))).toBeUndefined();
  });

  it("saves the finished run once and says so", async () => {
    const host = await open();
    expect(host.all().filter(e => e.textContent === t("playbook.save"))).toHaveLength(1); // not on the running one
    await host.click(t("playbook.save"));
    expect(host.says(t("playbook.saved"))).toBe(true);
    expect(host.find(t("playbook.save"))!.disabled).toBe(true);
    expect(calls.filter(c => c.startsWith("POST"))).toEqual([`POST ${PATH}/from-run`]);
  });

  it("shows why a run was not saved and lets the person try again", async () => {
    save = () => res(409, { error: "x", code: "playbook_capture_over_limits" });
    const host = await open();
    await host.click(t("playbook.save"));
    expect(host.says(t("playbook.notSaved.limits"))).toBe(true);
    expect(host.find(t("playbook.save"))!.disabled).toBe(false);
  });

  it("lists the limits page by page, offers no start for a refused one, and starts one", async () => {
    list = c => res(200, c
      ? { items: [job("b", { refusal: "playbook_agents_changed", imported: true })], nextCursor: null }
      : { items: [job("a")], nextCursor: "a" });
    const host = await open();
    await host.click(t("playbook.title"));
    await host.click(t("playbook.more"));
    expect(host.says("Job a") && host.says("Job b")).toBe(true);
    expect(host.says(["Steps: 2", ...capLines({ maxUsd: 0.5, maxSteps: 4, timeoutMs: 90_000, warnRatio: 0.8 }, t)].join(" · "))).toBe(true);
    expect(host.says(t("playbook.blocked.agents")) && host.says(t("playbook.imported"))).toBe(true);
    expect(host.all().filter(e => e.textContent === t("playbook.start"))).toHaveLength(1);
    await host.click(t("playbook.start"));
    expect(calls.filter(c => c.includes("/pipelines/"))).toEqual(["POST /pipelines/a/run"]);
    expect(host.says(t("playbook.started"))).toBe(true);
  });

  it("a refused start reads the list again and keeps the message", async () => {
    let changed = false;
    list = () => res(200, { items: [job("a", changed ? { refusal: "playbook_definition_changed" } : {})], nextCursor: null });
    start = () => { changed = true; return res(409, { error: "x", code: "playbook_definition_changed" }); };
    const host = await open();
    await host.click(t("playbook.title"));
    await host.click(t("playbook.start"));
    expect(host.says(t("playbook.blocked.steps"))).toBe(true);
    expect(host.find(t("playbook.start"))).toBeUndefined();
    expect(host.says(t("playbook.started"))).toBe(false);
  });

  it("a list that cannot be read offers a retry", async () => {
    const host = await open();
    list = () => res(500, { error: "x" });
    await host.click(t("playbook.title"));
    expect(host.says(t("playbook.loadFailed"))).toBe(true);
    list = () => res(200, { items: [], nextCursor: null });
    await host.click(t("chat.retry"));
    expect(host.says(t("playbook.empty"))).toBe(true);
  });
});

it("takes an unknown reason safely", async () => {
  expect(blockedKey("constructor")).toBe("playbook.blocked.damaged");
  const answer = (code: unknown) => savePlaybook({ cfg: cfg(), fetchImpl: async () => res(409, { error: "x", code }) }, "r1");
  expect(await answer("playbook_capture_constructor")).toEqual({ key: "playbook.notSaved.failed", done: false });
  expect(await answer(7)).toEqual({ key: "playbook.notSaved.failed", done: false });
  expect(await answer("playbook_capture_already_saved")).toEqual({ key: "playbook.savedAlready", done: true });
});

describe("a team file with a playbook", () => {
  const file = (config: unknown, trigger = "MANUAL") => JSON.stringify({ format: "braavo.team.v1", snapshot: {
    schemaVersion: 1, name: "Editorial", description: null, primitives: [], memorySeeds: [], agents: [],
    pipelines: [{ name: "Weekly", trigger, maxDelegationDepth: 0, pipelineType: "SEQUENTIAL", steps: [], config }],
  } });
  const takes = (config: unknown, trigger?: string) => { try { inspectTeamFile(file(config, trigger)); return true; } catch { return false; } };
  it("keeps the limits and takes nothing else", () => {
    const playbookCap = { maxUsd: 1, warnRatio: 0.8 };
    expect(takes({})).toBe(true);
    expect(takes({ playbookCap })).toBe(true);
    expect(takes({ playbookCap }, "SCHEDULED")).toBe(false);
    expect(takes({ playbookCap: { ...playbookCap, maxUsd: -1 } })).toBe(false);
    expect(takes({ playbookCap: { ...playbookCap, extra: 1 } })).toBe(false);
    expect(takes({ playbookCap, other: 1 })).toBe(false);
  });
});
