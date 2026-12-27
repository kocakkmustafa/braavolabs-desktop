import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { actionWords, idBeside, reasonWords } from "../action-words";
import { browserActionToGate } from "../browser";
import { computerActionToGate } from "../computer";
import { LOCALES, makeT } from "../i18n";
import { ptySpawnToGate } from "../pty";
import { untilStopped } from "../until-stopped";

const app = { bundleId: "com.example.notes", name: "Notes in the background" };
const computer = (a: Parameters<typeof computerActionToGate>[0], behind = false) => computerActionToGate(a, app, "0123456789", behind);
const steps = [
  computer({ op: "screenshot" }), computer({ op: "click", x: 3, y: 4 }), computer({ op: "double_click", x: 3, y: 4 }), computer({ op: "right_click", x: 3, y: 4 }),
  computer({ op: "type", text: "private words" }), computer({ op: "key", keys: "cmd+s" }), computer({ op: "scroll", x: 3, y: 4, dx: 0, dy: -300 }),
  browserActionToGate({ op: "navigate", url: "https://example.com/" }), browserActionToGate({ op: "read", what: "dom" }), browserActionToGate({ op: "eval", js: "private()" }),
  ...(["click", "type", "scroll", "select"] as const).map(kind => browserActionToGate({ op: "interact", kind, selector: "#a", value: "private words" })),
  ptySpawnToGate({ vendor: "claude", cwd: "/tmp/x" }),
];

describe("what a question for approval says", () => {
  it.each(LOCALES)("is in the language of the screen: %s", locale => {
    const t = makeT(locale);
    for (const { kind, detail } of steps) {
      const words = actionWords(t, kind, detail);
      expect(words).not.toBe(detail.summary);
      expect(words, kind).not.toMatch(/private|gov\.|computer\.work|\{\w+\}|session 0123|undefined|NaN/);
      if (locale !== "en") expect(words).not.toBe(actionWords(makeT("en"), kind, detail));
    }
    for (const reason of ["side-effecting action", "unknown action (fail-closed)"]) expect(reasonWords(t, reason)).not.toContain(reason);
  });
  it("names the app, the point, the keys and the way", () => {
    const t = makeT("tr");
    const said = (i: number) => actionWords(t, steps[i].kind, steps[i].detail);
    expect(said(0)).toBe("Notes in the background penceresinin görüntüsünü alma.");
    expect(said(1)).toBe("Notes in the background uygulamasında tek tıklama. (3, 4)");
    expect(said(4)).toContain("Karakter sayısı: 13.");
    expect(said(5)).toContain("cmd+s");
    expect(said(6)).toContain("300");
    const behind = computer({ op: "click", x: 3, y: 4 }, true);
    expect(actionWords(t, behind.kind, behind.detail)).toBe(`${said(1)} ${t("computer.work.reviewBehind")}`);
    const outside = { ...behind.detail, externalSource: { kind: "sdk" as const, label: "Helper" }, summary: `[external sdk:Helper] ${behind.detail.summary}` };
    expect(actionWords(t, behind.kind, outside)).toBe(`${t("gov.act.outside", { name: "sdk / Helper" })} ${said(1)} ${t("computer.work.reviewBehind")}`);
  });
  it("names the app also when only a picture is asked for, with its id beside it and no hidden sign", () => {
    const t = makeT("tr");
    const read = (name?: string) => computerActionToGate({ op: "screenshot" }, { bundleId: "com.example.notes", ...(name === undefined ? {} : { name }) }, "0123456789").detail;
    expect(idBeside("computer.read", read("Notes"))).toBe("com.example.notes");
    expect(read("Notes").summary, "what is signed and logged stays as it is").toBe("read the screen (session 01234567)");
    for (const none of [undefined, ""]) {
      expect(actionWords(t, "computer.read", read(none))).toBe("com.example.notes penceresinin görüntüsünü alma.");
      expect(idBeside("computer.read", read(none))).toBeNull();
    }
    expect(actionWords(t, "computer.read", read("No‮tes\nx"))).toBe("No[U+202E]tes↵x penceresinin görüntüsünü alma.");
    const click = computerActionToGate({ op: "click", x: 3, y: 4 }, { bundleId: "com.example.notes", name: "No‮tes" }, "0123456789").detail;
    expect(actionWords(t, "computer.interact", click)).toContain("No[U+202E]tes uygulamasında");
    expect(idBeside("computer.interact", click)).toBe("com.example.notes");
    expect(idBeside("browser.read", {})).toBeNull();
  });
  it("speaks to the person politely in Turkish", () => {
    const t = makeT("tr");
    for (const key of ["gov.approveBody", "gov.policyHint", "gov.decisionApproval", "gov.rejectedByUser", "gov.remaining", "companion.waitingHere", "gov.kindDirectDispatch", "advice.note"])
      expect(t(key), key).not.toMatch(/(^|\s)(sen|sana|senin)(\s|$|,)|reddettin\.|Onayın |onaylaman |anahtarınla /i);
  });
  it("shows what it does not know as it came", () => {
    const t = makeT("tr");
    expect(actionWords(t, "git.stage", { summary: "as it is" })).toBe("as it is");
    expect(actionWords(t, "computer.interact", { interactKind: "new", summary: "as it is" })).toBe("as it is");
    expect(reasonWords(t, "toString")).toBe("toString");
  });
  it("knows every reason of the two policies that a person can read", () => {
    const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
    const page = [...read("../governance.ts").matchAll(/decision: "(?:deny|require-approval)", reason: "([^"]+)"/g)].map(m => m[1]);
    const native = [...read("../../src-tauri/src/lib.rs").matchAll(/(?<!\w)\("(?:deny|require-approval)", "([^"]+)"\)/g)].map(m => m[1]);
    expect(page.length).toBeGreaterThan(8);
    expect(native.length).toBeGreaterThan(6);
    for (const reason of [...page, ...native]) expect(reasonWords(makeT("de"), reason), reason).not.toBe(reason);
  });
});

describe("a stop does not wait", () => {
  it("ends at once, drops the late answer, and leaves an answer in time alone", async () => {
    const stop = new AbortController();
    let late!: (v: string) => void;
    const out = untilStopped(new Promise<string>(r => { late = r; }), stop.signal, null);
    stop.abort();
    expect(await out).toBeNull();
    late("late");
    expect(await untilStopped(new Promise(() => undefined), stop.signal, "gone")).toBe("gone");
    expect(await untilStopped(Promise.reject(new Error("x")), new AbortController().signal, null).catch((e: Error) => e.message)).toBe("x");
    expect(await untilStopped(Promise.resolve(1), new AbortController().signal, null)).toBe(1);
    // With a last word: native may still say how it ended.
    expect(await untilStopped(new Promise(r => setTimeout(r, 5, "said")), stop.signal, "gone", 1_000)).toBe("said");
  });
});
