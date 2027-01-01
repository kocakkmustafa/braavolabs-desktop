/**
 * The list of local conversations when the window comes back: read at once, drawn when nobody is on it. While a pointer
 * is over the list or down on it, or the keyboard is in it, what is drawn stays as it is and the new state waits.
 */

/** A finger leaves the list when it is lifted, and its click comes after that. */
const AFTER_MS = 100;

/** `read` says whether there is something new to draw. Returns what ends the listening. */
export function listOnReturn(list: HTMLElement, read: () => Promise<boolean>, draw: () => void): () => void {
  let over = false, down = false, waiting = false, reading = false, ended = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const drawIfFree = () => {
    if (ended || !waiting || over || down || list.contains(document.activeElement)) return;
    waiting = false;
    draw();
  };
  const later = () => { clearTimeout(timer); timer = setTimeout(drawIfFree, AFTER_MS); };

  const back = () => {
    if (reading) return;
    reading = true;
    void read().then((changed) => {
      // Never at once: a lifted finger is off the list before its click.
      if (changed) { waiting = true; later(); }
    }).catch(() => { /* the next return reads again */ }).finally(() => { reading = false; });
  };
  const enter = () => { over = true; };
  const leave = () => { over = false; later(); };
  const press = () => { down = true; };
  const release = () => { if (down) { down = false; later(); } };

  const onList = [["pointerenter", enter], ["pointerleave", leave], ["pointerdown", press], ["focusout", later]] as const;
  const onWindow = [["focus", back], ["pointerup", release], ["pointercancel", release], ["blur", release]] as const;
  for (const [name, run] of onList) list.addEventListener(name, run);
  for (const [name, run] of onWindow) window.addEventListener(name, run);
  return () => {
    ended = true;
    for (const [name, run] of onList) list.removeEventListener(name, run);
    for (const [name, run] of onWindow) window.removeEventListener(name, run);
  };
}
