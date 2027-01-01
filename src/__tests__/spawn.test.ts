import { describe, it, expect, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { LOCALES, MESSAGES, makeT } from "../i18n";
import {
  SPAWN_VENDORS,
  AGENT_TOOLS,
  LISTED_SPECS,
  VENDOR_SPECS,
  isSpawnVendor,
  knownPaths,
  buildLaunchCommand,
  spawnFallbackMessage,
  spawnRiskNote,
  createTauriSpawnProbe,
  createMemorySpawnProbe,
  type SpawnVendor,
} from "../spawn";

/** Filenames/dirs that would be OAuth token/cookie stores — rule (d): never touched. */
const TOKEN_FILE_HINTS = [".credentials", "auth.json", ".claude.json", "cookies", "/.codex/", "/.claude/", ".config/claude", ".config/codex"];
function assertNoTokenAccess(paths: string[]) {
  for (const p of paths) {
    for (const hint of TOKEN_FILE_HINTS) {
      expect(p).not.toContain(hint);
    }
  }
}

describe("isSpawnVendor / VENDOR_SPECS", () => {
  it("recognizes exactly claude and codex", () => {
    expect(SPAWN_VENDORS).toEqual(["claude", "codex"]);
    expect(isSpawnVendor("claude")).toBe(true);
    expect(isSpawnVendor("codex")).toBe(true);
    expect(isSpawnVendor("gemini")).toBe(false);
  });

  it("carries the per-vendor ToS-risk levels the blueprint mandates (rule f)", () => {
    // No promise about a provider's terms: the line only says who sets them.
    expect(VENDOR_SPECS.claude.risk).toBe("This runs the CLI you are signed in to yourself. Its provider sets the terms and can change them.");
    expect(VENDOR_SPECS.claude.risk).not.toMatch(/safe/i);
    // EK4-03: the CLI refuses a codex subscription sign-in (MAL-10), so the card may not call it safe.
    expect(VENDOR_SPECS.codex.risk).not.toContain("SAFE");
    expect(VENDOR_SPECS.codex.risk.toLowerCase()).toContain("no subscription sign-in");
    // spawnRiskNote is the single accessor the UI paints steel.
    expect(spawnRiskNote("claude")).toBe(VENDOR_SPECS.claude.risk);
    // Fallback (rule g) points at the API-key path, never a vendor OAuth flow.
    expect(VENDOR_SPECS.claude.fallback).toBe('braavo direct anthropic "<question>"');
    expect(VENDOR_SPECS.codex.fallback).toBe('braavo direct openai "<question>"');
  });
});

describe("knownPaths — neutral discovery contract (rule d)", () => {
  it("known paths are neutral bin dirs, never a vendor config/token dir", () => {
    assertNoTokenAccess([...knownPaths("claude", "/home/u"), ...knownPaths("codex", "/home/u")]);
  });

  it("every probed path ends in the bare binary name — pure executable lookups", () => {
    for (const p of [...knownPaths("claude", "/home/u"), ...knownPaths("codex", "/home/u")]) {
      expect(p).toMatch(/\/(claude|codex)$/);
    }
  });

  it("codex adds .cargo/bin (rust install prefix); claude does not", () => {
    expect(knownPaths("codex", "/home/u")).toContain("/home/u/.cargo/bin/codex");
    expect(knownPaths("claude", "/home/u").some((p) => p.includes(".cargo"))).toBe(false);
  });

  it("names the system's folders on macOS and Linux, and the person's own everywhere", () => {
    const own = ["/home/u/.local/bin/codex", "/home/u/.bun/bin/codex", "/home/u/.cargo/bin/codex"];
    expect(knownPaths("codex", "/home/u")).toEqual(["/opt/homebrew/bin/codex", "/usr/local/bin/codex", ...own]);
    expect(knownPaths("codex", "/home/u", true)).toEqual(own);
    expect(knownPaths("gemini", "C:/Users/u", true)).toEqual(["C:/Users/u/.local/bin/gemini", "C:/Users/u/.bun/bin/gemini"]);
  });
});

describe("buildLaunchCommand — argv array, no shell string (rule b)", () => {
  it("keeps args VERBATIM as an inert array (a malicious token can't break out)", () => {
    const plan = buildLaunchCommand("claude", ["-p", "hi; rm -rf /", "--model", "sonnet"]);
    expect(plan.bin).toBe("claude");
    expect(Array.isArray(plan.argv)).toBe(true);
    expect(plan.argv).toEqual(["claude", "-p", "hi; rm -rf /", "--model", "sonnet"]);
    // The dangerous-looking token stays a single element — never concatenated
    // into one shell string where it could form a command separator.
    expect(plan.argv.filter((a) => a === "hi; rm -rf /")).toHaveLength(1);
    for (const a of plan.argv) expect(typeof a).toBe("string");
  });

  it("delegates the interactive session to the proven `braavo spawn` CLI path", () => {
    const plan = buildLaunchCommand("codex", ["--dir", "/work"]);
    expect(plan.cliDelegation).toEqual(["braavo", "spawn", "codex", "--dir", "/work"]);
    expect(Array.isArray(plan.cliDelegation)).toBe(true);
  });
});

describe("spawnFallbackMessage — graceful API-key degrade (rule g)", () => {
  it("names the missing CLI and the API-key command that bypasses it", () => {
    const fb = spawnFallbackMessage("codex");
    expect(fb.notFound).toBe("codex CLI not found");
    expect(fb.useApiKey).toBe('braavo direct openai "<question>"');
    const fbc = spawnFallbackMessage("claude");
    expect(fbc.notFound).toBe("claude CLI not found");
    expect(fbc.useApiKey).toBe('braavo direct anthropic "<question>"');
  });
});

describe("createMemorySpawnProbe — non-Tauri fallback", () => {
  it("reports NOT installed by default (a webview cannot detect binaries)", async () => {
    const probe = createMemorySpawnProbe();
    const s = await probe.probe("claude");
    expect(s).toEqual({ vendor: "claude", installed: false, path: undefined, version: undefined, risk: VENDOR_SPECS.claude.risk });
  });

  it("honours injected fixtures and stamps the local risk note", async () => {
    const probe = createMemorySpawnProbe({ codex: { installed: true, path: "/opt/homebrew/bin/codex", version: "codex 1.0.0" } });
    const all = await probe.probeAll();
    const codex = all.find((s) => s.vendor === "codex")!;
    const claude = all.find((s) => s.vendor === "claude")!;
    expect(codex).toMatchObject({ installed: true, path: "/opt/homebrew/bin/codex", version: "codex 1.0.0", risk: VENDOR_SPECS.codex.risk });
    expect(claude.installed).toBe(false);
    // A fixture path must still be a neutral one (rule d).
    assertNoTokenAccess(all.map((s) => s.path ?? ""));
  });
});

describe("createTauriSpawnProbe — thin host delegation (rules b, d)", () => {
  it("invokes spawn_probe with ONLY the vendor name — never a path or token", async () => {
    const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      calls.push({ cmd, args });
      return { installed: true, path: "/opt/homebrew/bin/claude", version: "claude 1.2.3" };
    });
    const probe = createTauriSpawnProbe(invoke);
    const s = await probe.probe("claude");
    expect(s).toMatchObject({ vendor: "claude", installed: true, path: "/opt/homebrew/bin/claude", version: "claude 1.2.3", risk: VENDOR_SPECS.claude.risk });
    expect(calls).toEqual([{ cmd: "spawn_probe", args: { vendor: "claude" } }]);
    // The command boundary never carries a token/credential hint in either direction.
    for (const c of calls) {
      assertNoTokenAccess(Object.values(c.args ?? {}).map(String));
    }
    assertNoTokenAccess([s.path ?? ""]);
  });

  it("maps a not-installed host reply to the honest fallback state", async () => {
    const invoke = vi.fn(async () => ({ installed: false }));
    const probe = createTauriSpawnProbe(invoke);
    const s = await probe.probe("codex");
    expect(s.installed).toBe(false);
    expect(s.path).toBeUndefined();
    expect(s.version).toBeUndefined();
    // Risk is stamped locally — a compromised host can't inject a bogus label.
    expect(s.risk).toBe(VENDOR_SPECS.codex.risk);
  });

  it("stays 'installed' with no version when the host reports null version (rule d: never peeks at login state)", async () => {
    const invoke = vi.fn(async () => ({ installed: true, path: "/usr/local/bin/codex", version: null }));
    const probe = createTauriSpawnProbe(invoke);
    const s = await probe.probe("codex");
    expect(s.installed).toBe(true);
    expect(s.version).toBeUndefined();
    expect(s.path).toBe("/usr/local/bin/codex");
  });

  it("probeAll fans out over exactly the known vendors", async () => {
    const seen: string[] = [];
    const invoke = vi.fn(async (_cmd: string, args?: Record<string, unknown>) => {
      seen.push(String((args as { vendor: SpawnVendor }).vendor));
      return { installed: false };
    });
    const statuses = await createTauriSpawnProbe(invoke).probeAll();
    expect(statuses.map((s) => s.vendor).sort()).toEqual(["claude", "codex", "gemini"]);
    expect(seen.sort()).toEqual(["claude", "codex", "gemini"]);
  });
});

// EK4-03 / MAL-10: the desktop texts follow the CLI's sign-in table (docs/subscription-policy.md, CLI repo):
// only the plain `claude` program may use the customer's own subscription; codex needs an own key.
describe("sign-in follows the MAL-10 table", () => {
  it("offers a subscription only for claude and names the key variables for codex", () => {
    expect(VENDOR_SPECS.claude.signIn).toBe("subscription");
    expect(VENDOR_SPECS.codex.signIn).toBe("own-key");
    expect(VENDOR_SPECS.codex.keyEnv).toEqual(["OPENAI_API_KEY", "CODEX_API_KEY"]);
    for (const v of SPAWN_VENDORS) expect(VENDOR_SPECS[v].keyEnv.length).toBeGreaterThan(0);
  });

  it("has claude's risk note in every language, the English one as the vendor table words it", () => {
    expect(MESSAGES.en["laneB.risk.subscription"]).toBe(VENDOR_SPECS.claude.risk);
    for (const locale of LOCALES.filter((l) => l !== "en")) {
      expect(makeT(locale)("laneB.risk.subscription"), locale).toBe(MESSAGES[locale]["laneB.risk.subscription"]);
      expect(MESSAGES[locale]["laneB.risk.subscription"], locale).not.toBe(VENDOR_SPECS.claude.risk);
    }
  });

  it("has the sign-in lines in all 14 locales with the key placeholder kept", () => {
    const dir = join(__dirname, "..", "locales");
    const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
    expect(files).toHaveLength(14);
    for (const f of files) {
      const j = JSON.parse(readFileSync(join(dir, f), "utf8"));
      expect(j["laneB.signIn.subscription"], f).toBeTruthy();
      expect(j["laneB.signIn.ownKey"], f).toContain("{keys}");
      expect(j["laneB.signIn.ownKey"], f).toContain("braavo local"); // a local model is its own command
      expect(j["laneB.signIn.keptKey"], f).toContain("{file}");
      expect(j["settings.vendorCliSub"], f).toMatch(/codex.*API/); // codex: never "your own subscription"
      expect(j["panel.workerHire"], f).not.toContain("Codex"); // cannot be hired yet
    }
  });
});

// AJS-07: the list of the person's agent tools names more than this app starts.
describe("listed tools are shown, never started", () => {
  it("lists claude, codex and gemini, and starts only the first two", () => {
    expect(AGENT_TOOLS).toEqual(["claude", "codex", "gemini"]);
    expect(SPAWN_VENDORS).toEqual(["claude", "codex"]);
    expect(isSpawnVendor("gemini")).toBe(false);
    expect(LISTED_SPECS.gemini.keyEnv).toEqual(["GEMINI_API_KEY", "GOOGLE_API_KEY"]);
  });

  it("asks the host about every listed tool by name, with no risk note for one it does not start", async () => {
    const calls: unknown[] = [];
    const all = await createTauriSpawnProbe(async (_cmd, args) => { calls.push(args); return { installed: true }; }).probeAll();
    expect(calls).toEqual([{ vendor: "claude" }, { vendor: "codex" }, { vendor: "gemini" }]);
    expect(all.map(s => [s.vendor, s.risk === ""])).toEqual([["claude", false], ["codex", false], ["gemini", true]]);
    expect((await createMemorySpawnProbe().probeAll()).map(s => s.vendor)).toEqual(["claude", "codex", "gemini"]);
  });

  it("looks for a listed tool in neutral bin dirs only", () => {
    const paths = knownPaths("gemini", "/home/u");
    assertNoTokenAccess(paths);
    for (const p of paths) expect(p).toMatch(/\/gemini$/);
    expect(paths.join(" ")).not.toContain(".gemini");
  });

  it("has the listed-tool lines in all 14 locales with their placeholders", () => {
    const dir = join(__dirname, "..", "locales");
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
      const j = JSON.parse(readFileSync(join(dir, f), "utf8"));
      expect(j["laneB.signIn.keyOnly"], f).toContain("{keys}");
      expect(j["laneB.notStartedHere"], f).toContain("{page}");
    }
  });
});
