import { expect, it } from "vitest";
import { inventoryRows } from "../agent-inventory";

it("projects names and commands only, retaining same-name agents from different tools", () => {
  const rows = ["claude", "codex", "gemini"].map(command => ({ command, name: "task-planner" }));
  const agents = rows.map(row => ({ ...row, args: ["private"], env: { token: "private" }, path: "/private" }));
  expect(inventoryRows({ agents, partial: true })).toEqual({ rows, partial: true });
  expect(inventoryRows({ agents: [], partial: false })).toEqual({ rows: [], partial: false });
});

it.each(["sk-123456789", "--version", "name=value", "a/b", "a\nb", "x".repeat(32)])("rejects unsafe labels %s", name => {
  expect(inventoryRows({ agents: [{ command: "codex", name }], partial: false })).toBeNull();
  expect(inventoryRows({ agents: [{ command: "codex --arg", name: "writer" }], partial: false })).toBeNull();
});
