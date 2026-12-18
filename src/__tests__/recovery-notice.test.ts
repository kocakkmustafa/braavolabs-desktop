import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { expect, it } from "vitest";
import { makeT } from "../i18n";
import { createSessionStore } from "../sessions";

const source = readFileSync(new URL("../ui.ts", import.meta.url), "utf8");
const code = source.slice(source.indexOf("  const recovery = el("), source.indexOf("  let activeSession:"));
function notice(raw: string, daemonOnline: boolean) {
  const sessionStore = createSessionStore({ getItem: () => raw, setItem() {} }, undefined, { legacy: true });
  const children: string[] = [];
  const storageNotice = { textContent: "", append: (...items: string[]) => children.push(...items) };
  const help: string[] = [];
  const t = makeT("en");
  const el = (tag: string, _cls: unknown, text: string) =>
    tag === "details" ? { append: (...items: string[]) => help.push(...items) } : text;
  runInNewContext(ts.transpileModule(code + "\nupdateStorageNotice();", {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText, { sessionStore, t, el, storageNotice, daemonOnline, migrationNote: "", exportHistory: "export" });
  return { text: [storageNotice.textContent, ...children].join(" "), help, sessionStore };
}

it.each([true, false])("allows recovery of unparseable history, daemon=%s", online => {
  const { text, help, sessionStore } = notice("{synthetic-pasted-secret", online);
  expect(text).toContain(makeT("en")("sessions.corrupt"));
  expect(text).toContain(makeT("en")("sessions.legacy"));
  expect(text).toContain("export");
  expect(text).not.toContain("synthetic-pasted-secret");
  expect(text).toContain("pasted secrets");
  expect(JSON.parse(sessionStore.export()).recovery).toBe("{synthetic-pasted-secret");
  expect(help.join(" ")).toContain("cannot restore");
});

it("distinguishes daemon-only history from local export", () => {
  const { text, help } = notice("[]", true);
  expect(text).toContain(makeT("en")("sessions.daemonStore"));
  expect(text).not.toContain("export");
  expect(help.join(" ")).toContain("excludes daemon history");
});

it("connects the public guide to the visible recovery and download controls", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  const guide = read("../../docs/recovery.md");
  expect(read("../../README.md")).toContain("](docs/recovery.md)");
  expect(source).toMatch(/composer\.append\(storageNotice, recovery,/);
  const { help, text } = notice("broken", false);
  expect(guide).toContain(help[0]);
  expect(text).toContain("export");
  expect(guide).toContain(makeT("en")("sessions.export"));
  expect(guide).toContain(makeT("en")("service.title"));
  expect(source).toContain('link.download = "braavolabs-transcript.json"');
  expect(guide).toContain("braavolabs-transcript.json");
});
