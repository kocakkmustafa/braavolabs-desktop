import { readFileSync, readdirSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMemoryGovernance, createTauriGovernance, classifyAction, ACTION_KINDS, type Governance } from "../governance";
import { LOCALES, MESSAGES, makeT } from "../i18n";
import { toChangeViews } from "../changes";
import {
  PUBLISH_FLAG_KEY, byteSort, draftProblems, errorCode, isPublishEnabled, isSecretPath, isValidBranch, publishSummary, runPublish, suggestBranch,
  type Outgoing, type PublishDraft, type PublishInfo, type PublishReview,
} from "../publish";
import { createPublishUi } from "../publish-view";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const info: PublishInfo = { branch: "main", repo: "aisirketim/satis-paneli", base: "main" };
const draft: PublishDraft = { branch: "braavo/x", title: "Fix totals", body: "d", draft: false };
const PAT = "github_pat_11ABCDEFG0123456789_abcdefghijklmnop";

describe("flag (criterion 1)", () => {
  it("is off unless the local flag is exactly 1, and never switched on in code", () => {
    expect(isPublishEnabled({ getItem: () => null })).toBe(false);
    expect(isPublishEnabled({ getItem: () => "true" })).toBe(false);
    expect(isPublishEnabled({ getItem: () => { throw new Error("blocked"); } })).toBe(false);
    expect(isPublishEnabled({ getItem: (k) => (k === PUBLISH_FLAG_KEY ? "1" : null) })).toBe(true);
    for (const f of readdirSync(new URL("..", import.meta.url)).filter(n => n.endsWith(".ts"))) {
      expect(read(`../${f}`), f).not.toMatch(/setItem\(\s*(PUBLISH_FLAG_KEY|["']bv\.flags\.publish)/);
    }
  });
  it("creates the publish UI only inside the flag check, so off means no button and no behaviour change", () => {
    const ui = read("../ui.ts");
    expect(ui.match(/isPublishEnabled\(\)/g)).toHaveLength(1);
    expect(ui.match(/createPublishUi\(/g)).toHaveLength(1);
    const block = ui.slice(ui.indexOf("if (isPublishEnabled())"), ui.indexOf("const renderChanges"));
    expect(block).toContain("createPublishUi(");
    expect(ui.slice(0, ui.indexOf("if (isPublishEnabled())"))).not.toContain("createPublishUi(");
  });
  it("shows the disabled/none state when nothing changed and counts honestly otherwise", () => {
    const view = read("../publish-view.ts");
    expect(view).toMatch(/button\.disabled = n === 0 \|\| running/);
    expect(view).toContain('"publish.none"');
    const sum = publishSummary(toChangeViews([{ path: "a.ts", added: 3, removed: 1, status: "M" }, { path: "b.ts", status: "??" }]));
    expect(sum).toMatchObject({ files: 2, added: 3, removed: 1, tests: "unknown" });
  });
});

describe("UI-10b merge edildi; açma kurucu kararı (bayrak varsayılan KAPALI)", () => {
  it("default is OFF and no code path, build file or config switches the flag on or makes it default-on", () => {
    expect(isPublishEnabled({ getItem: () => null })).toBe(false);
    expect(read("../publish.ts")).toContain("UI-10b merge edildi; açma kurucu kararı");
    expect(read("../publish.ts")).toMatch(/\.getItem\(PUBLISH_FLAG_KEY\) === "1"/);
    const files = [...readdirSync(new URL("..", import.meta.url)).filter(n => /\.(ts|tsx|css)$/.test(n)).map(n => `../${n}`),
      "../../index.html", "../../vite.config.ts", "../../package.json", "../../src-tauri/tauri.conf.json"];
    for (const f of files) {
      const src = read(f);
      expect(src, f).not.toMatch(/(setItem|localStorage\[)[^;\n]*(PUBLISH_FLAG_KEY|bv\.flags\.publish)/);
      expect(src, f).not.toMatch(/bv\.flags\.publish["']?\s*[:=]\s*["']?1/);
      if (!f.endsWith("publish.ts")) expect(src, f).not.toContain("bv.flags.publish");
    }
    expect(read("../publish.ts")).not.toMatch(/PUBLISH_FLAG_KEY[^;\n]*(\?\?|\|\|)\s*["']1["']/);
  });
});

describe("draft validation (criterion 2)", () => {
  it("accepts good branch names and rejects ref-injection shapes", () => {
    for (const ok of ["braavo/satis-ozeti", "feat/a_b.c", "a/b/c"]) expect(isValidBranch(ok), ok).toBe(true);
    for (const bad of ["", "-x", "--force", "+a:b", "a:b", "a..b", "a//b", "/a", "a/", "a.", ".a", "x.lock", "HEAD", "a b", "a;b", "a$(x)", "a@{1}", "a~1", "ş", "a".repeat(101)])
      expect(isValidBranch(bad), JSON.stringify(bad)).toBe(false);
  });
  it("suggests a valid branch from any title, Turkish letters included", () => {
    for (const t of ["Satış özetinde bölge toplamlarını düzelt", "", "!!!", "a".repeat(300), "İğdır ÇŞ"]) expect(isValidBranch(suggestBranch(t)), t).toBe(true);
    expect(suggestBranch("Satış özetinde bölge")).toBe("braavo/satis-ozetinde-bolge");
  });
  it("bounds title and description and refuses newlines in the title", () => {
    expect(draftProblems({ ...draft })).toEqual([]);
    expect(draftProblems({ ...draft, branch: "-x" })).toEqual(["branch"]);
    expect(draftProblems({ ...draft, title: "  " })).toEqual(["title"]);
    expect(draftProblems({ ...draft, title: "a\nb" })).toEqual(["title"]);
    expect(draftProblems({ ...draft, title: "a".repeat(201) })).toEqual(["title"]);
    expect(draftProblems({ ...draft, body: "a".repeat(4001) })).toEqual(["body"]);
  });
  it("says nothing was sent and shows the test status as unknown, never invented", () => {
    expect(makeT("tr")("publish.notSent")).toBe("Henüz hiçbir şey gönderilmedi.");
    expect(makeT("tr")("publish.testsUnknown")).toBe("Testler: bilinmiyor");
    expect(read("../publish-view.ts")).toContain('"publish.notSent"');
  });
  it("flags secret-looking changed files so they are never committed", () => {
    for (const p of [".env", "a/.env.local", "k/server.pem", "id_rsa", ".ssh/config", "credentials.json", "x/.aws/credentials"]) expect(isSecretPath(p), p).toBe(true);
    for (const p of ["src/a.ts", "README.md", "keyboard.ts"]) expect(isSecretPath(p), p).toBe(false);
    expect(publishSummary(toChangeViews([{ path: "a.ts" }, { path: ".env" }])).secrets).toEqual([".env"]);
  });
});

/** What the host answers about a listing. `text` stands for the content: another text, another digest. */
const reviewOf = (listing: { path: string; status?: string; added?: number; removed?: number }[], text = ""): PublishReview => {
  const files = byteSort(listing.map(f => f.path)).map(path => {
    const f = listing.find(x => x.path === path)!;
    return { path, status: f.status === "??" ? "A" : f.status ?? "M", added: f.added ?? 0, removed: f.removed ?? 0 };
  });
  return { digest: JSON.stringify([files.map(f => [f.path, f.status]), text]), files, leftOut: [], older: outgoingOf([]) };
};
/** What the host answers about the commits that go out. */
const outgoingOf = (commits: Outgoing["commits"], known = true): Outgoing => ({ digest: JSON.stringify([commits.map(c => c.id), known]), known, commits, files: commits.reduce((n, c) => n + c.files, 0) });
const commitOf = (pair: string, title: string, files = 1) => ({ id: pair.repeat(20), title, files, paths: Array.from({ length: files }, (_, i) => `${pair}-${i}.ts`), links: [] as string[] });
const ONE = [{ path: "a.ts", status: "M", added: 1, removed: 0 }];
const SHA = "a1".repeat(20);

/** An invoke mock that records every host call. */
function host(fail?: { cmd: string; msg: string }, listing: Parameters<typeof reviewOf>[0] = ONE, text = "") {
  const calls: { cmd: string; args: Record<string, unknown> }[] = [];
  const invoke = async (cmd: string, args: Record<string, unknown> = {}) => {
    if (cmd === "git_publish_review") return reviewOf(listing, text); // read-only; not a write, so not recorded in `calls`
    if (cmd === "git_publish_outgoing") return outgoingOf([{ id: String(args.commit), title: "t", files: 1, paths: ["a.ts"], links: [] }]); // the same
    calls.push({ cmd, args });
    if (fail && fail.cmd === cmd) throw new Error(fail.msg);
    if (cmd === "git_publish_commit") return SHA;
    if (cmd === "github_open_pr") return { number: 42, url: "https://github.com/aisirketim/satis-paneli/pull/42" };
    return undefined;
  };
  return { calls, invoke };
}
const run = (gov: Governance, invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>, extra: Partial<Parameters<typeof runPublish>[1]> = {}) =>
  runPublish({ invoke, gov }, { cwd: "/w", info, draft, review: reviewOf(ONE), ...extra });

describe("approval gate (criterion 3)", () => {
  it("makes no host call at all when the approval is declined", async () => {
    const gov = { ...createMemoryGovernance(), approve: async () => { throw new Error("rejected"); } } as Governance;
    const h = host();
    expect(await run(gov, h.invoke)).toEqual({ ok: false, step: "commit", code: "cancelled" });
    expect(h.calls).toEqual([]);
  });
  it("makes no host call when the policy denies the branch", async () => {
    const h = host();
    const r = await run(createMemoryGovernance(), h.invoke, { draft: { ...draft, branch: "--force" } });
    expect(r).toMatchObject({ ok: false, step: "commit", code: "invalidBranch" });
    expect(h.calls).toEqual([]);
  });
  it("runs commit, push, PR in order, each with its own one-time token, and returns the PR link", async () => {
    const h = host();
    const r = await run(createMemoryGovernance(), h.invoke);
    expect(r).toEqual({ ok: true, number: 42, url: "https://github.com/aisirketim/satis-paneli/pull/42", sha: SHA });
    expect(h.calls.map(c => c.cmd)).toEqual(["git_publish_commit", "git_publish_push", "github_pat_status", "github_open_pr"]);
    const tokens = h.calls.filter(c => c.cmd !== "github_pat_status").map(c => c.args.token);
    expect(new Set(tokens).size).toBe(3);
    expect(tokens.every(t => typeof t === "string" && t.length > 0)).toBe(true);
  });
  it("stops at the failing step, says which, and a retry resumes from there only", async () => {
    const h = host({ cmd: "git_publish_push", msg: "publish:pushRejected" });
    const gov = createMemoryGovernance();
    const r = await run(gov, h.invoke);
    expect(r).toEqual({ ok: false, step: "push", code: "pushRejected", sha: SHA });
    expect(h.calls.map(c => c.cmd)).toEqual(["git_publish_commit", "git_publish_push"]);
    const h2 = host();
    const r2 = await run(gov, h2.invoke, { from: "push", sha: SHA });
    expect(r2.ok).toBe(true);
    expect(h2.calls.map(c => c.cmd)).toEqual(["git_publish_push", "github_pat_status", "github_open_pr"]);
  });
  it("refuses a PR link that is not a github.com page", async () => {
    const invoke = async (cmd: string): Promise<unknown> => (cmd === "git_publish_review" ? reviewOf(ONE) : cmd === "git_publish_outgoing" ? outgoingOf([commitOf("a1", "t")]) : cmd === "github_open_pr" ? { number: 1, url: "https://evil.example/x" } : SHA);
    expect(await run(createMemoryGovernance(), invoke)).toMatchObject({ ok: false, step: "pr", code: "prNoLink" });
  });
  it("says 'not certain' of a push or PR request that ended without a word of the host, and only of those", async () => {
    for (const [cmd, step, code] of [["git_publish_push", "push", "pushUnsure"], ["github_open_pr", "pr", "prUnsure"]] as const) {
      for (const msg of ["the task was dropped", "publish:network extra", "publish:newerCode"]) expect(await run(createMemoryGovernance(), host({ cmd, msg }).invoke), msg).toMatchObject({ ok: false, step, code });
      expect(await run(createMemoryGovernance(), host({ cmd, msg: "publish:network" }).invoke)).toMatchObject({ ok: false, step, code: "network" });
    }
    expect(await run(createMemoryGovernance(), host({ cmd: "git_publish_commit", msg: "x" }).invoke)).toMatchObject({ step: "commit", code: "unknown" });
  });
  it("tells the host at the push and at the PR which repository the yes was for", async () => {
    const h = host();
    await run(createMemoryGovernance(), h.invoke);
    for (const cmd of ["git_publish_push", "github_open_pr"]) expect(h.calls.find(c => c.cmd === cmd)!.args.repo, cmd).toBe(info.repo);
  });
  it("registers the three kinds as approval-required, denies a bad branch, and offers no merge action", () => {
    for (const k of ["git.commit", "git.push", "github.pr"] as const) {
      expect(ACTION_KINDS).toContain(k);
      expect(classifyAction(k, { branch: "braavo/ok" }).decision).toBe("require-approval");
      expect(classifyAction(k, { branch: "+a:b" }).decision).toBe("deny");
      expect(classifyAction(k, {}).decision).toBe("deny");
    }
    expect(ACTION_KINDS.filter(k => /merge/.test(k))).toEqual([]);
    expect(classifyAction("git.merge", { branch: "x" }).reason).toContain("fail-closed");
  });
  it("binds each token to the exact branch, repo, files and title", async () => {
    const gov = createMemoryGovernance();
    const d = { cwd: "/w", branch: "braavo/x", title: "t", files: ["a.ts"] };
    const r = await gov.request("git.commit", d);
    const { token } = await gov.approve(r.actionId);
    expect(await gov.consume(token, "git.commit", { ...d, files: ["a.ts", "b.ts"] })).toBe(false);
    expect(await gov.consume(token, "git.commit", { ...d, title: "other" })).toBe(false);
    expect(await gov.consume(token, "git.commit", d)).toBe(true);
    expect(await gov.consume(token, "git.commit", d)).toBe(false);
  });
});

describe("the yes to a commit covers the content", () => {
  it("stops before any question when a file has the same name and another content, or was never read", async () => {
    const h = host(undefined, ONE, "written after the look");
    for (const review of [reviewOf(ONE), undefined]) {
      expect(await run(createMemoryGovernance(), h.invoke, { review })).toEqual({ ok: false, step: "commit", code: "changesChanged" });
    }
    expect(h.calls).toEqual([]);
  });
  it("passes on the host's own word when the content changed after the yes: nothing is pushed", async () => {
    const h = host({ cmd: "git_publish_commit", msg: "publish:changesChanged" });
    expect(await run(createMemoryGovernance(), h.invoke)).toEqual({ ok: false, step: "commit", code: "changesChanged" });
    expect(h.calls.map(c => c.cmd)).toEqual(["git_publish_commit"]);
  });
  it("asks for the commit with the digest and for the push with the id of that commit", async () => {
    const asked: { kind: string; detail: Record<string, unknown> }[] = [];
    const mem = createMemoryGovernance();
    const gov = { ...mem, request: (kind: string, detail: never) => { asked.push({ kind, detail }); return mem.request(kind, detail); } } as Governance;
    const h = host();
    expect((await run(gov, h.invoke)).ok).toBe(true);
    expect(asked[0]).toMatchObject({ kind: "git.commit", detail: { digest: reviewOf(ONE).digest, files: ["a.ts"] } });
    expect(asked[1]).toMatchObject({ kind: "git.push", detail: { commit: SHA } });
    expect(h.calls.find(c => c.cmd === "git_publish_push")!.args.commit).toBe(SHA);
  });
  it("binds the digest and the commit id: a yes to one is none to another", async () => {
    const gov = createMemoryGovernance();
    const d = { cwd: "/w", branch: "braavo/x" };
    for (const [kind, one, two] of [["git.commit", { digest: "1" }, { digest: "2" }], ["git.push", { commit: SHA }, { commit: "b2".repeat(20) }]] as const) {
      const { token } = await gov.approve((await gov.request(kind, { ...d, ...one })).actionId);
      expect(await gov.consume(token, kind, { ...d, ...two })).toBe(false);
      expect(await gov.consume(token, kind, d)).toBe(false);
      expect(await gov.consume(token, kind, { ...d, ...one })).toBe(true);
    }
  });
  it("pushes nothing without a full commit id, and does not go on after a commit that has none", async () => {
    const h = host();
    for (const sha of [undefined, "abc1234", "HEAD"]) expect(await run(createMemoryGovernance(), h.invoke, { from: "push", sha })).toMatchObject({ ok: false, step: "push", code: "wrongBranch" });
    expect(h.calls).toEqual([]);
    const odd = async (cmd: string) => (cmd === "git_publish_review" ? reviewOf(ONE) : cmd === "git_publish_commit" ? "abc1234" : expect.fail(cmd));
    expect(await run(createMemoryGovernance(), odd)).toEqual({ ok: false, step: "commit", code: "unknown" });
  });
});

describe("the yes to a push covers every commit that goes out", () => {
  const OLD = commitOf("b2", "older"), MINE = commitOf("a1", "mine"), LATE = commitOf("c3", "came in between");
  const seen = (older: Outgoing) => ({ review: { ...reviewOf(ONE), older } });
  const hostWith = (now: unknown) => {
    const h = host();
    return { calls: h.calls, invoke: async (cmd: string, args: Record<string, unknown> = {}) => (cmd === "git_publish_outgoing" ? now : h.invoke(cmd, args)) };
  };
  const recording = () => {
    const mem = createMemoryGovernance(), asked: { kind: string; detail: Record<string, unknown> }[] = [];
    return { asked, gov: { ...mem, request: (kind: string, detail: never) => { asked.push({ kind, detail }); return mem.request(kind, detail); } } as Governance };
  };
  it("asks with the digest of the list that the host has just read", async () => {
    const now = outgoingOf([MINE, OLD]), { asked, gov } = recording();
    expect((await run(gov, hostWith(now).invoke, seen(outgoingOf([OLD])))).ok).toBe(true);
    expect(asked[1]).toMatchObject({ kind: "git.push", detail: { commit: SHA, digest: now.digest } });
  });
  it("does not even ask when a commit is among them that the person has not seen", async () => {
    const { asked, gov } = recording(), h = hostWith(outgoingOf([MINE, LATE, OLD]));
    expect(await run(gov, h.invoke, seen(outgoingOf([OLD])))).toEqual({ ok: false, step: "push", code: "outgoingChanged", sha: SHA });
    expect(asked.map(a => a.kind)).toEqual(["git.commit"]);
    expect(h.calls.map(c => c.cmd)).toEqual(["git_publish_commit"]);
  });
  it("goes on when fewer go out than were seen, and a later try counts only what was seen for it", async () => {
    expect((await run(createMemoryGovernance(), hostWith(outgoingOf([MINE])).invoke, seen(outgoingOf([OLD], false)))).ok).toBe(true);
    const late = hostWith(outgoingOf([MINE, LATE])).invoke;
    const again = { review: undefined, from: "push", sha: SHA } as const;
    expect(await run(createMemoryGovernance(), late, again)).toMatchObject({ ok: false, code: "outgoingChanged" });
    expect((await run(createMemoryGovernance(), late, { ...again, seen: [LATE.id] })).ok).toBe(true);
  });
  it("names the repository when the host reads, and hands the digest of the approved list to the push", async () => {
    const reads: unknown[] = [], h = host();
    const invoke = async (cmd: string, args: Record<string, unknown> = {}) => { if (/review|outgoing/.test(cmd)) reads.push([cmd, args.repo]); return h.invoke(cmd, args); };
    expect((await run(createMemoryGovernance(), invoke)).ok).toBe(true);
    expect(reads).toEqual([["git_publish_review", info.repo], ["git_publish_outgoing", info.repo]]);
    expect(h.calls.find(c => c.cmd === "git_publish_push")!.args.digest).toBe(outgoingOf([{ ...MINE, title: "t" }]).digest);
  });
  it("asks for no commit when the push could not go out as it was shown", async () => {
    const reading = (answer: () => unknown) => { const h = host(); return { calls: h.calls, invoke: async (cmd: string, args: Record<string, unknown> = {}) => (cmd === "git_publish_review" ? answer() : h.invoke(cmd, args)) }; };
    for (const code of ["remoteMoved", "network", "gitAuth", "unsafeConfig", "originChanged"]) {
      const { asked, gov } = recording(), h = reading(() => { throw `publish:${code}`; });
      expect(await run(gov, h.invoke)).toEqual({ ok: false, step: "commit", code });
      expect([asked, h.calls]).toEqual([[], []]);
    }
    const { asked, gov } = recording(), late = reading(() => ({ ...reviewOf(ONE), older: outgoingOf([LATE, OLD]) }));
    expect(await run(gov, late.invoke, seen(outgoingOf([OLD])))).toEqual({ ok: false, step: "commit", code: "outgoingChanged" });
    expect([asked, late.calls]).toEqual([[], []]);
    const fewer = reading(() => ({ ...reviewOf(ONE), older: outgoingOf([]) }));
    expect((await run(createMemoryGovernance(), fewer.invoke, seen(outgoingOf([OLD])))).ok).toBe(true);
  });
  it("takes an answer of another shape as no answer", async () => {
    for (const odd of [undefined, {}, { ...outgoingOf([]), known: undefined }, { ...outgoingOf([]), commits: [{ ...MINE, id: "abc" }] }, { ...outgoingOf([]), commits: [{ ...MINE, paths: undefined }] }, { ...outgoingOf([]), commits: [{ ...MINE, links: [1] }] }])
      expect(await run(createMemoryGovernance(), hostWith(odd).invoke)).toMatchObject({ ok: false, step: "push", code: "unknown" });
  });
});

describe("a yes that ran out", () => {
  it("is neither a no nor a changed file: the host's word reaches the page", async () => {
    const answers = async (raw: unknown) => createTauriGovernance(async () => raw).approve("a");
    expect(await answers({ token: null, ended: true })).toEqual({ token: "", ended: true });
    expect(await answers({ token: null })).toEqual({ token: "" });
    for (const [ended, code] of [[true, "approvalExpired"], [undefined, "cancelled"]] as const) {
      const h = host(), gov = { ...createMemoryGovernance(), approve: async () => ({ token: "", ended }) } as Governance;
      expect(await run(gov, h.invoke)).toEqual({ ok: false, step: "commit", code });
      expect(h.calls).toEqual([]);
    }
  });
});

describe("a no from a rule", () => {
  it("has its own code at every step, and is neither a bad branch name nor a cancel", async () => {
    const steps = [["commit", "git.commit"], ["push", "git.push"], ["pr", "github.pr"]] as const;
    for (const [step, denied] of steps) {
      const mem = createMemoryGovernance();
      const gov = { ...mem, request: async (kind: string, detail: never) => (kind === denied ? { actionId: "a", kind, decision: "deny", reason: "rule" } : mem.request(kind, detail)) } as Governance;
      const h = host();
      expect(await run(gov, h.invoke)).toMatchObject({ ok: false, step, code: "denied" });
      expect(h.calls.map(c => c.cmd).filter(c => c !== "github_pat_status")).toEqual(["git_publish_commit", "git_publish_push"].slice(0, steps.findIndex(x => x[0] === step)));
    }
  });
});

describe("file list order and freshness (reviewer HIGH/MEDIUM)", () => {
  // The host's own order for a real mixed working tree: tracked edits and untracked (??) files.
  const hostRaw = [
    { path: "src/zeta.ts", status: "M", added: 2, removed: 1 },
    { path: "README.md", status: "M", added: 40, removed: 3 },
    { path: "new/b.ts", status: "??" },
    { path: "src/alpha.ts", status: "M", added: 9, removed: 0 },
    { path: "new/a.ts", status: "??" },
  ];
  it("UI order (by edit size, changes.ts) and host order bind the same token", async () => {
    const ui = toChangeViews(hostRaw).map(v => v.path);
    expect(ui).not.toEqual(hostRaw.map(r => r.path)); // the orders really differ
    expect(byteSort(ui)).toEqual(byteSort(hostRaw.map(r => r.path)));
    expect(byteSort(ui)).toEqual(["README.md", "new/a.ts", "new/b.ts", "src/alpha.ts", "src/zeta.ts"]);
    const gov = createMemoryGovernance();
    const d = { cwd: "/w", branch: "braavo/x", title: "t", body: "" };
    const r = await gov.request("git.commit", { ...d, files: byteSort(ui) });
    const { token } = await gov.approve(r.actionId);
    expect(await gov.consume(token, "git.commit", { ...d, files: byteSort([...hostRaw.map(x => x.path)].reverse()) })).toBe(true);
  });
  it("sorts by UTF-8 bytes, not UTF-16 units", () => {
    // U+FF5E (BMP, UTF-8 EF BD 9E) vs U+1F600 (astral, UTF-8 F0 9F 98 80): bytes put the astral one last; UTF-16 units would not
    expect(byteSort(["\u{1F600}.ts", "\uFF5E.ts", "a.ts", "a.ts"])).toEqual(["a.ts", "\uFF5E.ts", "\u{1F600}.ts"]);
    expect(["\u{1F600}.ts", "\uFF5E.ts"].sort()[0]).toBe("\u{1F600}.ts");
  });
  it("runs a real multi-file commit end to end with the host's list in a different order", async () => {
    const h = host(undefined, hostRaw);
    const r = await run(createMemoryGovernance(), h.invoke, { review: { ...reviewOf(hostRaw), files: [...reviewOf(hostRaw).files].reverse() } });
    expect(r.ok).toBe(true);
    expect(h.calls.map(c => c.cmd)).toEqual(["git_publish_commit", "git_publish_push", "github_pat_status", "github_open_pr"]);
  });
  it("stops with an explicit changesChanged (not unknown) when the list changed after confirmation, before any approval", async () => {
    const h = host(undefined, [...hostRaw, { path: "extra.ts", status: "??" }]);
    const r = await run(createMemoryGovernance(), h.invoke, { review: reviewOf(hostRaw) });
    expect(r).toEqual({ ok: false, step: "commit", code: "changesChanged" });
    expect(h.calls).toEqual([]);
    expect(errorCode(new Error("publish:changesChanged"))).toBe("changesChanged");
  });
});

// No DOM library in this repository: a small stand-in, as in bidi-ltr.test.ts.
let focused: FakeNode | null = null;
class FakeNode {
  className = ""; dir = ""; hidden = false; type = ""; disabled = false; value = ""; textContent = "";
  children: FakeNode[] = []; attrs: Record<string, string> = {}; on: Record<string, () => unknown> = {}; parent?: FakeNode;
  constructor(public tag: string) {}
  append(...n: unknown[]) { for (const x of n) { if (x === undefined) continue; const c = typeof x === "string" ? Object.assign(new FakeNode("#text"), { textContent: x }) : (x as FakeNode); c.parent = this; this.children.push(c); } }
  replaceChildren(...n: unknown[]) { this.children = []; this.append(...n); }
  remove() { if (focused && this.contains(focused)) focused = null; if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); }
  get lastElementChild() { return this.children[this.children.length - 1]; }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  addEventListener(k: string, f: () => unknown) { this.on[k] = f; }
  focus() { focused = this; }
  contains(n: FakeNode) { return this.all().includes(n); }
  all(): FakeNode[] { return [this, ...this.children.flatMap(c => c.all())]; }
  text(): string { return this.all().map(n => n.textContent).join(" "); }
}
const settle = () => new Promise(r => setTimeout(r, 0));

describe("the publish screens", () => {
  const saved = (globalThis as { document?: unknown }).document;
  let body: FakeNode;
  beforeAll(() => {
    body = new FakeNode("body");
    (globalThis as { document?: unknown }).document = { body, get activeElement() { return focused; }, createElement: (x: string) => new FakeNode(x), createTextNode: (x: string) => Object.assign(new FakeNode("#text"), { textContent: x }) };
  });
  afterAll(() => { (globalThis as { document?: unknown }).document = saved; });
  const t = makeT("en");
  const mount = (given: Record<string, (args?: Record<string, unknown>) => unknown>, gov: Governance = createMemoryGovernance(), listing: typeof ONE = ONE) => {
    const answers: typeof given = { git_publish_outgoing: a => outgoingOf([{ id: String(a?.commit), title: "a.ts", files: 1, paths: ["a.ts"], links: [] }]), ...given };
    const where = { cwd: "/w", listing };
    const calls: { cmd: string; args?: Record<string, unknown> }[] = [];
    const invoke = async (cmd: string, args?: Record<string, unknown>) => { calls.push({ cmd, args }); return answers[cmd]?.(args); };
    const ui = createPublishUi({ t, invoke, gov, cwd: () => where.cwd, views: () => toChangeViews(where.listing), setListHidden: () => {}, contain: () => () => {} });
    const panel = ui.panel as unknown as FakeNode, foot = ui.key as unknown as FakeNode, line = ui.again as unknown as FakeNode;
    const press = async (where: FakeNode, label: string) => { const b = where.all().find(n => n.tag === "button" && n.textContent === t(label)); expect(b, label).toBeTruthy(); await b!.on.click(); await settle(); };
    const publish = async () => { await press(Object.assign(new FakeNode("div"), { children: [ui.button as unknown as FakeNode] }), "publish.button"); await press(panel, "publish.continue"); };
    return { ui, calls, panel, foot, line, where, press, publish, cmds: () => calls.map(c => c.cmd) };
  };

  it("offers to remove the key only when this account has one, asks first, and says what happened", async () => {
    let connected = false;
    const m = mount({ github_pat_status: () => ({ connected, signedIn: true }), github_pat_clear: () => { connected = false; } }, undefined, []);
    m.ui.sync(); await settle();
    const button = m.foot.children[0];
    expect(button.hidden).toBe(true);
    connected = true;
    m.ui.sync(); await settle();
    expect(button.hidden).toBe(false); // also with no change to publish
    await m.press(m.foot, "publish.keyRemove");
    expect(body.text()).toContain(t("publish.keyRemoveTitle"));
    expect(m.cmds()).not.toContain("github_pat_clear");
    await m.press(body, "publish.cancel");
    expect(body.children).toEqual([]);
    expect(m.cmds()).not.toContain("github_pat_clear");
    await m.press(m.foot, "publish.keyRemove");
    await m.press(body, "publish.keyRemove");
    expect(m.cmds().filter(c => c === "github_pat_clear")).toHaveLength(1);
    expect(button.hidden).toBe(true);
    expect(m.foot.text()).toContain(t("publish.keyRemoved"));
    expect(body.children).toEqual([]);
  });
  it("does not say removed when the host could not do it", async () => {
    const m = mount({ github_pat_status: () => ({ connected: true, signedIn: true }), github_pat_clear: () => { throw new Error("publish:keychainUnavailable"); } });
    m.ui.sync(); await settle();
    await m.press(m.foot, "publish.keyRemove");
    await m.press(body, "publish.keyRemove");
    expect(m.foot.text()).toContain(t("publish.keyRemoveFailed"));
    expect(m.foot.children[0].hidden).toBe(false);
  });
  const repo = { git_publish_info: () => info, github_pat_status: () => ({ connected: true, signedIn: true }) };
  it("shows the state the host read, and a second try of the push goes on with the approved commit", async () => {
    let refuse = true;
    const m = mount({
      ...repo, git_publish_review: () => reviewOf([{ path: "a.ts", status: "M", added: 7, removed: 3 }]), git_publish_commit: () => SHA,
      git_publish_push: () => { if (refuse) throw new Error("publish:network"); }, github_open_pr: () => ({ number: 42, url: "https://github.com/aisirketim/satis-paneli/pull/42" }),
    });
    await m.press(Object.assign(new FakeNode("div"), { children: [m.ui.button as unknown as FakeNode] }), "publish.button");
    expect(m.panel.text()).toContain("+7");
    await m.press(m.panel, "publish.continue");
    expect(body.text()).toContain("+7 −3");
    await m.press(body, "publish.confirm");
    expect(m.panel.text()).toContain(t("publish.err.network"));
    refuse = false;
    await m.press(m.panel, "publish.retry");
    expect(m.panel.text()).toContain("#42");
    expect(m.cmds().filter(c => c === "git_publish_commit")).toHaveLength(1);
    expect(m.calls.filter(c => c.cmd === "git_publish_push").map(c => c.args?.commit)).toEqual([SHA, SHA]);
  });
  const opened = { github_open_pr: () => ({ number: 42, url: "https://github.com/aisirketim/satis-paneli/pull/42" }) };
  const OLD = [commitOf("b2", "Older one", 3), commitOf("c3", "Oldest \u202eone", 2)];
  it("shows every older commit that goes out too, by title and files, and the repositories that stay out", async () => {
    const files = [...reviewOf(ONE).files, { path: "sub", status: "M", added: 0, removed: 0, link: true }];
    const m = mount({ ...repo, git_publish_review: () => ({ ...reviewOf(ONE), files, leftOut: ["vendor/x/"], older: outgoingOf(OLD) }) });
    await m.publish();
    for (const said of [t("publish.outgoing", { n: 3 }), t("publish.older", { n: 2 }), "Older one", t("publish.filesChanged", { n: 3 }), "Oldest \ufffdone"]) expect(body.text()).toContain(said);
    expect(body.text()).toMatch(/Link to a separate repository[^:]*: \S*sub/);
    expect(body.text()).toMatch(/Left out, a separate repository: \S*vendor\/x\//);
    expect(body.text()).not.toContain(t("publish.remoteUnknown"));
    const list = body.all().find(n => n.className === "pb-commits")! as FakeNode & { tabIndex: number };
    expect(list.children).toHaveLength(3);
    expect(list.tabIndex).toBe(0);
    await m.press(body, "publish.cancel");
  });
  it("names the files of every commit, and every link to another repository in them", async () => {
    const linked = { ...commitOf("d4", "With a link", 2), paths: ["lib/\u202epart", "x\ny.ts"], links: ["lib/\u202epart"] };
    const long = { ...commitOf("e5", "Long", 9), paths: ["p0", "p1"] };
    const m = mount({ ...repo, git_publish_review: () => ({ ...reviewOf(ONE), older: outgoingOf([linked, long, { ...commitOf("f6", "Nothing in it", 0) }]) }) });
    await m.publish();
    const items = body.all().find(n => n.className === "pb-commits")!.children;
    const named = (i: number) => items[i].all().filter(n => n.className === "pb-names mono").map(n => [n.textContent, n.dir]);
    expect([0, 1, 2, 3].map(named)).toEqual([[["a.ts", "ltr"]], [["lib/\ufffdpart\nx\ufffdy.ts", "ltr"]], [["p0\np1\n+7", "ltr"]], []]);
    expect(items[1].children[0]).toMatchObject({ tag: "details", children: [{ tag: "summary" }, {}, { className: "pb-line" }] });
    expect(items[1].children[0].children[2].textContent).toMatch(/Link to a separate repository[^:]*: \S*lib\/\ufffdpart/);
    expect(body.all().filter(n => n.className === "pb-line" && /Link to a separate/.test(n.textContent))).toHaveLength(2); // in sight without opening anything
    expect(items[3].children.map(n => n.tag)).toEqual(["span", "span"]);
    await m.press(body, "publish.cancel");
  });
  /** An answer of the host that comes when the test says so. */
  const waiting = <T,>() => { const ends: ((v: T) => void)[] = []; return { ends, ask: () => new Promise<T>(r => { ends.push(r); }) }; };
  const begin = async (m: ReturnType<typeof mount>) => { void (m.ui.button as unknown as FakeNode).on.click(); await settle(); };
  it("says that GitHub is being asked, and an answer that nobody waits for any more shows nothing", async () => {
    const late = waiting<PublishReview>();
    const m = mount({ ...repo, git_publish_review: late.ask });
    await begin(m);
    expect(m.panel.text()).toContain(t("publish.checking"));
    await begin(m);
    expect(late.ends).toHaveLength(1); // one look at a time
    await m.press(m.panel, "publish.back");
    expect(m.panel.hidden).toBe(true);
    await begin(m);
    late.ends[0](reviewOf(ONE)); await settle();
    expect(m.panel.text()).toContain(t("publish.checking")); // the earlier answer neither shows nor closes the later look
    late.ends[1](reviewOf(ONE)); await settle();
    expect(m.panel.text()).not.toContain(t("publish.checking"));
    expect(m.panel.all().some(n => n.tag === "input")).toBe(true);
    await m.press(m.panel, "publish.cancel");
    await begin(m);
    m.where.cwd = "/other";
    late.ends[2](reviewOf(ONE)); await settle();
    expect(m.panel.hidden).toBe(true);
  });
  it("says the same while a failed push is taken up again, and leaving it opens no question later", async () => {
    const late = waiting<Outgoing>();
    let first = true;
    const m = mount({ ...repo, git_publish_review: () => reviewOf(ONE), git_publish_commit: () => SHA, git_publish_push: () => { throw "publish:network"; },
      git_publish_outgoing: () => { if (first) { first = false; return outgoingOf([commitOf("a1", "a.ts")]); } return late.ask(); } });
    await m.publish();
    await m.press(body, "publish.confirm");
    await m.press(m.panel, "publish.close");
    const go = async () => { void m.line.all().find(n => n.textContent === t("publish.sendAgain"))!.on.click(); await settle(); };
    await go();
    expect(m.line.text()).toContain(t("publish.checking"));
    m.ui.sync(); await settle();
    expect(m.line.text()).toContain(t("publish.checking"));
    late.ends[0](outgoingOf([commitOf("a1", "a.ts")])); await settle();
    expect(m.line.text()).not.toContain(t("publish.checking"));
    expect(body.all().some(n => n.className === "pb-commits")).toBe(true);
    await m.press(body, "publish.cancel");
    await go();
    m.where.cwd = "/other";
    late.ends[1](outgoingOf([commitOf("a1", "a.ts")])); await settle();
    expect(body.children).toEqual([]); // no question about a folder that is not open any more
    m.where.cwd = "/w"; m.ui.sync(); await settle();
    await go();
    await m.press(m.line, "publish.dismiss");
    late.ends[2](outgoingOf([commitOf("a1", "a.ts")])); await settle();
    expect(body.children).toEqual([]);
    expect(m.line.hidden).toBe(true);
  });
  it("a branch that somebody moved on is said before the form, and between the preview and the yes", async () => {
    let word: string | null = "publish:remoteMoved";
    const asked: string[] = [], mem = createMemoryGovernance();
    const gov = { ...mem, request: (kind: string, detail: never) => { asked.push(kind); return mem.request(kind, detail); } } as Governance;
    const m = mount({ ...repo, ...opened, git_publish_review: () => { if (word) throw word; return reviewOf(ONE); }, git_publish_commit: () => SHA }, gov);
    await begin(m);
    expect(m.panel.text()).toContain(t("publish.err.remoteMoved"));
    await m.press(m.panel, "publish.close");
    word = null;
    await m.publish();
    for (const [code, label] of [["remoteMoved", "publish.retry"], ["originChanged", "publish.sendAgain"]]) {
      word = `publish:${code}`;
      await m.press(body, "publish.confirm");
      expect(m.panel.text()).toContain(t(`publish.err.${code}`));
      expect(buttons(m.panel)).toEqual([t("publish.close"), t(label)]); // another branch name does not help
      word = null;
      if (code === "remoteMoved") { await m.press(m.panel, "publish.close"); await m.publish(); }
    }
    expect([asked, m.cmds().filter(c => c === "git_publish_commit")]).toEqual([[], []]);
    await m.press(m.panel, "publish.sendAgain"); // read and shown anew, not tried blindly
    expect(m.panel.all().some(n => n.tag === "input")).toBe(true);
  });
  const taken = async (gov?: Governance, extra: Record<string, (a?: Record<string, unknown>) => unknown> = {}) => {
    const late = waiting<Outgoing>(); let first = true;
    const m = mount({ ...repo, git_publish_review: () => reviewOf(ONE), git_publish_commit: () => SHA, git_publish_push: () => { throw "publish:network"; },
      git_publish_outgoing: () => { if (first) { first = false; return outgoingOf([commitOf("a1", "a.ts")]); } return late.ask(); }, ...extra }, gov);
    await m.publish(); await m.press(body, "publish.confirm"); await m.press(m.panel, "publish.close");
    void m.line.all().find(n => n.textContent === t("publish.sendAgain"))!.on.click(); await settle();
    return { m, late };
  };
  it("asks for a yes after a wait without taking the focus from somebody who types elsewhere", async () => {
    for (const typing of [true, false]) {
      const { m, late } = await taken();
      const elsewhere = new FakeNode("textarea");
      if (typing) focused = elsewhere; else focused = m.line;
      late.ends[0](outgoingOf([commitOf("a1", "a.ts")])); await settle();
      const ok = body.all().find(n => n.tag === "button" && n.textContent === t("publish.sendAgain"));
      expect(ok).toBeTruthy();
      expect(focused === ok).toBe(!typing);
      expect(focused).not.toBe(elsewhere); // the modal has it: nothing typed goes on into the page
      await m.press(body, "publish.cancel");
      focused = null;
    }
  });
  it("starts a look in another folder at once, and the old answer neither shows nor blocks", async () => {
    const { m, late } = await taken();
    m.where.cwd = "/other"; m.ui.sync(); await settle();
    await begin(m);
    expect(m.panel.hidden).toBe(false);
    expect(m.panel.all().some(n => n.tag === "input")).toBe(true);
    late.ends[0](outgoingOf([commitOf("a1", "a.ts")])); await settle();
    expect(body.children).toEqual([]);
    expect(m.panel.all().some(n => n.tag === "input")).toBe(true);
    await m.press(m.panel, "publish.cancel");
  });
  it("a first look in another folder is not spoiled by the answer for the earlier one", async () => {
    const infos = waiting<PublishInfo>();
    let slow = true;
    const m = mount({ ...repo, git_publish_info: () => (slow ? infos.ask() : { ...info, repo: "o/new" }), git_publish_review: () => reviewOf(ONE) });
    await begin(m);
    m.where.cwd = "/other"; slow = false;
    await begin(m);
    infos.ends[0]({ ...info, repo: "o/old" }); await settle();
    await m.press(m.panel, "publish.continue");
    expect(body.text()).toContain("o/new");
    expect(body.text()).not.toContain("o/old");
    await m.press(body, "publish.cancel");
  });
  it("keeps what was typed when the list changed before the commit", async () => {
    let more = false;
    const m = mount({ ...repo, git_publish_review: () => ({ ...reviewOf(ONE), older: outgoingOf(more ? [commitOf("c3", "late")] : []) }), git_publish_commit: () => SHA });
    await begin(m);
    const inputs = () => m.panel.all().filter(n => n.tag === "input" || n.tag === "textarea");
    inputs()[0].value = "my/branch"; inputs()[0].on.input?.(); inputs()[1].value = "My own title"; inputs()[2].value = "My own text";
    await m.press(m.panel, "publish.continue"); more = true;
    await m.press(body, "publish.confirm");
    await m.press(m.panel, "publish.sendAgain");
    expect(inputs().slice(0, 3).map(n => n.value)).toEqual(["my/branch", "My own title", "My own text"]);
    inputs()[1].value = "Another"; inputs()[1].on.input?.();
    expect(inputs()[0].value).toBe("my/branch"); // a name the person typed stays theirs
    await m.press(m.panel, "publish.cancel");
    // Another folder by now: what was typed for the first one stays there.
    more = false;
    await begin(m);
    inputs()[1].value = "Typed for the first folder";
    await m.press(m.panel, "publish.continue"); more = true;
    await m.press(body, "publish.confirm");
    m.where.cwd = "/other";
    await m.press(m.panel, "publish.sendAgain");
    expect(inputs()[1].value).toBe("a.ts");
    await m.press(m.panel, "publish.cancel");
  });
  it("the panel does not take the focus from somebody who types elsewhere while a step runs", async () => {
    let refuse: (e: unknown) => void = () => {};
    const m = mount({ ...repo, git_publish_review: () => reviewOf(ONE), git_publish_commit: () => SHA, git_publish_push: () => new Promise((_, no) => { refuse = no; }) });
    await m.publish();
    const elsewhere = new FakeNode("textarea");
    await m.press(body, "publish.confirm");
    focused = elsewhere;
    refuse("publish:network"); await settle();
    expect(m.panel.text()).toContain(t("publish.err.network"));
    expect(focused).toBe(elsewhere);
    focused = null;
  });
  it("the list goes once it is sent, and stays while it is not", async () => {
    let push: (v: unknown) => void = () => {}, pr: (v: unknown) => void = () => {};
    const m = mount({ ...repo, git_publish_review: () => ({ ...reviewOf(ONE), older: outgoingOf(OLD) }), git_publish_commit: () => SHA,
      git_publish_outgoing: () => outgoingOf([commitOf("a1", "a.ts"), ...OLD]), git_publish_push: () => new Promise(r => { push = r; }), github_open_pr: () => new Promise(r => { pr = r; }) });
    await m.publish();
    await m.press(body, "publish.confirm");
    expect(m.panel.text()).toContain("Older one");
    push(undefined); await settle();
    expect(m.panel.text()).not.toContain("Older one");
    pr(opened.github_open_pr()); await settle();
  });
  it("after closing, the focus goes to Send again, or else to the line that says there is nothing", async () => {
    const m = mount({ ...repo, git_publish_review: () => reviewOf(ONE), git_publish_commit: () => SHA, git_publish_push: () => { throw "publish:network"; } });
    await m.publish();
    await m.press(body, "publish.confirm");
    await m.press(m.panel, "publish.close");
    expect(focused).toBe(m.line.lastElementChild);
    const none = mount({ ...repo, git_publish_review: () => reviewOf(ONE) });
    await none.publish(); await none.press(body, "publish.cancel");
    none.where.listing = []; none.ui.sync(); await settle();
    await none.press(none.panel, "publish.cancel");
    const note = none.ui.note as unknown as FakeNode & { tabIndex: number };
    expect([focused === note, note.tabIndex]).toEqual([true, -1]);
    focused = null;
  });
  it("says that it is not known what GitHub has, and never that there are no others", async () => {
    const m = mount({ ...repo, git_publish_review: () => ({ ...reviewOf(ONE), older: outgoingOf([], false) }) });
    await m.publish();
    expect(body.text()).toContain(t("publish.remoteUnknown"));
    expect(body.text()).not.toContain(t("publish.older", { n: 0 }));
    await m.press(body, "publish.cancel");
  });
  it("shows the list anew when it has changed, and sends only after a new yes to that list", async () => {
    let list = outgoingOf([commitOf("a1", "a.ts"), commitOf("d4", "Came in between")]);
    const m = mount({ ...repo, ...opened, git_publish_review: () => reviewOf(ONE), git_publish_commit: () => SHA, git_publish_outgoing: () => list });
    await m.publish();
    await m.press(body, "publish.confirm");
    expect(m.panel.text()).toContain(t("publish.err.outgoingChanged"));
    expect(m.cmds()).not.toContain("git_publish_push");
    await m.press(m.panel, "publish.sendAgain");
    expect(body.text()).toContain("Came in between");
    expect(m.cmds()).not.toContain("git_publish_push");
    list = outgoingOf([...list.commits, commitOf("e5", "One more")]); // while the list is being read
    await m.press(body, "publish.sendAgain");
    expect(m.cmds()).not.toContain("git_publish_push");
    await m.press(m.panel, "publish.sendAgain");
    await m.press(body, "publish.sendAgain");
    expect(m.panel.text()).toContain("#42");
  });
  it("takes a failed push up again after its card is closed, with nothing left to change: the same commit, a new yes", async () => {
    let refuse = true;
    const asked: string[] = [], mem = createMemoryGovernance();
    const gov = { ...mem, request: (kind: string, detail: never) => { asked.push(kind); return mem.request(kind, detail); } } as Governance;
    const m = mount({ ...repo, ...opened, git_publish_review: () => reviewOf(ONE), git_publish_commit: () => SHA, git_publish_push: () => { if (refuse) throw new Error("publish:network"); } }, gov);
    await m.publish();
    await m.press(body, "publish.confirm");
    expect(m.line.hidden).toBe(true); // the card itself offers it
    await m.press(m.panel, "publish.close");
    m.where.listing = [];
    m.ui.sync(); await settle();
    expect(m.line.hidden).toBe(false);
    expect(m.line.text()).toMatch(/Not finished yet: \S*a\.ts/);
    m.where.cwd = "/other"; m.ui.sync();
    expect(m.line.hidden).toBe(true);
    m.where.cwd = "/w"; m.ui.sync();
    refuse = false;
    await m.press(m.line, "publish.sendAgain");
    expect(body.all().some(n => n.className === "pb-commits")).toBe(true);
    expect(asked).toEqual(["git.commit", "git.push"]); // not asked yet
    await m.press(body, "publish.sendAgain");
    expect(asked).toEqual(["git.commit", "git.push", "git.push", "github.pr"]);
    expect(m.calls.filter(c => c.cmd === "git_publish_push").map(c => c.args?.commit)).toEqual([SHA, SHA]);
    expect(m.cmds().filter(c => c === "git_publish_commit")).toHaveLength(1);
    await m.press(m.panel, "publish.close");
    expect(m.line.hidden).toBe(true); // finished
  });
  it("takes up only the PR when the branch is there already, and forgets it on demand", async () => {
    let connected = false;
    const m = mount({ ...repo, github_pat_status: () => ({ connected, signedIn: true }), ...opened, git_publish_review: () => reviewOf(ONE), git_publish_commit: () => SHA });
    await m.publish();
    await m.press(body, "publish.confirm");
    expect(m.panel.text()).toContain(t("publish.err.noPat"));
    await m.press(m.panel, "publish.close");
    connected = true;
    await m.press(m.line, "publish.sendAgain");
    await m.press(body, "publish.cancel");
    expect(m.cmds()).not.toContain("github_open_pr");
    expect(m.line.hidden).toBe(false);
    await m.press(m.line, "publish.sendAgain");
    expect(body.all().some(n => n.className === "pb-commits")).toBe(false);
    connected = false;
    await m.press(body, "publish.sendAgain");
    expect(m.cmds().filter(c => c === "git_publish_push")).toHaveLength(1);
    await m.press(m.panel, "publish.close");
    await m.press(m.line, "publish.dismiss");
    expect(m.line.hidden).toBe(true);
  });
  it("a refusing keychain has its own sentence: at the PR, beside the button and when the key is removed", async () => {
    let refuse = true;
    const refusal = () => { if (refuse) throw "publish:keychainUnreadable"; return { connected: true, signedIn: true }; };
    const m = mount({ ...repo, ...opened, github_pat_status: refusal, github_pat_clear: () => { throw "publish:keychainUnreadable"; }, git_publish_review: () => reviewOf(ONE), git_publish_commit: () => SHA });
    m.ui.sync(); await settle();
    expect(m.foot.text()).toContain(t("publish.err.keychainUnreadable"));
    await m.publish();
    await m.press(body, "publish.confirm");
    expect(m.panel.text()).toContain(t("publish.err.keychainUnreadable"));
    expect(m.panel.all().filter(n => n.tag === "button").map(n => n.textContent)).toEqual([t("publish.close"), t("publish.retry")]);
    expect(m.cmds()).not.toContain("github_open_pr");
    refuse = false;
    m.ui.sync(); await settle();
    expect(m.foot.text()).not.toContain(t("publish.err.keychainUnreadable"));
    await m.press(m.foot, "publish.keyRemove");
    await m.press(body, "publish.keyRemove");
    expect(m.foot.text()).toContain(t("publish.err.keychainUnreadable"));
  });
  it("offers a new try, and no other branch name, when the yes ran out", async () => {
    const gov = { ...createMemoryGovernance(), approve: async () => ({ token: "", ended: true }) } as Governance;
    const m = mount({ ...repo, git_publish_review: () => reviewOf(ONE) }, gov);
    await m.publish();
    await m.press(body, "publish.confirm");
    expect(m.panel.text()).toContain(t("publish.err.approvalExpired"));
    expect(m.panel.all().filter(n => n.tag === "button").map(n => n.textContent)).toEqual([t("publish.close"), t("publish.retry")]);
  });
  const buttons = (n: FakeNode) => n.all().filter(x => x.tag === "button").map(x => x.textContent);
  const NEXT = commitOf("f6", "One on top", 4);
  it("a branch with a commit on top goes out with a new yes to the new list, and not before", async () => {
    let tip = SHA, refuse = true;
    const m = mount({
      ...repo, ...opened, git_publish_info: () => ({ ...info, branch: suggestBranch("a.ts"), commit: tip }), git_publish_review: () => reviewOf(ONE), git_publish_commit: () => SHA,
      git_publish_outgoing: a => { if (a?.commit !== tip) throw "publish:wrongBranch"; return outgoingOf(tip === SHA ? [commitOf("a1", "a.ts")] : [NEXT, commitOf("a1", "a.ts")]); },
      git_publish_push: () => { if (refuse) { refuse = false; throw "publish:pushRejected"; } },
    });
    await m.publish();
    await m.press(body, "publish.confirm");
    tip = NEXT.id;
    await m.press(m.panel, "publish.retry");
    expect(m.panel.text()).toContain(t("publish.err.wrongBranch"));
    await m.press(m.panel, "publish.sendAgain");
    for (const said of [t("publish.branchMoved"), "One on top", t("publish.older", { n: 1 })]) expect(body.text()).toContain(said);
    await m.press(body, "publish.cancel"); // a no leaves the approved commit as it was
    await m.press(m.panel, "publish.close");
    await m.press(m.line, "publish.sendAgain");
    expect(body.text()).toContain(t("publish.branchMoved"));
    expect(m.cmds().filter(c => c === "git_publish_push")).toHaveLength(1);
    await m.press(body, "publish.sendAgain");
    expect(m.calls.filter(c => c.cmd === "git_publish_push").map(c => c.args?.commit)).toEqual([SHA, NEXT.id]);
    expect(m.panel.text()).toContain("#42");
  });
  it("another origin after the yes: the new repository is shown, and the branch goes there only after a new yes", async () => {
    let now: string | null = info.repo;
    const elsewhere = (a?: Record<string, unknown>) => { if (a?.repo !== now) throw "publish:originChanged"; };
    const m = mount({
      ...repo, git_publish_info: () => ({ ...info, repo: now, base: now === info.repo ? "main" : "trunk" }), git_publish_review: () => reviewOf(ONE), git_publish_commit: () => SHA,
      git_publish_push: a => { elsewhere(a); if (now === info.repo) now = "o/other"; }, github_open_pr: a => { elsewhere(a); return opened.github_open_pr(); },
    });
    await m.publish();
    await m.press(body, "publish.confirm"); // the origin changes between push and PR
    expect(m.panel.text()).toContain(t("publish.err.originChanged"));
    expect(buttons(m.panel)).toEqual([t("publish.close"), t("publish.sendAgain")]);
    now = null;
    await m.press(m.panel, "publish.sendAgain");
    expect(m.panel.text()).toContain(t("publish.noRepo"));
    now = "o/other";
    await m.press(m.panel, "publish.retry");
    for (const said of ["o/other", "→ trunk", t("publish.repoMoved"), t("publish.outgoing", { n: 1 })]) expect(body.text()).toContain(said);
    expect(m.cmds().filter(c => c === "git_publish_push")).toHaveLength(1);
    await m.press(body, "publish.sendAgain");
    expect(m.calls.filter(c => c.cmd === "git_publish_push").map(c => c.args?.repo)).toEqual([info.repo, "o/other"]);
    expect(m.calls.filter(c => c.cmd === "github_open_pr").at(-1)!.args).toMatchObject({ repo: "o/other", base: "trunk" });
    expect(m.panel.text()).toContain("#42");
    expect(m.panel.all().find(n => n.attrs.role === "status")!.text()).toContain(t("publish.doneSub")); // said aloud
  });
  it("a success in another repository does not settle what is uncertain in the first", async () => {
    let now = info.repo, end: string | null = "publish:pushUnsure";
    const m = mount({ ...repo, ...opened, git_publish_info: () => ({ ...info, repo: now }), git_publish_review: () => reviewOf(ONE), git_publish_commit: () => SHA, git_publish_push: () => { if (end) throw end; } });
    await m.publish();
    await m.press(body, "publish.confirm");
    now = "o/other"; end = null;
    await m.press(m.panel, "publish.close");
    await m.press(m.line, "publish.sendAgain");
    await m.press(body, "publish.sendAgain");
    expect(m.panel.text()).toContain("#42");
    now = info.repo; end = "publish:unknown"; // the host proves that nothing went out this time
    await m.press(m.panel, "publish.close");
    await m.publish();
    await m.press(body, "publish.confirm");
    expect(m.panel.text()).toContain(t("publish.err.stepFailed"));
    expect(m.panel.text()).toContain(t("publish.earlierUnsure"));
  });
  it("an uncertain push is remembered beside a later 'nothing was sent', until one succeeds", async () => {
    let end: string | null = "publish:configInPush";
    const m = mount({ ...repo, ...opened, git_publish_review: () => reviewOf(ONE), git_publish_commit: () => SHA, git_publish_push: () => { if (end) throw end; } });
    await m.publish();
    await m.press(body, "publish.confirm");
    expect(m.panel.text()).toContain(t("publish.err.configInPush"));
    expect(m.panel.text()).not.toContain(t("publish.earlierUnsure"));
    end = "publish:unsafeConfig";
    await m.press(m.panel, "publish.retry");
    expect(m.panel.text()).toContain(t("publish.err.unsafeConfig"));
    expect(m.panel.text()).toContain(t("publish.earlierUnsure"));
    await m.press(m.panel, "publish.close");
    await m.press(m.line, "publish.sendAgain");
    expect(body.text()).toContain(t("publish.earlierUnsure"));
    end = null;
    await m.press(body, "publish.sendAgain");
    expect(m.panel.text()).toContain("#42");
    end = "publish:network";
    await m.press(m.panel, "publish.close");
    await m.publish();
    await m.press(body, "publish.confirm");
    expect(m.panel.text()).toContain(t("publish.err.network"));
    expect(m.panel.text()).not.toContain(t("publish.earlierUnsure"));
  });
  it("a PR that is open without a link is finished: no second try and no line that says otherwise", async () => {
    const m = mount({ ...repo, git_publish_review: () => reviewOf(ONE), git_publish_commit: () => SHA, github_open_pr: () => { throw "publish:prNoLink"; } });
    await m.publish();
    await m.press(body, "publish.confirm");
    expect(m.panel.text()).toContain(t("publish.err.prNoLink"));
    expect(buttons(m.panel)).toEqual([t("publish.close")]);
    await m.press(m.panel, "publish.close");
    expect(m.line.hidden).toBe(true);
  });
  it("does not take the focus from somebody who types elsewhere when the form opens", async () => {
    let read: (r: PublishReview) => void = () => {};
    const m = mount({ ...repo, ...opened, git_publish_review: () => new Promise<PublishReview>(r => { read = r; }), git_publish_commit: () => SHA });
    await m.press(Object.assign(new FakeNode("div"), { children: [m.ui.button as unknown as FakeNode] }), "publish.button").catch(() => {});
    const elsewhere = new FakeNode("textarea");
    focused = elsewhere;
    read(reviewOf(ONE)); await settle();
    expect(m.panel.all().some(n => n.tag === "input")).toBe(true);
    expect(focused).toBe(elsewhere);
    focused = null;
  });
  it("a branch that moved on stops before the native question, and the same try is not offered again", async () => {
    const asked: string[] = [], mem = createMemoryGovernance();
    const gov = { ...mem, request: (kind: string, detail: never) => { asked.push(kind); return mem.request(kind, detail); } } as Governance;
    const m = mount({ ...repo, git_publish_review: () => reviewOf(ONE), git_publish_commit: () => SHA, git_publish_outgoing: () => { throw "publish:wrongBranch"; } }, gov);
    await m.publish();
    await m.press(body, "publish.confirm");
    expect(m.panel.text()).toContain(t("publish.err.wrongBranch"));
    expect(buttons(m.panel)).toEqual([t("publish.close"), t("publish.sendAgain")]);
    expect(asked).toEqual(["git.commit"]);
    expect(m.calls.find(c => c.cmd === "git_publish_outgoing")!.args).toMatchObject({ cwd: "/w", branch: suggestBranch("a.ts"), commit: SHA });
  });
  it("keeps the list in sight while the native dialog asks", async () => {
    let during = "";
    const mem = createMemoryGovernance(), gov = { ...mem, approve: (id: string) => { during ||= m.panel.text(); return mem.approve(id); } } as Governance;
    const m = mount({ ...repo, ...opened, git_publish_review: () => ({ ...reviewOf(ONE), older: outgoingOf(OLD) }), git_publish_commit: () => SHA, git_publish_outgoing: () => outgoingOf([commitOf("a1", "a.ts"), ...OLD]) }, gov);
    await m.publish();
    await m.press(body, "publish.confirm");
    expect(during).toContain("Older one");
    expect(focused).toBe(m.panel);
    const elsewhere = new FakeNode("textarea");
    await m.publish();
    const ok = body.all().find(n => n.textContent === t("publish.confirm"))!;
    focused = elsewhere; // typing in the chat while the steps run
    await ok.on.click(); await settle();
    expect(m.panel.text()).toContain("#42");
    expect(m.panel.text()).not.toContain("Older one");
    expect(focused).toBe(elsewhere);
  });
  it("says that a rule does not allow it, and offers no second try", async () => {
    const gov = { ...createMemoryGovernance(), request: async (kind: string) => ({ actionId: "a", kind, decision: "deny", reason: "rule" }) } as Governance;
    const m = mount({ ...repo, git_publish_review: () => reviewOf(ONE) }, gov);
    await m.press(Object.assign(new FakeNode("div"), { children: [m.ui.button as unknown as FakeNode] }), "publish.button");
    await m.press(m.panel, "publish.continue");
    await m.press(body, "publish.confirm");
    expect(m.panel.text()).toContain(t("publish.err.denied"));
    expect(m.panel.all().filter(n => n.tag === "button").map(n => n.textContent)).toEqual([t("publish.close")]);
  });
});

describe("secrets and errors (criteria 4, 5, 6)", () => {
  it("maps only publish:<code> to a code and drops any other text, so no token can appear in an error", () => {
    expect(errorCode(new Error("publish:network"))).toBe("network");
    for (const hostile of [`fatal: could not read from ${PAT}`, `Authorization: Bearer ghp_${"a".repeat(36)}`, "publish:../../x", "publish:network extra", undefined, 5]) {
      const c = errorCode(hostile);
      expect(c).toBe("unknown");
      expect(c).not.toMatch(/ghp_|github_pat_|Authorization/);
    }
  });
  it("renders a message for every code with no token wording, in all fourteen languages", () => {
    const codes = ["pushRejected", "network", "noWriteAccess", "unauthorized", "notFound", "rateLimit", "conflict", "branchExists", "identity", "commitFailed", "wrongBranch", "nothingToPublish", "tooMany", "cancelled", "keychain", "invalid", "unknown", "unsafeConfig", "changesChanged", "gitAuth", "noPat", "partlyStaged", "denied", "notSignedIn", "outgoingChanged", "remoteMoved", "tooManyCommits", "secretOutgoing", "nestedOnly", "approvalExpired", "keychainUnreadable", "gitTooOld", "originChanged", "pushUnsure", "configInPush", "prUnsure", "prNoLink", "stepFailed"];
    for (const l of LOCALES) for (const c of codes) {
      const m = MESSAGES[l][`publish.err.${c}`];
      expect(m, `${l}:${c}`).toBeTruthy();
      expect(m).not.toMatch(/ghp_|github_pat_|Authorization|Bearer/);
    }
  });
  it("knows every code that the host can answer, and each has a message of its own", () => {
    const rust = read("../../src-tauri/src/publish.rs");
    const block = rust.slice(rust.indexOf("pub fn code(self)"), rust.indexOf("pub fn msg(self)"));
    const codes = [...block.matchAll(/=> "(\w+)"/g)].map(m => m[1]);
    expect(codes.length).toBeGreaterThan(30);
    const view = read("../publish-view.ts");
    for (const c of codes) {
      expect(errorCode(`publish:${c}`), c).toBe(c);
      if (c !== "unknown") expect(view, c).toContain(`case "${c}":`);
    }
  });
  it("push sign-in failures say the Git identity is the fix and that the PR key does not solve it; the key prompt is for the PR step only", () => {
    expect(errorCode(new Error("publish:gitAuth"))).toBe("gitAuth");
    const view = read("../publish-view.ts");
    expect(view).toContain('"publish.err.gitAuth"');
    expect(view).toContain('"publish.err.noPat"');
    expect(view).toMatch(/KEY_CODES\.has\(code\) && \(fail\?\.step \?\? step\) === "pr"/);
    expect(view).not.toContain("github_pat_status"); // no key is asked for before the push
    for (const l of LOCALES) expect(MESSAGES[l]["publish.err.gitAuth"].length, l).toBeGreaterThan(40);
  });
  it("asks for the key before the PR approval when GitHub is not connected, after the push", async () => {
    const calls: string[] = [];
    const gov = { request: async () => { calls.push("request"); return { actionId: "a", token: "t" }; }, approve: async () => ({ token: "t" }) } as unknown as Governance;
    const invoke = async (cmd: string) => { calls.push(cmd); if (cmd === "github_pat_status") return { connected: false }; return "ok"; };
    const r = await runPublish({ invoke, gov } as never, { cwd: "/w", info, draft, from: "pr" });
    expect(r).toMatchObject({ ok: false, step: "pr", code: "noPat" });
    expect(calls).toEqual(["github_pat_status"]);
  });
  it("says that nobody is signed in, instead of asking for a key that no account could keep", async () => {
    const asked: string[] = [];
    const invoke = async (cmd: string) => { asked.push(cmd); return { connected: false, signedIn: false }; };
    expect(await run(createMemoryGovernance(), invoke, { from: "pr" })).toMatchObject({ ok: false, step: "pr", code: "notSignedIn" });
    expect(asked).toEqual(["github_pat_status"]);
  });
  it("never logs, stores or fetches: no console, storage, fetch, XHR or WebSocket in the publish modules", () => {
    for (const f of ["../publish.ts", "../publish-view.ts"]) {
      const src = read(f);
      expect(src, f).not.toMatch(/console\.|setItem|sessionStorage|\bfetch\(|XMLHttpRequest|WebSocket|sendBeacon/);
      if (f.endsWith("view.ts")) expect(src).not.toMatch(/localStorage/);
    }
  });
  it("sends the key to the host once, clears the field, and never reads it back", () => {
    const view = read("../publish-view.ts");
    expect(view).toContain('"github_pat_set", { pat: value }');
    expect(view).toContain('input.value = ""');
    expect(view).not.toMatch(/github_pat_get|key_get|pat_read/);
    expect(view).toContain('input.type = "password"');
  });
  it("renders every name, title, path and message through textContent, never as markup", () => {
    for (const f of ["../publish-view.ts", "../publish.ts"]) expect(read(f), f).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  });
  it("adds no network origin: the only external host named in the publish code is github", () => {
    const hosts = new Set<string>();
    for (const f of ["../publish.ts", "../publish-view.ts"]) for (const m of read(f).matchAll(/https?:\/\/([a-z0-9.-]+)/gi)) hosts.add(m[1]);
    expect([...hosts].filter(h => !/^github\.com$/.test(h))).toEqual([]);
    const csp = JSON.parse(read("../../src-tauri/tauri.conf.json")).app.security.csp as string;
    expect(csp.split(";").find(d => d.trim().startsWith("connect-src"))!.split(/\s+/)).not.toContain("https:");
  });
});

describe("i18n (criterion 7)", () => {
  const keys = Object.keys(MESSAGES.en).filter(k => k.startsWith("publish."));
  const src = ["../publish-view.ts", "../publish.ts", "../ui.ts"].map(read).join("\n");
  it("has every publish.* key in all fourteen languages with the same placeholders", () => {
    expect(keys.length).toBeGreaterThanOrEqual(60);
    for (const l of LOCALES) for (const k of keys) {
      expect(MESSAGES[l][k]?.trim(), `${l}:${k}`).toBeTruthy();
      expect([...MESSAGES[l][k].matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort(), `${l}:${k}`).toEqual([...MESSAGES.en[k].matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort());
    }
  });
  it("has no unused key and no used key that is missing", () => {
    const used = new Set([...src.matchAll(/["'`](publish\.[\w.]+)["'`]/g)].map(m => m[1]));
    expect(keys.filter(k => !used.has(k))).toEqual([]);
    expect([...used].filter(k => !keys.includes(k))).toEqual([]);
  });
  it("the native question and the page say the same of a remote that is not known", () => {
    const line = read("../../src-tauri/src/native_presentation.rs").split("\n").find(l => l.trim().startsWith('"remote_unknown" => Some(['))!;
    const native = [...line.slice(line.indexOf("[")).matchAll(/"([^"]+)"/g)].map(m => m[1]);
    expect(native).toEqual((["en", "tr", "es-419", "pt-BR", "de", "fr", "ja", "ar", "it", "ko", "id", "pl", "hi", "zh-Hans"] as const).map(l => MESSAGES[l]["publish.remoteUnknown"]));
  });
  it("the other languages are real translations, not the English text", () => {
    const short = new Set(["publish.repo", "publish.branchRow", "publish.filesRow", "publish.branch", "publish.errLabel"]);
    for (const l of LOCALES.filter(x => x !== "en")) {
      const same = keys.filter(k => MESSAGES[l][k] === MESSAGES.en[k] && !short.has(k));
      expect(same, l).toEqual([]);
    }
  });
  it("never uses the old 'commit and open PR' wording on any surface or in any language", () => {
    const old = /Commit ve PR aç|Commit and open (a )?PR|Commit & open PR|Confirmar y abrir PR/i;
    for (const l of LOCALES) for (const [k, v] of Object.entries(MESSAGES[l])) expect(v, `${l}:${k}`).not.toMatch(old);
    for (const f of ["../publish-view.ts", "../publish.ts", "../ui.ts"]) expect(read(f), f).not.toMatch(old);
  });
  it("keeps the chat free of diffs, file lists and step dumps: the publish UI lives in the changes panel only", () => {
    const view = read("../publish-view.ts");
    expect(view).not.toMatch(/chat|transcript|appendMessage/i);
    expect(read("../ui.ts").slice(read("../ui.ts").indexOf("if (isPublishEnabled())"), read("../ui.ts").indexOf("const renderChanges"))).toContain("changesSec.append");
  });
});
