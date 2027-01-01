import { readdirSync, readFileSync } from "node:fs";
import { PLURAL_MESSAGES } from "../i18n-plurals";
import { afterEach, describe, it, expect, vi } from "vitest";
import { detectLocale, makeT, LOCALES, MESSAGES, applyLocale, normalizeLocale, saveLocale, getLocale, formatNumber, formatUsd, formatTime } from "../i18n";

afterEach(() => { vi.unstubAllGlobals(); applyLocale("en"); });
describe("all fourteen desktop catalogues", () => {
  it("has identical keys and placeholder identities with no missing/empty values", () => {
    const keys = Object.keys(MESSAGES.en).sort();
    const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort();
    for (const locale of LOCALES) {
      expect(Object.keys(MESSAGES[locale]).sort(), locale).toEqual(keys);
      for (const key of keys) {
        expect(MESSAGES[locale][key].trim(), `${locale}:${key}`).not.toBe("");
        expect(placeholders(MESSAGES[locale][key]), `${locale}:${key}`).toEqual(placeholders(MESSAGES.en[key]));
        expect(makeT(locale)(key), `${locale}:${key}`).not.toBe(key);
      }
    }
  });
  it.each(LOCALES)("keeps internal lane names out of visible text in %s", locale => {
    const t = makeT(locale);
    const leaked = Object.keys(MESSAGES[locale]).filter(key => /\blane[- ]?[ab]\b/i.test(t(key)));
    expect(leaked).toEqual([]);
  });
  it.each(LOCALES.filter(locale => locale !== "en"))("localizes Now and the empty chat in %s", locale => {
    const t = makeT(locale);
    const keys = Object.keys(MESSAGES.en).filter(key =>
      key.startsWith("now.") || key === "chat.emptyTitle" || key === "chat.emptyBody" || key.startsWith("chat.suggest.")
    );
    expect(keys.filter(key => t(key).trim() === MESSAGES.en[key].trim())).toEqual([]);
    expect(t("now.companyHint")).toContain(t("surface.company"));
    expect(t("chat.emptyBody")).toContain("Valar");
    // Selecting this suggestion leaves the composer ready for a task description.
    expect(t("chat.suggest.c.prompt")).toMatch(/ $/);
  });
  it.each(LOCALES.filter(locale => locale !== "en"))("localizes desktop navigation, panels and feedback in %s", locale => {
    const t = makeT(locale);
    const keys = [
      "sessions.yesterday", "sessions.last7", "sessions.older", "rail.search", "rail.surfaces", "rail.profileName",
      "chat.retry", "chat.dismiss", "chat.statusDone", "chat.seeDetails", "chat.seeChanges", "changes.tab", "changes.root",
      "panel.tabs", "panel.tab.agents", "panel.tab.org", "panel.tab.work", "panel.tab.routines", "panel.tab.reports",
      "panel.dept.management", "panel.dept.research", "panel.dept.growth", "panel.dept.operations", "panel.dept.engineering",
      "panel.dept.other", "panel.settingsNote", "panel.openSettings", "panel.approvalsPending",
      "settings.page.appearance", "settings.page.keys", "settings.page.connectors", "settings.page.approvals",
      "settings.page.companion", "settings.page.privacy", "toast.info", "toast.done", "toast.error", "toast.dismiss",
      "offline.title", "offline.sub", "offline.back", "palette.title", "palette.placeholder", "palette.empty", "palette.toggleTheme",
    ];
    // A shared spelling is legitimate only for that specific value and language.
    const shared: Record<string, Record<string, string>> = {
      "panel.tab.agents": { fr: "Agents" },
      "panel.tab.routines": { fr: "Routines" },
      "panel.dept.management": { de: "Management" },
      "toast.info": { de: "Info", fr: "Info", it: "Info", id: "Info" },
      "toast.error": { "es-419": "Error" },
    };
    expect(keys.filter(key => t(key).trim() === MESSAGES.en[key].trim() && t(key) !== shared[key]?.[locale])).toEqual([]);
    expect(t("offline.sub")).toContain("Braavolabs");
    for (const count of [1, 2, 1234]) {
      expect(t("panel.approvalsPending", { count })).toContain(new Intl.NumberFormat(locale).format(count));
    }
  });
  // Codex P2 on #58: a value whose UTF-8 bytes were read as Latin-1 ("teléfono" → "telÃ©fono", Japanese → "ã¹ãã…") passes every
  // key/placeholder check above. A string is such mojibake when every character is below U+0100 and its bytes, taken as
  // UTF-8, decode cleanly to something else; honest Latin text ("teléfono") is not valid UTF-8 that way.
  const looksLikeMojibake = (text: string) => {
    if ([...text].some(ch => ch.codePointAt(0)! > 0xff) || !/[^\x00-\x7f]/.test(text)) return false;
    const decoded = Buffer.from(text, "latin1").toString("utf8");
    return !decoded.includes("�") && decoded !== text;
  };
  it("detects the mojibake it is meant to catch (and leaves honest text alone)", () => {
    const broken = (text: string) => Buffer.from(text, "utf8").toString("latin1"); // what a wrong read produces (incl. invisible C1 characters)
    expect(looksLikeMojibake(broken("desde el teléfono"))).toBe(true);
    expect(looksLikeMojibake(broken("run ‘braavo company resume’ in"))).toBe(true);
    expect(looksLikeMojibake(broken("スマホから"))).toBe(true);
    expect(looksLikeMojibake("desde el telÃ©fono")).toBe(true);
    expect(looksLikeMojibake("desde el teléfono")).toBe(false);
    expect(looksLikeMojibake("run ‘braavo company resume’ in a terminal")).toBe(false);
    expect(looksLikeMojibake("スマホから")).toBe(false);
    expect(looksLikeMojibake("plain ascii")).toBe(false);
  });
  it("every value of every catalogue is valid text: no replacement character, no Latin-1-read UTF-8 (mojibake)", () => {
    for (const locale of LOCALES) {
      for (const [key, value] of Object.entries(MESSAGES[locale])) {
        expect(value.includes("�"), `${locale}:${key} has U+FFFD`).toBe(false);
        expect(looksLikeMojibake(value), `${locale}:${key} is mojibake: ${value}`).toBe(false);
      }
    }
  });
  it("the two phone/resume texts of BRA-251 and BRA-260 are in each language's own script", () => {
    const script: Record<string, RegExp> = { ja: /[぀-ヿ一-鿿]/, ko: /[가-힣]/, "zh-Hans": /[一-鿿]/, ar: /[؀-ۿ]/, hi: /[ऀ-ॿ]/ };
    for (const [locale, re] of Object.entries(script)) {
      for (const key of ["audit.fromPhone", "kill.daemonResumeHintMaybe"]) expect(MESSAGES[locale as typeof LOCALES[number]][key], `${locale}:${key}`).toMatch(re);
    }
    expect(MESSAGES["es-419"]["audit.fromPhone"]).toBe("desde el teléfono");
    expect(MESSAGES.fr["audit.fromPhone"]).toBe("depuis le téléphone");
    expect(MESSAGES.en["kill.daemonResumeHintMaybe"]).toContain("‘braavo company resume’");
  });
  it("declares precisely the approved native bundle localizations", () => {
    const plist = readFileSync(new URL("../../src-tauri/Info.plist", import.meta.url), "utf8");
    const array = plist.match(/<array>([\s\S]*?)<\/array>/)![1];
    expect([...array.matchAll(/<string>(.*?)<\/string>/g)].map(match => match[1])).toEqual(LOCALES);
  });
  it.each([
    ["tr-TR", "tr"], ["en-US", "en"], ["es-MX", "es-419"], ["es-ES", "es-419"], ["pt-PT", "pt-BR"],
    ["pt-BR", "pt-BR"], ["de-DE", "de"], ["fr-CA", "fr"], ["ja-JP", "ja"], ["ar-SA", "ar"], ["zh-CN", "zh-Hans"], ["zh", "zh-Hans"], ["zh-SG", "zh-Hans"], ["zh-Hans-CN", "zh-Hans"], ["zh-TW", undefined], ["zh-HK", undefined], ["zh-Hant-CN", undefined], ["zh_Hans_HK", "zh-Hans"], ["ZH-cn-u-nu-hanidec", "zh-Hans"], ["invalid_locale_!", undefined], ["it-IT", "it"], ["ko-KR", "ko"], ["id-ID", "id"], ["pl-PL", "pl"], ["hi-IN", "hi"],
  ])("negotiates %s to %s", (input, expected) => expect(normalizeLocale(input)).toBe(expected));
  it("prefers an explicit saved choice over the device and supports a later device preference", () => {
    vi.stubGlobal("localStorage", { getItem: () => "ja" }); vi.stubGlobal("navigator", { languages: ["tr-TR"] });
    expect(detectLocale()).toBe("ja");
    vi.stubGlobal("localStorage", { getItem: () => null }); vi.stubGlobal("navigator", { languages: ["zh-TW", "ar-SA"] });
    expect(detectLocale()).toBe("ar");
  });
  it("sets Arabic RTL and returns to LTR without changing credentials", () => {
    const html = { lang: "", dir: "" }, setItem = vi.fn();
    vi.stubGlobal("document", { documentElement: html }); vi.stubGlobal("localStorage", { setItem });
    saveLocale("ar"); expect(html).toEqual({ lang: "ar", dir: "rtl" }); expect(setItem).toHaveBeenCalledWith("bv.locale", "ar");
    applyLocale("ja"); expect(html).toEqual({ lang: "ja", dir: "ltr" });
  });
  it("formats numbers, USD, times and numeric placeholders for the chosen locale", () => {
    for (const locale of LOCALES) {
      applyLocale(locale);
      expect(formatNumber(1234.5)).toBe(new Intl.NumberFormat(locale).format(1234.5));
      expect(formatUsd(1.25)).toBe(new Intl.NumberFormat(locale, { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 4 }).format(1.25));
      expect(formatTime(0)).toBe(new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(0));
      expect(makeT(locale)("chat.thinking", { n: 1234 })).toContain(new Intl.NumberFormat(locale).format(1234));
    }
  });
  it("keeps expected EN/TR values and unknown-key diagnostics", () => {
    expect(makeT("en")("login.submit")).toBe("Sign in"); expect(makeT("tr")("login.submit")).toBe("Giriş yap");
    expect(makeT("en")("nope.missing")).toBe("nope.missing");
  });
});

it("preserves the active language if preference persistence fails", () => {
  applyLocale("tr"); vi.stubGlobal("localStorage", { setItem: () => { throw Error("blocked"); } });
  expect(saveLocale("pl")).toBe(false);
  // No reload into a different locale may be acknowledged on a failed save.
  expect(getLocale()).toBe("tr");
});
it("uses navigator.language when navigator.languages is empty and does not force Hant into Hans", () => {
  vi.stubGlobal("localStorage", { getItem: () => null });
  vi.stubGlobal("navigator", { languages: [], language: "ko-KR" }); expect(detectLocale()).toBe("ko");
  vi.stubGlobal("navigator", { languages: ["zh-Hant-TW", "pl-PL"] }); expect(detectLocale()).toBe("pl");
});
it("executes each count-sensitive key through locale plural rules with identical placeholders", () => {
  for (const locale of LOCALES) for (const [key, rule] of Object.entries(PLURAL_MESSAGES)) {
    const forms = rule.messages[locale];
    for (const text of Object.values(forms)) {
      const names = [...text.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort();
      expect(names, `${locale}:${key}`).toEqual([...MESSAGES.en[key].matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort());
      expect(names.filter(name => name === rule.argument), `${locale}:${key}`).toHaveLength(1);
    }
    for (const n of [0, 1, 2, 3, 5, 11, 21, 22, 101, 102, 1.5, -2]) {
      const category = new Intl.PluralRules(locale).select(n);
      const raw = forms[category] ?? forms.other;
      expect(makeT(locale)(key, { [rule.argument]: n })).toBe(raw.replace(`{${rule.argument}}`, new Intl.NumberFormat(locale).format(n)));
    }
  }
  expect(makeT("pl")("chat.thinking", { n: 1 })).toBe("1 model rozumuje…");
  expect(makeT("pl")("chat.thinking", { n: 2 })).toBe("2 modele rozumują…");
  expect(makeT("pl")("chat.thinking", { n: 5 })).toBe("5 modeli rozumuje…");
  expect(makeT("ar")("chat.thinking", { n: 2 })).toContain("نموذجان");
  expect(makeT("ar")("chat.thinking", { n: 0 })).toContain("لا توجد");
  for (const locale of ["en", "es-419", "pt-BR", "de", "fr", "it"] as const) for (const [key, name] of [
    ["kill.doneDaemon", "n"], ["panel.unpriced", "count"], ["panel.messages", "count"], ["voiceChat.summary", "n"],
  ] as const) {
    const said = (n: number) => makeT(locale)(key, { [name]: n, time: "" }).replace(/\d/g, "#");
    expect(said(1), `${locale}:${key}`).not.toBe(said(5));
  }
  expect(makeT("en")("panel.approvalsPending", { count: 1 })).toBe("1 approval waiting");
  expect([1, 2, 5].map(n => makeT("pl")("voiceChat.summary", { n, time: "0:10" }).split(" · ")[2]))
    .toEqual(["1 wiadomość zapisana jako tekst", "2 wiadomości zapisane jako tekst", "5 wiadomości zapisanych jako tekst"]);
});
it("keeps the frontend and native exact registries aligned without touching native action values", () => {
  const source = readFileSync(new URL("../../src-tauri/src/native_presentation.rs", import.meta.url), "utf8");
  const native = JSON.parse(source.match(/LOCALES: \[&str; 14\] = (\[[^;]+\]);/)![1]);
  expect(native).toEqual(LOCALES);
  for (const match of source.matchAll(/Some\(\[([\s\S]*?)\]\)/g)) {
    const values: string[] = JSON.parse(`[${match[1]}]`); expect(values).toHaveLength(14);
    for (const text of values) expect(text.trim()).not.toBe("");
  }
});

it("formats absent/invalid observations as unknown while retaining zero, negative and fractional values", () => {
  for (const locale of LOCALES) {
    applyLocale(locale); const unknown = makeT(locale)("common.unknown");
    expect(formatNumber(null)).toBe(unknown); expect(formatUsd(null)).toBe(unknown);
    expect(formatNumber(NaN)).toBe(unknown); expect(formatTime(Infinity)).toBe(unknown); expect(formatTime(1e30)).toBe(unknown);
    for (const n of [0, -1, 1.5, 1000000]) expect(formatNumber(n)).toBe(new Intl.NumberFormat(locale).format(n));
    expect(makeT(locale)("company.counts", { agents: NaN, pipelines: 0 })).toContain(unknown);
  }
});

it("no module chooses between Turkish and English by itself: every word comes from the fourteen catalogues", () => {
  const root = new URL("../", import.meta.url);
  const offenders = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter(name => /\.tsx?$/.test(name) && !name.includes("__tests__"))
    .filter(name => /\btr \?|\bd\.tr\b|===\s*["']tr["']/.test(readFileSync(new URL(name.replaceAll("\\", "/"), root), "utf8")
      // The server takes "tr" or "en" for the language of a new company's texts: a value it is sent, not a word shown.
      .replace('locale: form.appLocale === "tr" ? "tr" : "en",', "")));
  expect(offenders).toEqual([]);
});

it("the team file and phone pairing controls have their words in every catalogue", () => {
  const keys = ["library.checkDrafts", "library.exportTeam", "library.importTeam", "library.teamFile", "library.preview", "library.willSend",
    "pair.requestUnconfirmed", "pair.verified", "pair.pipeline", "pair.requestReview", "pair.requested"];
  const ui = ["team-library-ui.ts", "owner-enrollment.ts"].map(file => readFileSync(new URL("../" + file, import.meta.url), "utf8")).join("\n");
  for (const key of keys) {
    expect(ui).toContain(`"${key}"`);
    for (const locale of LOCALES) expect(MESSAGES[locale][key as keyof typeof MESSAGES.en], `${locale} ${key}`).toBeTruthy();
  }
});
