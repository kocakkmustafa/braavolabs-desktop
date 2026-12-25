import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fillComposerRow } from "../composer-row";

// Windows checks the files out with other line ends.
const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8").replaceAll("\r\n", "\n");
const block = (selector: string) => css.slice(css.indexOf("\n" + selector + " {")).split("}")[0];

class El {
  className = "";
  children: El[] = [];
  append(...kids: El[]) { this.children.push(...kids); }
}
const part = (name: string) => Object.assign(new El(), { className: name });
const page = (el: El) => el as unknown as HTMLElement;
const tree = (el: El): unknown => (el.children.length ? [el.className, el.children.map(tree)] : el.className);

afterEach(() => vi.unstubAllGlobals());

// A page without layout measures no width. What gives the box its width at 880 px stands here:
// a width that the row may not go under, and everything beside the box in one group that moves below.
describe("the message box keeps a usable width in the smallest window", () => {
  it("asks for a width of its own in a row that wraps", () => {
    expect(block(".composer textarea")).toContain("flex: 1 1 12rem;");
    expect(css).toMatch(/^[^\n]*\.composer-row \{ flex-wrap: wrap; \}/m);
    expect(block(".composer-controls")).toContain("flex-wrap: wrap;");
    expect(block(".composer-controls")).toContain("margin-inline-start: auto;");
  });
  it("puts everything beside the box into one group after it, in the given order", () => {
    vi.stubGlobal("document", { createElement: () => new El() });
    const full = part("row");
    fillComposerRow(page(full), page(part("box")), ["hint", "mic", "wave", "cancel", "send"].map((n) => page(part(n))), page(part("clip")));
    expect(tree(full)).toEqual(["row", ["clip", "box", ["composer-controls", ["hint", "mic", "wave", "cancel", "send"]]]]);
    const plain = part("row");
    fillComposerRow(page(plain), page(part("box")), [page(part("hint")), null, null, page(part("cancel")), page(part("send"))]);
    expect(tree(plain)).toEqual(["row", ["box", ["composer-controls", ["hint", "cancel", "send"]]]]);
  });
});
