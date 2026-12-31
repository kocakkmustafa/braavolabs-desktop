# Desktop history compatibility

| Input | Reader and transition |
| --- | --- |
| Shared bv.sessions.v1 | No authenticated owner. Leave intact for explicit recovery. |
| Scoped bv.sessions.v2 array | Verified API, tenant and user namespace. Migrate saved, complete, inactive transcripts only. |
| Malformed rows, duplicate IDs, unsupported envelope, truncated cache, volatile or failed storage | Block automatic migration. Preserve the source for recovery. |
| Desktop export v1 | User export with optional recovery bytes. Never interpret as the storage array. |
| Daemon v1 conversations import | Stable desktop-localstorage source and session ID. Only nonblank user and assistant messages transfer. Error-only sessions remain local. |

Migration report v1 is transient. It contains a blocked flag and counts only.
Attempted counts candidates, including batches interrupted before dispatch.
Imported and skipped count validated responses. Cleared counts durable removals.
Failed counts candidates without confirmed removal, including write failures.

A retry needs ordered unique daemon IDs and exact nonnegative counts. If any ID
was skipped, read the entire batch back and compare source, ID, roles, text
and timestamps before removal. Older daemons without this evidence leave local
copies in place. Divergent copies require manual reconciliation. There is no
reverse migration from the daemon on downgrade.

When a session was ended elsewhere, the transcripts stay on this computer under
the account's label and open only for that account, and a daemon conversation
that the app created or moved there carries the same label and is listed and
opened only for its account. One without a label (made in the terminal, by an
agent or by an older version) belongs to the account that was signed in here
last when it was made. The first account has everything made before, unless the
storage names another account by then. Whose it is cannot always be told: the
time is unknown, the record is damaged, the account had no name, or the clock
was set back (a sign-in or a listed conversation shows it) and the time can have
been an earlier account's. Then the app lists it for no account. Nothing is
deleted: it stays in the daemon and can be read in the terminal.

Recheck workspace, Stop generation, active chat, cached snapshots and stored
bytes before cleanup. The active desktop workspace requests an exclusive
origin-wide Web Lock before opening persisted history and releases it on
teardown. When unavailable or occupied, new local drafts stay in memory
for explicit export. That window cannot migrate or clear shared history and
reports incomplete cleanup on logout. Reopen after the writer closes to retry.

Compare stored bytes again before each write to detect stale clients. Legacy
windows ignoring Web Locks can still race between comparison and write.
This does not version the CLI database or prove deployed compatibility.
