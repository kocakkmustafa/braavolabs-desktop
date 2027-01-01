import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { makeT } from "../i18n";
import { createPanelApi, type PanelTransport } from "../company-panel/api";
import { CompanyPanel, EnvContext, TaskEvents, errorText } from "../company-panel/CompanyPanel";
import { toPanel, toSkills, toTaskEvents, toTasks } from "../company-panel/map";
import { createPanelStore, type PanelData } from "../company-panel/store";
import { RAW_PANEL } from "./company-panel-fixture";

const idle: PanelTransport = {
  request: async () => ({ status: 200, body: {} }),
  events: () => ({ done: new Promise(() => {}), close: async () => {} }),
  findings: async () => ({ text: "", truncated: false }),
};

function render(locale: "en" | "tr", state: Partial<PanelData>) {
  const store = createPanelStore(createPanelApi(idle), { initial: state });
  return renderToStaticMarkup(<CompanyPanel t={makeT(locale)} locale={locale} store={store} />);
}

describe("company panel screen (server-rendered smoke)", () => {
  it("renders the org chart, routines, findings and activity", () => {
    const panel = toPanel(RAW_PANEL)!;
    const html = render("en", {
      phase: "ready", companies: [{ id: "co_1", name: "Acme" }], companyId: "co_1", panel, live: true,
      findings: { text: "## Prices\n- **X** cut to `$39`\n<script>alert(1)</script>", truncated: true },
    });
    expect(html).toContain("Acme");
    expect(html).toContain("Genel Müdür");
    expect(html).toContain("ANTHROPIC/claude-x");
    // K3: the error agent shows "setup needed", never its placeholder model.
    expect(html).toContain("setup needed");
    expect(html).not.toContain("placeholder-model");
    expect(html).toContain("Rakipleri izle");
    expect(html).toContain("Run now");
    expect(html).toContain("hired-templates");
    expect(html).toContain("Showing the most recent part");
    expect(html).toContain("<strong>X</strong>");
    // Untrusted findings text is escaped, never injected.
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("renders the agent card with the setup hint and model picker for an agent that needs setup", () => {
    const panel = toPanel(RAW_PANEL)!;
    const html = render("en", {
      phase: "ready", companyId: "co_1", panel, selectedAgentId: "ag_2",
      models: { providers: [], local: { OLLAMA: ["qwen3:8b"] }, suggestions: {} },
      agentError: { ag_2: { code: "invalid", message: "unknown provider" } },
    });
    expect(html).toContain("braavo keys add &lt;provider&gt;");
    expect(html).toContain("braavo models pull qwen3:8b");
    expect(html).toContain("braavo setup");
    expect(html).toContain("OLLAMA/qwen3:8b");
    expect(html).toContain("Change model");
    expect(html).toContain("unknown provider");
    expect(html).toContain("Pause");
  });

  it("says under each registry skill what this computer can prove, and nothing under the user's own", () => {
    const skill = (name: string, community?: object) => ({ name, description: "", source: "user", ...(community ? { community } : {}) });
    const answer = {
      skills: [skill("good", { name: "good", verdict: "verified", version: "1.2.0", publisher: "acme" }), skill("edited", { verdict: "changed", version: "9.9.9", publisher: "fake" }), skill("open", { verdict: "unchecked" }),
        skill("odd", { verdict: "something new" }), skill("mine"), skill("both")],
      // Installs that are not offered: another folder has the name, or the registry revoked them.
      community: [{ name: "both", verdict: "verified" }, { name: "mine", verdict: "revoked" }, { name: "pulled", verdict: "revoked" }],
    };
    const skills = toSkills(answer);
    expect(Object.fromEntries(skills.map(s => [s.name, s.community?.verdict]))).toEqual({ good: "verified", edited: "changed", open: "unchecked", odd: "unchecked", mine: undefined, both: undefined, pulled: "revoked" });
    expect(toSkills({ skills: [skill("good")] })).toEqual([{ name: "good", description: "", source: "user" }]); // an older daemon

    const card = (assigned: string[], locale: "en" | "tr" = "en") => {
      const panel = toPanel(RAW_PANEL)!;
      const agents = panel.agents.map(a => a.id === "ag_1" ? { ...a, skills: assigned } : a);
      const html = render(locale, { phase: "ready", companyId: "co_1", panel: { ...panel, agents }, selectedAgentId: "ag_1", skills });
      const at = html.indexOf("cp-skills");
      return html.slice(at, html.indexOf("</ul>", at)).split("<li>").slice(1);
    };
    const line = (rows: string[], name: string) => rows.find(r => r.includes(`<span class="mono">${name}</span>`))!;
    const rows = card(["pulled"]);
    expect(line(rows, "good")).toMatch(/Signed by the registry and unchanged.*1\.2\.0.*acme/);
    expect(line(rows, "edited")).toContain("Not what the registry signed");
    expect(line(rows, "edited")).not.toMatch(/9\.9\.9|fake/); // not covered by a signature
    expect(line(rows, "mine")).not.toMatch(/registry|signature/i);
    expect([line(rows, "mine").includes("yours"), line(rows, "good").includes("yours"), line(rows, "good").includes("community")]).toEqual([true, false, true]);
    // The checkbox names its line, so a screen reader says it too.
    const described = /aria-describedby="([^"]+)"/.exec(line(rows, "edited"))![1];
    expect(line(rows, "edited")).toContain(`<div id="${described}"`);
    expect(line(rows, "mine")).not.toContain("aria-describedby");
    // Revoked but still assigned: it says why, and can only be unticked.
    expect(line(rows, "pulled")).toContain("Revoked by the registry");
    expect(rows.join("")).not.toContain("folder not found");
    expect(line(rows, "pulled")).not.toContain("disabled");
    expect(line(card([]), "pulled")).toContain("disabled");
    expect(line(card([], "tr"), "pulled")).toContain("Kayıt deposu geri çekti");
  });

  it("renders the create form and hire wizard in Turkish when there is no company", () => {
    const html = render("tr", { phase: "no-company" });
    expect(html).toContain("Şirketinizi kurun");
    expect(html).toContain("Pazar Analisti");
    expect(html).toContain("Sürüm ve Bağımlılık Takipçisi");
    expect(html).toContain("İzlenecek rakip sayfaları");
    expect(html).toContain("Oluştur ve işe al");
  });

  it("renders the hire result with needsSetup hints and needsUrls", () => {
    const html = render("en", {
      phase: "ready", companyId: "co_1", panel: toPanel(RAW_PANEL)!,
      hireResult: {
        hired: [], routineCount: 1, skipped: ["ceo"],
        needsSetup: [{ agentId: "ag_1", agentName: "General Manager", reason: "setup-required", provider: null }, { agentId: "ag_5", agentName: "Content", reason: "model-required", provider: "OPENAI" }],
        needsUrls: ["release-tracker/watch-releases"],
      },
    });
    expect(html).toContain("Waiting for a key or a local model");
    expect(html).toContain("choose a model for OPENAI on its card");
    expect(html).toContain("Already staffed, skipped: General Manager");
    expect(html).toContain("Routines waiting for URLs");
  });

  it("renders the offline state with the start command", () => {
    const html = render("en", { phase: "offline", error: { code: "not-running", message: "daemon-not-running" } });
    expect(html).toContain("Local daemon is not running");
    expect(html).toContain("braavo daemon start");
    expect(errorText(makeT("en"), { code: "not-running", message: "daemon-not-running" })).toBe("The local daemon is not running.");
    expect(errorText(makeT("en"), { code: "invalid", message: "bad" })).toBe("The daemon rejected the input. (bad)");
  });

  it("renders budgets, tasks and the selected agent's conversations and task history", () => {
    const panel = toPanel({
      ...RAW_PANEL,
      company: { ...RAW_PANEL.company, monthlyBudgetUsd: 20 },
      agents: [RAW_PANEL.agents[0], { ...RAW_PANEL.agents[2], budgetUsdMonthly: 1, budgetRatio: 1.2 }],
      month: { ...RAW_PANEL.month, usd: 17, unpricedCalls: 2, budgetRatio: 0.85 },
      tasks: { open: 1, running: 0, done: 1, failed: 0, recent: [] },
    })!;
    const tasks = toTasks({ tasks: [
      { id: "tk_1", title: "Draft launch post", status: "OPEN", assignee_agent_id: "ag_1" },
      { id: "tk_2", title: "Price check", status: "DONE", assignee_agent_id: "ag_3", result: "All good", conversation_id: "cv_9" },
    ] });
    const html = render("en", {
      phase: "ready", companies: [{ id: "co_1", name: "Acme" }], companyId: "co_1", panel, tasks, selectedAgentId: "ag_3",
      agentChats: [{ id: "cv_9", title: "Weekly check", updatedAt: "2026-11-02T00:00:00Z", messageCount: 3 }],
    });
    expect(html).toContain("80% of the budget is used.");
    expect(html).toContain("2 calls on models with no known price are not counted.");
    expect(html).toContain("Budget used: spending is paused until you raise it.");
    expect(html).toContain("open 1 · running 0 · done 1 · failed 0");
    expect(html).toContain("Draft launch post");
    expect(html).toContain("Reopen");
    expect(html).toContain("Open conversation");
    expect(html).toContain("Weekly check");
    expect(html).toContain("Task history");
    expect(html).toContain("New chat");
    expect(render("tr", { phase: "ready", companies: [], companyId: "co_1", panel, tasks })).toContain("Görev ekle");
    expect(errorText(makeT("en"), { code: "budget", message: "agent budget used" })).toContain("The monthly budget is used.");
  });

  it("lets the selected agent tick skills and shows one whose folder is gone", () => {
    const panel = toPanel({ ...RAW_PANEL, agents: [{ ...RAW_PANEL.agents[0], skills: ["launch-post", "removed-one"] }] })!;
    const html = render("en", {
      phase: "ready", companies: [{ id: "co_1", name: "Acme" }], companyId: "co_1", panel, selectedAgentId: "ag_1",
      skills: [{ name: "launch-post", description: "Write launch posts", source: "user" }, { name: "code-review", description: "", source: "project" }],
    });
    expect(html).toContain("Skills");
    expect(html).toMatch(/<input type="checkbox" checked=""[^>]*\/><span class="mono">launch-post<\/span>/);
    expect(html).toMatch(/<input type="checkbox"(?![^>]*checked)[^>]*\/><span class="mono">code-review<\/span>/);
    expect(html).toContain("removed-one");
    expect(html).toContain("folder not found; untick to remove");
    const empty = render("tr", { phase: "ready", companies: [], companyId: "co_1", panel: toPanel(RAW_PANEL)!, selectedAgentId: "ag_1", skills: [] });
    expect(empty).toContain("Henüz skill yok.");
  });

  it("renders a CLI employee's card and the approval queue", () => {
    const panel = toPanel({ ...RAW_PANEL, agents: [{ ...RAW_PANEL.agents[0], id: "ag_w", name: "Gemini CLI", engine: "gemini", workdir: "/Users/me/app", approvalPolicy: "edits", provider: "ACP", model: "gemini" }] })!;
    const html = render("en", {
      phase: "ready", companies: [{ id: "co_1", name: "Acme" }], companyId: "co_1", panel, selectedAgentId: "ag_w",
      approvals: [{ id: "ap_1", agentId: "ag_w", taskId: null, title: "npm test", tool: "execute", paths: [], createdAt: null }],
    });
    expect(html).toContain("CLI employee");
    expect(html).toContain("/Users/me/app");
    expect(html).toContain("Allow edits in the folder; ask for commands");
    expect(html).not.toContain("Change model");
    expect(html).toContain("Waiting for your approval");
    expect(html).toContain("npm test");
    expect(html).toContain("Hire a CLI employee");
  });
});

it("gates plan review and reports only the saved task status", () => {
  const tasks = toTasks({ tasks: [{ id: "tk_1", title: "Draft", status: "OPEN", assignee_agent_id: "ag_1", result: "old result" }] });
  const state = { phase: "ready" as const, panel: toPanel(RAW_PANEL)!, companyId: "co_1", tasks };
  expect(render("en", state)).not.toContain("Review plan");
  const guided = { ...state, guideTasks: true, guidedTask: "tk_1" };
  expect(render("en", guided)).toContain("Review plan");
  const html = render("en", { ...guided, review: { id: "tk_1", snapshot: "" } });
  expect(html).toContain("No instructions");
  expect(html).toContain("Confirm and run");
  expect(html).toContain("Latest task status · open");
  expect(html).not.toContain("old result");
  const done = render("en", { ...guided, tasks: [{ ...tasks[0], status: "DONE", result: "<script>done</script>" }] });
  expect(done).toContain("&lt;script&gt;done");
});

it.each(["claude-code", "codex", "gemini"])("exposes %s controls only when opted in", engine => {
  const panel = toPanel({ ...RAW_PANEL, agents: [{ ...RAW_PANEL.agents[0], engine }] })!;
  const tasks = toTasks({ tasks: [{ id: "tk_1", title: "Draft", status: "OPEN", assignee_agent_id: "ag_1" }] });
  const state = { phase: "ready" as const, panel, companyId: "co_1", tasks };
  expect(render("en", state)).not.toContain("Claude Code / Codex / Gemini");
  const enabled = { ...state, workerControls: true };
  expect(render("en", enabled)).toContain("Review plan");
  expect(render("en", { ...enabled, workerRuns: { tk_1: "ag_1" }, taskBusy: { tk_1: true } })).toContain(">Stop</button>");
  expect(render("en", { ...enabled, tasks: [{ ...tasks[0], status: "RUNNING" }] })).toContain(">Stop</button>");
});


describe("task events: managed decision source and approval id", () => {
  const html = (locale: "en" | "tr", data: unknown[]) => {
    const store = createPanelStore(createPanelApi(idle), {});
    const events = toTaskEvents({ events: data.map((d, i) => ({ seq: i + 1, kind: "permission", data: d })) });
    return renderToStaticMarkup(<EnvContext.Provider value={{ t: makeT(locale), locale, store }}><TaskEvents events={events} /></EnvContext.Provider>);
  };
  it("shows source and approval id next to the decision", () => {
    const h = html("en", [{ tool: "execute", title: "ls", decision: "allow", by: "user", source: "phone:cj1abcde", approvalId: "ap_9" }]);
    expect(h).toContain("Reported source");
    expect(h).toContain("paired phone");
    expect(h).toContain("(<bdi class=\"mono\" dir=\"ltr\">cj1abcde</bdi>)");
    expect(h).toMatch(/approval <bdi[^>]*>ap_9<\/bdi>/);
    expect(html("en", [{ tool: "e", title: "x", decision: "allow", by: "user", source: "local" }])).toContain("this computer");
    const org = html("tr", [{ tool: "e", title: "x", decision: "allow", by: "user", source: "org:person_0001" }]);
    expect(org).toContain("kuruluşunuz imzaladı");
    expect(org).not.toContain("person_0001");
    expect(html("tr", [{ tool: "e", title: "x", decision: "reject", by: "timeout", source: "timeout" }])).toContain("Bildirilen kaynak");
  });
  it("shows no source line for an older daemon and never a verified label for an unknown source", () => {
    const old = html("en", [{ tool: "e", title: "x", decision: "allow", by: "user" }]);
    expect(old).not.toContain("Reported source");
    expect(old).not.toContain("cp-ev-approval");
    const bad = html("en", [{ tool: "e", title: "x", decision: "allow", by: "user", source: "platform-signed", approvalId: "<img>" }]);
    expect(bad).toContain("not verified");
    expect(bad).not.toContain("this computer");
    expect(bad).not.toContain("<img>");
    expect(bad).not.toContain("cp-ev-approval");
  });
  it("labels every source and the stop decision, and never shows a contradicting source as verified", () => {
    const one = (d: Record<string, unknown>) => html("en", [{ tool: "e", title: "x", ...d }]);
    expect(one({ decision: "reject", by: "policy", source: "policy" })).toContain("rule");
    expect(one({ decision: "reject", by: "stop", source: "stop" })).toContain("Stop");
    expect(one({ decision: "reject", by: "stop", source: "stop" })).not.toContain("by rule");
    expect(one({ decision: "reject", by: "user", source: "unverified" })).toContain("not verified");
    // contradictions: timeout that allowed, timeout by with a local source, a person by with a timeout source
    for (const d of [
      { decision: "allow", by: "timeout", source: "timeout" },
      { decision: "reject", by: "timeout", source: "local" },
      { decision: "reject", by: "user", source: "timeout" },
      { decision: "allow", by: "user", source: "policy" },
    ]) {
      const h = one(d);
      expect(h).toContain("not verified");
      expect(h).not.toContain("this computer");
    }
    // approval id without a source still shows
    const only = one({ decision: "allow", by: "user", approvalId: "ap_3" });
    expect(only).toMatch(/approval <bdi[^>]*>ap_3<\/bdi>/);
    expect(only).not.toContain("Reported source");
  });
});
