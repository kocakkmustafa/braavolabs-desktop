// A room coordinates people only. Never translate control into permission
// to operate a resource. Commands use the exact revision shown on screen.
type Request = (path: string, body?: object) => Promise<unknown>;
export type Member = { userId: string; userName: string };
export type View = {
  roomId: string;
  viewerUserId: string;
  participants: Member[];
  control: { version: string; scope: string; revision: string; controllerUserId: string | null };
};
type Action = "claim" | "release" | "transfer" | "leave";

function validate(value: unknown, id: string): View {
  const v = value as View;
  const c = v?.control;
  if (v?.roomId !== id || c?.version !== "room-control.v1" || c.scope !== "shared" ||
      typeof c.revision !== "string" || !/^[a-f0-9-]{36}$/i.test(c.revision) ||
      !Array.isArray(v.participants) || !v.participants.every(p =>
        typeof p?.userId === "string" && p.userId && typeof p.userName === "string") ||
      !v.participants.some(p => p.userId === v.viewerUserId) ||
      (c.controllerUserId !== null && !v.participants.some(p => p.userId === c.controllerUserId))) {
    throw new Error("Room unavailable");
  }
  return v;
}

export function roomSession(company: string, request: Request, live: () => boolean,
  render: (view: View | null, failed: boolean) => void) {
  if (!/^[\w-]{1,64}$/.test(company)) throw new Error("Invalid workspace");
  const id = "company:" + company;
  const path = "/collaboration/rooms/" + encodeURIComponent(id);
  let current: View | null = null;
  let stopped = false;
  let busy = false;
  let heartbeat = 0;
  let leaseId: string;
  let queued: { action: Action; target?: string; revision: string } | undefined;
  let polling = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const active = () => !stopped && live();
  function stop() {
    stopped = true;
    clearTimeout(timer);
    current = null;
    queued = undefined;
  }
  async function update(op?: Action | "join", targetUserId?: string) {
    if (!active() || busy) return;
    busy = true;
    polling = !op;
    clearTimeout(timer);
    let failed = false;
    try {
      if (op === "join") {
        const result = await request(path + "/join", { scoped: true }) as { leaseId?: string };
        if (typeof result?.leaseId !== "string" || !/^[a-f0-9-]{36}$/i.test(result.leaseId)) {
          throw new Error("Missing lease");
        }
        leaseId = result.leaseId;
        heartbeat = Date.now();
      } else if (Date.now() - heartbeat >= 25000) {
        await request("/collaboration/presence/heartbeat", { roomId: id, leaseId });
        heartbeat = Date.now();
      }
      if (!active()) return;
      if (op && op !== "join" && current) {
        const expectedRevision = current.control.revision;
        try {
          if (op === "leave") {
            await request(path + "/leave", { expectedRevision, leaseId });
            if (active()) render(null, false);
            stop();
            return;
          }
          await request(path + "/control", { action: op, leaseId, expectedRevision, targetUserId });
        } catch {
          // Includes 409 and ambiguous transport failures. Read, never replay.
          failed = true;
        }

      }
      if (!active()) return;
      const view = validate(await request(path), id);
      if (!active()) return;
      const changed = current?.control.revision !== view.control.revision;
      current = view;
      if (changed || op || failed) render(view, failed);
      timer = setTimeout(() => void update(), 4000);
    } catch {
      if (active()) render(null, true);
      stop();
    } finally {
      busy = false;
      polling = false;
      const next = queued;
      queued = undefined;
      if (next && active() && current) {
        if (next.revision === current.control.revision) void update(next.action, next.target);
        else render(current, true);
      }
    }
  }
  return {
    stop,
    join: () => update("join"),
    command(view: View, action: Action, target?: string) {
      if (!current || current.control.revision !== view.control.revision) return;
      const owner = current.control.controllerUserId;
      if (action === "claim" && owner !== null) return;
      if ((action === "release" || action === "transfer") && owner !== current.viewerUserId) return;
      if (action === "transfer" && (!target || target === owner ||
          !current.participants.some(p => p.userId === target))) return;
      if (polling) {
        queued ??= { action, target, revision: view.control.revision };
        return;
      }
      return update(action, target);
    },
  };
}
