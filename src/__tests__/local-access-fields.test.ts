/** EK1-06, seen on the page: the fields of "Models for other tools" were 12rem high, and a long company name pushed its list out of a narrow window. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

const css = readFileSync(resolve(__dirname, "../styles.css"), "utf8");

it("a field straight in the block keeps the height of one line", () => {
  const wide = css.indexOf(".sheet .scope-stop-ask .key-input { flex: 1 1 12rem;");
  const own = css.indexOf(".sheet .scope-stop-ask > .key-input { flex: none; }");
  expect(wide).toBeGreaterThan(-1);
  expect(own).toBeGreaterThan(wide);
});
it("a named list never gets wider than its row", () => {
  expect(css).toContain(".sheet .scope-stop-row > label { min-width: 0; max-width: 100%; }");
});
it("the box stands beside the name of its model", () => {
  expect(css).toContain('.sheet .scope-stop-row > label:has(> input[type="checkbox"]) { display: flex; align-items: center;');
});
