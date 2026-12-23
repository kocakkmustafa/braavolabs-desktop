# Background computer control (BIL-07)

`ComputerInput.background = true` (default false) makes one computer action run without taking the user's focus. Foreground mode (BIL-02) is unchanged.

Limits, enforced in `src-tauri/src/computer_focus.rs`:

1. The target app is never raised or launched (no `open`, no activation). It must already be running with an on-screen window; otherwise the action is refused.
2. Events go to the target process (`CGEventPostToPid`). The user's pointer does not move; no MouseMoved event is sent. The user's windows on top of the target do not block a click (the point must still lie in the bound window and on a display).
3. Refused in background: `cmd+tab`, ``cmd+` ``, `cmd+h`, `cmd+m`, `cmd+space`, `cmd+q`, `ctrl+arrows`, `alt+space`.
4. Focus guard: frontmost app is read before and after every posted event. If the target became frontmost, the action stops, the session is tripped (all later background actions refused until a new session) and the audit line is `error`. A change to a third app is the user's own switch and is ignored.
5. Typing checks the target app's own focused element for a secure field (unknown or none = refused).
6. No foreground fallback.

Not covered: the supervised effect path (`computer_effect_apply`) still runs in foreground mode; macOS may ignore pid-addressed keyboard events for apps that need to be key (some Electron/Cocoa apps), then the action simply has no effect.

A key is looked up in the keyboard layout that is active on the Mac at that moment, which is the one of the app in front. What moves the focus stays refused after the look-up, also when another character has the place of a digit (ctrl+' on a French keyboard is where macOS looks for the fourth space) or of the backtick (next window). No key for the character: nothing is pressed.
