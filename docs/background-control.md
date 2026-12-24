# Background computer control (BIL-07)

`ComputerInput.background = true` (default false) makes one computer action run without taking the user's focus. Foreground mode (BIL-02) is unchanged.

Typing and reading the window work in the background, and through the accessibility interface of the app a click, a scroll and "select all" (`works_behind`, `src-tauri/src/computer_act.rs`). As events sent to a process these three reach the app and need not change anything there, so they are never sent that way.

| Step | How it is done | It counts as done when |
|---|---|---|
| click | `AXPress` of the very element under the approved point, in the approved window | the element says something else of itself (value, title, selected, expanded, enabled), it is gone, or the app has more or fewer windows |
| scroll (one direction) | the scroll bar of the nearest scroll area is set | the content moved as far as was approved, or to its end |
| `cmd+a` in a text field | the selection is set | the whole text is selected |

- **Refused before anything is done** with "this step cannot be done in the background": an element without a press, one that changes by itself within a second (then no change proves anything), a scroll area without a bar that can be set or already at its end, anything inside a web page for a scroll, a point under a menu, sheet or panel of the same app, a text that is empty or selected already, a double or right click, every other shortcut. The server is told `failed`.
- **Not known:** the app took it and no change was seen within one to three seconds. The server is told neither done nor failed: the result stays open on the server, and the person is asked to look. Many buttons show nothing of a press on themselves, so this is a normal end for them.
- **Shortcuts of an agent** are refused on the start screen before the step is claimed, `cmd+a` too: the list of waiting steps does not name the keys. The step still waits and can be started in front.

Limits, enforced in `src-tauri/src/computer_focus.rs`:

1. The target app is never raised or launched (no `open`, no activation). It must already be running with an on-screen window; otherwise the action is refused.
2. Text goes to the target process (`CGEventPostToPid`). The user's pointer does not move.
3. No key is pressed. The look-up of keys refuses `cmd+tab`, ``cmd+` ``, `cmd+h`, `cmd+m`, `cmd+space`, `cmd+q`, `ctrl+arrows` and `alt+space` for the background by itself too.
4. Focus guard: frontmost app is read before and after every event and every action. If the target became frontmost, the action stops, the session is tripped (all later background actions refused until a new session) and the audit line is `error`. A change to a third app is the user's own switch and is ignored.
5. Typing checks the target app's own focused element for a secure field (unknown or none = refused).
6. No foreground fallback.

macOS may ignore keyboard events sent to a process for apps that need to be key (some Electron and Cocoa apps). Typing is not confirmed by reading the field.

In front, a key is looked up in the keyboard layout that is active on the Mac at that moment, which is the one of the app in front. What moves the focus stays refused after the look-up, also when another character has the place of a digit (ctrl+' on a French keyboard is where macOS looks for the fourth space) or of the backtick (next window). No key for the character: nothing is pressed.
