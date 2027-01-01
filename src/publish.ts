/**
 * "Yayına hazırla" (BRA-UI-10): the pure half. Flag, validation, summary, error mapping and the governed
 * three-step run (commit, push, PR). Default OFF behind a local flag; see `isPublishEnabled`.
 *
 * Nothing here writes or reaches the network by itself: every effect is a host command that needs a one-time
 * approval token for its exact fields (native dialog). The GitHub token never passes through this module: it
 * is stored and used by the host only. A yes to a commit is a yes to one state of the files: the host makes a digest over
 * path, kind of change and content (`git_publish_review`), binds it to the token and compares again before it commits. The
 * push names the id of that commit and a digest over every commit that would go out with it (`git_publish_outgoing`). Errors arrive as `publish:<code>` and map to words, never raw output.
 */
import type { ActionDetail, Governance } from "./governance";
import { changeSummary, type ChangeView } from "./changes";

// UI-10b merge edildi; açma kurucu kararı: bu bayrak hiçbir yapıda açılmaz ve varsayılanı açılmaz (açmak kurucu işidir, ayrı).
// Kodda bu anahtara "1" yazan bir yol yoktur (publish.test.ts kilitler).
export const PUBLISH_FLAG_KEY = "bv.flags.publish";
export const MAX_BRANCH = 100;
export const MAX_TITLE = 200;
export const MAX_BODY = 4000;

interface FlagStorage { getItem(key: string): string | null }
export function isPublishEnabled(storage?: FlagStorage): boolean {
  try { return (storage ?? (globalThis as { localStorage?: FlagStorage }).localStorage)?.getItem(PUBLISH_FLAG_KEY) === "1"; } catch { return false; }
}

/** Letters, digits and `._/-` only; mirrors `publish::is_valid_branch` in the host. */
export function isValidBranch(b: string): boolean {
  if (!b || b.length > MAX_BRANCH || b === "HEAD" || b === "@") return false;
  if (!/^[A-Za-z0-9._/-]+$/.test(b)) return false;
  if (/^[-/.]/.test(b) || b.endsWith("/") || b.endsWith(".") || b.endsWith(".lock")) return false;
  if (b.includes("..") || b.includes("//")) return false;
  return b.split("/").every(s => s.length > 0 && !s.startsWith(".") && !s.endsWith(".lock"));
}

const FOLD: Record<string, string> = { ı: "i", İ: "i", ş: "s", Ş: "s", ğ: "g", Ğ: "g", ü: "u", Ü: "u", ö: "o", Ö: "o", ç: "c", Ç: "c" };
/** A suggested branch from the title: `braavo/<slug>`; always valid or the fixed fallback. */
export function suggestBranch(title: string): string {
  const slug = title.replace(/[ıİşŞğĞüÜöÖçÇ]/g, c => FOLD[c] ?? c).normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48).replace(/-+$/, "");
  const b = slug ? `braavo/${slug}` : "braavo/degisiklik";
  return isValidBranch(b) ? b : "braavo/degisiklik";
}

/** Secret-looking paths; mirrors the host's list so the warning appears before anything is asked. */
export function isSecretPath(path: string): boolean {
  const p = path.replace(/\\/g, "/").toLowerCase();
  if (p.split("/").some(s => [".ssh", ".aws", ".gnupg", ".kube", ".docker"].includes(s))) return true;
  const b = p.split("/").pop() ?? p;
  if (b === ".env" || b.startsWith(".env.") || b.endsWith(".env") || b === ".envrc" || b.startsWith("config.env")) return true;
  if ([".pem", ".key", ".p12", ".pfx", ".jks", ".keystore"].some(e => b.endsWith(e)) || b.includes(".key.")) return true;
  if (/^id_(rsa|dsa|ecdsa|ed25519)(\..*)?$/.test(b) || /^(credentials?|secrets?)(\..*)?$/.test(b)) return true;
  return [".npmrc", ".netrc", ".pypirc"].includes(b);
}

export interface PublishDraft { branch: string; title: string; body: string; draft: boolean }
export type DraftProblem = "branch" | "title" | "body";
export function draftProblems(d: PublishDraft): DraftProblem[] {
  const out: DraftProblem[] = [];
  if (!isValidBranch(d.branch.trim())) out.push("branch");
  const t = d.title.trim();
  if (!t || [...t].length > MAX_TITLE || /[\r\n\0]/.test(d.title)) out.push("title");
  if ([...d.body].length > MAX_BODY || d.body.includes("\0")) out.push("body");
  return out;
}

export interface PublishSummary { files: number; added: number; removed: number; secrets: string[]; tests: "unknown" }
/** Test status is never inferred: the app does not run or parse the project's tests, so it is always "unknown". */
export function publishSummary(views: ChangeView[]): PublishSummary {
  const s = changeSummary(views);
  return { ...s, secrets: views.map(v => v.path).filter(isSecretPath), tests: "unknown" };
}

export type PublishErrorCode =
  | "invalidBranch" | "invalidText" | "nothingToPublish" | "tooMany" | "secretFile" | "notGithub" | "noPat" | "keychainUnavailable"
  | "branchExists" | "identity" | "commitFailed" | "wrongBranch" | "pushRejected" | "noWriteAccess" | "unauthorized" | "notFound"
  | "rateLimit" | "network" | "conflict" | "unsafeConfig" | "gitAuth" | "changesChanged" | "partlyStaged" | "denied" | "notSignedIn" | "cancelled"
  | "outgoingChanged" | "remoteMoved" | "tooManyCommits" | "secretOutgoing" | "nestedOnly" | "approvalExpired" | "keychainUnreadable" | "gitTooOld"
  | "originChanged" | "pushUnsure" | "configInPush" | "prUnsure" | "prNoLink" | "unknown";
const CODES: readonly string[] = ["invalidBranch", "invalidText", "nothingToPublish", "tooMany", "secretFile", "notGithub", "noPat", "keychainUnavailable", "branchExists", "identity", "commitFailed", "wrongBranch", "pushRejected", "noWriteAccess", "unauthorized", "notFound", "rateLimit", "network", "conflict", "unsafeConfig", "gitAuth", "changesChanged", "partlyStaged", "denied", "notSignedIn", "cancelled", "outgoingChanged", "remoteMoved", "tooManyCommits", "secretOutgoing", "nestedOnly", "approvalExpired", "keychainUnreadable", "gitTooOld", "originChanged", "pushUnsure", "configInPush", "prUnsure", "prNoLink", "unknown"];
/** After these nobody knows whether something arrived at GitHub. */
export const UNSURE: ReadonlySet<PublishErrorCode> = new Set(["pushUnsure", "configInPush", "prUnsure"]);

/** `publish:<code>` from the host becomes a known code; anything else (including free text) becomes "unknown". The text itself is dropped. */
export function errorCode(e: unknown): PublishErrorCode {
  const m = /^publish:(\w+)$/.exec(String(e instanceof Error ? e.message : e).trim());
  return m && CODES.includes(m[1]) ? (m[1] as PublishErrorCode) : "unknown";
}

/** An error of a command that sends: without a code of the host nothing proves that nothing went out. */
const orUnsure = (unsure: "pushUnsure" | "prUnsure") => (e: unknown): never => {
  // The host's own "unknown" does prove it: its uncertain ends have codes of their own.
  throw errorCode(e) !== "unknown" || String(e instanceof Error ? e.message : e).trim() === "publish:unknown" ? e : new Error(`publish:${unsure}`);
};

const utf8 = new TextEncoder();
/** THE canonical file order: UTF-8 byte order, duplicates dropped. The host sorts the same way before it binds the token
 * (`publish::canonical_files`), so both sides bind identical bytes whatever order git or the changes list used. */
export function byteSort(files: readonly string[]): string[] {
  return [...new Set(files)].map(f => ({ f, b: utf8.encode(f) })).sort((x, y) => {
    const n = Math.min(x.b.length, y.b.length);
    for (let i = 0; i < n; i++) if (x.b[i] !== y.b[i]) return x.b[i] - y.b[i];
    return x.b.length - y.b.length;
  }).map(o => o.f);
}

export type PublishStep = "commit" | "push" | "pr";
/** `commit`: the one that `branch` stands on now. */
export interface PublishInfo { branch: string | null; repo: string | null; base: string; commit?: string | null }
export interface PublishOutcome { ok: true; number: number; url: string; sha: string }
/** `sha`: the commit that was approved and made, so that a later try goes on with that one and no other. */
export interface PublishFailure { ok: false; step: PublishStep; code: PublishErrorCode; sha?: string }
type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

/** One state of the files, as the host read it. `status`: A new, D deleted, anything else changed. `link`: a separate git repository, of which only a link goes along. */
export interface ReviewedFile { path: string; status: string; added: number; removed: number; link?: boolean }
/** `paths`: the names of its files; fewer than `files` only in a list far too long to read. `links`: those that are a link to a separate repository. */
export interface OutgoingCommit { id: string; title: string; files: number; paths: string[]; links: string[] }
/** Every commit a push would send, newest first, held against what GitHub has just said it has. `known: false`: that cannot be told here, so some may be there already. */
export interface Outgoing { digest: string; known: boolean; commits: OutgoingCommit[]; files: number }
/** `leftOut`: separate git repositories that stay out. `older`: what would go out below the new commit. */
export interface PublishReview { digest: string; files: ReviewedFile[]; leftOut: string[]; older: Outgoing }
const isNames = (n: unknown) => Array.isArray(n) && n.every(s => typeof s === "string");
const isOutgoing = (o: Outgoing | null | undefined): o is Outgoing => !!o && typeof o.digest === "string" && !!o.digest && typeof o.known === "boolean"
  && typeof o.files === "number" && Array.isArray(o.commits) && o.commits.every(c => isCommitId(c?.id) && typeof c.title === "string" && typeof c.files === "number" && isNames(c.paths) && isNames(c.links));
/** Reads from the host what a push of `commit` to `repo` would send right now; the host asks GitHub for that. It must still be the tip of `branch`. Throws `publish:<code>`. Only a list read here can be approved. */
export async function readOutgoing(invoke: Invoke, cwd: string, branch: string, repo: string, commit: string): Promise<Outgoing> {
  const o = (await invoke("git_publish_outgoing", { cwd, branch, repo, commit })) as Outgoing | null | undefined;
  if (!isOutgoing(o)) throw new Error("publish:unknown");
  return o;
}
/** Reads the state from the host right now, and whether its commits could go out to `repo`. Throws `publish:<code>`; an answer of another shape is "unknown". */
export async function readReview(invoke: Invoke, cwd: string, repo: string): Promise<PublishReview> {
  const r = (await invoke("git_publish_review", { cwd, repo })) as PublishReview | null | undefined;
  if (!r || typeof r.digest !== "string" || !r.digest || !Array.isArray(r.files) || !Array.isArray(r.leftOut) || !isOutgoing(r.older)) throw new Error("publish:unknown");
  return r;
}
export function reviewCounts(r: PublishReview): { files: number; added: number; removed: number } {
  return r.files.reduce((s, f) => ({ files: s.files + 1, added: s.added + f.added, removed: s.removed + f.removed }), { files: 0, added: 0, removed: 0 });
}
export const isCommitId = (s: unknown): s is string => typeof s === "string" && /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(s);

/** The key belongs to the workspace and person signed in on this computer. A state that is not known is null, never "connected"; `unreadable`: the keychain refused. */
export interface KeyStatus { connected?: boolean; signedIn?: boolean; unreadable?: true }
export async function keyStatus(invoke: Invoke): Promise<KeyStatus | null> {
  try { return (await invoke("github_pat_status")) as KeyStatus | null; } catch (e) { return errorCode(e) === "keychainUnreadable" ? { unreadable: true } : null; }
}
export async function removeKey(invoke: Invoke): Promise<void> {
  await invoke("github_pat_clear");
}

export interface RunDeps { invoke: Invoke; gov: Governance; onStep?: (step: PublishStep, state: "run" | "done") => void }
/** `seen`: the commits the person was shown besides the one that is made here. A push that would send any other is not even asked for. */
export interface RunInput { cwd: string; info: PublishInfo; draft: PublishDraft; review?: PublishReview; from?: PublishStep; sha?: string; seen?: readonly string[] }

/** One governed step: request -> native approval -> one-time token -> host command. A no from the person is "cancelled", a no from a rule is "denied", a yes that ran out is "approvalExpired"; nothing ran. */
async function gated<T>(deps: RunDeps, kind: string, detail: ActionDetail, run: (token: string) => Promise<T>): Promise<T> {
  const r = await deps.gov.request(kind, detail);
  if (r.decision === "deny") throw new Error("publish:denied");
  let token = r.token;
  if (r.decision !== "auto-allow") {
    const a = await deps.gov.approve(r.actionId).catch(() => null);
    if (!a?.token && a?.ended) throw new Error("publish:approvalExpired");
    token = a?.token;
  }
  if (!token) throw new Error("publish:cancelled");
  try {
    const out = await run(token);
    await deps.gov.settle(kind, "success", detail).catch(() => undefined);
    return out;
  } catch (e) {
    await deps.gov.settle(kind, "error", detail).catch(() => undefined);
    throw e;
  }
}

const ORDER: PublishStep[] = ["commit", "push", "pr"];
/** Runs commit, push, PR in order (from `from` on a retry). Stops at the first failure and says which step. */
export async function runPublish(deps: RunDeps, input: RunInput): Promise<PublishOutcome | PublishFailure> {
  const { cwd, info, draft, review } = input;
  const branch = draft.branch.trim(), title = draft.title.trim(), body = draft.body.trim();
  const repo = info.repo ?? "";
  let sha = input.sha ?? "";
  let step: PublishStep = input.from ?? "commit";
  try {
    if (!isValidBranch(branch)) throw new Error("publish:invalidBranch");
    // The state the user confirmed must still be what is on disk, before anything is asked. The host compares again when it commits.
    if (step === "commit") {
      deps.onStep?.(step, "run");
      const now = review && await readReview(deps.invoke, cwd, repo);
      if (!review || now?.digest !== review.digest) throw new Error("publish:changesChanged");
      // The same for the older commits: a push that would be refused is not worth a yes to the commit.
      const shown = new Set(review.older.commits.map(c => c.id));
      if (!now.older.commits.every(c => shown.has(c.id))) throw new Error("publish:outgoingChanged");
    }
    // A push names the commit that was approved. Without one there is nothing to push.
    if (step === "push" && !isCommitId(sha)) throw new Error("publish:wrongBranch");
    for (const s of ORDER.slice(ORDER.indexOf(step))) {
      step = s;
      deps.onStep?.(s, "run");
      if (s === "commit") {
        const files = byteSort(review!.files.map(f => f.path));
        const made = await gated(deps, "git.commit", { summary: "git commit", cwd, branch, title, body, files, digest: review!.digest }, token =>
          deps.invoke("git_publish_commit", { token, cwd, branch, title, body, ts: Date.now() }));
        if (!isCommitId(made)) throw new Error("publish:unknown");
        sha = made;
      } else if (s === "push") {
        const list = await readOutgoing(deps.invoke, cwd, branch, repo, sha);
        const seen = new Set([sha, ...(input.seen ?? review?.older.commits.map(c => c.id) ?? [])]);
        if (!list.commits.every(c => seen.has(c.id))) throw new Error("publish:outgoingChanged");
        await gated(deps, "git.push", { summary: "git push", cwd, branch, repo, commit: sha, digest: list.digest }, token => deps.invoke("git_publish_push", { token, cwd, branch, repo, commit: sha, digest: list.digest, ts: Date.now() }).catch(orUnsure("pushUnsure")));
      } else {
        // Not connected: say so BEFORE the approval dialog, so no approval is spent on a step that cannot run.
        const st = await keyStatus(deps.invoke);
        if (st?.unreadable) throw new Error("publish:keychainUnreadable");
        if (st?.signedIn === false) throw new Error("publish:notSignedIn");
        if (st?.connected === false) throw new Error("publish:noPat");
        const pr = (await gated(deps, "github.pr", { summary: "open pull request", cwd, branch, base: info.base, repo, title, body, draft: draft.draft }, token =>
          deps.invoke("github_open_pr", { token, cwd, branch, base: info.base, repo, title, body, draft: draft.draft, ts: Date.now() }).catch(orUnsure("prUnsure")))) as { number?: unknown; url?: unknown };
        deps.onStep?.(s, "done");
        const url = typeof pr?.url === "string" && pr.url.startsWith("https://github.com/") ? pr.url : "";
        if (!url || typeof pr.number !== "number") return { ok: false, step: s, code: "prNoLink", sha };
        return { ok: true, number: pr.number, url, sha };
      }
      deps.onStep?.(s, "done");
    }
  } catch (e) {
    return { ok: false, step, code: errorCode(e), ...(sha ? { sha } : {}) };
  }
  return { ok: false, step, code: "unknown" };
}
