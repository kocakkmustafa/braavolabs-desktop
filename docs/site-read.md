# Permitted site reads (BIL-03, OFF)

A user can allow an agent to read one HTTPS site for a while ("task" or "always") instead of approving
each read. The permission lives on the platform (`packages/api/src/modules/approval/site-permission-api.md`).
This page describes the desktop side. No screen calls it, `bv.flags.siteRead` is unset and the native switch is off.

## Pieces

| Piece | Where |
|---|---|
| Rules for one claimed permission | `src/site-read.ts` |
| Host: server check, revocation, audit order | `src/site-read-host.ts` |
| Server transport, question, answer and list | `src/site-permissions-client.ts` |
| Tauri ports for that host | `src/site-read-native.ts` |
| Pinned document, saved revocations, ledger lines | `src-tauri/src/site_read.rs` |

## What the client does

`openSitePermissions(invoke, client)` joins the parts and is null while `bv.flags.siteRead` is not `1`.

- **Ask and take the answer.** `ask` sends the site, the duration and where to ask; the server fills in every
  authority value. `claim` waits for the answer and takes it; open the reader after that, so that the page of
  that moment is read. A "once" question has no saved permission: its taken answer is good for one read,
  under the role and revisions it was asked for.
- **Phone questions** need the pairing handle, which only the native process holds. They go through the
  injected `phoneRequest`; without it nothing is asked.
- **A permission is used only for this run's principal.** One given under another role, revision, agent or run
  stays in `held()`, is not used, and is ended with `end(decisionId)`: saved on this computer and sent to
  the server, under the person's own session only. The server is asked even when the saved ends cannot be read.
- **One revoke ends all saved permissions of the person** on the server, so all are dropped here as well.
  A revoke the server did not confirm is repeated before anything saved is used, and at the next start; it is
  finished once `/list` no longer holds it. That repeat also ends permissions given since.

## What the native side guarantees

- **Pinned document.** Only the top document of the connected page, on exactly the permitted origin. The
  document id is the frame id plus the loader id, so a new load of the same address is another document.
  The text is taken in an isolated script world of that document. `iframe`, `frame`, `fencedframe`,
  `object` and `embed` elements are removed from the copy, with their `srcdoc`. Pages that are not
  `text/html`, sandboxed pages, error pages and text above 2 Mi UTF-16 units are refused. A document that
  is replaced while it is read is refused too. The user's
  address policy (`~/.braavo/browser.json`) applies as for every browser read.
- **Revocations are kept on disk**, one file per decision in `site-revocations` in the app's config folder,
  synced before the command answers (on Windows the file is synced, the folder cannot be). One that cannot
  be saved still holds until the app ends, and the command reports the failure. They are checked before the server call, before the page and before
  the value is handed out. They are never removed: the server does not reuse a decision id. If the folder
  cannot be read, everything counts as revoked. Signing out does not clear them.
- **No ledger line, no read.** `site.read started` must be in the audit log before the page is touched and
  `site.read read` before the value is returned. Lines hold the origin, text or address, and a short digest
  of the decision id, never the page text or its path. The ledger masks any run of 32 or more letters,
  digits, `_` or `-`, so a very long host label reads `«redacted»`. Lines are written, not synced: a power
  cut can lose the last ones. `site.read.report` lines are what the webview host
  reports about itself (server answers, revocations).
- **Stop** ends a read, also while it waits for the server, and drops its answer. A revocation drops the
  answer too, but a script already running in the page is not interrupted.

The page script itself (`READ_JS`) is not covered by CI: the Rust tests use a scripted browser. Run
`node scripts/check-site-read.mjs` (real headless Chrome, no network) after every change to it.

## Before the switch (`ENABLED`) may change

1. The server check must run in the native process, with the user's own session (`POST .../check`). The
   webview's word is not enough: these commands need no approval token. `NoServerCheck` refuses everything.
   `/check` needs `baseline`, `restriction`, `mode`, `costMicros` and `thresholdMicros` from the `/list`
   entry; `Target` does not carry them, the webview client keeps them beside it.
2. `site_read_document` answers without a permission and without a ledger line. Tie it to a checked
   permission first: otherwise the webview can ask which site is open.
3. A native sender for the phone question (`phoneRequest`) and for the signed decision made on this computer.
4. The UI, and a click-through on a real computer.

A page can still place text of another site in its own document. Origin pinning cannot see that.
