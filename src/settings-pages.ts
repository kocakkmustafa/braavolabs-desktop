/**
 * Ayarlar penceresinin sayfa listesi (Ilık Grafit, D13–D24).
 * Yalnız koda karşılığı olan sayfalar vardır; tasarımdaki Kişiselleştirme, Valar,
 * Bütçe, Abonelik, Bildirimler, Profil ve Şirket › Genel sayfaları için henüz
 * bir ayar yok — sahte kontrol yerine gizli bırakıldı (ayrı bilet).
 */
export type SettingsPageId = "appearance" | "keys" | "connectors" | "approvals" | "companion" | "privacy" | "about";

export const SETTINGS_PAGE_IDS: readonly SettingsPageId[] = ["appearance", "keys", "connectors", "approvals", "companion", "privacy", "about"];

/**
 * Sayfa listesinde klavye gezintisi. Dikey liste (varsayılan): yukarı/aşağı. Yatay liste (dar pencere):
 * sol/sağ; RTL'de yön ters. Home/End her iki durumda uçlara gider. Başka tuş → null.
 */
export function nextSettingsPage(ids: readonly string[], current: string, key: string, opts: { horizontal?: boolean; rtl?: boolean } = {}): string | null {
  if (!ids.length) return null;
  const at = Math.max(0, ids.indexOf(current));
  const fwd = opts.horizontal ? (opts.rtl ? "ArrowLeft" : "ArrowRight") : "ArrowDown";
  const back = opts.horizontal ? (opts.rtl ? "ArrowRight" : "ArrowLeft") : "ArrowUp";
  if (key === fwd) return ids[(at + 1) % ids.length];
  if (key === back) return ids[(at - 1 + ids.length) % ids.length];
  if (key === "Home") return ids[0];
  if (key === "End") return ids[ids.length - 1];
  return null;
}

/** Advisory only. Never display a host error or a host-provided path. */
export async function sandboxStatus(
  invoke: (cmd: string) => Promise<unknown>,
  t: (key: string, params?: Record<string, string>) => string,
): Promise<string> {
  try {
    const status = await invoke("sandbox_status");
    switch (status) {
      case "seatbelt": return t("sandbox.found", { tool: "sandbox-exec" });
      case "bubblewrap": return t("sandbox.found", { tool: "bwrap" });
      case "missing": return t("sandbox.missing");
      case "unsupported": return t("sandbox.unsupported");
    }
  } catch { /* Older host or IPC unavailable. */ }
  return t("sandbox.unknown");
}
