/**
 * Screen journeys of the desktop app: the real workspace, used as a person uses it (J05, J06, J09, J10, J14, J16).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import vectors from "./fixtures/dispatch-proof.v2.json";
import { startApp, status, stopApp } from "./fixtures/journey-app";

const KEY = "sk-journey-0000000000000000";
const PROVIDER = "POST https://api.anthropic.com/v1/messages";
const reply = (text: string) => ({ model: "journey-model", content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 5 } });

afterEach(stopApp);

/** Settings, Models and keys: paste an own key and add it. */
async function enterKey(app: Awaited<ReturnType<typeof startApp>>) {
  app.openSettings("keys");
  app.type(app.all("input").find((i) => i.type === "password")!, KEY);
  app.click(app.t("keys.add"));
  await app.reads("sk-j…0000");
  // While the list is open, and anywhere in the page, hidden parts too.
  expect(app.body.textContent).not.toContain(KEY);
  app.click(app.t("settings.close"));
}

describe("J05: an own model key and a first result", () => {
  it("keeps the key masked, asks before it is used and shows the answer", async () => {
    const app = await startApp({ routes: { [PROVIDER]: () => reply("The first answer.") } });
    await enterKey(app);
    expect(app.body.textContent).not.toContain(KEY);

    app.click(app.t("chat.modeDirect"));
    await app.send("Say hello");
    const ask = await app.see(".approve-card");
    expect(app.calls.some((c) => c.url.includes("anthropic"))).toBe(false);
    app.click(app.t("gov.approveBtn"), ask);

    await app.reads("The first answer.");
    const sent = app.posts().filter((c) => c.url.includes("anthropic"));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.headers["x-api-key"]).toBe(KEY);
    expect(app.body.textContent).not.toContain(KEY);
  });

  it("sends nothing when the person says no", async () => {
    const app = await startApp({ routes: { [PROVIDER]: () => reply("Never.") } });
    await enterKey(app);
    app.click(app.t("chat.modeDirect"));
    await app.send("Say hello");
    app.click(app.t("gov.rejectBtn"), await app.see(".approve-card"));
    await app.see(".error-card");
    expect(app.calls.some((c) => c.url.includes("anthropic"))).toBe(false);
  });
});

describe("J10: a budget stops a paid call", () => {
  it.each([
    ["a budget with room", { status: "reserved" }, 201, 1],
    ["a budget that is used up", { status: "refused", reason: "budget" }, 200, 0],
  ])("%s", async (_name, answer, code, expected) => {
    vi.stubEnv("VITE_BRAAVO_MAL01_HOLDS", "1");
    const app = await startApp({ routes: {
      "POST /spend/session-holds": () => status(code, answer),
      [PROVIDER]: () => reply("Paid answer."),
    } });
    await enterKey(app);
    app.click(app.t("chat.modeDirect"));
    await app.send("A long report");
    app.click(app.t("gov.approveBtn"), await app.see(".approve-card"));

    await (expected ? app.reads("Paid answer.") : app.see(".error-card"));
    expect(app.posts().filter((c) => c.path === "/spend/session-holds")).toHaveLength(1);
    expect(app.calls.filter((c) => c.url.includes("anthropic"))).toHaveLength(expected);
  });
});

describe("J06: an agent asks, the person decides", () => {
  const question = { id: "a1", runId: "r1", type: "SPEND", status: "PENDING", description: "Send the weekly report", amountUsd: 1 };
  /** A server with one waiting question, which is gone once it is decided. */
  function server() {
    let waiting = [question];
    return {
      "GET /approvals": () => waiting,
      "GET /runs": () => ({ runs: [], nextCursor: null }),
      "POST /approvals/a1/decide": () => { waiting = []; return {}; },
    };
  }

  it.each([["inbox.approve", "APPROVED"], ["inbox.reject", "REJECTED"]])("%s is sent once, also on a double press", async (key, decision) => {
    const app = await startApp({ flags: ["bv.flags.jobsInbox"], routes: server() });
    app.click(app.t("inbox.title"));
    await app.reads(question.description);
    const button = await vi.waitFor(() => app.button(app.t(key)));
    expect(app.posts().filter((c) => c.path.endsWith("/decide"))).toHaveLength(0);
    // The inbox takes no press on a list that has just moved.
    await new Promise((r) => setTimeout(r, 600));
    app.click(button);
    button.click();

    await vi.waitFor(() => expect(app.text()).not.toContain(question.description));
    const sent = app.posts().filter((c) => c.path.endsWith("/decide"));
    expect(sent.map((c) => c.body.decision)).toEqual([decision]);
  });
});

describe("J14: a computer step, signed on the phone", () => {
  const signed = vectors.accepted.find((c) => c.name.startsWith("type"))!.work;
  const app14 = { bundleId: signed.step.input.app, name: "Notes" };
  const offer = { runId: "r1", stepId: "s1", task: "Write the note", step: "Type the text", app: app14.bundleId, op: "type" };

  /** The desktop host, with the phone's answer left to the test. */
  async function start() {
    let phone!: { yes(): void; no(): void };
    const applied: any[] = [];
    let shown = () => {};
    const app = await startApp({
      flags: ["bv.flags.computerStep", "bv.flags.computerHandoff", "bv.flags.computerEffect"],
      host: (cmd, args) => {
        if (cmd === "computer_status") return {
          generation: "1", supported: true, accessibility: true, screenRecording: true,
          apps: [{ ...app14, blocked: null }], allowApps: [app14.bundleId],
          session: { id: "ctl", controlId: "ctl", manual: false, actions: 0, maxActions: 50, remainingSecs: 300, readGranted: false },
        };
        if (cmd === "computer_executor_offers") return [offer];
        if (cmd === "computer_executor_next") return new Promise((done, fail) => {
          const now = Date.now();
          phone = {
            yes: () => done({ computerId: signed.computerId, connectionId: "link", startWithinMs: 60_000, work: { ...signed, proof: { ...signed.proof, expiresAtMs: now + 60_000 } } }),
            no: () => fail(new Error("the server refused the claim")),
          };
          shown();
        });
        if (cmd === "computer_effect_apply") {
          applied.push(args.input);
          return { approvalId: args.input.approvalId, actionHash: args.input.actionHash, applied: true, outcome: "applied" };
        }
        return undefined;
      },
    });
    shown = () => app.emit("computer-step-review", {
      kind: "computer.input.v1", app: app14.bundleId, op: "type", value: signed.step.input.value, x: null, y: null,
      target: { appName: app14.name, windowId: 1, windowTitle: "Note", field: null },
    });
    app.click(app.t("surface.company"));
    app.click(await vi.waitFor(() => app.button(app.t("computer.work.check"))));
    const work = await app.see(".cc-work");
    app.click(await vi.waitFor(() => app.button(app.t("computer.work.start"), work)));
    // What the phone is asked about is on this screen while it decides.
    await app.see(".cc-step-review");
    return { app, applied, phone };
  }

  it("does nothing until the phone signs, then does the step once", async () => {
    const { app, applied, phone } = await start();
    expect(applied).toHaveLength(0);
    phone.yes();
    await app.reads(app.t("computer.work.sent", { app: app14.name }));
    expect(applied).toHaveLength(1);
    expect(applied[0]).toMatchObject({ app: app14.bundleId, op: "type", value: signed.step.input.value });
  });

  it("does nothing when nothing is signed", async () => {
    const { app, applied, phone } = await start();
    phone.no();
    await app.reads(app.t("computer.work.gone"));
    expect(applied).toHaveLength(0);
  });
});

describe("J09: stop a run, and stop everything", () => {
  it("Cancel ends the running comparison on the server, once", async () => {
    let cancelled = false;
    const app = await startApp({ routes: {
      "POST /research/compare": () => ({ id: "cmp1", status: "RUNNING" }),
      "GET /research/cmp1": () => ({ id: "cmp1", status: cancelled ? "CANCELLED" : "RUNNING" }),
      "POST /research/cmp1/cancel": () => { cancelled = true; return { success: true, status: "CANCELLED" }; },
    } });
    app.click(app.t("chat.modeCompare"));
    app.type(app.all("input").find((i) => i.placeholder === app.t("chat.companyId"))!, "company-1");
    await app.send("Compare these");
    await vi.waitFor(() => expect(app.calls.some((c) => c.path.startsWith("/research/compare"))).toBe(true));
    app.click(await vi.waitFor(() => app.button(app.t("chat.cancel"))));

    await app.reads(app.t("chat.cancelled"));
    expect(app.posts().filter((c) => c.path.split("?")[0]!.endsWith("/cancel"))).toHaveLength(1);
    expect(app.button(app.t("chat.send")).disabled).toBe(false);
  });

  it("Stop everything asks first, then cuts the running call and drops its answer", async () => {
    let answer!: (body: unknown) => void;
    const app = await startApp({ routes: { [PROVIDER]: () => new Promise((done) => { answer = done; }) } });
    await enterKey(app);
    app.click(app.t("chat.modeDirect"));
    await app.send("Do the work");
    app.click(app.t("gov.approveBtn"), await app.see(".approve-card"));
    const call = await vi.waitFor(() => { const c = app.calls.find((x) => x.url.includes("anthropic")); expect(c).toBeDefined(); return c!; });

    app.openSettings("approvals");
    app.click(app.t("settings.killBtn"));
    const dialog = await app.see(".kill-card");
    expect(call.signal?.aborted).toBe(false);
    app.click(app.t("kill.confirm"), dialog);

    await app.reads(app.t("chat.stopped"));
    expect(call.signal?.aborted).toBe(true);
    answer(reply("Too late."));
    await new Promise((r) => setTimeout(r, 20));
    expect(app.text()).not.toContain("Too late.");
  });
});

describe("J16: take the own data out", () => {
  it("Export gives a file with what was asked and answered", async () => {
    const app = await startApp({ routes: { [PROVIDER]: () => reply("Kept answer.") } });
    await enterKey(app);
    app.click(app.t("chat.modeDirect"));
    await app.send("Keep this question");
    app.click(app.t("gov.approveBtn"), await app.see(".approve-card"));
    await app.reads("Kept answer.");

    const files: Blob[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => { files.push(blob as Blob); return "blob:journey"; });
    const saved: string[] = [];
    const create = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation((tag: string) => {
      const node = create(tag) as any;
      if (tag === "a") node.click = () => saved.push(node.download);
      return node;
    });
    app.click(app.t("sessions.export"));

    expect(saved).toEqual(["braavolabs-transcript.json"]);
    const file = await files[0]!.text();
    expect(file).toContain("Keep this question");
    expect(file).toContain("Kept answer.");
    expect(file).not.toContain(KEY);
    vi.restoreAllMocks();
  });
});
