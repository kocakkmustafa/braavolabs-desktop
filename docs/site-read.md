# Permitted site reads (BIL-03, OFF)

A user can allow an agent to read one HTTPS site for a while ("task" or "always") instead of approving
each read. The permission lives on the platform (`packages/api/src/modules/approval/site-permission-api.md`).
This page describes the desktop side. Nothing calls it, and the native switch is off.

## Pieces

| Piece | Where |
|---|---|
| Rules for one claimed permission | `src/site-read.ts` |
| Host: server check, revocation, audit order | `src/site-read-host.ts` |
| Tauri ports for that host | `src/site-read-native.ts` |
| Pinned document, saved revocations, ledger lines | `src-tauri/src/site_read.rs` |

## What the native side guarantees

- **Pinned document.** Only the top document of the connected page, on exactly the permitted origin. The
  document id is the frame id plus the loader id, so a new load of the same address is another document.
  The text is taken in an isolated script world of that document. `iframe`, `frame`, `fencedframe`,
  `object` and `embed` elements are removed from the copy, with their `srcdoc`. Pages that are not
  `text/html`, sandboxed pages, error pages and text above 4 Mi UTF-16 units are refused. The user's
  address policy (`~/.braavo/browser.json`) applies as for every browser read.
- **Revocations are kept on disk**, one file per decision in `site-revocations` in the app's config folder,
  synced before the command answers. They are checked before the server call, before the page and before
  the value is handed out. They are never removed: the server does not reuse a decision id. If the folder
  cannot be read, everything counts as revoked. Signing out does not clear them.
- **No ledger line, no read.** `site.read started` must be in the audit log before the page is touched and
  `site.read read` before the value is returned. Lines hold the origin, text or address, and a short digest
  of the decision id, never the page text or its path. `site.read.report` lines are what the webview host
  reports about itself (server answers, revocations).
- **Stop** ends a running read and drops its answer.

## Before the switch (`ENABLED`) may change

1. The server check must run in the native process, with the user's own session (`POST .../check`). The
   webview's word is not enough: these commands need no approval token. `NoServerCheck` refuses everything.
   `/check` needs `baseline`, `restriction`, `mode`, `costMicros` and `thresholdMicros` from the `/list`
   entry; `Target` does not carry them yet.
2. Wire `/list`, `/check` and `/revoke` to `SiteTrustTransport` and `CurrentBinding`, and retry a failed
   server revoke after a restart.
3. The UI, and a click-through on a real computer.

A page can still place text of another site in its own document. Origin pinning cannot see that.
