import { describe, expect, it } from "vitest";
import { hidden, reordered, scrollWays, visible } from "../visible-text";

describe("the exact text", () => {
  it("marks what cannot be seen and leaves out nothing", () => {
    const show = (value: string) => visible(value).map(p => (p.mark ? `<${p.text}>` : p.text)).join("");
    expect(show("a b")).toBe("a b");
    expect(show("a\nb\r\n\tc ")).toBe("a<↵>\nb<[U+000D]><↵>\n<⇥>c<␣>");
    expect(show("a  b\n c")).toBe("a<␣><␣>b<↵>\n<␣>c");
    expect(show("pay‮001​ \u{e0041}")).toBe("pay<[U+202E]>001<[U+200B]><[U+00A0]><[U+E0041]>");
    expect(show("\ud800x")).toBe("<[U+D800]>x");
    expect(show("a\uf728\uf702b\ufdd0\uffff\u{f0000}\u{10fffd}\u{1ffff}")).toBe("a<[U+F728]><[U+F702]>b<[U+FDD0]><[U+FFFF]><[U+F0000]><[U+10FFFD]><[U+1FFFF]>");
    expect(show("مرحبا 👍 日本")).toBe("مرحبا 👍 日本");
  });
  it("keeps a name on one line and shows a pile of signs drawn over a letter", () => {
    expect(visible("Bank\nField: Search", true)).toEqual([{ text: "Bank", mark: false }, { text: "↵", mark: true }, { text: "Field: Search", mark: false }]);
    expect(visible("e\u0301\u0323x").every(p => !p.mark)).toBe(true);
    expect(visible("e\u0301\u0323\u0301\u0301x").filter(p => p.mark).map(p => p.text)).toEqual(["[U+0301]", "[U+0301]"]);
    expect(hidden(0xfffc)).toBe(true);
  });
  it("knows a text that is read in another order than it is typed", () => {
    for (const both of ["100\u05d0200", "pay \u0645\u0631", "\u0661\u0645", "\u05d0日本\u05d1", "\u05d0 क \u05d1", "\u05d0１２\u05d1"]) expect(reordered(both), both).toBe(true);
    for (const one of ["pay 100", "\u0645\u0631\u062d\u0628\u0627", "\u0645\u0631, \u0628\u0627!\n", "日本 5", ""]) expect(reordered(one), one).toBe(false);
  });
  it("knows every character that has no picture of its own", () => {
    const blank = /[\p{Cc}\p{Zs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\p{Bidi_Control}\p{Cs}\p{Co}\p{Noncharacter_Code_Point}]/u;
    const missed: string[] = [];
    for (let code = 0; code <= 0x10ffff; code++) {
      if (code !== 32 && !hidden(code) && blank.test(String.fromCodePoint(code))) missed.push(code.toString(16));
    }
    expect(missed).toEqual([]);
  });
  it("says a scroll in words, or shows the value", () => {
    expect(scrollWays("0,-300")).toEqual([{ way: "up", by: 300 }]);
    expect(scrollWays("-5,20")).toEqual([{ way: "down", by: 20 }, { way: "left", by: 5 }]);
    for (const value of ["0,0", "1", "1,2,3", "1e3,0", ""]) expect(scrollWays(value)).toBeNull();
  });
});
