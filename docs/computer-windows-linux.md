# Computer control on Windows and Linux (BIL-10)

OFF. Only a build made with `BRAAVO_BIL10_DRIVER=1` can control a Windows or an X11 computer; every other build refuses with `computer_platform::unsupported_message`. macOS is unchanged. The switch goes on after the driver was tried on real machines: CI compiles it on every pull request and, for X11, shows that it works against one X server with one window manager.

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
- X11: a locked screen, or any program that holds the keyboard or the pointer; a program in a container of its own (Flatpak, Snap); a covered window that gives no picture of its own; a point in, or a focus in, a window of another program inside the approved one (a picture still shows it); a server on another machine, and Xwayland; a field that AT-SPI does not name; an input method; a character the active layout has no key for; Caps Lock or any key that is held down.
- Both: password fields, and work in the background. Neither system gives keys to a window that is not in front.
- Wayland: everything. It tells a program neither which window is in front nor where a window is, so an approval could not be held to its window. The RemoteDesktop portal does not change that: it sends input to a place on the screen or to whatever has the keyboard. The pane says that an X11 (Xorg) session is needed.

On X11 the last look and the input happen while the server is held (`GrabServer`), so nothing comes between them: the window, its place, the program behind it and the key that gives a character are read again there. Windows has no such hold. There the window in front, the field and the pointer are read again just before each input, and a program that takes the front in the moment after that look still gets it.

Known limits, for whoever turns the switch on:

- A move of the focus from one field to another inside the same approved window, after the last look, is not seen on X11. That field can be a password field, and up to 16 characters can land in it.
- On X11 a second keyboard with another layout can give the test device another layout than the one that was read: other characters than the approved ones may be typed.
- An app is known by the path of its program. A copy of a blocked program under another name is not recognized, and a hostile program that already runs as the same person is outside what a driver can hold back.
- Where logind (`org.freedesktop.login1`) is absent, or says that this app belongs to no session, a lock that holds neither the keyboard nor the pointer is not seen on Linux.
- A Windows text service (a newer input method, Vietnamese Telex for one) that the system does not name is judged by the keyboard layout alone.
- A program with a terminal inside it, such as a code editor, is not in the lists.

Before the switch goes on: settle the first two, and try on real machines a text service, Caps Lock, a console window, the wheel setting and a password field without an answer.

Tests: `cargo test` covers the rules on every system. `scripts/x11-live-test.sh` runs the X11 driver against Xvfb, openbox and a GTK window; the job `linux-rust` starts it.
