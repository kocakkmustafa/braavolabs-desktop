import { expect, test, vi } from "vitest";
import { connectSlack } from "../slack-oauth";

const grant = { ticket: "a".repeat(64), handle: "b".repeat(64) };
test.each(["connected", "denied"])("Slack consent %s keeps the handle out of the browser", async status => {
  const request = vi.fn().mockResolvedValueOnce(grant).mockResolvedValueOnce({ status: "waiting" }).mockResolvedValueOnce({ status });
  const launch = vi.fn();
  expect(await connectSlack(request, () => true, launch, async () => {})).toBe(status);
  expect(launch.mock.calls).toEqual([[grant.ticket]]);
  expect(request.mock.calls).toEqual([["/slack/start", {}], ...Array(2).fill(["/slack/finish", { handle: grant.handle }])]);
});
test("closing accounts stops completion", async () => {
  let active = true;
  const request = vi.fn().mockResolvedValue(grant);
  await connectSlack(request, () => active, vi.fn(), async () => { active = false; });
  expect(request).toHaveBeenCalledTimes(1);
});
test("an arbitrary URL cannot replace a launch ticket", async () => {
  const launch = vi.fn();
  await expect(connectSlack(async () => ({ ...grant, ticket: "https://example.org" }), () => true, launch)).rejects.toThrow();
  expect(launch).not.toHaveBeenCalled();
});
