import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// German speaks to the person with "du", as the phone does. Every source file that can hold a text is read,
// the native labels too, so a new file of texts needs no line here.
const ROOT = join(__dirname, "..", "..");
const filesIn = (folder: string): string[] =>
  readdirSync(join(ROOT, folder), { withFileTypes: true }).flatMap((entry) => {
    const path = `${folder}/${entry.name}`;
    if (entry.isDirectory()) return entry.name === "__tests__" ? [] : filesIn(path);
    return /\.(tsx?|json|rs|html)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });

/** These begin with "Sie" or "Ihr" and mean "it" or "they", not the person. A new one is added here on purpose. */
const NOT_THE_PERSON = [
  "Sie enthält weder Dienstverlauf noch App-Einstellungen.",
  "Sie arbeitet mit deinem eigenen API-Schlüssel",
  "Sie bleiben auf diesem Gerät und werden beim nächsten Start erneut versucht.",
  "Sie erscheinen hier, sobald eine Beobachtungsroutine eine Änderung sieht.",
  "Sie wurde anderswo beantwortet,",
  "Sie ist zu groß, oder diese Version kann sie nicht lesen.",
  "Sie verschwindet, wenn du sie löschst,",
  "Sie läuft erst, wenn du sie auf deinem Telefon genehmigst.",
  "Ihr vollständiger Text wird bei der Auswahl",
  "Sie werden spätestens nach 30 Minuten frei.",
  "Sie wurde auf dem Telefon abgelehnt oder die Zeit lief ab.",
  "Sie kann unvollständig oder falsch sein und Geld gekostet haben.",
  "Sie können auf dem Gerät verbleiben.",
  "Sie läuft höchstens 10 Minuten,",
];
const FORMAL = /(?<![\p{L}\p{N}])(Sie|Ihr|Ihre[mnrs]?|Ihnen)(?![\p{L}\p{N}])/u;
const formalIn = (source: string) =>
  source.split("\n").filter((line) => {
    // A written line break or tab stands directly before a word, and its letter would hide the word.
    const plain = line.replace(/\\[nrt]/g, " ");
    return FORMAL.test(NOT_THE_PERSON.reduce((rest, sentence) => rest.split(sentence).join(""), plain));
  });

describe("German address", () => {
  it("no text says Sie to the person", () => {
    const sources = ["index.html", ...filesIn("src"), ...filesIn("src-tauri/src")].map(
      (path) => [path, readFileSync(join(ROOT, path), "utf8")] as const,
    );
    expect(sources.flatMap(([path, source]) => formalIn(source).map((line) => `${path}: ${line.trim()}`))).toEqual([]);
    // The files were read, and the list names nothing that is gone.
    expect(NOT_THE_PERSON.filter((sentence) => !sources.some(([, source]) => source.includes(sentence)))).toEqual([]);
  });

  it("knows the formal address when it stands there", () => {
    const formal = ["Laden Sie die Prüfung erneut.", "Ihre Antwort", "Die Uhr Ihres Telefons", "die Ihnen zugeordneten", "Ihr Konto", String.raw`Fertig.\nSie warten.`];
    for (const line of formal) expect(formalIn(line), line).toEqual([line]);
    for (const line of ["Lade die Prüfung erneut.", "ihre Antwort", "Siehe oben", "się"]) expect(formalIn(line), line).toEqual([]);
  });
});
