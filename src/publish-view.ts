/**
 * "Yayına hazırla" screens (BRA-UI-10): the button under the changes list, the hand-over screen, the in-app
 * confirmation, the GitHub key dialog, progress, done and the error cards. Plain DOM. Every name, title, path and
 * message goes in through `textContent`, never as markup. Status is glyph + word + colour; colour only touches the glyph.
 *
 * The in-app confirmation is a preview. The authority is the host's native dialog, which each step (commit, push, PR)
 * passes in `runPublish`; nothing is written or sent before it. See publish.ts.
 */
import type { Governance } from "./governance";
import type { ChangeView } from "./changes";
import { isolated, ltr } from "./bidi";
import {
  draftProblems, errorCode, isCommitId, keyStatus, publishSummary, readOutgoing, readReview, removeKey, reviewCounts, runPublish, suggestBranch, UNSURE,
  type PublishDraft, type PublishErrorCode, type PublishFailure, type Outgoing, type OutgoingCommit, type PublishInfo, type PublishReview, type PublishStep,
} from "./publish";

type Translate = (key: string, vars?: Record<string, string | number>) => string;
type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

export interface PublishUiDeps {
  t: Translate;
  invoke: Invoke;
  gov: Governance;
  cwd: () => string;
  views: () => ChangeView[];
  /** Hides/shows the plain changes list while a publish screen is open. */
  setListHidden: (hidden: boolean) => void;
  /** Focus containment for the two modals (ui.ts `containDialog`). */
  contain: (card: HTMLElement, dismiss: () => void) => () => void;
  copy?: (text: string) => Promise<void>;
}
export interface PublishUi { button: HTMLButtonElement; note: HTMLElement; panel: HTMLElement; again: HTMLElement; key: HTMLElement; sync(): void }

function make<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}
function btn(cls: string, label: string, onClick: () => void): HTMLButtonElement {
  const b = make("button", cls, label);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}
const GLYPH = { done: "✓", run: "●", wait: "○", err: "■", ask: "◆" } as const;
function status(kind: keyof typeof GLYPH, word: string): HTMLElement {
  const s = make("span", `pb-status pb-${kind}`);
  s.append(make("span", "pb-glyph", GLYPH[kind]), make("span", "pb-word", word));
  return s;
}

/** Host error code to its message key. Literal keys, so the unused-key test can see every one. */
function errorKey(code: PublishErrorCode): string {
  switch (code) {
    case "pushRejected": return "publish.err.pushRejected";
    case "network": return "publish.err.network";
    case "noWriteAccess": return "publish.err.noWriteAccess";
    case "unauthorized": return "publish.err.unauthorized";
    case "noPat": return "publish.err.noPat";
    case "gitAuth": return "publish.err.gitAuth";
    case "notFound": return "publish.err.notFound";
    case "rateLimit": return "publish.err.rateLimit";
    case "conflict": return "publish.err.conflict";
    case "branchExists": return "publish.err.branchExists";
    case "identity": return "publish.err.identity";
    case "commitFailed": return "publish.err.commitFailed";
    case "wrongBranch": return "publish.err.wrongBranch";
    case "nothingToPublish": return "publish.err.nothingToPublish";
    case "tooMany": return "publish.err.tooMany";
    case "unsafeConfig": return "publish.err.unsafeConfig";
    case "changesChanged": return "publish.err.changesChanged";
    case "partlyStaged": return "publish.err.partlyStaged";
    case "denied": return "publish.err.denied";
    case "notSignedIn": return "publish.err.notSignedIn";
    case "cancelled": return "publish.err.cancelled";
    case "outgoingChanged": return "publish.err.outgoingChanged";
    case "remoteMoved": return "publish.err.remoteMoved";
    case "tooManyCommits": return "publish.err.tooManyCommits";
    case "secretOutgoing": return "publish.err.secretOutgoing";
    case "nestedOnly": return "publish.err.nestedOnly";
    case "approvalExpired": return "publish.err.approvalExpired";
    case "keychainUnreadable": return "publish.err.keychainUnreadable";
    case "gitTooOld": return "publish.err.gitTooOld";
    case "pushUnsure": return "publish.err.pushUnsure";
    case "configInPush": return "publish.err.configInPush";
    case "prUnsure": return "publish.err.prUnsure";
    case "prNoLink": return "publish.err.prNoLink";
    case "originChanged": return "publish.err.originChanged";
    case "keychainUnavailable": return "publish.err.keychain";
    case "secretFile": return "publish.secretTitle";
    case "invalidBranch": case "invalidText": return "publish.err.invalid";
    case "notGithub": return "publish.noRepo";
    default: return "publish.err.unknown";
  }
}
/** The access key only plays a part in the PR step (the push signs in with the user's own Git identity), so key actions are offered there only. */
const KEY_CODES: ReadonlySet<PublishErrorCode> = new Set(["unauthorized", "noWriteAccess", "noPat", "notFound"]);
/** Another branch name does not help with these. */
const NOT_THE_NAME: ReadonlySet<PublishErrorCode> = new Set(["cancelled", "identity", "changesChanged", "partlyStaged", "commitFailed", "unsafeConfig", "nothingToPublish", "denied", "approvalExpired", "tooManyCommits", "secretOutgoing", "nestedOnly", "gitTooOld", "network", "gitAuth", "remoteMoved", "outgoingChanged", "originChanged"]);

/** What was approved is no longer what is there: the state is read and shown again before anything is asked. */
const LOOK_AGAIN: ReadonlySet<PublishErrorCode> = new Set(["outgoingChanged", "wrongBranch", "originChanged"]);

/** The first five names and how many more there are. */
const names = (all: readonly string[]) => all.slice(0, 5).map(n => isolated(visible(n))).join(", ") + (all.length > 5 ? ` +${all.length - 5}` : "");
/** A character nobody sees is shown as one that stands there, as in the native dialog. */
const visible = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Co}\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180d\u2800\u3164\ufe00-\ufe0f\uffa0]/gu, "\ufffd");

/** A publish whose commit is made and whose push or PR has not gone through. */
interface Unfinished { info: PublishInfo; draft: PublishDraft; sha: string; step: PublishStep }

export function createPublishUi(deps: PublishUiDeps): PublishUi {
  const { t } = deps;
  const button = btn("set-btn primary pb-open", t("publish.button"), () => void open());
  const note = make("div", "changes-empty pb-none", t("publish.none"));
  note.tabIndex = -1;
  const panel = make("div", "pb-panel");
  panel.hidden = true;
  panel.tabIndex = -1;
  // Always within reach, also with no changes and no repository: whoever connected a key can take it away again.
  const key = make("div", "pb-key");
  const keyRemove = btn("set-btn", t("publish.keyRemove"), () => removeDialog());
  keyRemove.hidden = true;
  const keySaid = make("span", "pb-copied"); keySaid.setAttribute("role", "status");
  key.append(keyRemove, keySaid);

  // What a closed error card leaves behind, by folder. In memory only: after a restart of the app it is not offered.
  const unfinished = new Map<string, Unfinished>();
  /** Folder and branch of a try that ended without certainty, each with the repositories it went to, until one succeeds there. */
  const unsure = new Map<string, Set<string | null>>();
  const place = () => JSON.stringify([folder, draft.branch.trim()]);
  const settled = () => { const at = unsure.get(place()); at?.delete(info.repo); if (!at?.size) unsure.delete(place()); };
  const again = make("div", "pb-again");
  again.hidden = true;

  let draft: PublishDraft = { branch: "", title: "", body: "", draft: false };
  let info: PublishInfo = { branch: null, repo: null, base: "main" };
  let review: PublishReview | undefined;
  let sha: string | undefined;
  let seen: string[] | undefined;
  /** The list of the last preview. It stays in sight while the native dialog asks, which names only the first ones. */
  let going: HTMLElement[] = [];
  let keyAsk = 0;
  /** The look at the folder and at GitHub that runs now; 0: none. Whoever goes away meanwhile ends it: its answer is not shown any more. */
  let opening = 0, looks = 0, lookingAt = "";
  /** Says beside what is shown that GitHub is being asked. */
  let asking: HTMLElement | undefined;
  let folder = "";
  let branchTouched = false;
  let running = false;

  /** Whether the focus is here or nowhere. Somebody who types elsewhere while a step runs keeps it. */
  const focusIsOurs = () => {
    const at = document.activeElement;
    return !at || at === document.body || at === button || panel.contains(at) || again.contains(at);
  };
  /** True when the focus went along. */
  const show = (...nodes: Node[]): boolean => {
    const ours = focusIsOurs();
    panel.replaceChildren(...nodes); panel.hidden = false; deps.setListHidden(true); syncAgain();
    // Also when it stood in the list that is hidden now.
    const go = ours || !!document.activeElement?.closest?.("[hidden]");
    if (go) panel.focus();
    return go;
  };
  const close = () => { if (running) return; stopLook(); panel.replaceChildren(); panel.hidden = true; deps.setListHidden(false); syncAgain(); restFocus(); };
  /** What had the focus is gone: it goes to the next step there is. */
  const restFocus = () => (!again.hidden ? (again.lastElementChild as HTMLElement) : button.disabled ? note : button).focus();

  function stopLook() { opening = 0; asking?.remove(); asking = undefined; }
  /** A step runs, or a look at this very folder. One for another folder is stale and holds nothing back. */
  const busy = () => running || (!!opening && lookingAt === deps.cwd());
  /** One look at a time. `go` hears from `current` whether its answer is still wanted: nobody left and the folder is the same. */
  async function look(go: (current: () => boolean) => Promise<void>, closes = false) {
    if (busy()) return;
    stopLook();
    const mine = opening = ++looks, at = lookingAt = deps.cwd();
    const same = () => deps.cwd() === at;
    try { await go(() => opening === mine && same()); } finally {
      if (opening === mine) {
        stopLook();
        // Another folder by now: a page that only says "asking" does not stay open over it.
        if (closes && !same()) close();
      }
    }
  }
  const lookLine = () => { const line = make("div", "pb-line"); line.setAttribute("role", "status"); line.append(status("run", t("publish.checking"))); return line; };

  function sync() {
    const n = deps.views().length;
    button.disabled = n === 0 || running;
    note.hidden = n !== 0;
    button.hidden = n === 0 && false;
    keyRemove.disabled = running;
    syncAgain();
    void syncKey();
  }

  /** One line for a publish that stopped after its commit, also when no change is left. */
  function syncAgain() {
    const cwd = deps.cwd(), open = panel.hidden && !running ? unfinished.get(cwd) : undefined;
    again.hidden = !open;
    if (!open) return again.replaceChildren();
    again.replaceChildren(
      make("span", "pb-line", t("publish.unfinished", { title: isolated(visible(open.draft.title.trim())) })),
      btn("set-btn", t("publish.dismiss"), () => { stopLook(); unfinished.delete(cwd); syncAgain(); restFocus(); }),
      btn("set-btn primary", t("publish.sendAgain"), () => {
        if (busy()) return;
        ({ info, draft, sha } = open);
        folder = cwd; review = undefined; seen = undefined;
        void sendAgain(open.step);
      }),
      ...(asking ? [asking] : []),
    );
  }

  /** Offers "remove" only when the host says that this account has a key here. A late answer never overwrites a newer one. */
  async function syncKey() {
    const mine = ++keyAsk;
    const st = await keyStatus(deps.invoke);
    if (mine !== keyAsk) return;
    keyRemove.hidden = st?.connected !== true;
    const refused = t("publish.err.keychainUnreadable");
    if (st?.unreadable) keySaid.textContent = refused;
    else if (keySaid.textContent === refused) keySaid.textContent = "";
  }

  function header(title: string, back: boolean): HTMLElement {
    const h = make("div", "pb-head");
    if (back) h.append(btn("pb-back", t("publish.back"), close));
    h.append(make("h3", "pb-title", title));
    return h;
  }

  /** `kept`: what the person has typed already, for a second reading of the same folder. */
  const open = (kept?: PublishDraft) => look(current => prepare(current, kept), true);

  async function prepare(current: () => boolean, kept?: PublishDraft) {
    const cwd = deps.cwd();
    const views = deps.views();
    if (!cwd) return;
    if (views.length === 0) return showError("nothingToPublish", "commit", false);
    let found: PublishInfo;
    try { found = (await deps.invoke("git_publish_info", { cwd })) as PublishInfo; } catch { found = { branch: null, repo: null, base: "main" }; }
    if (!current()) return;
    info = found;
    const sum = publishSummary(views);
    if (!info?.repo) return showError("notGithub", "commit", false);
    if (sum.secrets.length) return showSecrets(sum.secrets);
    const first = views.slice(0, 3).map(v => v.file).join(", ");
    const again = kept && folder === cwd ? kept : undefined;
    draft = again ?? { branch: suggestBranch(first), title: first, body: "", draft: false };
    branchTouched &&= !!again;
    sha = undefined;
    seen = undefined;
    folder = cwd;
    // From here on everything shown and approved is this one state, read by the host. GitHub is asked too, which can take a while.
    show(header(t("publish.title"), true), asking = lookLine());
    let read: PublishReview | undefined, failed: unknown;
    try { read = await readReview(deps.invoke, cwd, info.repo); } catch (e) { failed = e; }
    if (!current()) return;
    review = read;
    if (!read) return showError(errorCode(failed), "commit", false);
    showPrepare(read);
  }

  function showSecrets(secret: string[]) {
    const card = make("div", "pb-card pb-warn");
    card.setAttribute("role", "alert");
    card.append(status("err", t("publish.secretTitle")), make("p", "pb-text", t("publish.secretText", { names: names(secret) })));
    show(header(t("publish.title"), true), card, make("div", "pb-actions", undefined));
    panel.lastElementChild?.append(btn("set-btn", t("publish.cancel"), close));
  }

  function field(label: string, tag?: string): { wrap: HTMLElement; err: HTMLElement; head: HTMLElement } {
    const wrap = make("label", "pb-field");
    const head = make("span", "pb-label", label);
    if (tag) head.append(make("span", "pb-tag", tag));
    const err = make("span", "pb-err");
    err.setAttribute("role", "alert");
    wrap.append(head);
    return { wrap, err, head };
  }

  function showPrepare(of: PublishReview, problems: string[] = []) {
    const sum = reviewCounts(of);
    const summary = make("div", "pb-summary");
    const counts = make("div", "pb-line mono");
    counts.append(make("span", undefined, t("publish.filesChanged", { n: sum.files })), document.createTextNode("  "), make("span", "diff-add", `+${sum.added}`), document.createTextNode(" "), make("span", "diff-del", `−${sum.removed}`));
    summary.append(counts, make("div", "pb-line", t("publish.testsUnknown")));

    const b = field(t("publish.branch"), t("publish.branchAuto"));
    const branchIn = make("input", "pb-input mono"); branchIn.type = "text"; branchIn.value = draft.branch; branchIn.maxLength = 100; branchIn.spellcheck = false;
    ltr(branchIn); b.wrap.append(branchIn, b.err);
    const ti = field(t("publish.prTitle"));
    const titleIn = make("input", "pb-input"); titleIn.type = "text"; titleIn.value = draft.title; titleIn.maxLength = 200;
    ti.wrap.append(titleIn, ti.err);
    const bo = field(t("publish.prBody"));
    const bodyIn = make("textarea", "pb-input pb-area"); bodyIn.value = draft.body; bodyIn.rows = 3; bodyIn.maxLength = 4000;
    bo.wrap.append(bodyIn, bo.err);
    const dr = make("label", "pb-check");
    const drIn = make("input"); drIn.type = "checkbox"; drIn.checked = draft.draft;
    dr.append(drIn, make("span", undefined, t("publish.draft")));

    const read = (): PublishDraft => ({ branch: branchIn.value.trim(), title: titleIn.value, body: bodyIn.value, draft: drIn.checked });
    branchIn.addEventListener("input", () => { branchTouched = true; });
    titleIn.addEventListener("input", () => { if (!branchTouched) { branchIn.value = suggestBranch(titleIn.value); } });
    const mark = (p: string[]) => {
      b.err.textContent = p.includes("branch") ? t("publish.branchBad") : "";
      ti.err.textContent = p.includes("title") ? t("publish.titleBad") : "";
      bo.err.textContent = p.includes("body") ? t("publish.bodyBad") : "";
      branchIn.setAttribute("aria-invalid", String(p.includes("branch")));
      titleIn.setAttribute("aria-invalid", String(p.includes("title")));
    };
    mark(problems);

    const info1 = make("div", "pb-info");
    info1.append(make("span", "pb-glyph", "ⓘ"), make("span", undefined, t("publish.notSent")));
    const actions = make("div", "pb-actions");
    actions.append(btn("set-btn", t("publish.cancel"), close), btn("set-btn primary", t("publish.continue"), () => {
      draft = read();
      const p = draftProblems(draft);
      mark(p);
      if (p.length) return;
      void proceed();
    }));
    if (show(header(t("publish.title"), true), summary, b.wrap, ti.wrap, bo.wrap, dr, info1, actions)) titleIn.focus();
  }

  function proceed() {
    // The access key is not needed until the PR step (after the push, which uses the user's own Git identity), so it is not asked for here.
    confirmDialog();
  }

  function overlay(card: HTMLElement, onClose: () => void): () => void {
    const ov = make("div", "approve-overlay");
    ov.append(card);
    document.body.append(ov);
    const release = deps.contain(card, () => end());
    const end = () => { release(); ov.remove(); onClose(); };
    card.focus();
    return end;
  }

  /** A commit as the preview lists it; the one that is not made yet has no id. */
  type Shown = Omit<OutgoingCommit, "id">;
  /** Every commit by title and number of files, newest first; opened, each names its files. Short of a screen it scrolls; it can be reached with the keyboard. */
  function commitList(commits: readonly Shown[], label: string): HTMLElement {
    const list = make("ul", "pb-commits");
    list.tabIndex = 0;
    list.setAttribute("aria-label", label);
    for (const c of commits) {
      const item = make("li"), title = make("span", "pb-commit", visible(c.title));
      title.dir = "auto";
      const head = [title, make("span", "pb-sub", t("publish.filesChanged", { n: c.files }))];
      if (c.paths.length) {
        const fold = make("details", "pb-files"), top = make("summary");
        top.append(...head);
        // One name to a line: a new line inside a name is shown as a character, so it cannot look like two.
        const rest = c.files - c.paths.length;
        fold.append(top, ltr(make("div", "pb-names mono", c.paths.map(visible).join("\n") + (rest > 0 ? `\n+${rest}` : ""))));
        if (c.links.length) fold.append(make("div", "pb-line", t("publish.linked", { names: c.links.map(n => isolated(visible(n))).join(", ") })));
        item.append(fold);
      } else item.append(...head);
      list.append(item);
    }
    return list;
  }

  /** Takes up a commit that is made already: shows what would go out now, then asks anew. */
  const sendAgain = (from: PublishStep) => look(async current => {
    let step = from;
    asking = lookLine();
    (panel.hidden ? again : panel).append(asking);
    try {
      const branch = draft.branch.trim();
      const now = (await deps.invoke("git_publish_info", { cwd: folder })) as PublishInfo | null | undefined;
      if (!current()) return;
      if (!now?.repo) return showError("notGithub", step, true);
      const next: Next = { info, sha, notes: [] };
      if (now.repo !== info.repo) {
        step = "push"; // nothing of this try is there yet
        next.info = { ...info, repo: now.repo, base: now.base };
        next.notes.push(t("publish.repoMoved"));
      }
      if (step === "push" && now.branch === branch && isCommitId(now.commit) && now.commit !== sha) {
        next.sha = now.commit;
        next.notes.push(t("publish.branchMoved"));
      }
      const list = step === "push" ? await readOutgoing(deps.invoke, folder, branch, now.repo, next.sha ?? "") : undefined;
      if (current()) confirmDialog(step, list, next);
    } catch (e) { if (current()) showError(errorCode(e), step, true); }
  });

  /** What a yes in the preview is for. It takes the place of the earlier one only with that yes. */
  interface Next { info: PublishInfo; sha?: string; notes: string[] }
  /** The preview. `from` commit: everything; later: only what is left, for a push with the `list` the host has just read. */
  function confirmDialog(from: PublishStep = "commit", list?: Outgoing, next: Next = { info, sha, notes: [] }) {
    const card = make("div", "approve-card pb-modal");
    const title = make("h3", "approve-title", t("publish.confirmTitle"));
    const chip = status("ask", t("publish.pending"));
    const intro = make("div", "approve-body", from === "pr" ? t("publish.stepPr") : t("publish.confirmIntro"));
    const kv = make("div", "approve-detail");
    const row = (k: string, v: string, mono = false) => { const r = make("div", "approve-kv"); r.append(make("span", "approve-k", k), mono ? ltr(make("span", "approve-v mono", v)) : make("span", "approve-v", v)); kv.append(r); };
    row(t("publish.repo"), next.info.repo ?? "", true);
    row(t("publish.branchRow"), `${draft.branch.trim()} → ${next.info.base}`, true);
    row(t("publish.prTitle"), draft.title.trim());
    const more: HTMLElement[] = [];
    const line = (text: string) => more.push(make("div", "pb-line", text));
    next.notes.forEach(line);
    if (from !== "commit" && unsure.has(place())) line(t("publish.earlierUnsure"));
    if (from === "commit" && review) {
      const sum = reviewCounts(review), { older, leftOut } = review;
      row(t("publish.filesRow"), `${t("publish.filesChanged", { n: sum.files })} · +${sum.added} −${sum.removed}`);
      const made: Shown = { title: draft.title.trim(), files: sum.files, paths: review.files.map(f => f.path), links: review.files.filter(f => f.link).map(f => f.path) };
      outgoing([made, ...older.commits], older.known, older.commits.length);
      if (leftOut.length) line(t("publish.leftOut", { names: names(leftOut) }));
    } else if (list) {
      outgoing(list.commits, list.known, list.commits.filter(c => c.id !== next.sha).length, list.files);
    }
    function outgoing(commits: readonly Shown[], known: boolean, older: number, files?: number) {
      const links = [...new Set(commits.flatMap(c => c.links))];
      if (links.length) line(t("publish.linked", { names: names(links) }));
      const all = t("publish.outgoing", { n: commits.length });
      line(all);
      if (files !== undefined) line(t("publish.outgoingFiles", { n: files }));
      // Not known is said in words, never as "none".
      if (!known) line(t("publish.remoteUnknown"));
      else if (older) line(t("publish.older", { n: older }));
      if (commits.length) more.push(commitList(commits, all));
    }
    const warn = make("div", "pb-info");
    warn.append(make("span", "pb-glyph", "▲"), make("span", undefined, t("publish.warn")));
    const btns = make("div", "approve-btns");
    let end = () => {};
    const cancel = btn("approve-reject", t("publish.cancel"), () => end());
    const ok = btn("approve-approve", from === "commit" ? t("publish.confirm") : t("publish.sendAgain"), () => {
      end();
      going = more;
      if (from !== "commit") { ({ info, sha } = next); seen = list?.commits.map(c => c.id); }
      void start(from);
    });
    btns.append(cancel, ok);
    card.append(title, chip, intro, kv, ...more, warn, btns);
    // The answer may have taken long: whoever types elsewhere meanwhile does not get a button under their Enter.
    const ours = focusIsOurs();
    end = overlay(card, () => {});
    if (ours) ok.focus();
  }

  function connectDialog(then: () => void) {
    const card = make("div", "approve-card pb-modal");
    const input = make("input", "pb-input mono"); input.type = "password"; input.autocomplete = "off"; input.spellcheck = false; input.maxLength = 255;
    input.placeholder = t("publish.keyPlaceholder");
    input.setAttribute("aria-label", t("publish.keyLabel"));
    const err = make("div", "pb-err"); err.setAttribute("role", "alert");
    const lab = make("div", "pb-label", t("publish.keyLabel"));
    const noteEl = make("div", "pb-info");
    noteEl.append(make("span", "pb-glyph", "ⓘ"), make("span", undefined, t("publish.keyNote")));
    let end = () => {};
    const cancel = btn("approve-reject", t("publish.cancel"), () => end());
    const save = btn("approve-approve", t("publish.keyConnect"), async () => {
      const value = input.value;
      input.value = ""; // the field never keeps it; the host stores it in the OS keychain
      err.textContent = "";
      try {
        await deps.invoke("github_pat_set", { pat: value });
        end();
        keySaid.textContent = "";
        void syncKey();
        then();
      } catch (e) {
        const c = errorCode(e);
        err.textContent = c === "keychainUnavailable" || c === "keychainUnreadable" || c === "notSignedIn" ? t(errorKey(c)) : t("publish.keyBad");
      }
    });
    const btns = make("div", "approve-btns");
    btns.append(cancel, save);
    card.append(make("h3", "approve-title", t("publish.connectTitle")), status("ask", t("publish.pending")), make("div", "approve-body", t("publish.connectText")), lab, input, err, noteEl, btns);
    end = overlay(card, () => {});
    input.focus();
  }

  function removeDialog() {
    const card = make("div", "approve-card pb-modal");
    keySaid.textContent = "";
    let end = () => {};
    const cancel = btn("approve-reject", t("publish.cancel"), () => end());
    const yes = btn("approve-approve", t("publish.keyRemove"), async () => {
      yes.disabled = true;
      let said: string;
      try { await removeKey(deps.invoke); said = t("publish.keyRemoved"); } catch (e) { said = errorCode(e) === "keychainUnreadable" ? t("publish.err.keychainUnreadable") : t("publish.keyRemoveFailed"); }
      end();
      await syncKey();
      keySaid.textContent = said;
    });
    const btns = make("div", "approve-btns");
    btns.append(cancel, yes);
    card.append(make("h3", "approve-title", t("publish.keyRemoveTitle")), make("div", "approve-body", t("publish.keyRemoveText")), btns);
    end = overlay(card, () => {});
    cancel.focus();
  }

  const STEPS: PublishStep[] = ["commit", "push", "pr"];
  function showProgress(state: Record<PublishStep, "wait" | "run" | "done">) {
    const list = make("div", "pb-steps");
    const label: Record<PublishStep, string> = { commit: t("publish.stepCommit"), push: t("publish.stepPush"), pr: t("publish.stepPr") };
    for (const s of STEPS) {
      const row = make("div", "pb-step");
      const st = state[s];
      row.append(status(st === "done" ? "done" : st === "run" ? "run" : "wait", st === "done" ? t("publish.stateDone") : st === "run" ? t("publish.stateRun") : t("publish.stateWait")), make("span", "pb-step-name", label[s]));
      list.append(row);
    }
    const keep = make("div", "pb-info");
    keep.append(make("span", "pb-glyph", "ⓘ"), make("span", undefined, t("publish.keepOpen")));
    show(header(t("publish.progressTitle"), false), list, ...(state.push === "done" ? [] : going), keep);
  }

  async function start(from: PublishStep) {
    running = true;
    sync();
    const state: Record<PublishStep, "wait" | "run" | "done"> = { commit: "wait", push: "wait", pr: "wait" };
    for (const s of STEPS.slice(0, STEPS.indexOf(from))) state[s] = "done";
    showProgress(state);
    const res = await runPublish({
      invoke: deps.invoke, gov: deps.gov,
      onStep: (s, st) => { state[s] = st; if (s === "push" && st === "done") settled(); showProgress(state); },
    }, { cwd: folder, info, draft, review, from, sha: from === "commit" ? undefined : sha, seen });
    running = false;
    sha = res.sha;
    const opened = res.ok || res.code === "prNoLink";
    if (opened) settled();
    else if (UNSURE.has(res.code)) unsure.set(place(), (unsure.get(place()) ?? new Set()).add(info.repo));
    if (opened) unfinished.delete(folder);
    else if (res.sha && res.step !== "commit" && res.code !== "denied") unfinished.set(folder, { info, draft, sha: res.sha, step: res.step });
    sync();
    if (res.ok) return showDone(res.number, res.url);
    showError(res.code, res.step, true, res);
  }

  function showDone(number: number, url: string) {
    const card = make("div", "pb-card");
    const said = make("div");
    said.setAttribute("role", "status");
    said.append(status("done", t("publish.doneTitle")), make("span", "pb-sub", ` · ${t("publish.doneSub")}`));
    card.append(said);
    const pr = make("div", "pb-line");
    pr.append(ltr(make("span", "mono", `#${number}`)), document.createTextNode(` · ${draft.title.trim()}`));
    const br = ltr(make("div", "pb-line mono", `${draft.branch.trim()} → ${info.base}`));
    const link = ltr(make("div", "pb-line mono pb-url", url));
    const copied = make("span", "pb-copied"); copied.setAttribute("role", "status");
    const actions = make("div", "pb-actions");
    actions.append(
      btn("set-btn primary", t("publish.copy"), async () => {
        try { await (deps.copy ?? ((s: string) => navigator.clipboard.writeText(s)))(url); copied.textContent = t("publish.copied"); } catch { copied.textContent = ""; }
      }),
      btn("set-btn", t("publish.close"), close), copied,
    );
    card.append(pr, br, link, make("div", "pb-info", t("publish.doneNote")));
    show(header(t("publish.title"), false), card, actions);
    refreshList();
  }

  function showError(code: PublishErrorCode, step: PublishStep, retry: boolean, fail?: PublishFailure) {
    const card = make("div", "pb-card pb-failed");
    card.setAttribute("role", "alert");
    card.append(status("err", t("publish.errLabel")), make("p", "pb-text", code === "unknown" && step !== "commit" ? t("publish.err.stepFailed") : t(errorKey(code))));
    const at = fail?.step ?? step;
    // "Nothing was sent" is said of this try only.
    if (at !== "commit" && !UNSURE.has(code) && code !== "prNoLink" && unsure.has(place())) card.append(make("p", "pb-text", t("publish.earlierUnsure")));
    const actions = make("div", "pb-actions");
    actions.append(btn("set-btn", t("publish.close"), () => { close(); refreshList(); }));
    if (KEY_CODES.has(code) && (fail?.step ?? step) === "pr") actions.append(btn("set-btn", t("publish.keyUpdate"), () => connectDialog(() => void start(fail?.step ?? step))));
    if (retry && step === "commit" && !NOT_THE_NAME.has(code)) actions.append(btn("set-btn", t("publish.changeBranch"), () => showPrepare(review!)));
    // A changed file list needs a fresh look at the changes, not a blind retry of the same list.
    // A rule says the same again, and a PR that is there needs no second one: no other try is offered.
    if (retry && code !== "denied" && code !== "prNoLink" && !(at === "commit" && code === "wrongBranch")) {
      // Without `fail` nothing ran: the look itself did not succeed.
      const again = at !== "commit" && (!fail || LOOK_AGAIN.has(code));
      // Nothing is made yet: everything is read and shown anew.
      const anew = code === "changesChanged" || (at === "commit" && LOOK_AGAIN.has(code));
      actions.append(btn("set-btn primary", LOOK_AGAIN.has(code) ? t("publish.sendAgain") : t("publish.retry"), () => void (anew ? open(draft) : again ? sendAgain(at) : start(at))));
    }
    show(header(t("publish.title"), false), card, actions);
  }

  function refreshList() { /* the host list re-reads on its own refresh button; nothing to do here */ }

  return { button, note, panel, again, key, sync };
}
