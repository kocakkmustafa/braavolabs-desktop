# What can I recover?

Keep the original computer and workspace intact until you have checked what you can still open. Signing in on another computer does not restore local data.

## Before signing out or resetting the app

1. In chat, expand **What can I recover?** above the message box. Check the storage notice. If it says changes are only in memory, keep this window open. Sign-out clears in-memory history and attempts to remove the current account's local cache.
2. When **Export transcript** appears, save `braavolabs-transcript.json` privately. Open it locally as text and check the conversations you need before closing the window. If a download fails, copy important visible text to a secure location first.
3. Treat the file like a private conversation. It can contain pasted secrets and raw damaged or truncated data under `recovery`. Keep that original private, even if the sessions list looks empty. Never send the file to support or paste it into an online repair tool.

This is a readable copy only. Unless the step that adds chats from a file is switched on (off by default, see [moving to a new computer](moving-to-a-new-computer.md)), Desktop cannot import it. It cannot sync it or reconstruct missing messages. It excludes daemon history, settings and stored credentials. The local cache is limited to 50 chats, 200 entries per chat and 4,000 characters per entry. Export early.

## If chats disappear

- Check the account, workspace and server address on the original computer. Save any temporary chats first. When identity cannot be verified, existing scoped data can stay hidden. Older shared history requires ownership verification.
- If the notice mentions the local daemon, reconnect to the same local service and check its history. The local export button can be absent when only daemon conversations exist. Eligible saved chats can move to the daemon and leave the local list. Downgrading does not move them back.
- If copies differ, preserve both and compare them before deleting anything. See [how desktop history moves](desktop-history-compatibility.md).

## If work stops or a notification is missing

Check the task and its last recorded result on the original computer before retrying. A lost relay session can register again while the event that exposed the loss is dropped. A missing notification cannot tell you whether an action ran. Retrying could repeat a charge or another external action.

Where available, **Background service** is off by default. Starting it allows the local Braavo CLI to keep running after Desktop closes. Scheduled tasks can use keys and cost money. It does not restart automatically at login. After a restart, check service status and schedules before starting anything. If status is unknown or the service is managed elsewhere, verify the existing process first. Reconnecting does not guarantee interrupted work resumed.

## Moving a setup

For a new computer, follow [moving to a new computer](moving-to-a-new-computer.md). For roles and definitions, check which transfer option you have. Neither includes a running session.

- **Company template** installation can carry roles, manager relationships, approval settings and schedules into disabled drafts. Check the new manager and step assignments, recreate private instructions and reconnect required tools before enabling anything. Do not expect private memory or past runs to transfer.
- **Definition files** carry a smaller set of information. Recognized roles and allowed tool names can survive, while custom roles can become numbered placeholders. A supported definition import creates a disabled draft with no executable steps. Rebuild the steps, permissions and triggers yourself. A tool name grants no access.

Keep separate copies of your own project files and configuration. A transcript, template or installer cannot restore the whole computer. For help, contact [support](mailto:support@yulalab.com) with the app version, the storage or service status and the approximate time of the problem. Omit messages, keys and private identifiers.
