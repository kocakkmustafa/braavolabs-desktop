// BRA-476 EK2-03. Desktop enforcement of the platform's ordered-rules verdict
// for one waiting connector card (GET /approvals/:id/ordered). The server evaluates the ordered rules on its own current
// policy version (a per-tenant epoch) and the issuer-bound authorization
// revision. The desktop never evaluates the rules itself and never relaxes
// them: two fresh reads in a row must agree, pinned revisions must still match,
// the verdict must not be weaker than the restriction it was built on, and the
// result can only tighten the local decision. Never a grant.
// The inbox asks before it sends an approval (inbox.ts), behind the flag below,
// default OFF. Turn it on only against a platform with ORDERED_RULES_READ on:
// without that no reading exists, and connector cards can only be rejected here.
import { z } from "zod";
import { apiFetch, captureSession, isCurrentSession } from "./client";
import type { Config } from "./config";
import type { Decision } from "./governance";
import { createHostFetch } from "./host-api";

export const ORDERED_RULES_FLAG_KEY = "bv.flags.orderedRules";
/** Only the literal "1" turns it on. Missing or unreadable storage = off. */
export function isOrderedRulesEnabled(): boolean {
  try {
    return globalThis.localStorage?.getItem(ORDERED_RULES_FLAG_KEY) === "1";
  } catch {
    return false;
  }
}

type FetchLike = (url: string, init?: any) => Promise<any>;
const id = z.string().regex(/^[A-Za-z0-9_:-]{1,200}$/);
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const policy = z.string().regex(/^[1-9][0-9]{0,18}$/);
// The platform's own pattern (tool-policy-config.ts), with the longer names of installs under a named profile.
const toolName = z
  .string()
  .regex(
    /^mcp_(?:p_[a-z0-9]{25}_[a-z0-9-]{3,62}_[A-Za-z0-9_.-]{1,80}|[A-Za-z0-9_.-]{1,143})$/,
  );
const effect = z.enum(["require-approval", "deny"]);
const card = {
  version: z.literal("ordered-card.v1"),
  approvalId: id,
  toolName,
};
const verdict = z.discriminatedUnion("state", [
  z.strictObject({
    ...card,
    state: z.literal("current"),
    effect,
    baseline: effect,
    restriction: effect,
    authorizationRevision: revision,
    policyRevision: policy,
  }),
  // The authority the card was asked under is gone or a different one.
  z.strictObject({
    ...card,
    state: z.literal("changed"),
    effect: z.literal("deny"),
  }),
]);
export type OrderedCard = z.infer<typeof verdict>;
export const orderedTarget = z.strictObject({ approvalId: id, toolName });
export type OrderedTarget = z.infer<typeof orderedTarget>;
type Pin = { authorizationRevision?: string; policyRevision?: string };
const OFFICIAL = "https://braavolabs.com/api/v1";
const unavailable = (): never => {
  throw new Error("Unavailable ordered verdict");
};

const strength = { "require-approval": 0, deny: 1 } as const;
/** Checked here too, not only trusted: neither the verdict nor the restriction is weaker than the floor below it. */
function keepsFloor(row: OrderedCard): boolean {
  return (
    row.state === "changed" ||
    (strength[row.effect] >= strength[row.restriction] &&
      strength[row.restriction] >= strength[row.baseline])
  );
}

/** Pure: the server verdict for a pinned target. Stale or malformed denies. */
export function enforceOrderedVerdict(
  pinned: Pin,
  fresh: unknown,
): "deny" | "require-approval" {
  const row = verdict.safeParse(fresh);
  if (!row.success || row.data.state === "changed") return "deny";
  if (!keepsFloor(row.data)) return "deny";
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
    if (!url.endsWith("/ordered")) return base(url, init);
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

const READS = 4;
/** Fresh reads of the official API until two in a row are the same, at most four: another edit of the workspace may
 * fall between two of them. Both must name the card and keep the floor. */
export async function readOrderedCard(
  cfg: Config,
  target: OrderedTarget,
  opts: { fetchImpl?: FetchLike; signal?: AbortSignal } = {},
): Promise<OrderedCard> {
  const expected = orderedTarget.parse(target);
  if (!cfg.token || cfg.apiUrl !== OFFICIAL) return unavailable();
  const base =
    opts.fetchImpl ??
    (createHostFetch(cfg.apiUrl) as FetchLike | null) ??
    (globalThis.fetch as FetchLike);
  // All reads belong to one sign-in: a logout, refresh or account switch in between refuses.
  const owner = captureSession(cfg);
  let previous: string | undefined;
  for (let n = 0; n < READS; n++) {
    const result = await apiFetch(`/approvals/${expected.approvalId}/ordered`, {
      cfg,
      raw: true,
      fetchImpl: freshFetch(base),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (!isCurrentSession(cfg, owner) || result.status !== 200)
      return unavailable();
    const row = verdict.parse(result.body);
    if (
      row.approvalId !== expected.approvalId ||
      row.toolName !== expected.toolName ||
      !keepsFloor(row)
    )
      return unavailable();
    const seen = JSON.stringify(row);
    if (seen === previous) return row;
    previous = seen;
  }
  return unavailable();
}
