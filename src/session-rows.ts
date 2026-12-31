/**
 * A list that is drawn anew often while somebody uses it. A row that stays keeps its element, so the keyboard stays on
 * it; and while a pointer is down on the list nothing moves under it: the new state is drawn after the release.
 */
export interface Row {
  /** Names what the row does. Two rows with one key do the same. */
  key: string;
  el: HTMLElement;
}

/** `from` shows the same thing as `to` and does the same: take over what is seen of it. */
function takeOver(from: HTMLElement, to: HTMLElement): void {
  if (to.className !== from.className) to.className = from.className;
  if (from.title) { if (to.title !== from.title) to.title = from.title; } else to.removeAttribute("title");
  const [seen, next] = [to.firstElementChild ?? to, from.firstElementChild ?? from];
  if (seen.textContent !== next.textContent) seen.textContent = next.textContent;
}

export function rowList(host: HTMLElement) {
  let shown = new Map<string, HTMLElement>();
  let pressed = false, over = false;
  let later: (() => Row[]) | null = null;

  const put = (rows: Row[]) => {
    const next = new Map<string, HTMLElement>();
    for (const { key, el } of rows) {
      // The same conversation can be found more than once.
      let name = key;
      for (let n = 2; next.has(name); n++) name = `${key} ${n}`;
      const old = shown.get(name);
      if (old) takeOver(el, old);
      next.set(name, old ?? el);
    }
    const focused = host.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
    const wanted = new Set(next.values());
    for (const el of shown.values()) if (!wanted.has(el)) el.remove();
    let at = host.firstElementChild;
    for (const el of wanted) {
      if (el === at) at = at.nextElementSibling;
      else host.insertBefore(el, at);
    }
    shown = next;
    // An element that changes its place loses the keyboard.
    if (focused?.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });
  };
  const draw = (make: () => Row[]) => { if (pressed) later = make; else put(make()); };

  const press = () => { pressed = true; };
  const release = () => {
    // After the click that belongs to this release.
    if (pressed) setTimeout(() => {
      pressed = false;
      const make = later;
      later = null;
      if (make && !over) put(make());
    }, 0);
  };
  const ends = ["pointerup", "pointercancel", "blur"] as const;
  host.addEventListener("pointerdown", press);
  for (const end of ends) window.addEventListener(end, release);
  return {
    draw,
    dispose() {
      over = true;
      for (const end of ends) window.removeEventListener(end, release);
    },
  };
}
