// EK3-02. Read the platform's shared policy for the connector tools a package
// asks for, before anything is installed. The platform answers each tool from
// the trusted organization authority it reads itself (ENT-01, ONY-06); the app
// sends only ids the person typed, never an account or grant. The answer is a
// restriction preview: it can narrow access, it is never a grant. Keep the
// contract identical to the CLI's src/forge/bundle-policy.ts.
import { z } from "zod";
import { apiFetch, captureSession, isCurrentSession } from "./client";
import type { Config } from "./config";
import { getLocale, makeT } from "./i18n";
import { createHostFetch, createLibraryFetch } from "./host-api";

type FetchLike = (url: string, init?: any) => Promise<any>;
const id = z.string().regex(/^[A-Za-z0-9_:-]{1,200}$/);
export const policyTarget = z.strictObject({ companyId: id, agentId: id, installationId: id });
const OFFICIAL = "https://braavolabs.com/api/v1";
export const policyRevision = z.string().regex(/^[a-f0-9]{64}$/);
const TOOL = /^mcp_[A-Za-z0-9_.-]{1,143}$/;
const MAX_TOOLS = 20;
const answer = z.strictObject({
  toolName: z.string(),
  effective: z.enum(["require-approval", "deny"]),
  previewOnly: z.literal(true),
  revision: policyRevision.nullable(),
}).refine(row => row.effective === "deny" || row.revision !== null);

type Connector = { provider: string; scopes: string[] };
type PolicyTool = {
  toolName: string; provider: string; scope: string; effective: "require-approval" | "deny"; revision: string | null;
};
export type BundlePolicy =
  | { source: "platform"; status: "available"; tools: PolicyTool[]; unchecked: number; revision: string; authorized: false }
  | { source: "platform"; status: "changed"; tools: []; unchecked: number; expected: string; revision: string; authorized: false }
  | { source: "platform"; status: "unavailable"; tools: []; unchecked: number; authorized: false };

export const unavailablePolicy = (unchecked = 0): BundlePolicy => ({
  source: "platform", status: "unavailable", tools: [], unchecked, authorized: false,
});

// The platform names a connector tool mcp_<provider>_<scope> and splits at the
// first underscore, so a provider containing one cannot be asked about.
const toolFor = (row: Connector, scope: string) =>
  /^[A-Za-z0-9.-]+$/.test(row.provider) && row.provider !== "p" && TOOL.test(`mcp_${row.provider}_${scope}`)
    ? `mcp_${row.provider}_${scope}` : undefined;

// A fresh, private, exactly-shaped body. Anything else becomes a 502.
function freshFetch(base: FetchLike): FetchLike {
  return async (url, init) => {
    if (!url.includes("/micro-app/policy")) return base(url, init);
    const response = await base(url, { ...init, cache: "no-store" });
    const header = (name: string) => response?.headers?.get?.(name) ?? null;
    const cache = header("cache-control")?.toLowerCase().split(",").map((s: string) => s.trim());
    const age = header("age");
    const refuse = () => new Response("{}", { status: response?.status === 401 ? 401 : 502 });
    if (response?.status !== 200 || response.redirected || (age !== null && age !== "0") ||
        !cache?.includes("private") || !cache.includes("no-store") ||
        header("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json" ||
        typeof response.text !== "function") return refuse();
    const text: string = await response.text();
    if (text.length > 2048) return refuse();
    const parsed = answer.safeParse(JSON.parse(text));
    if (!parsed.success || text.match(/"(?:[^"\\]|\\.)*"\s*:/g)?.length !== Object.keys(parsed.data).length) return refuse();
    return new Response(JSON.stringify(parsed.data), { status: 200 });
  };
}

// One revision for the whole answer: the target, every requested scope (also the
// ones that were not checked) and the authority revision behind each verdict.
// CLI and desktop compute the same value from the same answers.
async function packageRevision(
  target: z.infer<typeof policyTarget>, rows: { provider: string; scope: string; tool?: PolicyTool }[],
): Promise<string> {
  const text = JSON.stringify(["bundle-policy.v1", target.companyId, target.agentId, target.installationId,
    rows.map(row => [row.provider, row.scope, row.tool?.effective ?? null, row.tool?.revision ?? null])]);
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
}

export async function readBundlePolicy(
  cfg: Config,
  manifestText: string,
  target: z.infer<typeof policyTarget>,
  connectors: Connector[],
  opts: { fetchImpl?: FetchLike; expected?: string } = {},
): Promise<BundlePolicy> {
  const { companyId, agentId, installationId } = policyTarget.parse(target);
  const rows = connectors.flatMap(row => row.scopes.map(scope => ({ row, scope, toolName: toolFor(row, scope) })));
  const asked = rows.filter((r): r is typeof r & { toolName: string } => r.toolName !== undefined).slice(0, MAX_TOOLS);
  const unchecked = rows.length - asked.length;
  if (!cfg.token || cfg.apiUrl !== OFFICIAL || !asked.length) return unavailablePolicy(rows.length);
  // Pin the native session epoch like the other account reads; a browser build falls back to plain fetch.
  const base = opts.fetchImpl ?? ((await createLibraryFetch(cfg.apiUrl).catch(() => null)) as FetchLike | null) ??
    (createHostFetch(cfg.apiUrl) as FetchLike | null) ?? (globalThis.fetch as FetchLike);
  const manifest = JSON.parse(manifestText);
  const owner = captureSession(cfg);
  const ask = async () => {
    const tools: PolicyTool[] = [];
    for (const { row, scope, toolName } of asked) {
      const result = await apiFetch(`/export/${encodeURIComponent(companyId)}/micro-app/policy`, {
        cfg, method: "POST", raw: true, fetchImpl: freshFetch(base),
        body: { manifest, agentId, installationId, toolName },
      });
      // One sign-in for every read: a logout, refresh or account switch refuses.
      const verdict = isCurrentSession(cfg, owner) && result.status === 200 ? answer.parse(result.body) : undefined;
      if (verdict?.toolName !== toolName) throw new Error("Unavailable policy");
      tools.push({ toolName, provider: row.provider, scope, effective: verdict.effective, revision: verdict.revision });
    }
    return tools;
  };
  const revisionOf = (tools: PolicyTool[]) => packageRevision({ companyId, agentId, installationId }, rows.map(
    ({ row, scope, toolName }) => ({ provider: row.provider, scope, tool: tools.find(tool => tool.toolName === toolName) })));
  try {
    const tools = await ask();
    const revision = await revisionOf(tools);
    // Several tools are several reads: only an unchanged second pass shows they belong together.
    if (tools.length > 1 && await revisionOf(await ask()) !== revision) return unavailablePolicy(rows.length);
    if (opts.expected !== undefined && opts.expected !== revision) {
      return { source: "platform", status: "changed", tools: [], unchecked: rows.length, expected: opts.expected, revision, authorized: false };
    }
    return { source: "platform", status: "available", tools, unchecked, revision, authorized: false };
  } catch {
    return unavailablePolicy(rows.length);
  }
}

export function policySummary(policy: BundlePolicy, tr: boolean) {
  const label = (v: string) => v === "deny" ? (tr ? "Engelli" : "Blocked") : (tr ? "Onay gerekir" : "Approval required");
  if (policy.status === "unavailable") {
    return tr ? "Ortak politika · Okunamadı. Hiçbir araç için erişim doğrulanmadı."
      : "Shared policy · Could not be read. No tool access verified.";
  }
  const t = makeT(getLocale());
  if (policy.status === "changed") return t("bundlePolicy.changed", { expected: policy.expected, revision: policy.revision });
  const lines = [tr
    ? "Ortak politika · Platformun kuruluş yetkisinden okunan kısıtlama. İzin vermez. Kurulum kapalı."
    : "Shared policy · Restriction read from the platform's organization authority. Grants nothing. Installation disabled."];
  for (const row of policy.tools) lines.push(`  ${row.provider} · ${row.scope} · ${label(row.effective)}`);
  if (policy.unchecked) lines.push(tr ? `  Sorulmayan araç · ${policy.unchecked}` : `  Tools not checked · ${policy.unchecked}`);
  lines.push("  " + t("bundlePolicy.revision", { revision: policy.revision }));
  return lines.join("\n");
}
