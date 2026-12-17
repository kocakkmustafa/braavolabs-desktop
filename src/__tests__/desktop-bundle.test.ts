import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DOWNLOAD_PREFIX } from "../latest-json";
import { version } from "../../package.json";
import { downloadLinksOk } from "../updater";

const mac = "Braavolabs.app.tar.gz";
const windows = `Braavolabs_${version}_x64-setup.exe`;
const linux = `Braavolabs_${version}_amd64.AppImage`;
const deb = `Braavolabs_${version}_amd64.deb`;
const dmg = `Braavolabs_${version}_universal.dmg`;
const sig = (name: string) => btoa("untrusted comment: synthetic test fixture only\n" + name);
const asset = (name: string) => ({ url: DOWNLOAD_PREFIX + "v" + version + "/" + name, signature: sig(name) });

it.each(["valid", "missing deb", "unknown checksum", "missing installer", "changed package", "different signature", "mixed Mac", "wrong target", "duplicate hash", "version drift"])(
  "checks an offline release directory: %s", scenario => {
    const dir = mkdtempSync(join(tmpdir(), "desktop-bundle-"));
    try {
      const files = [mac, windows, linux, dmg, deb];
      const sums = files.map(name => createHash("sha256").update(name).digest("hex") + "  " + name);
      for (const name of files) {
        if (name === deb && scenario === "missing deb") continue;
        if (name === dmg && scenario === "missing installer") continue;
        writeFileSync(join(dir, name), name === windows && scenario === "changed package" ? "different" : name);
        if (name !== dmg && name !== deb) writeFileSync(join(dir, name + ".sig"), sig(name) + "\n");
      }
      const platforms = {
        "darwin-aarch64": asset(mac), "darwin-x86_64": asset(mac),
        "windows-x86_64": asset(windows), "linux-x86_64": asset(linux),
      };
      if (scenario === "mixed Mac") platforms["darwin-x86_64"].signature = sig(linux);
      if (scenario === "wrong target") platforms["windows-x86_64"] = asset(linux);
      if (scenario === "different signature") writeFileSync(join(dir, linux + ".sig"), sig(windows));
      if (scenario === "unknown checksum") sums.push(sums[0] + ".extra");
      if (scenario === "duplicate hash") sums.push(sums[0]);
      const manifest = { version: scenario === "version drift" ? "0.0.0" : version, platforms };
      if (scenario === "valid") expect(downloadLinksOk(manifest, version)).toBe(true);
      writeFileSync(join(dir, "latest.json"), JSON.stringify(manifest));
      writeFileSync(join(dir, "SHA256SUMS.txt"), sums.join("\r\n"));
      const result = spawnSync(process.execPath, ["scripts/verify-desktop-bundle.mjs", dir], { encoding: "utf8" });
      expect(result.status, result.stderr).toBe(scenario === "valid" ? 0 : 1);
      expect(result.stderr).not.toContain(dir);
      expect(result.stderr).not.toContain(sig(mac));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
