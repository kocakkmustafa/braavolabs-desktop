import { applyLocale, MESSAGES } from "../i18n";
import { expect, test, vi } from "vitest";
import { connectSlack, renderSlack } from "../slack-oauth";

const grant = { ticket: "a".repeat(64), handle: "b".repeat(64) };
test.each(["connected", "denied"])("Slack consent %s keeps the handle out of the browser", async status => {
  const request = vi.fn().mockResolvedValueOnce(grant).mockResolvedValueOnce({ status });
  const launch = vi.fn().mockResolvedValue("c".repeat(64));
  expect(await connectSlack(request, () => true, launch)).toBe(status);
  expect(launch.mock.calls).toEqual([[grant.ticket]]);
  expect(request.mock.calls).toEqual([["/slack/start", {}], ["/slack/finish", { handle: grant.handle, proof: "c".repeat(64) }]]);
});
test("closing accounts stops completion", async () => {
  let active = true;
  const request = vi.fn().mockResolvedValue(grant);
  await connectSlack(request, () => active, async () => { active = false; return "d".repeat(64); });
  expect(request).toHaveBeenCalledTimes(1);
});
test("an arbitrary URL cannot replace a launch ticket", async () => {
  const launch = vi.fn().mockResolvedValue("c".repeat(64));
  await expect(connectSlack(async () => ({ ...grant, ticket: "https://example.org" }), () => true, launch)).rejects.toThrow();
  expect(launch).not.toHaveBeenCalled();
});

test.each(["de", "tr"] as const)("the Slack control speaks %s", async locale => {
  const made: { textContent: string }[] = [];
  applyLocale(locale);
  vi.stubGlobal("document", { createElement: () => { const node = { textContent: "", setAttribute() {} }; made.push(node); return node; } });
  try {
    await renderSlack({ replaceChildren() {} } as unknown as HTMLElement, async () => ({ installation: null }), () => true);
    expect(made.map(n => n.textContent)).toContain(MESSAGES[locale]["slack.connect"]);
  } finally { vi.unstubAllGlobals(); applyLocale("en"); }
});
