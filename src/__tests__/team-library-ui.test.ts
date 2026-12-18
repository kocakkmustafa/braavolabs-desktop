import { afterEach, expect, it, vi } from "vitest";
import { mountTeamLibrary } from "../team-library-ui";
import { makeT } from "../i18n";

class Element {
  children: Element[] = [];
  value = "";
  textContent = "";
  hidden = false;
  click?: (event: { isTrusted: boolean }) => void;
  constructor(readonly tag: string) {}
  setAttribute() {}
  append(...args: Element[]) {
    this.children.push(...args);
  }
  replaceChildren() {
    this.children = [];
  }
  contains(node: Element) {
    return this.children.includes(node);
  }
  querySelectorAll(tag: string) {
    return this.children.filter((x) => x.tag === tag);
  }
  addEventListener(_: string, fn: Element["click"]) {
    this.click = fn;
  }
}
const t = makeT("en");
function fixture(manage = true) {
  vi.useFakeTimers();
  vi.stubGlobal("document", {
    createElement: (tag: string) => new Element(tag),
  });
  const confirm = vi.fn(async () => "draft" as const);
  const prepare = vi.fn(async () => ({
    preview: "<img src=untrusted>",
    confirm,
  }));
  const open = vi.fn(async () => ({
    manage,
    verified: true,
    tenant: "A",
    prepare,
    companies: async () => [],
    history: async () => [],
  }));
  const ui = mountTeamLibrary(
    t,
    { apiUrl: "https://example.invalid/api/v1" },
    () => true,
    open,
  );
  const [status, body, cancel] = (ui.root as unknown as Element).children;
  const button = (key: string) =>
    body.children.find((b) => b.textContent === t(key));
  const click = async (key: string, isTrusted = true) => {
    button(key)!.click!({ isTrusted });
    await vi.advanceTimersByTimeAsync(0);
  };
  return { ui, confirm, prepare, open, button, click, status, body, cancel };
}
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("requires trusted foreground input and one explicit confirmation", async () => {
  const f = fixture();
  await f.click("library.title", false);
  expect(f.open).not.toHaveBeenCalled();
  await f.click("library.title");
  f.body.querySelectorAll("input")[0].value = "team-book";
  await f.click("library.install");
  expect(f.prepare).toHaveBeenCalledWith({ op: "install", slug: "team-book" });
  expect(f.body.querySelectorAll("pre")[0].textContent).toBe(
    "<img src=untrusted>",
  );
  expect(f.confirm).not.toHaveBeenCalled();
  const old = f.button("publish.confirm")!;
  await f.click("publish.confirm");
  old.click!({ isTrusted: true });
  expect(f.confirm).toHaveBeenCalledOnce();
  expect(f.status.textContent).toBe(t("library.draft"));
});

it("hides tenant operations for non-admin reviewers", async () => {
  const f = fixture(false);
  await f.click("library.title");
  for (const key of ["publish", "history", "rate", "install"])
    expect(f.button("library." + key)).toBeUndefined();
  expect(f.button("library.review")).toBeDefined();
});

it.each(["close", "expiry", "cancel"])(
  "invalidates detached approval on %s",
  async (reason) => {
    const f = fixture();
    await f.click("library.title");
    await f.click("library.review");
    const old = f.button("inbox.approve")!;
    if (reason === "close") f.ui.abort();
    else if (reason === "expiry") await vi.advanceTimersByTimeAsync(180001);
    else f.cancel.click!({ isTrusted: true });
    old.click!({ isTrusted: true });
    expect(f.confirm).not.toHaveBeenCalled();
    expect(f.body.querySelectorAll("pre")).toHaveLength(0);
  },
);

it("reports uncertainty and suppresses a late result on cancellation after send", async () => {
  const f = fixture();
  let finish!: () => void;
  f.confirm.mockImplementationOnce(
    () =>
      new Promise<"draft">((r) => {
        finish = () => r("draft");
      }),
  );
  await f.click("library.title");
  await f.click("library.install");
  await f.click("publish.confirm");
  f.cancel.click!({ isTrusted: true });
  finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.status.textContent).toBe(t("library.unknown"));
});
