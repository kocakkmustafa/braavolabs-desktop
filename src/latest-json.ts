/**
 * `latest.json` check for the Tauri updater (BRA-UI-11c). Pure; used by scripts/verify-latest-json.mjs (release step)
 * and by the tests. The updater itself rejects a file with any incomplete platform entry, so this refuses the same
 * things BEFORE the file is uploaded: a missing platform, a missing/empty signature, a link outside the project's own
 * release downloads, a version that does not match the link, or a leftover template placeholder.
 */

export const UPDATER_PLATFORMS = ["darwin-aarch64", "darwin-x86_64", "windows-x86_64", "linux-x86_64"] as const;
export const DOWNLOAD_PREFIX = "https://github.com/kocakkmustafa/braavolabs-desktop/releases/download/";

// Keep the desktop version parser's size limits. SemVer forbids leading
// zeros in numeric core and prerelease identifiers, but permits them in build metadata.
function isReleaseVersion(version: string): boolean {
  if (version.length > 64) return false;
  const match = /^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}(?:-([0-9A-Za-z][0-9A-Za-z.-]{0,30}))?(?:\+([0-9A-Za-z.-]{1,30}))?$/.exec(version);
  if (!match) return false;
  const [, pre, build] = match;
  return (!pre || pre.split(".").every(id => id !== "" && !/^0\d+$/.test(id))) &&
    (!build || build.split(".").every(id => id !== ""));
}

// Tauri reads pub_date with time::Rfc3339. Date.parse accepts incomplete
// timestamps and silently rolls some impossible calendar dates forward.
function isPublicationDate(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})[Tt]([01]\d|2[0-3]):([0-5]\d):([0-5]\d|60)(?:\.\d+)?(?:[Zz]|([+-])([01]\d|2[0-3]):([0-5]\d))$/.exec(value);
  if (!match) return false;
  const [, year, month, day, hour, minute, second, sign, zoneHour, zoneMinute] = match;
  const date = new Date(0);
  date.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  if (date.getUTCMonth() !== Number(month) - 1 || date.getUTCDate() !== Number(day)) return false;
  if (second !== "60") return true;

  // The time crate allows a leap second only at the end of a UTC month.
  const offset = sign ? (sign === "+" ? 1 : -1) * (Number(zoneHour) * 60 + Number(zoneMinute)) : 0;
  date.setUTCHours(Number(hour), Number(minute) - offset, 60);
  return date.getUTCDate() === 1 && date.getUTCHours() === 0 && date.getUTCMinutes() === 0;
}

/** The release check and the WebView must agree on the same, single GitHub asset. */
export function isUpdateAsset(url: unknown, version: unknown): boolean {
  if (typeof version !== "string" || !isReleaseVersion(version)) return false;
  const prefix = `${DOWNLOAD_PREFIX}v${version}/`;
  if (typeof url !== "string" || url.length > 300 || !url.startsWith(prefix)) return false;
  const name = url.slice(prefix.length);
  return /^[a-zA-Z0-9_+-][a-zA-Z0-9._+-]*$/.test(name) && !name.includes("..");
}

export interface LatestJsonCheck { ok: boolean; errors: string[] }

/** A minisign signature file's content is base64 of text that starts with "untrusted comment:". */
function looksLikeSignature(sig: string): boolean {
  if (sig.length < 40 || sig.length > 4096 || !/^[A-Za-z0-9+/=]+$/.test(sig)) return false;
  try { return atob(sig).startsWith("untrusted comment:"); } catch { return false; }
}

export function validateLatestJson(input: unknown): LatestJsonCheck {
  const errors: string[] = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, errors: ["not an object"] };
  const j = input as Record<string, unknown>;
  const version = typeof j.version === "string" ? j.version : "";
  if (!isReleaseVersion(version)) errors.push("version: missing or not x.y.z");
  if (j.notes !== undefined && typeof j.notes !== "string") errors.push("notes: must be text");
  if (j.pub_date !== undefined && !isPublicationDate(j.pub_date)) errors.push("pub_date: not an RFC 3339 date");
  if ("url" in j) errors.push("url: unexpected alongside platforms");
  const platforms = j.platforms;
  if (!platforms || typeof platforms !== "object" || Array.isArray(platforms)) {
    errors.push("platforms: missing");
    return { ok: false, errors };
  }
  const p = platforms as Record<string, unknown>;
  for (const key of UPDATER_PLATFORMS) {
    const e = p[key];
    if (!e || typeof e !== "object" || Array.isArray(e)) { errors.push(`${key}: entry missing`); continue; }
    const { url, signature } = e as Record<string, unknown>;
    if (!isUpdateAsset(url, version)) {
      if (typeof url !== "string" || !url.startsWith(DOWNLOAD_PREFIX)) errors.push(`${key}: url missing or outside ${DOWNLOAD_PREFIX}`);
      else if (!url.startsWith(`${DOWNLOAD_PREFIX}v${version}/`)) errors.push(`${key}: url is not under v${version}`);
      else errors.push(`${key}: invalid release asset`);
    }
    if (typeof signature !== "string" || !signature) errors.push(`${key}: signature missing`);
    else if (!looksLikeSignature(signature)) errors.push(`${key}: signature is not a minisign signature (placeholder or a path?)`);
  }
  for (const key of Object.keys(p)) if (!(UPDATER_PLATFORMS as readonly string[]).includes(key)) errors.push(`${key}: unexpected platform key`);
  return { ok: errors.length === 0, errors };
}
