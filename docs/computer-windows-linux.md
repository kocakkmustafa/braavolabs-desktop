# Computer control on Windows and Linux (BIL-10)

OFF. Only a build made with `BRAAVO_BIL10_DRIVER=1` can control a Windows or an X11 computer; every other build refuses with `computer_platform::unsupported_message`. macOS is unchanged. The switch goes on after the driver was tried on real machines: CI compiles it on every pull request and shows that it works on one Windows desktop, and against one X server with one window manager.

The rules of the approval are the same on all systems (`computer.rs`, `computer_dispatch.rs`, `computer_review.rs`); a driver only answers `computer::host`:

| System | Driver | Pictures and input |
| --- | --- | --- |
| macOS | `computer.rs` | as before |
| Windows | `computer_windows.rs` | PrintWindow, SendInput, UI Automation |
| Linux, X11 session | `computer_x11.rs`, `computer_atspi.rs`, `computer_board.rs` | GetImage, XTEST, AT-SPI |
| Linux, Wayland session | none, refused | see below |

An app has no id of its own there. Its id is `win.` or `linux.`, the file name, and a hash of the whole path (`computer_platform::app_id`), so the same name in another place is another app. `BLOCKED_PROGRAMS`, `BLOCKED_FAMILIES` (Python and others with a version in the name) and `BROWSER_PROGRAMS` hold the programs that are never controlled; `src/computer.ts` mirrors them and a test keeps both equal. Programs that run many others (a shell, Python, Electron without a name of its own, Wine) are in the list, because their path does not say which app they are.

What is refused rather than done less safely:

- Windows: a target with higher rights (UIPI drops the input and still reports success), the secure desktop, a field that UI Automation does not name or does not say "no password" about; a window that hangs; a window Windows stretches because its program does not know the scale of the screen; an input method; Caps Lock before a shortcut without Ctrl or Alt; a console window.
- X11: a locked screen, or any program that holds the keyboard or the pointer; a program in a container of its own (Flatpak, Snap); a covered window that gives no picture of its own; a point in, or a focus in, a window of another program inside the approved one (a picture still shows it); a server on another machine, and Xwayland; a field that AT-SPI does not name; an input method; a character the active layout has no key for, or that lies on another key in the layout of any connected keyboard (below); a second master keyboard (`xinput create-master`); Caps Lock or any key that is held down.
- Both: password fields, and work in the background. Neither system gives keys to a window that is not in front.
- Wayland: everything. It tells a program neither which window is in front nor where a window is, so an approval could not be held to its window. The RemoteDesktop portal does not change that: it sends input to a place on the screen or to whatever has the keyboard. The pane says that an X11 (Xorg) session is needed.

On X11 the last look and the input happen while the server is held (`GrabServer`), so nothing comes between them: the window, its place, the program behind it and the key that gives a character are read again there. The app cannot answer while the server is held, so the field is asked just before that, for every single character: whether it still has the keyboard, whether a part of it took the keyboard, and whether it became a password field. In a field with many parts (more than 50 ms for all of them) what lies inside it is asked once for up to 16 characters, the field itself for every one. An answer that does not come is a no, and the rest of the text is not sent. Windows has no such hold. There the window in front, the field and the pointer are read again just before each input, and a program that takes the front in the moment after that look still gets it. A text goes out one character at a time (`type_each` in `computer.rs`): before each one the window in front, the field and whether it became a password field are asked, and then whether the step was stopped. Only a Tab or a line end of the text itself may move the keyboard, and only within the same window; then the field behind it is judged again.

Known limits, for whoever turns the switch on:

- On X11 and Windows one character can still land in another field of the same approved window, a password field too: the one that is sent while the focus moves, after the last answer of the app. An app that says a field has the keyboard before it has worked through the keys it was sent can get more than one that way.
- On X11 every keyboard has a layout of its own, and the server takes over the layout of the keyboard that gave the last key. The layout in use and the ones of all connected keyboards are read before every character, and a character or a combination that is not on the same key in all of them is refused. With two layouts (a Turkish keyboard set up in the X configuration alone, for one) that refuses many texts; `setxkbmap -layout tr` gives all keyboards the same one. A keyboard that X lists only as a pointer (some receivers for keyboard and touchpad together) is not read by itself: with another layout, a key pressed on it in that moment can change the one character that is on its way.
- On X11 and Windows a text can stop in the middle, and what was typed until then stays in the field; the error says so. That happens when the field passes the keyboard on by itself (a code with one box for each digit), when a list of suggestions takes the keyboard or the pointer for itself, when a Tab or a line end of the text opens another window, or when the person touches a key. On Windows only Shift, Ctrl, Alt, the Windows keys and the mouse buttons count for that: a letter the person types meanwhile does not stop the text and lands in it.
- An app is known by the path of its program. A copy of a blocked program under another name is not recognized, and a hostile program that already runs as the same person is outside what a driver can hold back.
- Where logind (`org.freedesktop.login1`) is absent, or says that this app belongs to no session, a lock that holds neither the keyboard nor the pointer is not seen on Linux.
- A Windows text service (a newer input method, Vietnamese Telex for one) that the system does not name is judged by the keyboard layout alone: a layout of a language that is written with an input method is then refused, any other one is not.
- A program with a terminal inside it, such as a code editor, is not in the lists.

Before the switch goes on: try on real machines a text service, Caps Lock, a console window, the wheel setting and a password field without an answer, two keyboards with two layouts, a field with a list of suggestions, a large rich text, and typing in a slow app (every character has its own questions).

Tests: `cargo test` covers the rules on every system. `scripts/x11-live-test.sh` runs the X11 driver against Xvfb, openbox and a GTK window; the job `linux-rust` starts it. `scripts/windows-live-test.sh` runs the Windows driver in two windows of its own on the desktop of the job `windows-build`, through the same function as an approved step (`native_action`). It types, clicks, moves the pointer and uses the clipboard, so it is only for a machine nobody works at; where no desktop takes input it fails.
