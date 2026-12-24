# Background computer control (BIL-07)

`ComputerInput.background = true` (default false) makes one computer action run without taking the user's focus. Foreground mode (BIL-02) is unchanged.

Only typing and reading the window work in the background (`works_behind`). A click, a scroll and a key press are refused with "this step cannot be done in the background": an event sent to a process reaches the app, but a control, a scroll view or a menu there need not act on it, so nobody could say that it was done. The refusal comes before a step is claimed and before the phone is asked, so the step still waits and the start screen offers to do it in front; in the pane it comes before the approval. The input path refuses once more by itself: then the server is told `failed`, never `succeeded`.

Limits, enforced in `src-tauri/src/computer_focus.rs`:

1. The target app is never raised or launched (no `open`, no activation). It must already be running with an on-screen window; otherwise the action is refused.
2. Text goes to the target process (`CGEventPostToPid`). The user's pointer does not move.
3. Every key press is refused. The look-up of keys refuses `cmd+tab`, ``cmd+` ``, `cmd+h`, `cmd+m`, `cmd+space`, `cmd+q`, `ctrl+arrows` and `alt+space` for the background by itself too.
4. Focus guard: frontmost app is read before and after every posted event. If the target became frontmost, the action stops, the session is tripped (all later background actions refused until a new session) and the audit line is `error`. A change to a third app is the user's own switch and is ignored.
5. Typing checks the target app's own focused element for a secure field (unknown or none = refused).
6. No foreground fallback.

macOS may ignore keyboard events sent to a process for apps that need to be key (some Electron and Cocoa apps). A text is not read back, so there it can be reported as typed although the field did not take it.

A key is looked up in the keyboard layout that is active on the Mac at that moment, which is the one of the app in front. What moves the focus stays refused after the look-up, also when another character has the place of a digit (ctrl+' on a French keyboard is where macOS looks for the fourth space) or of the backtick (next window). No key for the character: nothing is pressed.
