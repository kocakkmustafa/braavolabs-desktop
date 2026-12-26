# Receipts for the phone's messages and Stop (MOB-07)

Off by default; the build flag `VITE_BRAAVO_RELAY_RECEIPTS=1` turns it on. It has its own flag because the desktop is built and
released apart from the CLI. The platform needs `RELAY_COMMAND_RECEIPTS=true` first; with an older server the posts are refused and
nothing else changes. Contract: the platform's `relay-commands-v2.md`, the same as for `braavo spawn --bridge`.

- `turn` names the run this computer is in (`run-<uuid>`), `null` when none is. Ids only, never a text.
- A message: `written` once a run has started with it, `refused_busy` (a run is going on), `refused_stale_turn` (written for a run
  that is over), `refused_not_running` (Stop is at work, or Companion is off) or `refused_program` (this computer has to be set up
  for it first: no company, no model). A refused message does not touch what is being typed here.
- A Stop: `signalled` once the signals are out. It never says "stopped". What could not be confirmed (native authority, computer,
  browser) and a remote call that may still finish and cost follow as a line, then the session ends.
- One `commandId` is carried out once and answered each time. The ids are kept as long as this Companion session runs: when the app
  restarts, the phone gets a new session, and a message without a receipt is "not known" there.
- Sealed session: everything above travels sealed, and the host also answers for messages it drops after opening them.
