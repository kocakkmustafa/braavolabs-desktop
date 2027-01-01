# Moving to a new computer

This covers a new Mac, and the same steps on Windows or Linux. Keep the old computer as it is until you have checked the new one.

The step that adds chats from a file is **off by default**. Where it is off, the file is a readable copy only, and the app cannot import it.

## What goes over and how

| What | How it gets to the new computer |
| --- | --- |
| What your server keeps for your account | Sign in to the same account on the same server |
| Chats saved locally by this app | Export the transcript, then check and add it (below) |
| History kept by the local service | Not in the file. It stays on the old computer |
| Provider keys | Not in the file. Enter them again on the new computer |
| App settings | Not in the file. Set them again |
| Running work | Does not move. Check its last result on the old computer |

## On the old computer

1. Expand **What can I recover?** above the message box and read the storage notice.
2. Use **Export transcript** and save `braavolabs-transcript.json` somewhere private. It can hold pasted secrets.

## On the new computer

1. Sign in to the same account. Chats are added to the account that is signed in.
2. Expand **What can I recover?**, choose **Check a transcript file** and pick the file.
3. Read the comparison: how many chats are here and the same, here but different, and not here.
4. Use **Add the missing chats**. The app compares again with what is then saved. All chats of the file should be here and the same.

Checking changes nothing. Adding never changes or removes a chat that is already there. Up to 50 chats are kept; where there is no room, the newest missing chats are added first and the rest are counted as not added. A file entry that is not in the export form is left out and counted. A file can also carry a raw copy of the history; it is not brought back. The app says whether that history was damaged or only shortened to the local limits (50 chats, 200 entries per chat, 4,000 characters per entry); what was cut off does not come over.

If the local service runs on the new computer, the app can later move saved chats into it. They then leave the local list, so a later check counts them as not here.

## Switching the step on

Builds set `VITE_BRAAVO_TRANSCRIPT_IMPORT=1`; on one computer the local storage entry `bv.flags.transcriptImport` with the value `1` does the same.
