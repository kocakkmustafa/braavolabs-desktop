# Steps of a computer-control session (BIL-08, OFF)

With `bv.flags.computerTrail` = `1` the computer pane lists what was done on the screen, step by step. Without
the flag the page never asks for it, and native records nothing. A flag taken away while the app runs ends the
list on the page; native stops recording with the next start of the app. With it the older list behind
`bv.flags.computerReview` is not shown.

What a step says: when, what (picture, click with its point, text with its length, keys, scroll, an agent's look
at or opening of an app trial, "you took control", "control returned", "stopped", "ended at its time or action
limit"), in which app, who asked (a
task, or the program outside by its name; nothing for the person's own), whether it ran in the background, and
how it ended. The end is what native saw: *done* only where the change was read back, *sent* for every other
input, *not done* when nothing was sent, *not known* when something may have been sent.

- **Native records it** (`src-tauri/src/computer_trail.rs`), at the two places that hand an action to
  `native_action` and at an agent's look. The page can neither add a step nor leave one out. An action that is
  refused before that did not happen on the screen: it stands in the security log, not here.
- **A typed text is never in it**, only its length. Keys are named when they are no text: Return, arrows,
  a combination with cmd or ctrl. A character or the space key by itself, with shift or with alt is "one key".
- **No extra pictures.** The box "Also keep the pictures of this session" keeps the captures that the session
  takes anyway. It is off, and off again with every session. A click shows the capture it was chosen on, with
  its point. What an agent saw at its look is never here: it is kept, where it was sent, in the report of its run.
- **Where and how long.** In memory only: no file, no log, no server. Everything goes when the person deletes
  it, with the next session, with a change of the account and with the app, and at the latest one hour after the
  last step, on the monotonic or the wall clock, whichever is first. Taking the tick away deletes the pictures and leaves the steps.
  The line that says a limit ended the session does not start the hour anew.
  All pictures together take at most 64 MB; the oldest go first, and the steps they belong to say so.
- **After a Stop** or the end of the session the list can still be read.

The page gets a picture only when its step is opened, and drops it when native no longer has it.
