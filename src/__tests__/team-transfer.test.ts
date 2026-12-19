import { expect, it } from "vitest";
import { createHostFetch } from "../host-api";
import { openLibrary } from "../team-library";

const date = "2026-12-18T10:00:00.000Z";
const slug = "team-book";
const metadata = {
  slug,
  name: "Book",
  vendor: "Team",
  description: "Safe",
  version: "1.0.0",
};
async function library(mode: string, target = "review", manager?: string) {
  const cfg = { apiUrl: "https://example.invalid/api/v1", token: "mock" };
  const writes: string[] = [];
  const agents = ["collector", "reviewer"].map((role, i) => ({
    role,
    handle: "agent-" + i,
    name: "Agent-" + i,
    model: "local",
    maxTokens: 64,
    tools: [],
    systemPrompt: "[redacted]",
  }));
  const pipeline = {
    name: "Flow",
    trigger: "SCHEDULED",
    schedule: "10 8 * * 2",
    pipelineType: mode,
    managerAgentHandle: manager,
    maxDelegationDepth: 2,
    config: {},
    steps: ["collect", target].map((agentRole, order) => ({
      name: "Job" + order,
      agentRole,
      order,
    })),
  };
  const review = {
    ...metadata,
    snapshotSchemaVersion: 1,
    updatedAt: date,
    id: "rev",
    visibility: "PUBLIC",
    isApproved: false,
    pricing: "FREE",
    primitives: [],
    iconUrl: null,
    screenshotUrls: [],
    snapshot: {
      name: "Book",
      description: null,
      primitives: [],
      agents,
      pipelines: [pipeline],
      memorySeeds: [],
    },
  };
  const transport = createHostFetch(cfg.apiUrl, {
    invoke: async (cmd, args) => {
      if (cmd === "api_cancel") return;
      const { path, method } = args!.req as { path: string; method: string };
      if (method === "POST") writes.push(path);
      const body =
        path === "/users/me"
          ? {
              id: "u",
              role: "OWNER",
              emailVerifiedAt: date,
              tenant: { id: "a", name: "Team" },
            }
          : path.endsWith("/review")
            ? review
            : { success: true };
      return {
        body: JSON.stringify(body),
        status: 200,
        headers: {},
        statusText: "",
      };
    },
  });
  const client = await openLibrary(
    cfg,
    new AbortController().signal,
    () => true,
    transport,
  );
  return {
    prepare: () => client.prepare({ op: "review", slug }),
    writes,
    pipeline,
  };
}
for (const mode of ["SEQUENTIAL", "HIERARCHICAL"]) {
  const manager = mode === "HIERARCHICAL" ? "agent-1" : undefined;
  it(
    mode +
      " preserves manager, schedule and ordered role references through review",
    async () => {
      const f = await library(mode, "review", manager);
      const ticket = await f.prepare();
      expect(JSON.parse(ticket.preview).snapshot.pipelines).toEqual([
        f.pipeline,
      ]);
      expect(await ticket.confirm()).toBe("approved");
      expect(f.writes).toEqual(["/marketplace/templates/team-book/approve"]);
    },
  );
  it(mode + " blocks invalid references before any write", async () => {
    for (const f of [
      await library(mode, "absent", manager),
      await library(mode, "bad role", manager),
      await library(mode, "review", "missing"),
    ]) {
      await expect(f.prepare()).rejects.toThrow();
      expect(f.writes).toEqual([]);
    }
  });
}
it("requires a hierarchical manager", async () => {
  const f = await library("HIERARCHICAL");
  await expect(f.prepare()).rejects.toThrow();
  expect(f.writes).toEqual([]);
});
