import { afterEach, expect, it, vi } from "vitest";
import { roomSession, type View } from "../team-room";

afterEach(() => { vi.useRealTimers(); });
const leaseId = "a".repeat(36);
const path = "/collaboration/rooms/company%3Aco";
const state = (controllerUserId: string | null, digit: string) => ({
  roomId: "company:co", viewerUserId: "me",
  participants: ["me", "other"].map(userId => ({ userId, userName: userId })),
  control: { version: "room-control.v1", scope: "shared", revision: digit.repeat(36), controllerUserId },
});
it("joins, claims, transfers and leaves with the displayed revisions", async () => {
  const views = [state(null, "1"), state("me", "2"), state("other", "3")];
  const request = vi.fn(async (_path: string, body?: object) => _path.endsWith("/join") ? { leaseId } : body ?? views.shift());
  let view!: View;
  const s = roomSession("co", request, () => true, v => { if (v) view = v; });
  await s.join();
  const first = view;
  await s.command(view, "claim");
  await s.command(first, "claim");
  await s.command(view, "transfer", "other");
  await s.command(view, "release");
  await s.command(view, "leave");
  expect(request.mock.calls.filter(x => x[1])).toEqual([
    [path + "/join", { scoped: true }],
    [path + "/control", { leaseId, action: "claim", expectedRevision: "1".repeat(36) }],
    [path + "/control", { leaseId, action: "transfer", expectedRevision: "2".repeat(36), targetUserId: "other" }],
    [path + "/leave", { leaseId, expectedRevision: "3".repeat(36) }],
  ]);
});
it("refetches on conflict without replay and stops heartbeats on cancellation", async () => {
  vi.useFakeTimers();
  const first = state("me", "a");
  const render = vi.fn();
  const request = vi.fn(async (url: string) => {
    if (url.endsWith("/join")) return { leaseId };
    if (url.endsWith("/control")) throw new Error("409");
    return first;
  });
  const s = roomSession("co", request, () => true, render);
  await s.join();
  await s.command(first, "release");
  expect(render).toHaveBeenLastCalledWith(first, true);
  expect(request.mock.calls.map(c => c[0])).toEqual([path + "/join", path, path + "/control", path]);
  await vi.advanceTimersByTimeAsync(28000);
  expect(request.mock.calls.some(c => c[0].endsWith("/heartbeat"))).toBe(true);
  s.stop();
  request.mockClear();
  await vi.advanceTimersByTimeAsync(30000);
  expect(request).not.toHaveBeenCalled();
});
it("drops delayed snapshots on session change and rejects process-only responses", async () => {
  const render = vi.fn();
  let live = true;
  const request = vi.fn(async () => { live = false; });
  await roomSession("co", request, () => live, render).join();
  expect(render).not.toHaveBeenCalled();
  const old = state(null, "c");
  old.control.scope = "process";
  await roomSession("co", async url => url.endsWith("/join") ? { leaseId } : old, () => true, render).join();
  expect(render).toHaveBeenCalledWith(null, true);
});

it("renews during frequent commands and handles a click during a poll", async () => {
  vi.useFakeTimers();
  const first = state(null, "b");
  let finish!: (v: View) => void;
  const request = vi.fn(async (url: string, _body?: object) => {
    if (url.endsWith("/join")) return { leaseId };
    return first;
  });
  const s = roomSession("co", request, () => true, vi.fn());
  await s.join();
  for (let i = 0; i < 9; i++) {
    await vi.advanceTimersByTimeAsync(3000);
    await s.command(first, "claim");
  }
  expect(request).toHaveBeenCalledWith("/collaboration/presence/heartbeat", { leaseId, roomId: first.roomId });
  request.mockImplementationOnce(() => new Promise<View>(resolve => { finish = resolve; }));
  await vi.advanceTimersByTimeAsync(4000);
  await s.command(first, "leave");
  finish(first);
  await vi.advanceTimersByTimeAsync(1);
  expect(request).toHaveBeenLastCalledWith(path + "/leave", { leaseId, expectedRevision: first.control.revision });
});
