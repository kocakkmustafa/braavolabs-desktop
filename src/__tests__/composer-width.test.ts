import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const css = read("../styles.css");
const block = (selector: string) => css.slice(css.indexOf("\n" + selector + " {")).split("}")[0];

// A page without layout measures no width. What gives the box its width at 880 px stands here:
// a width that the row may not go under, and everything beside the box in one group that moves below.
describe("the message box keeps a usable width in the smallest window", () => {
  it("asks for a width of its own in a row that wraps", () => {
    expect(block(".composer textarea")).toContain("flex: 1 1 12rem;");
    expect(css).toMatch(/^[^\n]*\.composer-row \{ flex-wrap: wrap; \}/m);
  });
  it("puts the hint, the microphone and Send into one group after the box", () => {
    const ui = read("../ui.ts");
    expect(ui).toMatch(/controls\.append\(enterHint,[^\n]*cancelBtn, sendBtn\);\n\s*bottomRow\.append\([^\n]*ta, controls\);/);
    expect(block(".composer-controls")).toContain("flex-wrap: wrap;");
    expect(block(".composer-controls")).toContain("margin-inline-start: auto;");
  });
});
