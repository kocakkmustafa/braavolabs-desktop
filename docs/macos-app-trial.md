# macOS app trial: permission and isolation scope (BRA-457, BIL-04)

The agent tests the app it is building. This page is the scope; `src-tauri/src/trial.rs` is the code.
Driving the app (screenshots, clicks, typing) stays on the governed `computer_*` path of BIL-02, where
every effect needs a one-use `EffectPermit`. The trial module only decides what may be launched, with
what environment, and for how long.

## Permission scope (enforced in `trial.rs`)
- One `.app` bundle the user names. Absolute path, inside the user's home, not under `~/Library`,
  `~/Applications`, `~/Public`, no hidden component, no `..`, no symlink on the bundle path, `Contents`,
  `Contents/MacOS` or the executable (checked again right before the spawn; a swap between that
  check and the exec is narrowed, not closed). Name checks are case-insensitive.
- Bundle id must be valid and pass the existing `computer::blocked_reason` (system and security apps,
  terminals, browsers, password managers, finance/identity apps, Braavolabs itself are refused).
- The agent supplies no arguments and no environment. The launch runs the bundle's own executable
  (read from Info.plist). The bundle itself is built by the agent, so its code is the agent's code:
  the bundle id and blocked-app rules bind the declared identity and what is launched, not what
  that code then does (it can start other programs). Treat the trial app as agent-authored code.
- One run at a time (the slot is held until the process is really gone), at most 10 minutes: a
  watchdog kills the whole process group at the limit; stop or drop kills the group too.
  If Braavolabs itself crashes, the run dir and process are not cleaned up (the watchdog dies with it).

## Isolation scope (enforced)
- Empty environment: no inherited tokens, `PATH` tools or `HOME`. Only `HOME`/`CFFIXED_USER_HOME`/`TMPDIR`
  pointing into a private 0700 directory, `PATH=/usr/bin:/bin`, and an allow-listed `LANG`.
- The private directory is removed when the run ends normally; the app can still reach the real user
  home via the system account database, cfprefsd preferences, the pasteboard and session services.

## Not isolated (stated, not claimed)
- Network: an unsigned child has no sandbox profile here; the app can reach the network.
- The user's files: a native app can still use absolute paths. `HOME` is private, the filesystem is not.
- Keychain, other apps' Apple Events, and Accessibility/Screen Recording grants stay with the OS and Braavolabs.

## Not wired yet
The launch is not exposed as a command. It must be armed through `EffectPermit`, whose trusted
signed-spend verifier is not installed (BIL-02 remaining gap), so nothing in the webview can start a trial.

## Device stage (separate, for the founder, not done here)
1. Run the desktop app on the Mac and start a trial on a real build of a Yula Lab app; confirm the app
   starts, appears in the governed window checks and is killed at the end.
2. Confirm Screen Recording and Accessibility grants for the desktop app in System Settings.
3. Decide whether a network sandbox (App Sandbox / `sandbox-exec` profile) is required for the trial.
4. Decide whether trial apps outside `~/Developer` (e.g. downloaded builds) are acceptable.
