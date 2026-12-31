# Background computer control (BIL-07)

`ComputerInput.background = true` (default false) makes one computer action run without taking the user's focus. Foreground mode (BIL-02) brings the app to the front.

The person allows it with the box "Work in the background" in the computer pane. That holds for one control session at most: a Stop, or any other end of the session, takes it back, and the next session starts with the box off. Taking control by hand and giving it back is the same session and keeps it. "Bring the app to the front and start" takes the tick out too.

Typing and reading the window work in the background, and through the accessibility interface of the app a click, a scroll and "select all" (`works_behind`, `src-tauri/src/computer_act.rs`). As events sent to a process these three reach the app and need not change anything there, so they are never sent that way.

| Step | How it is done | It counts as done when |
|---|---|---|
| click | `AXPress` of the very element under the approved point, in the approved window | the element says something else of itself (value, title, selected, expanded, enabled), or it is gone |
| scroll (one direction) | the scroll bar of the nearest scroll area is set | the content moved as far as was approved, or to its end |
| `cmd+a` in a text field | the selection is set | the whole text is selected |

- **Refused before anything is done** with "this step cannot be done in the background": an element without a press, one that changes by itself within a second (then no change proves anything), a scroll area without a bar that can be set or already at its end, anything inside a web page for a scroll, a point in a sheet, a text that is empty or selected already, a double or right click, every other shortcut. A point under another window of the same app is refused too, with its own sentence. The server is told `failed` for a step that was claimed; double and right clicks are refused before the claim, and it is told nothing.
- **Not known:** the app took it and no change was seen within about one second (up to three with a slow app, some more with one that hangs). The server is told neither done nor failed: the result stays open on the server, and the person is asked to look. Many buttons show nothing of a press on themselves, so this is a normal end for them; a window that opens is no proof, because it can open by itself. The same is told when the element went away, or Stop came, in the last moment before the act.
- **Shortcuts of an agent** are refused on the start screen before the step is claimed, `cmd+a` too: the list of waiting steps does not name the keys. The step still waits and can be started in front.

Limits, enforced in `src-tauri/src/computer_focus.rs`:

1. The target app is never raised or launched (no `open`, no activation). It must already be running with an on-screen window; otherwise the action is refused.
2. Text goes to the target process (`CGEventPostToPid`). The user's pointer does not move.
3. No key is pressed. The look-up of keys refuses `cmd+tab`, ``cmd+` ``, `cmd+h`, `cmd+m`, `cmd+space`, `cmd+q`, `ctrl+arrows` and `alt+space` for the background by itself too.
4. Focus guard: the frontmost app is read when a step begins, after every event, and in a click, scroll or `cmd+a` directly before the act and at each reading of the result. If the target became frontmost, the action stops, the session is tripped (all later background actions refused until a new session) and the audit line is `error`, for a step approved on the phone `uncertain`. A change to a third app is the user's own switch and is ignored.
5. Typing checks the target app's own focused element for a secure field (unknown or none = refused).
6. While a menu of the target app is open, no click, scroll, `cmd+a` or text is done, also when the menu covers nothing of the point: "a menu of the app is open". A menu is an on-screen window of the app at the level macOS has for menus (101: pop-up lists, context menus, menus of the menu bar, completions of a text). Palettes, panels, menu bar icons, overlays and tooltips have other levels and stop nothing. It is asked before the input begins and once more right before each act; a list of windows that cannot be read refuses the step. A menu that opens in the last moment before the act, or in the middle of a text, stops it too, but the result is then "not known", as with Stop.
7. No foreground fallback.

macOS may ignore keyboard events sent to a process for apps that need to be key (some Electron and Cocoa apps). Typing is not confirmed by reading the field.

The start screen says "Done" only for the steps of the table above. A text, and everything that is done in front, was
sent: the screen says that, the audit line adds "sent; the reaction of the app was not checked", and the person looks at
the app (`reads_back`, `src-tauri/src/computer_focus.rs`; `readsBack`, `src/computer.ts`). The signed outcome for the
server is the same `succeeded` for both; the server knows from the step whether it ran in the background.

In front the same menu refuses a click, a scroll and a key too, and a text before it begins: the preview shows the window, never a menu, so nothing that was approved is meant for one. Two things go on. Escape, pressed alone, closes a menu and chooses nothing in it. And a text that opens a list of completions while it is typed is not cut off: only a Tab or a line end is refused then, because it would choose in the list. A list of windows that cannot be read refuses the step. On Windows and Linux the drivers do not name menus and this is not asked.

In front, a key is looked up in the keyboard layout that is active on the Mac at that moment, which is the one of the app in front. What moves the focus stays refused after the look-up, also when another character has the place of a digit (ctrl+' on a French keyboard is where macOS looks for the fourth space) or of the backtick (next window). No key for the character: nothing is pressed.
