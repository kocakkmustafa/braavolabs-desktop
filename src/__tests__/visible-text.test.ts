import { describe, expect, it } from "vitest";
import { hidden, scrollWays, visible } from "../visible-text";

describe("the exact text", () => {
  it("marks what cannot be seen and leaves out nothing", () => {
    const show = (value: string) => visible(value).map(p => (p.mark ? `<${p.text}>` : p.text)).join("");
    expect(show("a b")).toBe("a b");
    expect(show("a\nb\r\n\tc ")).toBe("a<↵>\nb<[U+000D]><↵>\n<⇥>c<␣>");
    expect(show("a  b\n c")).toBe("a<␣><␣>b<↵>\n<␣>c");
    expect(show("pay‮001​ \u{e0041}")).toBe("pay<[U+202E]>001<[U+200B]><[U+00A0]><[U+E0041]>");
    expect(show("\ud800x")).toBe("<[U+D800]>x");
    expect(show("مرحبا 👍 日本")).toBe("مرحبا 👍 日本");
  });
  it("knows every character that has no picture of its own", () => {
    const blank = /[\p{Cc}\p{Zs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\p{Bidi_Control}\p{Cs}]/u;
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
