import { expect, it } from "vitest";
import { LOCALES } from "../i18n";
import { chatLabels } from "../run-chat";
import { chatUsage, sessionLines, sessionUsage } from "../sessionUsage";

const detail = {
  id: "run_1",
  workSessionUsage: {
    version: "work-session-usage.v1", operation: "replace", sessionId: "s_1", revision: 3, closed: false, complete: false,
    status: "unknown", totalMicroUsd: null, tokens: null,
    jobs: [{ runId: "run_1", pending: 2, cancelled: 1, settled: { version: "job-agent-cost.v1", runId: "run_1", status: "matched", calls: 1, totalMicroUsd: "1250000" } }],
  },
};
const others = LOCALES.filter(locale => locale !== "en");

it.each(others)("the dialog of a person's own messages speaks %s", locale => {
  const en = chatLabels("en");
  const said = chatLabels(locale);
  expect(Object.keys(said)).toEqual(Object.keys(en));
  for (const [name, text] of Object.entries(said)) {
    expect(text, name).not.toBe("");
    expect(text, name).not.toBe(en[name as keyof typeof en]);
    expect(text, name).not.toContain("chat.own.");
  }
  expect(said.invalid).toMatch(/1\D+4000/); // the limit itself is the same everywhere
});

it.each(others)("the usage lines speak %s and keep their figures", locale => {
  const usage = { inputTokens: 7, outputTokens: 2 };
  expect(chatUsage(locale)).not.toBe(chatUsage("en"));
  expect(chatUsage(locale, usage)).not.toContain("Last request");
  expect(chatUsage(locale, usage)).toMatch(/7\D+2(\D|$)/);
  expect(chatUsage(locale, usage).endsWith(" · " + chatUsage(locale))).toBe(true);
  expect(chatUsage(locale, { inputTokens: 7, outputTokens: 0 })).toMatch(/7[^?]*\?/);

  const lines = sessionLines(sessionUsage("run_1", detail), locale);
  const en = sessionLines(sessionUsage("run_1", detail), "en");
  expect(lines[0]).not.toBe(en[0]);
  expect(lines[1]).toBe("s_1 · v3");
  const [run, ...parts] = lines[2].split(" · ");
  expect(run).toBe("run_1");
  expect(parts).toHaveLength(3);
  ["$1.250000", "2", "1"].forEach((figure, i) => {
    expect(parts[i]).toContain(figure);
    expect(parts[i]).not.toBe(en[2].split(" · ")[i + 1]);
  });
  expect(lines.join(" ")).not.toMatch(/[{}]|usage\./);
});

it("a language the app does not have reads English", () => {
  expect(chatLabels("xx")).toEqual(chatLabels("en"));
  expect(chatUsage("xx")).toBe("Chat total · Cost and tokens unknown");
});

it("each text stands at its own place", () => {
  expect(chatLabels("tr")).toEqual({
    note: "Yalnızca kayıt değişir. İş yeniden çalışmaz. Gizli bilgi yazmayın.",
    empty: "Bu sayfada mesajınız yok.", next: "Sonraki", save: "Kaydet", close: "Kapat", cancel: "Vazgeç",
    conflict: "Mesaj değişti. Taslağınızı güncel metinle karşılaştırın.", replace: "Güncel metni taslağımla değiştir",
    reload: "Günceli getir", failed: "İşlem tamamlanamadı.", saved: "Kaydedildi", draft: "Taslak", invalid: "Gizli bilgi içermeyen 1–4000 karakter girin.",
  });
  expect(sessionLines(sessionUsage("run_1", detail), "tr")).toEqual([
    "Oturum toplamı · Maliyet ve token bilinmiyor", "s_1 · v3", "run_1 · İşlenen $1.250000 · Bekleyen 2 · İptal 1",
  ]);
  expect(chatUsage("tr", { inputTokens: 7, outputTokens: 2 })).toBe("Son istek · Giriş / çıkış 7 / 2 token · Sohbet toplamı · Maliyet ve token bilinmiyor");
});
