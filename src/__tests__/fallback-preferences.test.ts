import { afterEach, expect, it, vi } from "vitest";
import { fallbackPanel, parseRank, preferences } from "../fallback-preferences";
import { applyLocale, LOCALES, makeT } from "../i18n";

const cfg = { apiUrl: "https://braavolabs.com/api/v1", token: "test" };
it.each(["2", "off"])("sends only the chosen backup rank and verifies %s", async value => {
  const providers = [
    { provider: "OLLAMA", isDefault: true, fallbackOrder: null, keyMasked: "hidden" },
    { provider: "LMSTUDIO", isDefault: false, fallbackOrder: 1 },
  ];
  const fetchImpl = vi.fn(async (url: string, init: any) => {
    if (init.method === "PUT") {
      expect(url).toBe(cfg.apiUrl + "/settings/ai-config");
      const body = JSON.parse(init.body);
      expect(body).toEqual({ provider: "LMSTUDIO", fallbackOrder: value === "off" ? null : 2 });
      Object.assign(providers[1]!, body);
      return Response.json({ success: true, ...body });
    }
    expect(url).toBe(cfg.apiUrl + "/settings/ai-config/providers");
    return Response.json({ providers });
  });
  const result = await preferences({ cfg, fetchImpl }, parseRank("lmstudio", value));
  expect(fetchImpl).toHaveBeenCalledTimes(3);
  expect(result[0]).not.toHaveProperty("keyMasked");
  expect(result[1]?.fallbackOrder).toBe(value === "off" ? null : 2);
});
it.each(["OLLAMA", "OPENAI"])("does not write default or hidden %s", async provider => {
  const fetchImpl = vi.fn(async () => Response.json({ providers: [
    { provider: "OLLAMA", isDefault: true, fallbackOrder: null },
  ] }));
  await expect(preferences({ cfg, fetchImpl }, parseRank(provider, "1"))).rejects.toThrow("listed backup");
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

class El {
  textContent = ""; value = ""; disabled = false; children: Array<El | string> = []; attrs: Record<string, string> = {}; onclick?: () => void;
  constructor(readonly tag: string) {}
  append(...c: Array<El | string>) { this.children.push(...c); }
  prepend(c: string) { this.textContent = c + this.textContent; }
  replaceChildren() { this.children = []; }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  all(): El[] { return [this, ...this.children.flatMap(c => typeof c === "string" ? [] : c.all())]; }
}
afterEach(() => { applyLocale("en"); vi.unstubAllGlobals(); });
it.each(LOCALES)("%s: the whole panel is in the language of the app", async locale => {
  let answer: unknown = { providers: [{ provider: "OLLAMA", isDefault: true, fallbackOrder: null }, { provider: "GROQ", isDefault: false, fallbackOrder: 1 }] };
  vi.stubGlobal("document", { createElement: (tag: string) => new El(tag), documentElement: {} });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(answer)));
  applyLocale(locale);
  const en = makeT("en"), t = (key: string, vars?: Record<string, string>) => makeT(locale)(`keys.backup.${key}`, vars);
  if (locale !== "en") for (const key of ["show", "hint", "none", "off", "save", "invalid", "failed"]) expect(t(key), key).not.toBe(en(`keys.backup.${key}`));
  const panel = fallbackPanel({ cfg }, () => true) as unknown as El;
  const [, refresh, status] = panel.all();
  expect(refresh!.textContent).toBe(t("show"));
  const press = async () => { refresh!.onclick!(); await vi.waitFor(() => expect(refresh!.disabled).toBe(false)); };
  await press();
  expect(status!.textContent).toBe(t("hint"));
  expect(panel.all().flatMap(e => e.children)).toContain(t("default"));
  const input = panel.all().find(e => e.tag === "input")!, save = panel.all().filter(e => e.tag === "button")[1]!;
  expect([input.attrs["aria-label"], (input as unknown as { placeholder: string }).placeholder, save.textContent]).toEqual([t("rank", { provider: "GROQ" }), t("off"), t("save")]);
  expect(input.attrs["aria-label"]).toContain("GROQ");
  input.value = "0";
  save.onclick!();
  expect(status!.textContent).toBe(t("invalid"));
  answer = { providers: [] };
  await press();
  expect(status!.textContent).toBe(t("none"));
  answer = {};
  await press();
  expect(status!.textContent).toBe(t("failed"));
});
it("rejects unconfirmed persistence", async () => {
  const fetchImpl = async () => Response.json({ success: true, providers: [
    { provider: "GROQ", isDefault: false, fallbackOrder: null },
  ] });
  await expect(preferences({ cfg, fetchImpl }, parseRank("GROQ", "1"))).rejects.toThrow("verify");
});
