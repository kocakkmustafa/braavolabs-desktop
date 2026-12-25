import { describe, expect, it } from "vitest";
import { isMakeReplay } from "../external-automation";
import { createDecider } from "../inbox";

const review = {
  approvalId: "a", runId: "job", connectionId: "conn", userId: "owner",
  targetId: "wf", action: "PAUSE", revision: "a".repeat(64),
};
const row = { id: "a", runId: "job", type: "EXTERNAL_CONTROL", status: "PENDING",
  description: "PAUSE N8N · conn · wf · job", controlReview: review };
function setup(current = row, swap = false) {
  const cfg = { apiUrl: "http://127.0.0.1:18183/api/v1", token: "test", refreshToken: "test" };
  const posts: unknown[] = [];
  const d = createDecider({ cfg, isOnline: () => true, fetchImpl: async (url: string, init: any) => {
    if (url.endsWith("/open")) return Response.json({ error: "Not found" }, { status: 404 }); // an older platform
    if (init.method === "POST") {
      expect(url.endsWith("/approvals/a/decide")).toBe(true);
      posts.push(JSON.parse(init.body));
      return Response.json({ ok: true });
    }
    if (swap) cfg.token = "changed";
    return Response.json([current]);
  } });
  return { d, posts };
}

describe("n8n inbox", () => {
  it("echoes the reviewed scope once through the authenticated decision", async () => {
    const { d, posts } = setup();
    await Promise.all([d.decide(row, "APPROVED"), d.decide(row, "APPROVED")]);
    expect(await d.decide(row, "APPROVED")).toMatchObject({ ok: false });
    expect(posts).toEqual([{ decision: "APPROVED", controlReview: review }]);
  });
  it.each(Object.keys(review))("refuses a changed %s", async key => {
    const { d, posts } = setup({ ...row, controlReview: { ...review, [key]: "other" } });
    expect(await d.decide(row, "APPROVED")).toMatchObject({ ok: false });
    expect(posts).toEqual([]);
  });
  it("accepts the same review of a Make scenario, and no other platform", async () => {
    const make = { ...row, description: "PAUSE MAKE · conn · wf · job" };
    const { d, posts } = setup(make);
    await d.decide(make, "APPROVED");
    expect(posts).toEqual([{ decision: "APPROVED", controlReview: review }]);
    for (const description of ["PAUSE ZAPIER · conn · wf · job", "RESUME MAKE · conn · wf · job", "PAUSE MAKE · conn · other · job"]) {
      const other = { ...make, description };
      const refused = setup(other);
      expect(await refused.d.decide(other, "APPROVED")).toMatchObject({ ok: false });
      expect(refused.posts).toEqual([]);
    }
  });
  it("approves a retry of one execution, for n8n and Make", async () => {
    for (const platform of ["N8N", "MAKE"]) {
      const retry = { ...row, description: `RETRY ${platform} · conn · wf · job`, controlReview: { ...review, action: "RETRY" } };
      const { d, posts } = setup(retry);
      expect(await d.decide(retry, "APPROVED")).toMatchObject({ ok: true });
      expect(posts).toEqual([{ decision: "APPROVED", controlReview: retry.controlReview }]);
      expect(isMakeReplay(retry)).toBe(platform === "MAKE");
    }
  });
  it("sends a stop only with written words, as its reason; a rejection needs none", async () => {
    const stop = { ...row, description: "STOP N8N · conn · wf · job", controlReview: { ...review, action: "STOP" } };
    const { d, posts } = setup(stop);
    for (const words of [undefined, "", "   "]) {
      expect(await d.decide(stop, "APPROVED", words)).toEqual({ ok: false, reason: "reasonNeeded" });
    }
    expect(posts).toEqual([]);
    expect(await d.decide(stop, "APPROVED", " It sends twice ")).toMatchObject({ ok: true });
    expect(posts).toEqual([{ decision: "APPROVED", controlReview: stop.controlReview, reason: "It sends twice" }]);
    const no = setup(stop);
    expect(await no.d.decide(stop, "REJECTED")).toMatchObject({ ok: true });
    expect(no.posts).toEqual([{ decision: "REJECTED" }]);
  });
  it("refuses old cards, misleading text, or a session switch", async () => {
    const { d, posts } = setup(row, true);
    for (const seen of [row, { ...row, controlReview: undefined }, { ...row, description: "Resume" }]) {
      expect(await d.decide(seen, "APPROVED")).toMatchObject({ ok: false });
    }
    expect(posts).toEqual([]);
  });
});
it("keeps the existing structured webhook trigger decision", async () => {
  const webhook = { ...row, description: "Trigger", controlReview: undefined,
    details: { dataTransferStructured: { kind: "external_control", action: "TRIGGER",
      connectionId: "conn", targetId: "wh_0123456789abcdef_0123456789abcdef" } } };
  const posts: unknown[] = [];
  const d = createDecider({ cfg: { apiUrl: "http://127.0.0.1", token: "t", refreshToken: "r" },
    isOnline: () => true, fetchImpl: async (url: string, init: any) => {
      if (url.endsWith("/open")) return Response.json({ error: "Not found" }, { status: 404 }); // an older platform
      if (init.method === "POST") posts.push(JSON.parse(init.body));
      return Response.json([webhook]);
    } });
  await d.decide(webhook, "APPROVED");
  expect(posts).toEqual([{ decision: "APPROVED" }]);
});
