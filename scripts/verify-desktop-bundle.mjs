#!/usr/bin/env node
// Offline consistency check only. No execution, signing, uploading or installation.
import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { validateLatestJson, UPDATER_PLATFORMS, DOWNLOAD_PREFIX } from "../src/latest-json.ts";

const dir = process.argv[2];
function file(name, max) {
  const path = join(dir, name);
  const stat = lstatSync(path);
  if (!stat.isFile() || !stat.size || stat.size > max) throw Error("invalid file");
  return path;
}

async function check() {
  const { version } = JSON.parse(readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
  const manifest = JSON.parse(readFileSync(file("latest.json", 1024 * 1024), "utf8"));
  if (!validateLatestJson(manifest).ok || manifest.version !== version || !/^\d+\.\d+\.\d+$/.test(version)) return "release version or manifest";
  const names = {
    "darwin-aarch64": "Braavolabs.app.tar.gz",
    "darwin-x86_64": "Braavolabs.app.tar.gz",
    "windows-x86_64": `Braavolabs_${version}_x64-setup.exe`,
    "linux-x86_64": `Braavolabs_${version}_amd64.AppImage`,
  };
  for (const platform of UPDATER_PLATFORMS) {
    const { url, signature } = manifest.platforms[platform];
    const name = names[platform];
    if (url !== DOWNLOAD_PREFIX + "v" + version + "/" + name) return "platform package mismatch";
    if (readFileSync(file(name + ".sig", 8192), "utf8").trimEnd() !== signature) return "signature sidecar mismatch";
  }
  const hashes = new Map();
  for (const line of readFileSync(file("SHA256SUMS.txt", 1024 * 1024), "utf8").split(/\r?\n/)) {
    if (!line) continue;
    const parts = /^([0-9a-fA-F]{64}) [ *]([A-Za-z0-9_.+-]+)$/.exec(line);
    if (!parts || hashes.has(parts[2])) return "invalid or duplicate checksum";
    hashes.set(parts[2], parts[1].toLowerCase());
  }
  const required = new Set([...Object.values(names), `Braavolabs_${version}_universal.dmg`, `Braavolabs_${version}_amd64.deb`]);
  if (hashes.size !== required.size) return "unexpected checksum set";
  for (const name of required) {
    if (!hashes.has(name)) return "missing checksum";
    const hash = createHash("sha256");
    for await (const bytes of createReadStream(file(name, 2 ** 31))) hash.update(bytes);
    if (hash.digest("hex") !== hashes.get(name)) return "package checksum mismatch";
  }
}

if (!dir || process.argv.length !== 3) {
  console.error("usage: verify-desktop-bundle.mjs <release-directory>");
  process.exitCode = 2;
} else {
  const error = await check().catch(() => "missing, unreadable or invalid input");
  if (error) {
    console.error("desktop bundle: " + error);
    process.exitCode = 1;
  } else console.log("desktop bundle: consistent (signature validity and notarization unverified)");
}
