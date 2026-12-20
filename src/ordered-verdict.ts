// BRA-476 EK2-03. Desktop enforcement of the platform's ordered-rules verdict
// for one MCP tool. The server evaluates the ordered rules on its own current
// policy version (a per-tenant epoch) and the issuer-bound authorization
// revision. The desktop never evaluates the rules itself and never relaxes
// them: two fresh reads must agree, pinned revisions must still match, and the
// result can only tighten the local governance decision. Never a grant.
// OFF: no renderer surface calls this yet.
import { z } from "zod";
import { apiFetch, captureSession, isCurrentSession } from "./client";
import type { Config } from "./config";
import type { Decision } from "./governance";
import { createHostFetch } from "./host-api";

type FetchLike = (url: string, init?: any) => Promise<any>;
const id = z.string().regex(/^[A-Za-z0-9_:-]{1,200}$/);
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const policy = z.string().regex(/^[1-9][0-9]{0,18}$/);
const scope = {
  tenantId: id,
  accountId: id,
  companyId: id,
  agentId: id,
  installationId: id,
  toolName: z
    .string()
    .max(147)
    .regex(/^mcp_[a-z0-9][a-z0-9-]{1,60}[a-z0-9]_[A-Za-z0-9_.-]+$/),
};
const verdict = z.strictObject({
  version: z.literal("ordered-verdict.v1"),
  ...scope,
  authorizationRevision: revision,
  policyRevision: policy,
  effect: z.enum(["require-approval", "deny"]),
});
export type OrderedVerdict = z.infer<typeof verdict>;
export const orderedTarget = z.strictObject({
  ...scope,
  expectedRevision: revision.optional(),
  expectedPolicy: policy.optional(),
});
export type OrderedTarget = z.infer<typeof orderedTarget>;
type Pin = { authorizationRevision?: string; policyRevision?: string };
const OFFICIAL = "https://braavolabs.com/api/v1";
const unavailable = (): never => {
  throw new Error("Unavailable ordered verdict");
};

/** Pure: the server verdict for a pinned target. Stale or malformed denies. */
export function enforceOrderedVerdict(
  pinned: Pin,
  fresh: unknown,
): "deny" | "require-approval" {
  const row = verdict.safeParse(fresh);
  if (!row.success) return "deny";
  if (
    (pinned.authorizationRevision !== undefined &&
      pinned.authorizationRevision !== row.data.authorizationRevision) ||
    (pinned.policyRevision !== undefined &&
      pinned.policyRevision !== row.data.policyRevision)
  ) {
    return "deny";
  }
  return row.data.effect;
}

/** The stricter of the local governance decision and the platform verdict.
 * A platform tool never auto-runs: inherit stays an approval, never an allow. */
export function governOrderedTool(
  local: Decision,
  pinned: Pin,
  fresh: unknown,
): Decision {
  const platform = enforceOrderedVerdict(pinned, fresh);
  return local === "deny" || platform === "deny" ? "deny" : "require-approval";
}

// A fresh, private, exactly-shaped body. Anything else becomes a 502.
function freshFetch(base: FetchLike): FetchLike {
  return async (url, init) => {
    // Only the verdict read is filtered: a sign-in refresh keeps its own response.
    if (!url.includes("/marketplace/tool-authority/ordered?")) return base(url, init);
    const response = await base(url, { ...init, cache: "no-store" });
    const header = (name: string) => response?.headers?.get?.(name) ?? null;
    const cache = header("cache-control")
      ?.toLowerCase()
      .split(",")
      .map((s: string) => s.trim());
    const age = header("age");
    const refuse = () =>
      new Response("{}", { status: response?.status === 401 ? 401 : 502 });
    if (
      response?.status !== 200 ||
      response.redirected ||
      (age !== null && age !== "0") ||
      cache?.length !== 2 ||
      !cache.includes("private") ||
      !cache.includes("no-store") ||
      header("content-type")?.split(";")[0].trim().toLowerCase() !==
        "application/json" ||
      typeof response.text !== "function"
    ) {
      return refuse();
    }
    const text: string = await response.text();
    if (text.length > 4096) return refuse();
    const parsed = verdict.safeParse(JSON.parse(text));
    const keys = text.match(/"(?:[^"\\]|\\.)*"\s*:/g);
    if (!parsed.success || keys?.length !== Object.keys(parsed.data).length)
      return refuse();
    return new Response(JSON.stringify(parsed.data), { status: 200 });
  };
}

/** Two fresh reads of the official API. Both must name the target and agree
 * on both revisions and the effect, and match any pin. */
export async function readOrderedVerdict(
  cfg: Config,
  target: OrderedTarget,
  opts: { fetchImpl?: FetchLike } = {},
): Promise<OrderedVerdict & { authorized: false }> {
  const { expectedRevision, expectedPolicy, ...expected } =
    orderedTarget.parse(target);
  if (!cfg.token || cfg.apiUrl !== OFFICIAL) return unavailable();
  const { companyId, agentId, installationId, toolName } = expected;
  const query = new URLSearchParams({
    companyId,
    agentId,
    installationId,
    toolName,
  });
  const base =
    opts.fetchImpl ??
    (createHostFetch(cfg.apiUrl) as FetchLike | null) ??
    (globalThis.fetch as FetchLike);
  const read = async () => {
    const result = await apiFetch(
      `/marketplace/tool-authority/ordered?${query}`,
      {
        cfg,
        raw: true,
        fetchImpl: freshFetch(base),
      },
    );
    if (result.status !== 200) return unavailable();
    const row = verdict.parse(result.body);
    if (
      Object.entries(expected).some(
        ([key, value]) => row[key as keyof typeof expected] !== value,
      ) ||
      enforceOrderedVerdict(
        {
          authorizationRevision: expectedRevision,
          policyRevision: expectedPolicy,
        },
        row,
      ) !== row.effect
    ) {
      unavailable();
    }
    return row;
  };
  // Both reads belong to one sign-in: a logout, refresh or account switch in between refuses.
  const owner = captureSession(cfg);
  const first = await read();
  const last = await read();
  if (!isCurrentSession(cfg, owner)) unavailable();
  if (
    last.authorizationRevision !== first.authorizationRevision ||
    last.policyRevision !== first.policyRevision ||
    last.effect !== first.effect
  ) {
    unavailable();
  }
  return { ...last, authorized: false };
}
