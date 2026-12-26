/**
 * What `work` gives, or `gone` as soon as the signal ends: a stop does not wait for a call that never
 * answers. A later answer is dropped, so the caller must not act on anything `work` still does by itself.
 * `graceMs`: how long after the stop an answer still counts, where native can say how it ended.
 */
export function untilStopped<T, G>(work: Promise<T>, signal: AbortSignal | undefined, gone: G, graceMs = 0): Promise<T | G> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cut = () => { if (graceMs) timer = setTimeout(() => resolve(gone), graceMs); else resolve(gone); };
    const over = () => { clearTimeout(timer); signal.removeEventListener("abort", cut); };
    work.then(value => { over(); resolve(value); }, error => { over(); reject(error as Error); });
    if (signal.aborted) cut(); else signal.addEventListener("abort", cut, { once: true });
  });
}
