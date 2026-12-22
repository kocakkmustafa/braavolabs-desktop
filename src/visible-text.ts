// BIL-02 e: the exact text a person approves, with every character that shows nothing made visible.
// Desktop (src/visible-text.ts) and mobile (lib/visibleText.ts) carry the same file, so both sides
// mark the same characters.

/** A run of the text as it is, or a mark that stands for one character nobody could see. */
export interface Piece { text: string; mark: boolean }

// Code points that show nothing, or change how others are shown: controls, spaces other than the
// plain one, zero-width and joining signs, direction signs, variation selectors, tags, fillers.
// Written out, because not every engine this runs on knows \p{...}. Pairs of first and last.
const HIDDEN = [
  0x0, 0x1f, 0x7f, 0xa0, 0xad, 0xad, 0x34f, 0x34f, 0x61c, 0x61c, 0x115f, 0x1160, 0x1680, 0x1680, 0x17b4, 0x17b5,
  0x180b, 0x180f, 0x2000, 0x200f, 0x2028, 0x202f, 0x205f, 0x206f, 0x2800, 0x2800, 0x3000, 0x3000, 0x3164, 0x3164,
  0xd800, 0xdfff, 0xfe00, 0xfe0f, 0xfeff, 0xfeff, 0xffa0, 0xffa0, 0xfff0, 0xfffb, 0x13430, 0x1343f, 0x1bca0, 0x1bca3,
  0x1d159, 0x1d159, 0x1d173, 0x1d17a, 0xe0000, 0xe0fff,
];
export const hidden = (code: number): boolean => {
  for (let i = 0; i < HIDDEN.length; i += 2) if (code >= HIDDEN[i] && code <= HIDDEN[i + 1]) return true;
  return false;
};

/** Nothing is left out: every character is either in a plain run or has its own mark. */
export function visible(value: string): Piece[] {
  const out: Piece[] = [];
  const chars = Array.from(value);
  let run = "";
  const mark = (text: string) => {
    if (run) out.push({ text: run, mark: false });
    run = "";
    out.push({ text, mark: true });
  };
  const beside = (other: string | undefined) => other === undefined || other === " " || hidden(other.codePointAt(0)!);
  chars.forEach((char, i) => {
    const code = char.codePointAt(0)!;
    if (char === "\n") { mark("↵"); run = "\n"; }
    else if (char === "\t") mark("⇥");
    // One space between two words is plain to see; at an edge or in a row it is not.
    else if (char === " " && (beside(chars[i - 1]) || beside(chars[i + 1]))) mark("␣");
    else if (hidden(code)) mark(`[U+${code.toString(16).toUpperCase().padStart(4, "0")}]`);
    else run += char;
  });
  if (run) out.push({ text: run, mark: false });
  return out;
}

export type Way = "down" | "up" | "right" | "left";
/** "dx,dy" of a scroll in words. Null: not a scroll that moves, so show the value itself. */
export function scrollWays(value: string): Array<{ way: Way; by: number }> | null {
  const found = /^(-?\d{1,4}),(-?\d{1,4})$/.exec(value);
  if (!found) return null;
  const [dx, dy] = [Number(found[1]), Number(found[2])];
  const ways: Array<{ way: Way; by: number }> = [];
  if (dy) ways.push({ way: dy > 0 ? "down" : "up", by: Math.abs(dy) });
  if (dx) ways.push({ way: dx > 0 ? "right" : "left", by: Math.abs(dx) });
  return ways.length ? ways : null;
}
