# Knowledge files: what the desktop may read (BRA-532, BRA-533)

Native part: `src-tauri/src/knowledge_files.rs`. Page part: `src/knowledge-*.ts`.
Server contract: `knowledge-selection-host.md` in the platform repository.
`KNOWLEDGE_SELECTION` is OFF; `VITE_BRAAVO_KNOWLEDGE_SELECTION=1` is for local checks only.

## The grant

- A grant is one file the user picked in the system dialog, or ticked in the list
  of a folder the user picked there. The page gets an opaque token and the file
  name, never a path, and it cannot open a dialog of the plugin itself.
- At most 4 files, `.txt` or `.md` (name: ASCII letters, digits, space, `-`, `_`), 1 byte to 64 KiB, strict UTF-8, no NUL, for
  30 minutes on both the wall clock and the running clock. A timer drops what
  has expired, also when nobody asks.
- A new pick drops the tokens the page no longer names, so a reloaded page
  leaves nothing behind.

## The same file, not the same path

Every read opens the file again and checks the open handle:

| | macOS, Linux | Windows |
|---|---|---|
| identity | device, inode, creation time | volume, 128-bit file id, creation time |
| second names (hardlinks) | refused | refused |
| links on the way | last part never followed, path must still be canonical | the handle's final path must be the stored one |
| never blocks | opened without waiting (FIFO) | canonical paths cannot name a device |

Where the file system gives no lasting identity (no creation time on Unix; no
128-bit id on Windows, for example FAT and some network shares), the granted
file is held open for reading as long as the grant lives, so its number cannot
go to another file. This does not stop the user from changing or deleting the
file; ejecting that drive may wait until the document is removed.

An edit in place is allowed here; the server ends the selection when the text
changes. A program that saves by replacing the file makes a new file, which must
be picked again.

## Folders

- One level: files directly in the folder. Subfolders are not entered; links,
  second names, other types and files over the limit are not listed.
- At most 5000 entries are looked at and 200 files listed; the screen says when
  text files are missing from the list.
- Listing opens files to check them but reads no text. The list keeps every
  file's identity. A tick names a file of that list; no path is built from what
  the page says, and a file that was replaced meanwhile is not granted.
- One answer ends the list; so do closing it, a new pick and 30 minutes.

## Limits that stay

- The system dialog returns a path, not a file. A file, folder or link that was
  moved or changed on that path after the dialog closed is refused (the
  system's change time; then pick again). What happens between the click and
  the dialog's answer cannot be seen, nor a swap in the first milliseconds
  after it (file times are coarser than the clock), on a file system that keeps
  no change time, on a server whose clock runs ahead, or by a Windows program
  that also sets the change time back.
- The check looks at every folder and link on the way. Any new file in one of
  those folders in that short moment refuses the pick as well; the screen then
  says that the file could not be used and may be picked again.
- A stalled drive ends the request after 30 seconds. The system call itself
  cannot be cancelled; its thread ends with it and its result is dropped. A
  token has one read at a time.
- Between listing a folder and the tick, files on a drive without a lasting
  identity are compared by number only.
- The server cannot tell a miss from an ended selection (both are `404`), so a
  document without an answer is released and must be picked again.
- The full text of a file goes to the server when it is picked and again with
  each question; the server keeps only its digest, in memory.
