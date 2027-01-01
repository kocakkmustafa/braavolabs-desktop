# Yayın akışı — imzalı güncelleme (yarı elle, BRA-UI-11c)

Yol A: macOS Developer ID imzalı + notarize, Windows kod imzasız, Linux AppImage, barındırma GitHub Releases. Güncelleme bütünlüğü Tauri imzasıyla korunur (kapatılamaz). Bu akış kurucunun makinesinde çalışır; CI'ya imza anahtarı konmaz.

## Kurallar
- Gizli anahtar yalnız ortam değişkeniyle verilir: `TAURI_SIGNING_PRIVATE_KEY` (anahtarın kendisi) ve varsa `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. Anahtar dosyası depoya, sohbete, loglara, `.env`'e girmez.
- `src-tauri/tauri.conf.json` içinde `createUpdaterArtifacts` KAPALIDIR (CI Windows NSIS'i anahtarsız derler). Yayın derlemesi `src-tauri/tauri.updater.conf.json` ile açar.
- Açık anahtar `plugins.updater.pubkey` içindedir; gizli anahtar değişirse yeni sürümü kullanıcılara elle kurdurmak gerekir.

İmzalı paket yapılandırması web arayüzünü `signed-updater` modunda derler. Yerel tercih yoksa Hakkında ekranındaki kontrol düğmesiyle başlanır. İndirme ve yeniden başlatma ayrı kullanıcı eylemleri gerektirir. `bv.flags.updateBanner` değeri `1` ise açılışta da kontrol yapılır. `0` değeri güncelleme denetimini kapatır. Normal derlemelerde varsayılan kapalı kalır.

## Adımlar
1. Sürümü `package.json`, `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json` içinde yükselt; PR ile main'e al.
2. Kendi makinende anahtarı ortama ver (kabuk geçmişine yazılmayacak biçimde, ör. parola yöneticisinden okuyarak) ve derle:
   - macOS: `pnpm tauri build --target universal-apple-darwin --config src-tauri/tauri.updater.conf.json`
   - Windows: `pnpm tauri build --bundles nsis --config src-tauri/tauri.updater.conf.json`
   - Linux (AppImage): `pnpm tauri build --bundles appimage --config src-tauri/tauri.updater.conf.json`
3. Çıktılar (`src-tauri/target/.../release/bundle/`): macOS `Braavolabs.app.tar.gz` + `.sig`; Windows `Braavolabs_<sürüm>_x64-setup.exe` + `.exe.sig`; Linux `Braavolabs_<sürüm>_amd64.AppImage` + `.AppImage.sig`.
4. `latest.json` yaz (aşağıdaki şablon). Her `signature` değeri ilgili `.sig` DOSYASININ içeriğidir (yol değil). Universal macOS için `darwin-aarch64` ve `darwin-x86_64` aynı `.app.tar.gz`'yi gösterir; bu, resmî belgede doğrulanmadığı için ilk gerçek güncellemede hem arm64 hem Intel Mac'te denenir.
5. Doğrula: `node scripts/verify-latest-json.mjs latest.json` → `latest.json: OK`. Eksik platform, boş/yer tutucu imza, projenin indirme adresi dışındaki bağlantı ya da sürümle uyuşmayan bağlantı çıkış kodu 1 verir.
6. GitHub Releases'te `v<sürüm>` sürümünü oluştur (taslak/ön-sürüm değil: updater `releases/latest/download/latest.json` adresini okur); paketleri, `.sig` dosyalarını, `SHA256SUMS.txt` ve `latest.json`'ı yükle.
7. Eski kurulumdan güncellemeyi dene; imzası bozulmuş bir kopyanın reddedildiğini de dene. İlk updater'lı sürüm kullanıcıya elle kurdurulur (eski sürümlerde motor yok).

## `latest.json` şablonu
```json
{
  "version": "X.Y.Z",
  "notes": "Kısa sürüm notu",
  "pub_date": "2026-01-01T00:00:00Z",
  "platforms": {
    "darwin-aarch64": { "url": "https://github.com/kocakkmustafa/braavolabs-desktop/releases/download/vX.Y.Z/Braavolabs.app.tar.gz", "signature": "<.sig dosyasının içeriği>" },
    "darwin-x86_64": { "url": "https://github.com/kocakkmustafa/braavolabs-desktop/releases/download/vX.Y.Z/Braavolabs.app.tar.gz", "signature": "<.sig dosyasının içeriği>" },
    "windows-x86_64": { "url": "https://github.com/kocakkmustafa/braavolabs-desktop/releases/download/vX.Y.Z/Braavolabs_X.Y.Z_x64-setup.exe", "signature": "<.sig dosyasının içeriği>" },
    "linux-x86_64": { "url": "https://github.com/kocakkmustafa/braavolabs-desktop/releases/download/vX.Y.Z/Braavolabs_X.Y.Z_amd64.AppImage", "signature": "<.sig dosyasının içeriği>" }
  }
}
```

## Windows dosyaları
- Güncelleme paketi ve kurulum dosyası aynıdır: `Braavolabs_X.Y.Z_x64-setup.exe` (yanında `.sig`). Web sitesinden indirme için aynı dosyanın `Braavolabs-windows-x64-setup.exe` adlı kopyası kullanılır. Kurulum dosyasında Windows kod imzası yoktur.
- Her PR'da CI, Windows makinesinde kurar, açar, günceller ve kaldırır (`scripts/windows-installer-trial.mjs`). Güncelleme denemesi yalnız o çalıştırma için üretilen anahtarla yapılır; yayın anahtarı CI'ya girmez. Aynı CI adımı, başka anahtarla imzalanmış ya da imzadan sonra değiştirilmiş dosyanın reddedildiğini de denetler.

## Linux çıktısını doğrulama (BRA-015)
`Release (Linux)` iş akışı (`v*` etiketi ya da elle başlatma) `.deb` ve `.AppImage` yanında `SHA256SUMS.txt` üretir, yüklemeden önce `sha256sum -c` ile denetler ve her pakete Sigstore imzalı yapı kökeni kaydı (GitHub artifact attestation) bağlar. İmza anahtarı ya da sır gerekmez.
- Özet: indirilen dosyaların yanında `sha256sum -c SHA256SUMS.txt` → her satır `OK`.
- İmza: `gh attestation verify <dosya> --repo kocakkmustafa/braavolabs-desktop` → kayıt bu depo, bu iş akışı ve bu commit'le eşleşir.
- Linux çıktısındaki iki doğrulanmış satırı koruyun. Tüm platformların dağıtımı için aşağıdaki birleşik listeyi hazırlayın.

## Geri alma
Yanlış sürümde silmek yerine `latest.json`'ı önceki sürümü gösterecek biçimde yeniden yükle ya da daha yüksek numaralı düzeltme yayımla (updater yalnız ileri gider). Önceki sürümler silinmez.

## Offline installer and update consistency check

Before uploading the stable release, run `node scripts/verify-desktop-bundle.mjs <release-directory>` on a flat directory containing the three update payloads above, their adjacent .sig files, latest.json, the universal installer Braavolabs_X.Y.Z_universal.dmg, Braavolabs_X.Y.Z_amd64.deb and SHA256SUMS.txt. Use the actual bundle version in each filename. Start with a copy of the verified Linux checksums for the DEB and AppImage. Append the Windows installer, Mac archive and DMG checksums for exactly five entries. Use this combined file for the cross-platform upload in step 6. Both Mac entries must refer to the same archive and sidecar. A missing file, symlink, mismatched platform, version, sidecar or digest fails the check.

This compares local inputs only. Signature verification, OS signing, notarization, installation, upgrade and public download checks remain independent release evidence.
