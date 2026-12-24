/**
 * Paths, repos, branches, URLs, commands and identifiers are LTR data even inside an RTL locale (ar).
 * `dir="ltr"` also isolates the run (UA stylesheet: unicode-bidi isolate), so "a/b → main" keeps its order.
 * One helper, applied to the node that carries the value; the text itself is never changed.
 */
export function ltr<T extends HTMLElement>(node: T): T {
  node.dir = "ltr";
  return node;
}

/** A name or a message of unknown language inside a sentence: its own direction, and nothing around it moves. */
export const isolated = (text: string): string => `\u2068${text}\u2069`;

/** The same for a value that always reads from left to right, such as a cron pattern or a time stamp. */
export const ltrText = (text: string): string => `\u2066${text}\u2069`;
