# Desktop history compatibility

| Input | Reader and transition |
| --- | --- |
| Shared bv.sessions.v1 | No authenticated owner. Leave intact for explicit recovery. |
| Scoped bv.sessions.v2 array | Verified API, tenant and user namespace. Migrate saved, complete, inactive transcripts only. |
| Malformed rows, duplicate IDs, unsupported envelope, truncated cache, volatile or failed storage | Block automatic migration. Preserve the source for recovery. |
| Desktop export v1 | User export with optional recovery bytes. Never interpret as the storage array. The optional import (off by default) reads the chats only, never the recovery bytes, and adds only chats whose ID is not here. |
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
agent or by an older version) gets its owner when the app sees it first. With one
account on this computer it is that account's. After another account came, the
app reads the whole list once: what is there without an owner is nobody's, and
what appears later is the account's that is signed in then. The list is read when
the app connects to the daemon, after a turn and when the window comes back; what
was made elsewhere and is unread when another account signs in is nobody's. A
return to the window changes no chat mode and connects nothing: with a daemon
that the app has not connected to, only the owners are noted. The new list is
drawn once no pointer and no keyboard focus is on it. No clock is asked.
A conversation that is nobody's is listed for no account; so is one made under
an account without a name, or where the record is damaged. Nothing is deleted: it
stays in the daemon and can be read in the terminal.

Recheck workspace, Stop generation, active chat, cached snapshots and stored
bytes before cleanup. The active desktop workspace requests an exclusive
origin-wide Web Lock before opening persisted history and releases it on
teardown. When unavailable or occupied, new local drafts stay in memory
for explicit export. That window cannot migrate or clear shared history and
reports incomplete cleanup on logout. Reopen after the writer closes to retry.

Compare stored bytes again before each write to detect stale clients. Legacy
windows ignoring Web Locks can still race between comparison and write.
This does not version the CLI database or prove deployed compatibility.
