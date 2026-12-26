# Permitted site reads and site sessions (BIL-03, BIL-09, OFF)

A user can allow an agent to read one HTTPS site for a while ("task" or "always") instead of approving
each read. The permission lives on the platform (`packages/api/src/modules/approval/site-permission-api.md`).
This page describes the desktop side. Two switches, both off: `bv.flags.siteRead` in the webview (no screen
without it) and the build variable `BRAAVO_SITE_READ=1` for the native commands (they refuse without it).

## Pieces

| Piece | Where |
|---|---|
| Rules for one claimed permission | `src/site-read.ts` |
| Host: server check, revocation, audit order | `src/site-read-host.ts` |
| Server transport, question, answer and list | `src/site-permissions-client.ts` |
| Tauri ports for that host | `src/site-read-native.ts` |
| Pinned document, saved revocations, ledger lines | `src-tauri/src/site_read.rs` |
| Question, claim, signed answer and check with the server | `src-tauri/src/site_read/server.rs` |
| The browser for one site: consent, start, watch, end | `src-tauri/src/site_read/session.rs` |
| Its only way out | `src-tauri/src/site_proxy.rs` |
| Its grant and clocks | `src-tauri/src/site_session.rs` |
| The screen, under the browser pane | `src/site-permissions-pane.ts` |

## What the client does

`openSitePermissions(invoke, client)` joins the parts and is null while `bv.flags.siteRead` is not `1`.

- **Ask and take the answer.** `ask` sends the site, the duration and where to ask; the server fills in every
  authority value. `claim` waits for the answer and takes it; open the reader after that, so that the page of
  that moment is read. A "once" question has no saved permission: its taken answer is good for one read,
  under the role and revisions it was asked for.
- **A question that waits** (platform switch `APPROVALS_WAIT`, off): it has no deadline. It stands in a row of its own
  with Cancel, and on this computer with Answer; the rest of the pane stays usable, except asking, Refresh and the
  choice of the task. `claim` asks every 2 seconds for a minute, then every 10; the phone can open the question only
  while this computer asked within the last minute. Cancel, Stop, sign-out, another language (the window loads anew) and the end of the app take it back
  (`withdraw`); its id is noted on this computer until then, so the next start takes back what was left.
  "Over" means that nobody refused it: its task ended, or the minutes of a yes ran out unused.
- **Questions and claims go through the native process**, which adds the bound phone and the pairing handle
  for a phone question. The webview never sees that handle.
- **A permission is used only for this run's principal.** One given under another role, revision, agent or run
  stays in `held()`, is not used, and is ended with `end(decisionId)`: saved on this computer and sent to
  the server, under the person's own session only. The server is asked even when the saved ends cannot be read.
- **One revoke ends all saved permissions of the person** on the server, so all are dropped here as well.
  A revoke the server did not confirm is repeated before anything saved is used, and at the next start; it is
  finished once `/list` no longer holds it. That repeat also ends permissions given since.

## What the native side guarantees

- **The server is asked natively**, with the person's own stored session, before the page is touched. Local
  revocation, the time and Stop are looked at again before the value is handed out. The account of that session must be the one the permission names. For "once"
  there is nothing to check later, so the native process itself asks and claims, and remembers that one read.
- **An answer on this computer** is given in a native dialog and signed with this computer's key. Only a
  question this process asked itself can be answered.
- **A yes means what is on the screen.** For a question that waits, native has it opened anew after the person's yes
  (`POST /open`) and signs only the hash of that moment. When what it stands for is not what the last dialog stood
  for, the dialog comes back and says so first. A dialog that closes by itself after two minutes is no answer then.
  A "once" holds for the opening that was allowed and ends with it.
- **No permission, no address.** `site_read_document` goes through the same check and writes a ledger line.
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

## The browser for one site (BIL-09)

A "task" or "always" permission can open a browser of its own for that site, for a limited time.

- **Consent** is a native dialog that names the site, every further host, the minutes and whether the sign-in
  goes along. The server is asked before the dialog, after it, and every 15 seconds while the browser is open.
- **Everything leaves through one proxy** on loopback: popups and new tabs, service workers, frames of other
  sites, WebSocket, WebTransport and WebRTC as well. It opens tunnels to port 443 of the consented hosts only,
  resolves the name itself, refuses private addresses and connects to the address it checked.
- **The end closes every open tunnel.** It ends on: any revocation of a site permission, a server answer that
  is not a clear yes (a network fault too), Stop, sign-out, the time, and a closed browser. The time runs on
  the monotonic clock and on the wall clock; a wall clock set back by more than 5 seconds ends it.
- **Sign-in only when chosen.** The cookies the ordinary Braavo browser would send to that site are copied. They
  are not logged, not handed to the webview, and deleted with the temporary profile. One that would also go to
  another allowed host is set for the first site alone.
- **The ordinary Braavo browser waits** with its windows and comes back afterwards; its connection has to be
  opened again. The two are never driven at once.

Limits:

- A consented site can pass data on by itself; no limit in the browser sees that.
- If the app or the computer crashes, the temporary profile stays in the app's cache folder. It can hold the
  copied sign-in. It is deleted when the screen is opened again and the profile is more than two hours old.
- On a managed computer a company rule for the browser's proxy or WebRTC can win over the start options.
- If the monotonic clock stops while the computer sleeps, the wall clock still ends the session on waking.

## Before the switches may change

1. The Rust tests, including the one with a real headless Chrome (it is skipped where Chrome, `openssl` or
   `python3` is missing), and `node scripts/check-site-read.mjs`.
2. A click-through on a real computer with a test server.
3. The routes of the platform are on.

No agent tool asks for a permission by itself; the person starts every question.

A page can still place text of another site in its own document. Origin pinning cannot see that.
