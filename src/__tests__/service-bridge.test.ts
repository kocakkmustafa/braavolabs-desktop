import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

// A bounded Node fixture with synthetic files, no real daemon, socket or system service.
it("preloads the desktop bridge and gracefully shuts down only the matching synthetic CLI", () => {
  const home = mkdtempSync(join(tmpdir(), "desktop-service-"));
  try {
    const dir = join(home, ".braavo", "daemon");
    mkdirSync(dir, { recursive: true });
    const id = "a".repeat(20);
    writeFileSync(join(dir, "desktop-owner"), id);
    const source = readFileSync(
      new URL("../../src-tauri/src/service-bridge.mjs", import.meta.url),
      "utf8",
    );
    const rust = readFileSync(
      new URL("../../src-tauri/src/service.rs", import.meta.url),
      "utf8",
    );
    const init = rust.match(
      /r#"(\s*import \* as fs from 'node:fs';[\s\S]+?)"#/,
    )![1];
    const preload =
      "data:text/javascript;base64," +
      Buffer.from(source + init).toString("base64");
    const script = join(home, "synthetic.cjs");
    writeFileSync(
      script,
      `
      const fs = require("node:fs");
      if (process.env.BRAAVO_DESKTOP_LEASE) process.exit(2);
      const state = JSON.stringify({pid:process.pid,port:1000});
      fs.writeFileSync("state.json", state);
      process.once("SIGTERM", () => {
        clearInterval(loop);
        fs.unlinkSync("state.json");
        process.stdout.write("closed");
      });
      const loop = setInterval(() => {
        if (!fs.existsSync("ready-${id}")) return;
        if (fs.readFileSync("ready-${id}", "utf8") !== state) process.exit(3);
        fs.writeFileSync("stop-${id}", "");
      }, 50);
      setTimeout(() => process.exit(4), 5000).unref();
    `,
    );
    const env = {
      HOME: home,
      USERPROFILE: home,
      SystemRoot: process.env.SystemRoot,
      BRAAVO_DESKTOP_LEASE: id,
    };
    const launch = () =>
      execFileSync(
        process.execPath,
        ["--import", preload, script, "daemon", "run"],
        {
          cwd: dir,
          env,
          timeout: 8000,
          stdio: ["ignore", "pipe", "pipe"],
          encoding: "utf8",
        },
      );
    expect(launch()).toBe("closed");
    expect(readdirSync(dir)).toEqual([]);
    writeFileSync(join(dir, "desktop-owner"), id);
    writeFileSync(join(dir, "state.json"), "external");
    expect(launch).toThrow();
    expect(readFileSync(join(dir, "state.json"), "utf8")).toBe("external");
    expect(readdirSync(dir)).toEqual(["state.json"]);
    rmSync(join(dir, "state.json"));
    writeFileSync(join(dir, "desktop-owner"), id);
    writeFileSync(join(dir, "stop-" + id), "");
    expect(launch).toThrow();
    expect(readdirSync(dir)).toEqual([]);
    writeFileSync(join(dir, "desktop-owner"), "b".repeat(20));
    expect(launch).toThrow();
    expect(readdirSync(dir)).toEqual(["desktop-owner"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 20000);

it.each([true, false])(
  "self-terminates without desktop acknowledgement, handler %s",
  (listener) => {
    const source = readFileSync(
      new URL("../../src-tauri/src/service-bridge.mjs", import.meta.url),
      "utf8",
    );
    const id = "a".repeat(20);
    const ended: unknown[] = [];
    let onExit!: () => void;
    const proc = {
      pid: 25,
      once(_: string, fn: () => void) {
        onExit = fn;
      },
      listenerCount: () => Number(listener),
      exit: (code: number) => ended.push(code),
      emit: (name: string) => ended.push(name),
    };
    const files = new Map([["/desktop-owner", id]]);
    const fs = {
      unlinkSync: (p: string) => files.delete(p),
      readFileSync: (p: string) => files.get(p),
      existsSync: (p: string) => files.has(p),
      writeFileSync: (p: string, v: string) => files.set(p, v),
    };
    let tick!: () => void;
    let clock = 0;
    const install = new Function(
      source.replace("export function", "function") + "\nreturn supervise;",
    )();
    install(
      fs,
      proc,
      "",
      id,
      (fn: () => void) => {
        tick = fn;
        return { unref() {} };
      },
      () => {},
      () => clock,
    );
    files.set("/state.json", '{"pid":25}');
    tick();
    expect(ended).toEqual([]);
    clock = 18001;
    tick();
    tick();
    expect(ended).toEqual([listener ? "SIGTERM" : 1]);
    if (listener) {
      clock += 8001;
      tick();
      expect(ended).toEqual(["SIGTERM", 1]);
    }
    onExit();
    expect(files.get("/desktop-retired")).toBe(files.get("/state.json"));
    expect(files.has("/desktop-owner")).toBe(false);
  },
);
