type Signal = { sessionId: string; interactedAt: number; foreground: boolean };

// Only a trusted input in the focused companion window establishes activity.
// Send no key, coordinates, workspace or content. Never replay after reconnect.
export function watchActivity(sessionId: string, current: () => boolean, post: (body: Signal) => Promise<unknown>,
  win = window, doc = document) {
  let closed = false;
  let last = 0;
  const report = (foreground: boolean, interactedAt = Date.now()) => {
    if (closed || !current()) return;
    if (foreground ? last && interactedAt - last < 5000 : !last) return;
    last = foreground ? interactedAt : 0;
    void post({ sessionId, interactedAt, foreground }).catch(() => {});
  };
  const input = (event: Event) => {
    if (!event.isTrusted || (event as KeyboardEvent).repeat || doc.visibilityState !== "visible" || !doc.hasFocus()) return;
    const time = Math.floor(performance.timeOrigin + event.timeStamp);
    const age = Date.now() - time;
    if (Number.isFinite(age) && age >= 0 && age <= 5000) report(true, time);
  };
  const blur = () => report(false);
  const visibility = () => { if (doc.visibilityState !== "visible") blur(); };
  win.addEventListener("pointerdown", input, true);
  win.addEventListener("keydown", input, true);
  win.addEventListener("blur", blur);
  doc.addEventListener("visibilitychange", visibility);
  return () => {
    blur();
    closed = true;
    win.removeEventListener("pointerdown", input, true);
    win.removeEventListener("keydown", input, true);
    win.removeEventListener("blur", blur);
    doc.removeEventListener("visibilitychange", visibility);
  };
}
