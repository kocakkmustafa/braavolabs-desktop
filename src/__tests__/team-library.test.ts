import { expect, it } from "vitest";
import { invalidateSession } from "../client";
import { createHostFetch, createLibraryFetch } from "../host-api";
import { openLibrary, type LibraryInput } from "../team-library";
const base = "/marketplace/templates";
const slug = "team-book";
const date = "2026-12-18T10:00:00.000Z";
const publish = {
  op: "publish",
  slug,
  version: "1.0.0",
  sourceCompanyId: "co",
  name: "Book",
  description: "Safe",
  vendor: "Team",
  visibility: "PRIVATE",
} as const;
const history = {
  tenantId: "a",
  createdAt: date,
  installedCompanyId: "co",
  template: { slug, name: "Book", vendor: "Team", iconUrl: "do-not-load" },
  stripePaymentIntentId: "do-not-render",
};
const pending = {
  slug,
  version: "1.0.0",
  name: "Book",
  description: "Safe",
  vendor: "Team",
  visibility: "PUBLIC",
  isApproved: false,
  updatedAt: date,
  id: "rev",
  pricing: "FREE",
  primitives: [],
  iconUrl: null,
  screenshotUrls: [],
  snapshot: {
    name: "Book",
    description: null,
    primitives: [],
    agents: [
      {
        handle: "agent-1",
        name: "Agent-1",
        role: "writer",
        systemPrompt: "[redacted]",
        model: "local",
        maxTokens: 64,
        tools: [],
      },
    ],
    pipelines: [],
    memorySeeds: [],
  },
};
type Call = { method: string; path: string; auth: boolean; body?: unknown };
function fixture(role = "ADMIN") {
  const cfg = {
    apiUrl: "https://example.invalid/api/v1",
    token: "mock",
    refreshToken: "mock-refresh",
  };
  const controller = new AbortController();
  const profile = {
    id: "u",
    role,
    emailVerifiedAt: date as string | null,
    tenant: { id: "a", name: "Team" },
  };
  const rows = [structuredClone(history)];
  const companies = [
    { tenantId: "a", id: "co", name: "Source", updatedAt: date },
  ];
  const review = structuredClone(pending);
  const calls: Call[] = [];
  const server = {
    status: 200,
    reviewStatus: 200,
    wait: async () => {},
    waitPost: async () => {},
    post: { success: true } as unknown,
  };
  const transport = createHostFetch(cfg.apiUrl, {
    invoke: async (cmd, args) => {
      if (cmd === "api_cancel") return;
      const req = args!.req as Call;
      calls.push(req);
      if (!req.auth) throw Error();
      const respond = (body: unknown, status = 200) => ({
        body: JSON.stringify(body),
        status,
        headers: {},
        statusText: "",
      });
      if (req.method === "POST") {
        await server.waitPost();
        return respond(server.post, server.status);
      }
      if (req.path === "/users/me") {
        await server.wait();
        return respond(profile);
      }
      if (req.path === "/companies") return respond(companies);
      if (req.path === base + "/my-installs") return respond(rows);
      if (req.path === base + "/" + slug + "/review")
        return respond(review, server.reviewStatus);
      throw Error();
    },
  });
  return {
    open: () => openLibrary(cfg, controller.signal, () => true, transport),
    profile,
    companies,
    review,
    rows,
    server,
    cfg,
    controller,
    calls,
    writes: () =>
      calls
        .filter((r) => r.method === "POST")
        .map(({ method, path, auth, body }) => ({ method, path, auth, body })),
  };
}

it.each(["ADMIN", "OWNER"])(
  "projects tenant history and creates only free setup-required drafts for %s",
  async (role) => {
    const f = fixture(role),
      lib = await f.open();
    expect(JSON.stringify(await lib.history())).not.toContain("do-not");
    f.server.post = {
      companyId: "clone",
      slug: "draft-x",
      setupRequired: { prompts: true, reviewBindings: true },
    };
    f.server.status = 201;
    const draft = await lib.prepare({ op: "install", slug });
    expect(f.writes()).toEqual([]);
    expect(await draft.confirm()).toBe("draft");
    await expect(draft.confirm()).rejects.toThrow();
    expect(f.writes()).toEqual([
      {
        method: "POST",
        path: base + "/" + slug + "/install",
        auth: true,
        body: {},
      },
    ]);
  },
);

it("only permits a tenant-scoped rating, never arbitrary write fields", async () => {
  const f = fixture(),
    lib = await f.open();
  const action = await lib.prepare({
    op: "rate",
    slug,
    rating: 4,
    review: "Helpful",
  });
  expect(await action.confirm()).toBe("rated");
  expect(f.writes()[0]).toMatchObject({
    path: base + "/" + slug + "/rate",
    body: { rating: 4, review: "Helpful" },
  });
  for (const data of [
    { op: "install", slug: "../other" },
    { op: "install", slug, tenantId: "b" },
    { op: "rate", rating: 6, slug },
    { ...publish, pricing: "PAID" },
    { ...publish, tools: ["exec"] },
    { ...publish, visibility: "UNLISTED" },
    { op: "install", slug, enabled: true },
  ])
    await expect(lib.prepare(data as LibraryInput)).rejects.toThrow();
  expect(f.writes()).toHaveLength(1);
});

it.each(["PRIVATE", "PUBLIC"] as const)(
  "publishes the selected tenant company with %s visibility only after confirmation",
  async (visibility) => {
    const f = fixture(),
      lib = await f.open();
    await lib.companies();
    const action = await lib.prepare({ ...publish, visibility });
    f.server.post = {
      slug,
      id: "template",
      version: "1.0.0",
      pendingReview: visibility === "PUBLIC",
      isApproved: visibility === "PRIVATE",
    };
    expect(await action.confirm()).toBe(
      visibility === "PUBLIC" ? "pending" : "private",
    );
    expect(f.writes()[0].body).toEqual({
      slug,
      sourceCompanyId: "co",
      name: "Book",
      version: "1.0.0",
      vendor: "Team",
      description: "Safe",
      pricing: "FREE",
      visibility,
    });
  },
);

it("rejects cross-tenant history, source swaps and company changes", async () => {
  const f = fixture(),
    lib = await f.open();
  f.rows[0].tenantId = "b";
  await expect(lib.history()).rejects.toThrow();
  await lib.companies();
  await expect(
    lib.prepare({ ...publish, sourceCompanyId: "foreign" }),
  ).rejects.toThrow();
  const action = await lib.prepare(publish);
  f.companies[0].updatedAt = "2026-12-18T11:00:00Z";
  await expect(action.confirm()).rejects.toThrow();
  f.companies[0].tenantId = "b";
  await expect(lib.companies()).rejects.toThrow();
  expect(f.writes()).toEqual([]);
});

it("does not equate verified email or company membership with tenant management", async () => {
  const f = fixture("MEMBER"),
    lib = await f.open();
  await expect(lib.history()).rejects.toThrow();
  await expect(lib.companies()).rejects.toThrow();
  for (const spec of [
    publish,
    { op: "install", slug },
    { op: "rate", rating: 4, slug },
  ] as const)
    await expect(lib.prepare(spec)).rejects.toThrow();
  expect(f.calls.map((c) => c.path)).toEqual(["/users/me"]);
});

it("requires independent server review even for an owner", async () => {
  for (const status of [403, 404]) {
    const f = fixture("OWNER"),
      lib = await f.open();
    f.server.reviewStatus = status;
    await expect(lib.prepare({ op: "review", slug })).rejects.toThrow();
    expect(f.writes()).toEqual([]);
  }
  const f = fixture("OWNER");
  f.profile.emailVerifiedAt = null;
  await expect(
    (await f.open()).prepare({ op: "review", slug }),
  ).rejects.toThrow();
  expect(f.calls).toHaveLength(1);
});

it("requires the exact pending revision and sends only the moderator receipt", async () => {
  const f = fixture("MEMBER"),
    lib = await f.open();
  const action = await lib.prepare({ op: "review", slug });
  expect(action.preview).toContain("writer");
  expect(await action.confirm()).toBe("approved");
  expect(f.calls.filter((c) => c.path.endsWith("/review"))).toHaveLength(2);
  expect(f.writes()).toEqual([
    {
      path: base + "/" + slug + "/approve",
      method: "POST",
      auth: true,
      body: { id: "rev", updatedAt: date },
    },
  ]);
});

it.each([
  "id",
  "time",
  "content",
  "public",
  "secret",
  "sameTenant",
  "role",
  "tenant",
  "account",
  "session",
  "cancel",
  "replace",
  "revoke",
])("blocks stale or unsafe review on %s", async (reason) => {
  const f = fixture(),
    lib = await f.open();
  const action = await lib.prepare({ op: "review", slug });
  switch (reason) {
    case "id":
      f.review.id = "changed";
      break;
    case "time":
      f.review.updatedAt = "2026-12-18T10:01:00Z";
      break;
    case "content":
      f.review.snapshot.agents[0].role = "other";
      break;
    case "public":
      f.review.isApproved = true;
      break;
    case "secret":
      f.review.snapshot.agents[0].systemPrompt = "private";
      break;
    case "sameTenant":
      Object.assign(f.review, { publisherTenantId: "a" });
      break;
    case "role":
      f.profile.role = "MEMBER";
      break;
    case "tenant":
      f.profile.tenant.id = "b";
      break;
    case "account":
      f.profile.id = "new";
      break;
    case "session":
      invalidateSession(f.cfg);
      break;
    case "cancel":
      f.controller.abort();
      break;
    case "replace":
      await lib.prepare({ op: "install", slug });
      break;
    case "revoke":
      f.server.reviewStatus = 403;
      break;
  }
  await expect(action.confirm()).rejects.toThrow();
  expect(f.writes()).toEqual([]);
});

it.each([401, 403, 404, 409, 503])(
  "consumes a denied confirmation without replay on %s",
  async (status) => {
    const f = fixture(),
      lib = await f.open();
    const action = await lib.prepare({ op: "review", slug });
    f.server.status = status;
    await expect(action.confirm()).rejects.toThrow();
    await expect(action.confirm()).rejects.toThrow();
    expect(f.writes()).toHaveLength(1);
  },
);

it("cancels during scope revalidation before any write", async () => {
  const f = fixture(),
    lib = await f.open();
  const action = await lib.prepare({ op: "install", slug });
  let release!: () => void;
  f.server.wait = () =>
    new Promise<void>((r) => {
      release = r;
    });
  const result = action.confirm();
  f.controller.abort();
  release();
  await expect(result).rejects.toThrow();
  expect(f.writes()).toEqual([]);
});

it("drops a late write receipt after another preview", async () => {
  const f = fixture(),
    lib = await f.open();
  const action = await lib.prepare({ op: "rate", slug, rating: 3 });
  let resolve!: () => void, entered!: () => void;
  const sent = new Promise<void>((r) => {
    entered = r;
  });
  f.server.waitPost = () =>
    new Promise<void>((r) => {
      resolve = r;
      entered();
    });
  const reply = action.confirm();
  await sent;
  await lib.prepare({ op: "install", slug });
  resolve();
  await expect(reply).rejects.toThrow();
  expect(f.writes()).toHaveLength(1);
});

it("captures a native generation once, including on the final write", async () => {
  const calls: string[] = [];
  const cfg = { apiUrl: "https://example.invalid/api/v1", token: "signed-in" };
  const transport = await createLibraryFetch(cfg.apiUrl, {
    invoke: async (cmd, args) => {
      calls.push(cmd);
      if (cmd === "library_epoch") return "41";
      const req = args!.req as Call & { libraryEpoch: string };
      expect(req.libraryEpoch).toBe("41");
      expect(req.auth).toBe(true);
      return {
        status: 200,
        headers: {},
        body: JSON.stringify(
          req.method === "POST"
            ? { success: true }
            : {
                id: "u",
                role: "OWNER",
                tenant: { id: "a", name: "Team" },
                emailVerifiedAt: null,
              },
        ),
      };
    },
  });
  const lib = await openLibrary(
    cfg,
    new AbortController().signal,
    () => true,
    transport,
  );
  expect(
    await (await lib.prepare({ op: "rate", slug, rating: 3 })).confirm(),
  ).toBe("rated");
  expect(calls.filter((x) => x === "library_epoch")).toHaveLength(1);
  expect(
    await createLibraryFetch(cfg.apiUrl, { invoke: async () => "unknown" }),
  ).toBeNull();
});

it("reviews v1 snapshots and rejects unsupported versions before approval", async () => {
  const f = fixture("MEMBER");
  const lib = await f.open();
  Object.assign(f.review, { snapshotSchemaVersion: 1 });
  const action = await lib.prepare({ op: "review", slug });
  expect(action.preview).toContain("writer");
  Object.assign(f.review, { snapshotSchemaVersion: 2 });
  await expect(action.confirm()).rejects.toThrow();
  expect(f.writes()).toEqual([]);
});

it.each([0, null, "1", 2])("rejects snapshot version %j", async (schemaVersion) => {
  const f = fixture("MEMBER");
  Object.assign(f.review, { snapshotSchemaVersion: schemaVersion });
  await expect((await f.open()).prepare({ op: "review", slug })).rejects.toThrow();
  expect(f.writes()).toEqual([]);
});
