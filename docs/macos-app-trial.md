# macOS app trial: permission and isolation scope (BRA-457, BIL-04)

The agent tests the app it is building. This page is the scope; `src-tauri/src/trial.rs`, `trial/run.rs`
and `trial/host.rs` are the code, `src/computer-trial.ts` is the screen.

Starting the app is the user's own act: they choose it in a native file dialog and confirm it in a native
question. The page can only ask for that. The agent cannot start an app, and there is no "launch" effect
that the platform signs. With `BRAAVO_BIL02_LOOK=1` an agent can ask for its app to be opened; the same dialog and
question follow, and another app than the one it asked for is refused. It can then see the app's window, see
"The agent's own look" in `supervised-effects.md`; a trial with the network on is never seen. Driving the app (screenshots, clicks, typing) stays on the governed
`computer_*` path, with the approvals that path has for every app.

## Switches (all off)
- `BRAAVO_BIL04_TRIAL=1` when the app is built. This is the barrier: without it every start is refused.
- `bv.flags.appTrial` shows the screen in the computer-control pane. It protects nothing.
- `BRAAVO_BIL02_LOOK=1` when the app is built: an agent may ask to see the running trial. Needs the first switch.
- The network setting of the user, see below.

## What may be started
- One `.app` below `~/Developer`: no hidden folder, no `..`, no symbolic link on the way to the bundle, its
  `Info.plist` or its executable. Checked again right before the start; a swap between that check and the
  start is narrowed, not closed.
- A valid bundle id that passes `computer::blocked_reason` (system and security apps, terminals, browsers,
  password managers, finance and identity apps and Braavolabs itself are refused). The id is what the app
  says of itself, so an app that is already open under the same id must be closed first. While another copy
  with that id is open, the trial does not allow it to be driven; a tick the user set themselves still counts.
- One run at a time, at most 10 minutes. It belongs to the control session: Stop, a sign-out or a new
  session ends it, a takeover does not. The end kills the process group and then removes the private folders.
- "Stop the app" waits for no other call. From that moment nothing is sent to the app. Native waits at most 5 s for the
  process to go and says when it is still there; the place for a trial stays taken until it is gone, which is watched
  without a limit on a thread of its own. The programs that check the bundle and the sandbox have 10 s each.
- That button goes through the main thread of Braavolabs, and an app on trial can make macOS keep that thread waiting.
  So the thread that watches the trial asks the main thread all the time whether it still answers; after 3 s without
  an answer it ends the trial by itself, and the screen says that Braavolabs did not respond.
- An app that is only paused (`SIGSTOP`) still runs: it is not "closed", its time goes on, and Stop ends it.
- The app may be driven while it runs. It is not added to the user's own list of allowed apps.
- An app that was tried once is never opened by Braavolabs afterwards, also not when the user ticked it: an
  action brings only an open process of it to the front and otherwise fails. Its id is kept in `app-trial.json`;
  without that entry the app is not started. A build without the switch does not read the file.

## What is isolated (enforced, with tests on a real bundle)
- Environment: nothing is inherited. `HOME`, `TMPDIR` and the temporary and cache folders of macOS lead into
  private folders (0700) that are removed at the end; those of a killed Braavolabs at the next app start.
- Files: it reads no contents below the home folder, `/Users`, `/Volumes`, `/Network` and the shared
  temporary folders, apart from its own bundle, and writes only into its private folders.
- Network: closed. The user can open it for the next start; turning it on is a native question.
- Local sockets (Docker, an ssh agent): closed, also with the network open. While it is open, only the
  sockets the app makes itself work, and the one through which macOS looks up names.
- Other processes, Braavolabs too: it can send them no signal that ends or stops them, change no priority and learn nothing about their
  arguments, environment, open files or folders.
- Programs: it starts no second program. It can replace itself with another one, which stays in the same sandbox.
- macOS permissions: it answers for itself, so it does not use the Screen Recording and Accessibility
  permission of Braavolabs. Where macOS cannot do that, the app is not started.

## Set in the profile, not covered by a test in this repository
launchd refuses a caller in a sandbox, so it sends no signals for the app either (tried by hand).
Helpers that macOS runs outside the profile: XPC services, also one inside the bundle, and the system's
background downloads. So a web view stays empty in a trial, also with the network on. (Looked at once by hand
with a small AppKit program: without these two rules a background download got out with the network closed.)
Clipboard, keychain, opening things through the system, Apple Events to other apps, and the user's own
settings (`cfprefsd`).

## Suggestions in text fields
While a text field has the focus, AppKit asks a helper of macOS for suggestions. That helper leads to saved passwords, so
the profile denies it like every other helper, and AppKit then asks again without end and uses a whole processor. The
app is therefore started with the arguments `-NSAutoFillHeuristicsEnabled NO`, which end the asking (measured with a
small AppKit program: about 140 % of a processor without them, 0 % with them, the helper denied both times). The helper
stays denied whatever the app does with the arguments. An app that reads its arguments itself sees these two.

## Not isolated (stated, not claimed)
- Names, sizes and dates of the user's files can be seen, not what is in them.
- Files outside the folders above can be read: the system, `/Applications`, `/Library`, `/opt`.
- With the network open it also reaches programs on this Mac that listen on a network port (`localhost`).
- Which apps are open can be seen through the window system and Launch Services.
- A program of macOS that takes the app's place brings rights of its own. The known way through one of them
  (`pgrep`, which asks `sysmond` for the arguments of all processes) is closed; others were not all tried.
- That another process exists, its signing identity and its priority can be seen. SIGIO, which macOS ignores
  unless a program asks for it, can still be sent.
- The app cannot change its own priority.
- Other system services can still be reached, and there is no limit on memory or processor time.
- An app that needs a helper process, its own keychain entry or stored settings may not work in a trial.
- Quitting Braavolabs ends the trial. If Braavolabs is killed or crashes, the app keeps running until the user closes it: the watching thread died with it.
- `sandbox-exec` is marked as deprecated by Apple. If a macOS stops accepting the profile, nothing starts.

## Device stage (not done here)
Start a real build of an app on a Mac, drive it, and look at the screen in light, dark and right-to-left.
