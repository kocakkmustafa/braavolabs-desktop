import { inspectTeamFile } from "./team-file";
import { z } from "zod";
import { capNeedsManual, portableJobConfig } from "./playbook-cap";
import { apiFetch, captureSession, isCurrentSession } from "./client";
import type { Config } from "./config";
import { createLibraryFetch } from "./host-api";
import { withinRequestBudget } from "./request-budget";

const root = "/marketplace/templates";
const id = z.string().regex(/^[A-Za-z0-9_:-]{1,200}$/);
const slug = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{1,60}[a-z0-9]$/)
  .refine((s) => s !== "my-installs");
const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((s) => s.trim() === s && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s));
const label = text(120);
const version = z
  .string()
  .max(48)
  .regex(/^\d+\.\d+\.\d+$/);
const date = z.string().datetime();
const identity = z.object({
  id,
  role: z.enum(["ADMIN", "OWNER", "MEMBER"]),
  tenant: z.object({ id, name: label }),
  emailVerifiedAt: date.nullable(),
});
const company = z.object({ tenantId: id, id, name: label, updatedAt: date });
const history = z
  .array(
    z.object({
      tenantId: id,
      createdAt: date,
      installedCompanyId: id.nullable(),
      template: z.object({ slug, name: label, vendor: label }),
    }),
  )
  .max(1000);
const publication = z
  .object({
    op: z.literal("publish"),
    slug,
    version,
    name: label,
    vendor: label,
    description: text(4000),
    visibility: z.enum(["PRIVATE", "PUBLIC"]),
    sourceCompanyId: id,
  })
  .strict();
const input = z.discriminatedUnion("op", [
  publication,
  z.object({ op: z.literal("install"), slug }).strict(),
  z
    .object({
      op: z.literal("rate"),
      slug,
      rating: z.number().int().min(1).max(5),
      review: text(2000).optional(),
    })
    .strict(),
  z.object({ op: z.literal("review"), slug }).strict(),
]);
// Match only the portable projection, never an executable definition,
// credential, memory seed, live trigger or opaque provider configuration.
// The one setting that travels is the limit of a playbook.
const tool = z.union([
  text(128),
  z
    .object({
      name: text(128).optional(),
      connector: text(128).optional(),
      scopes: z.array(text(160)).max(100).optional(),
    })
    .strict(),
]);
const portableRole = label
  .max(64)
  .regex(/^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_.-]*$/u);
const step = z
  .object({
    name: label,
    agentRole: portableRole,
    order: z.number(),
    config: z
      .object({
        needsApproval: z.boolean().optional(),
        risk: z.enum(["low", "medium", "high"]).optional(),
      })
      .strict()
      .nullish(),
  })
  .strict();
const primitives = z.array(text(80)).max(128);
const snapshot = z
  .object({
    name: label,
    description: text(4000).nullable(),
    primitives,
    agents: z
      .array(
        z
          .object({
            handle: text(256),
            name: label,
            role: portableRole,
            systemPrompt: z.literal("[redacted]"),
            model: text(128),
            maxTokens: z.number().int().positive(),
            tools: z.array(tool).max(256),
          })
          .strict(),
      )
      .max(100),
    pipelines: z
      .array(
        z
          .object({
            name: label,
            description: text(4000).optional(),
            trigger: z.enum(["MANUAL", "SCHEDULED", "WEBHOOK", "EVENT"]),
            schedule: text(160).optional(),
            pipelineType: z.enum(["SEQUENTIAL", "HIERARCHICAL"]),
            managerAgentHandle: text(256).optional(),
            maxDelegationDepth: z.number().int().min(0).max(10),
            steps: z.array(step).max(256),
            config: portableJobConfig,
          })
          .strict()
          .refine(capNeedsManual),
      )
      .max(100),
    memorySeeds: z.array(z.never()).max(0),
  })
  .strict()
  .refine(({ agents, pipelines }) => {
    const handles = new Set(agents.map((agent) => agent.handle));
    if (handles.size !== agents.length) return false;
    return pipelines.every(({ pipelineType, managerAgentHandle, steps }) => {
      if (
        managerAgentHandle
          ? !handles.has(managerAgentHandle)
          : pipelineType === "HIERARCHICAL"
      )
        return false;
      // Match the executor's role prefix and name fallback.
      return steps.every(({ agentRole }) => {
        const target = agentRole.toLowerCase();
        return agents.some(
          ({ role, name }) =>
            role.toLowerCase().startsWith(target) ||
            target.includes(name.toLowerCase()),
        );
      });
    });
  });
const pending = z.object({
  snapshotSchemaVersion: z.literal(1).optional(),
  id,
  slug,
  name: label,
  vendor: label,
  description: text(4000),
  version,
  updatedAt: date,
  visibility: z.literal("PUBLIC"),
  isApproved: z.literal(false),
  pricing: z.literal("FREE"),
  // #636 strips publisher identity. Only the moderator endpoint can prove independence.
  publisherTenantId: z.never().optional(),
  snapshot,
  primitives,
  iconUrl: text(500).nullable(),
  screenshotUrls: z.array(text(500)).max(5),
});
const success = z.object({ success: z.literal(true) }).strict();
const installed = z
  .object({
    companyId: id,
    slug: text(256),
    setupRequired: z
      .object({ prompts: z.boolean(), reviewBindings: z.literal(true) })
      .strict(),
  })
  .strict();
const published = z
  .object({
    id,
    slug,
    version,
    isApproved: z.boolean(),
    pendingReview: z.boolean(),
  })
  .strict();
export type LibraryInput = z.infer<typeof input>;

function check(value: unknown): asserts value {
  if (!value) throw Error("Library unavailable");
}
function same(a: unknown, b: unknown) {
  check(JSON.stringify(a) === JSON.stringify(b));
}

export async function openLibrary(
  cfg: Config,
  signal: AbortSignal,
  current: () => boolean,
  injected?: Awaited<ReturnType<typeof createLibraryFetch>>,
) {
  const owner = captureSession(cfg);
  const transport =
    injected === undefined ? await createLibraryFetch(cfg.apiUrl) : injected;
  check(
    transport && owner.token && new URL(owner.apiUrl).protocol === "https:",
  );
  const live = () =>
    check(current() && isCurrentSession(cfg, owner) && !signal.aborted);
  const request = async (path: string, body?: unknown, expected = 200) => {
    live();
    const reply = await withinRequestBudget(
      (bounded) =>
        apiFetch(path, {
          cfg,
          fetchImpl: transport,
          signal: bounded,
          raw: true,
          method: body === undefined ? "GET" : "POST",
          body,
        }),
      { signal, timeoutMs: 15000 },
    );
    live();
    check(reply.status === expected);
    return reply.body as unknown;
  };
  const profile = async () => identity.parse(await request("/users/me"));
  const actor = await profile();
  const manage = actor.role === "ADMIN" || actor.role === "OWNER";
  const verified = actor.emailVerifiedAt !== null;
  const assertActor = async () => same(actor, await profile());
  const sources = async () => {
    check(manage);
    const rows = z
      .array(company)
      .max(1000)
      .parse(await request("/companies"));
    check(
      rows.every((r) => r.tenantId === actor.tenant.id) &&
        new Set(rows.map((r) => r.id)).size === rows.length,
    );
    return rows;
  };
  let available: z.infer<typeof company>[] = [];
  let revision = 0;
  const readReview = async (key: string) => {
    check(verified);
    const data = pending.parse(await request(root + "/" + key + "/review"));
    check(data.slug === key && JSON.stringify(data).length <= 100000);
    return data;
  };
  return {
    manage,
    verified,
    tenant: actor.tenant.name,
    async exportFile(sourceCompanyId: string) {
      const ticket = ++revision;
      check(manage);
      const source = available.find(row => row.id === sourceCompanyId);
      check(source);
      await assertActor();
      same(source, (await sources()).find(row => row.id === sourceCompanyId));
      check(ticket === revision);
      const result = await request(root + "/file/export", { sourceCompanyId });
      await assertActor();
      check(ticket === revision);
      return inspectTeamFile(z.object({ file: z.string() }).strict().parse(result).file);
    },
    async importFile(file: string) {
      const ticket = ++revision;
      check(manage);
      inspectTeamFile(file);
      await assertActor();
      check(ticket === revision);
      const result = await request(root + "/file/import", { file, confirm: true }, 201);
      check(ticket === revision);
      return installed.extend({ status: z.literal("DRAFT") }).parse(result);
    },
    async history() {
      check(manage);
      await assertActor();
      const rows = history.parse(await request(root + "/my-installs"));
      check(rows.every((r) => r.tenantId === actor.tenant.id));
      await assertActor();
      return rows;
    },
    async companies() {
      check(manage);
      await assertActor();
      const rows = await sources();
      await assertActor();
      available = rows;
      return rows.map(({ id, name }) => ({ id, name }));
    },
    async prepare(raw: LibraryInput) {
      const ticket = ++revision;
      const spec = input.parse(raw);
      check(spec.op === "review" ? verified : manage);
      await assertActor();
      const reviewed =
        spec.op === "review" ? await readReview(spec.slug) : undefined;
      const source =
        spec.op === "publish"
          ? available.find((row) => row.id === spec.sourceCompanyId)
          : undefined;
      if (spec.op === "publish") check(source);
      if (reviewed) await assertActor();
      live();
      check(ticket === revision);
      const preview = JSON.stringify(
        reviewed ?? { ...spec, source: source?.name },
        null,
        2,
      );
      return {
        preview,
        confirm: async () => {
          live();
          check(ticket === revision);
          const spent = ++revision;
          await assertActor();
          if (reviewed) same(reviewed, await readReview(spec.slug));
          if (source)
            same(
              source,
              (await sources()).find((row) => row.id === source.id),
            );
          if (reviewed || source) await assertActor();
          live();
          check(spent === revision);
          const path = root + "/" + spec.slug;
          const write = async (url: string, body: unknown, expected = 200) => {
            const result = await request(url, body, expected);
            live();
            check(spent === revision);
            return result;
          };
          switch (spec.op) {
            case "review": {
              check(reviewed);
              success.parse(
                await write(path + "/approve", {
                  id: reviewed.id,
                  updatedAt: reviewed.updatedAt,
                }),
              );
              return "approved" as const;
            }
            case "publish": {
              const { op: _, ...fields } = spec;
              const result = published.parse(
                await write(root + "/publish", {
                  ...fields,
                  pricing: "FREE",
                }),
              );
              const publicRequest = spec.visibility === "PUBLIC";
              check(
                result.slug === spec.slug &&
                  result.version === spec.version &&
                  result.pendingReview === publicRequest &&
                  result.isApproved !== publicRequest,
              );
              return publicRequest
                ? ("pending" as const)
                : ("private" as const);
            }
            case "rate": {
              const { rating, review } = spec;
              success.parse(await write(path + "/rate", { rating, review }));
              return "rated" as const;
            }
            case "install": {
              installed.parse(await write(path + "/install", {}, 201));
              return "draft" as const;
            }
          }
        },
      };
    },
  };
}
