// BIL-02 e: the exact text a person approves, with every character that shows nothing made visible.
// Desktop (src/visible-text.ts) and mobile (lib/visibleText.ts) carry the same file, so both sides
// mark the same characters.

/** A run of the text as it is, or a mark that stands for one character nobody could see. */
export interface Piece { text: string; mark: boolean }

// Code points that show nothing, or change how others are shown: controls, spaces other than the
// plain one, zero-width and joining signs, direction signs, variation selectors, tags, fillers,
// halves of pairs, private-use signs (a Mac program can read U+F700 to U+F8FF as arrow, delete and
// function keys) and code points that are no characters.
// Written out, because not every engine this runs on knows \p{...}. Pairs of first and last.
const HIDDEN = [
  0x0, 0x1f, 0x7f, 0xa0, 0xad, 0xad, 0x34f, 0x34f, 0x61c, 0x61c, 0x115f, 0x1160, 0x1680, 0x1680, 0x17b4, 0x17b5,
  0x180b, 0x180f, 0x2000, 0x200f, 0x2028, 0x202f, 0x205f, 0x206f, 0x2800, 0x2800, 0x3000, 0x3000, 0x3164, 0x3164,
  0xd800, 0xf8ff, 0xfdd0, 0xfdef, 0xfe00, 0xfe0f, 0xfeff, 0xfeff, 0xffa0, 0xffa0, 0xfff0, 0xfffc, 0x13430, 0x1343f, 0x1bca0, 0x1bca3,
  0x1d159, 0x1d159, 0x1d173, 0x1d17a, 0xe0000, 0xe0fff, 0xf0000, 0x10ffff,
];
export const hidden = (code: number): boolean => {
  if ((code & 0xfffe) === 0xfffe) return true; // the last two of every plane are no characters
  for (let i = 0; i < HIDDEN.length; i += 2) if (code >= HIDDEN[i] && code <= HIDDEN[i + 1]) return true;
  return false;
};

// Signs that are drawn over the letter before them. Two are writing; a pile of them hides what is near.
const over = (code: number) => (code >= 0x300 && code <= 0x36f) || (code >= 0x483 && code <= 0x489) || (code >= 0x1ab0 && code <= 0x1aff) ||
  (code >= 0x1dc0 && code <= 0x1dff) || (code >= 0x20d0 && code <= 0x20ff) || (code >= 0xfe20 && code <= 0xfe2f);

/** Nothing is left out: every character is either in a plain run or has its own mark. A `name` (of an
 * app, a window, a field) stays on one line, so that it cannot draw rows of its own. */
export function visible(value: string, name = false): Piece[] {
  const out: Piece[] = [];
  const chars = Array.from(value);
  let run = "";
  const mark = (text: string) => {
    if (run) out.push({ text: run, mark: false });
    run = "";
    out.push({ text, mark: true });
  };
  const beside = (other: string | undefined) => other === undefined || other === " " || hidden(other.codePointAt(0)!);
  let pile = 0;
  chars.forEach((char, i) => {
    const code = char.codePointAt(0)!;
    pile = over(code) ? pile + 1 : 0;
    if (char === "\n") { mark("↵"); if (!name) run = "\n"; }
    else if (char === "\t") mark("⇥");
    // One space between two words is plain to see; at an edge or in a row it is not.
    else if (char === " " && (beside(chars[i - 1]) || beside(chars[i + 1]))) mark("␣");
    else if (hidden(code) || pile > 2) mark(`[U+${code.toString(16).toUpperCase().padStart(4, "0")}]`);
    else run += char;
  });
  if (run) out.push({ text: run, mark: false });
  return out;
}

/** Letters that are written from right to left move the digits and Latin letters beside them, so what
 * is read is not the order that is typed. Such a text is shown a second time, in its own order. */
export const reordered = (value: string): boolean => {
  const rest = value.replace(rtl, "");
  // What is left beside spaces and punctuation: letters and digits of any other writing.
  return rest !== value && /[^\s!-/:-@[-`{-~\u00a0-\u00bf\u0300-\u036f\u2000-\u206f\u3000-\u303f]/.test(rest);
};
const rtl = /[\u0590-\u065f\u066a-\u06ef\u06fa-\u08ff\ufb1d-\ufdff\ufe70-\ufefc\u{10800}-\u{10fff}\u{1e800}-\u{1efff}]/gu;

export type Way = "down" | "up" | "right" | "left";
/** "dx,dy" of a scroll in words. Null: not a scroll that moves, so show the value itself. */
export function scrollWays(value: string): { way: Way; by: number }[] | null {
  const found = /^(-?\d{1,4}),(-?\d{1,4})$/.exec(value);
  if (!found) return null;
  const [dx, dy] = [Number(found[1]), Number(found[2])];
  const ways: { way: Way; by: number }[] = [];
  if (dy) ways.push({ way: dy > 0 ? "down" : "up", by: Math.abs(dy) });
  if (dx) ways.push({ way: dx > 0 ? "right" : "left", by: Math.abs(dx) });
  return ways.length ? ways : null;
}
