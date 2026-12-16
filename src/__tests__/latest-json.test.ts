import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DOWNLOAD_PREFIX, UPDATER_PLATFORMS, isUpdateAsset, validateLatestJson } from "../latest-json";

const SIG = btoa("untrusted comment: signature from tauri secret key\nRUQ-test-signature-body-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n");
const good = (version = "1.2.0") => ({
  version,
  notes: "x",
  pub_date: "2026-11-20T10:00:00Z",
  platforms: Object.fromEntries(UPDATER_PLATFORMS.map((k) => [k, { url: `${DOWNLOAD_PREFIX}v${version}/Braavolabs-${k}.bin`, signature: SIG }])),
});

describe("latest.json check", () => {
  it("accepts a complete file", () => expect(validateLatestJson(good())).toEqual({ ok: true, errors: [] }));
  it.each(["0.0.0", "1.2.3-rc.0", "1.2.3-01a.7-rc", "1.2.3+build.001", "1.2.3-rc.1+build.42"])(
    "accepts the exact SemVer tag %s", version => {
      expect(validateLatestJson(good(version))).toEqual({ ok: true, errors: [] });
    });
  it.each(["01.2.3", "1.02.3", "1.2.03", "1.2.3-rc.", "1.2.3-rc..2", "1.2.3-01", "1.2.3-rc.01",
    "1.2.3+build.", "1.2.3+a..b", "1.2.3+", "1.2.3-rc.+build"])(
    "rejects malformed version %s even when all asset links match", version => {
      const manifest = good(version);
      expect(validateLatestJson(manifest).errors.join()).toContain("version:");
      expect(isUpdateAsset(manifest.platforms["linux-x86_64"].url, version)).toBe(false);
    });
  it.each([undefined, "2000-02-29T23:59:59.123456789Z", "2024-02-29t12:34:56z",
    "2026-12-16T00:00:00+03:00", "2026-12-16T01:02:03.4-05:30", "2017-01-01T00:59:60+01:00"])(
    "accepts an omitted date or a Tauri-compatible timestamp %s", pub_date => {
      expect(validateLatestJson({ ...good(), pub_date }).ok).toBe(true);
    });
  it.each(["2026-12-16", "2026-12-16T10:00Z", "2026-12-16T10:00:00", "2026-12-16T10:00:00+0300",
    "2026-12-16T10:00:00+24:00", "2026-12-16T10:00:00-00:60", "2026-12-16T24:00:00Z",
    "2026-12-16T10:00:60Z", "2026-12-16T10:00:00.Z", "2026-02-29T10:00:00Z", "1900-02-29T10:00:00Z",
    "2026-04-31T00:00:00Z", "2026-00-00T00:00:00Z", "December 16, 2026", 123])(
    "rejects an incomplete or invalid publication timestamp %s", pub_date => {
      expect(validateLatestJson({ ...good(), pub_date }).errors.join()).toContain("pub_date:");
    });
  it.each(["", "%2e%2e/other", "nested/asset", "asset?tag=old", "asset#other", "asset%2Fother"])("requires a single release asset (%s)", name => {
    const j = good();
    j.platforms["linux-x86_64"].url = DOWNLOAD_PREFIX + "v1.2.0/" + name;
    expect(validateLatestJson(j).ok).toBe(false);
  });
  it("rejects mixed static and single-URL manifests", () => {
    expect(validateLatestJson({ ...good(), url: good().platforms["linux-x86_64"].url }).ok).toBe(false);
  });
  it("rejects a missing platform entry", () => {
    const j = good(); delete (j.platforms as Record<string, unknown>)["windows-x86_64"];
    const r = validateLatestJson(j);
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toContain("windows-x86_64: entry missing");
  });
  it("rejects missing or placeholder signatures", () => {
    const j = good(); (j.platforms["linux-x86_64"] as { signature?: string }).signature = "";
    expect(validateLatestJson(j).errors.join()).toContain("linux-x86_64: signature missing");
    (j.platforms["linux-x86_64"] as { signature?: string }).signature = "PASTE_SIGNATURE_HERE";
    expect(validateLatestJson(j).ok).toBe(false);
  });
  it("rejects a link outside the project's downloads, or under another version", () => {
    const a = good(); (a.platforms["darwin-aarch64"] as { url: string }).url = "https://evil.example/x.tar.gz";
    expect(validateLatestJson(a).ok).toBe(false);
    const b = good(); (b.platforms["darwin-aarch64"] as { url: string }).url = `${DOWNLOAD_PREFIX}v1.1.0/x.tar.gz`;
    expect(validateLatestJson(b).errors.join()).toContain("not under v1.2.0");
    const c = good(); (c.platforms["darwin-aarch64"] as { url: string }).url = "http://github.com/kocakkmustafa/braavolabs-desktop/releases/download/v1.2.0/x";
    expect(validateLatestJson(c).ok).toBe(false);
  });
  it("rejects bad version, bad shape and unknown platform keys", () => {
    expect(validateLatestJson({ ...good(), version: "latest" }).ok).toBe(false);
    expect(validateLatestJson(null).ok).toBe(false);
    expect(validateLatestJson({ version: "1.2.0" }).ok).toBe(false);
    const j = good(); (j.platforms as Record<string, unknown>)["darwin-universal"] = { url: "x", signature: SIG };
    expect(validateLatestJson(j).errors.join()).toContain("unexpected platform key");
  });
  it("CLI exits 0 for a good file and 1 for a bad one", () => {
    const dir = mkdtempSync(join(tmpdir(), "latest-"));
    const ok = join(dir, "ok.json"), bad = join(dir, "bad.json");
    writeFileSync(ok, JSON.stringify(good()));
    const j = good(); delete (j.platforms as Record<string, unknown>)["darwin-x86_64"];
    writeFileSync(bad, JSON.stringify(j));
    const run = (f: string) => { try { execFileSync(process.execPath, ["scripts/verify-latest-json.mjs", f], { stdio: "pipe" }); return 0; } catch (e) { return (e as { status: number }).status; } };
    expect(run(ok)).toBe(0);
    expect(run(bad)).toBe(1);
  });
});
