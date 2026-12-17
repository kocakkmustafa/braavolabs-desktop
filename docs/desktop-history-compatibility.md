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

Recheck workspace, Stop generation, active chat, cached snapshots and stored
bytes before cleanup. Storage comparison detects prior writes but localStorage
has no cross-window compare-and-swap. This does not version the CLI database
or prove compatibility with a deployed service.
