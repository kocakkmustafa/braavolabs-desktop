import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Draft } from "../ended-draft";

const values = new Map<string, string>();
const storage = {
  getItem: (key: string) => values.get(key) ?? null,
  setItem: (key: string, value: string) => { values.set(key, value); },
  removeItem: (key: string) => { values.delete(key); },
};
beforeEach(() => { values.clear(); vi.stubGlobal("sessionStorage", storage); });
afterEach(() => { vi.unstubAllGlobals(); });

/** The page is loaded (again): the module starts anew, sessionStorage stays. */
async function page() { vi.resetModules(); return import("../ended-draft"); }
const file = { id: 1, name: "a.txt", size: 1, content: "FILE_TEXT" };
const written: Draft = { owner: "A", text: "half a sentence", usage: "from the bill", stop: "too many calls", files: [file] };

describe("what was written when the session ended elsewhere", () => {
  it("goes back to the same account once, with its files, and leaves nothing behind", async () => {
    const p = await page();
    expect(p.sessionLeft("ended", written)).toBe(true);
    expect(p.takeBack("A")).toEqual(written);
    expect(values.size).toBe(0); expect(p.takeBack("A")).toBeNull();
  });

  it.each(["B", null])("is gone when %s opens a workspace", async owner => {
    const p = await page(); p.sessionLeft("ended", written);
    expect(p.takeBack(owner)).toBeNull();
    expect(values.size).toBe(0); expect(p.takeBack("A")).toBeNull();
  });

  it("survives a new language on the sign-in view, together with the sentence, as often as it is chosen", async () => {
    (await page()).sessionLeft("ended", written);
    expect([...values.values()].join()).not.toContain("FILE_TEXT");
    for (let i = 0; i < 2; i++) expect((await page()).sessionLeft(undefined, null)).toBe(true);
    const p = await page(); p.sessionLeft(undefined, null);
    expect(p.takeBack("A")).toEqual({ ...written, files: [] });
    expect(values.size).toBe(0);
    expect((await page()).sessionLeft(undefined, null)).toBe(false);
  });

  it("the sentence survives without a text", async () => {
    (await page()).sessionLeft("ended", null);
    const p = await page();
    expect(p.sessionLeft(undefined, null)).toBe(true); expect(p.takeBack("A")).toBeNull();
  });

  it("ended again before the workspace opened keeps what is waiting", async () => {
    (await page()).sessionLeft("ended", written);
    const p = await page();
    expect(p.sessionLeft("ended", null)).toBe(true);
    p.sessionLeft("ended", null);
    expect(p.takeBack("A")?.text).toBe(written.text);
  });

  it.each([undefined, "closed"] as const)("an own sign-out or a closed account (%s) keeps nothing", async reason => {
    const p = await page(); p.sessionLeft("ended", written);
    expect(p.sessionLeft(reason, written)).toBe(false);
    expect(values.size).toBe(0); expect(p.takeBack("A")).toBeNull();
  });

  it("a storage that refuses or holds something else changes nothing but the reload", async () => {
    vi.stubGlobal("sessionStorage", { ...storage, setItem: () => { throw new Error("full"); } });
    const p = await page();
    expect(p.sessionLeft("ended", written)).toBe(true); expect(p.takeBack("A")).toEqual(written);
    vi.stubGlobal("sessionStorage", storage);
    values.set("bv.ended.v1", JSON.stringify({ owner: "A", text: 1 }));
    const q = await page();
    expect(q.sessionLeft(undefined, null)).toBe(true); expect(q.takeBack("A")).toBeNull();
  });
});
