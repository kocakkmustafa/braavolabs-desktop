import { describe, expect, it } from "vitest";
import tr from "../locales/tr.json";

/** Turkish product text speaks to the reader as "siz". */

const PRONOUNS = ["sen", "seni", "sana", "senin", "sende", "senden", "kendin", "kendine", "kendini", "kendinden"];

/** Second person singular verb and condition endings. */
const ENDINGS = /(yorsun|abilirsin|ebilirsin|m[ae]zsin|ys[ae]n|[ıiuü]rs[ae]n|[ae]rs[ae]n|m[ae]zs[ae]n|m[ae]d[ıi]n)$/;

/** Words the product used to address one person with, which have no other reading in its texts. */
const WORDS = `adresin akışına alabilirsin alırsın anahtarlarında anahtarınla anlat anlattığın anlatırsın aramanla arkadaşınla ayarla açtığın bahset bas bastığında bağlantını bağlıyorsan başlatamazsın başlayasın bekle belgelerine bilgilendirileceğini bilgisayarının bütçen bütçenden denediysen deneyebilirsin deneyini dersen değilsin değişebilir değiştirebilirsin donanımında dondur edebilirsin edeceğini ediyorsun faturanı fikrini filtrelerini geldin geçir gir gördün gördüğün harmanla hazırsın hesabına hesabını hesabının ihtiyacın ihtiyacına incelemeni incelersin istediğin istemediysen isteyebilirsin istiyorsun izleyebileceğin kanallarını kapatabilirsin kararınla kaybedersen kaydettiğin kaydolmadıysan kendin kendinden kitleni kodların kodun mesajların misin modellerine modellerini nişini okuyabilirsin onayladığından onaylarsın onayını otomasyonunun parolanı planın postanı reddedebilirsin saatinle sana sayabilirsin sağlayıcın sağlayıcına sektörün seni senin seçeneğin seçtiğin seçtiğinde silebilirsin soruların söyleyebilirsin sözlerinle sıfırlayabilirsin sınırın takımın tanımla tara tarayıcında telefonundaki telefonunu tercihin tercihini terminalinde uygulaman uygulamandaki verebilirsin verini verirsen yaparsın yapmadıysan yapman yapılandır yapılandırdığın yapılandırmanı yapıştır yaz yazabilirsin yerleştir yetkin çalıştırdığın çalıştırmalarına çevrimdışısın çevrimiçisin çıktıların özelleştirebilirsin şifren şifreni`.split(/\s+/);

/** A bare imperative that ends a sentence ("Tekrar dene."). A button label has no full stop. */
const IMPERATIVE = /(?<![\p{L}])(aç|al|ara|ayarla|bağla|bak|başla|başlat|bekle|belirt|bul|çalıştır|çıkar|değiştir|dene|devret|doğrula|dokun|dön|durdur|düzelt|düzenle|ekle|eşleştir|et|gir|git|gönder|güncelle|imzala|incele|indir|iste|izle|kaldır|kapat|kaydet|kopyala|kullan|kur|oku|oluştur|onayla|paylaş|reddet|sakla|seç|sil|sıfırla|sor|söyle|tanımla|tara|temizle|tıkla|tut|ver|yap|yapıştır|yapılandır|yanıtla|yaz|yenile|yönet|yükle|yükselt)(?=[.!;](\s|$))/iu;

const lower = (text: string) => text.toLocaleLowerCase("tr");

/** Possessives that only a phrase tells apart from a third person ("its"). */
const PHRASES = [
  "ajanlarının onayınızı", "program yanıtını okur", "bilgisayarını kullanmasına", "çalıştırmaların arasında",
  "yanıtına ihtiyaç", "girdine ihtiyacı", "kararına ihtiyacı", "cihazının apns", "çalıştırmalarını ve onaylarınızı",
  "anahtarlarını ve yerel", "kuruluşun imzaladı", "^telefonunda$",
];

function addressesWithSen(text: string): string | undefined {
  const words = lower(text).match(/\p{L}+/gu) ?? [];
  const word = words.find((w) => !NOT_ADDRESS.has(w) && (PRONOUNS.includes(w) || WORDS.includes(w) || ENDINGS.test(w)));
  return word ?? lower(text).match(IMPERATIVE)?.[0] ?? PHRASES.find((p) => new RegExp(p, "u").test(lower(text)));
}

/** Words that only look like the second person. */
const NOT_ADDRESS = new Set<string>([]);

/** Keys whose text is not said to the reader. */
// An option label (short form), and a prompt the reader sends to the model in their own voice.
const EXCEPT = new Set<string>(["panel.policy.edits", "chat.suggest.b.body", "chat.suggest.b.prompt"]);

describe("Turkish texts say siz", () => {
  it("desktop catalogue", () => {
    const found = Object.entries(tr as Record<string, string>)
      .filter(([key]) => !EXCEPT.has(key))
      .flatMap(([key, text]) => { const word = addressesWithSen(text); return word ? [`${key}: ${word}`] : []; });
    expect(found).toEqual([]);
  });
});
