# Changelog

All notable changes to `@braavolabs/desktop` (the Tauri v2 native app, bundle id
`com.braavolabs.desktop`) are documented here. The format loosely follows
[Keep a Changelog](https://keepachangelog.com/). The app is not yet published, so
entries are grouped by date; versioned sections start when releases do.

The governance moat is the through-line: every side effect (key access, command
run, PTY session, browser action) passes the same fail-closed approval gate +
append-only audit ledger. PR numbers refer to `kocakkmustafa/braavolabs-desktop`.

## [Unreleased]

### Changed
- **On Windows computer control types one character at a time (BIL-10; OFF).** The window in front, the field and a stop are asked before every character, as on X11. When the keyboard goes elsewhere or the person stops, the rest of the text is not sent, and the message says that a part of it was. See `docs/computer-windows-linux.md`.
- **The card for a site question has its own title in every language** instead of the server's English line.
- **The inbox and "My messages" work with the keyboard.** The dialog takes the keyboard when it opens, keeps Tab inside, closes on Escape and gives the keyboard back. The page behind takes no press while it is open. A message being written is still there when the dialog is opened again after Escape. Escape ends what was opened last inside (a cost question, a list, messages) and only that. This holds in whichever order they were opened. The command palette does not open while this or another dialog is open.
- **The system notification for a site question shows the card's title** in the chosen language.

### Added
- **Start and stop an agent tool from the list of local agents (EKP-06; OFF, macOS).** Behind `bv.flags.agentSessions`, beside `bv.flags.agentInventory`, the list starts `claude`, one of its agents or `codex` in a folder you name. Each start asks first and runs in the sandbox; the session has its own terminal and a Stop button. New library: `@xterm/xterm` 6.0.0 (MIT), loaded with the first start. No new text.
- **The steps of a computer-control session (BIL-08; OFF).** Behind `bv.flags.computerTrail` the computer pane lists what was done on the screen: when, what, in which app, who asked and how it ended. Native records it (`src-tauri/src/computer_trail.rs`), in memory only and never with a typed text. The person can keep the pictures a session takes anyway with their steps; a click then shows its point on the picture it was chosen on. Everything can be deleted at once, and goes by itself with the next session and at the latest one hour after the last step. In all 14 languages. See `docs/computer-trail.md`.
- **The list of computer-control steps names the end at a limit (BIL-08; OFF).** A session that ends at its time or action limit gets its own line. The space key by itself is listed as "one key", like a single character. In all 14 languages.
- **Start screen, picture binding and "Forget this Mac" for supervised effects (BIL-02; OFF, refuses everything).** The computer pane lists the steps that wait for this Mac, starts one when the user says so and says honestly how it ended (`bv.flags.computerEffect` with `computerStep` and `computerHandoff`). The dispatch proof and the step input are version 2: the phone's grant is in the signed text, and a click names the picture the phone showed. Native now makes, encodes and hashes that redacted picture itself (`src-tauri/src/computer_frame.rs`; new direct dependency `png`, already in the lock file) and refuses a click whose preview has another hash. "Forget this Mac" asks natively, closes this computer's key on the server and removes it. A refusal that follows a lost ask for the grant is asked again with the same request id, and 408/429 count as no answer. The signed work must be the step the start screen showed; a step is not claimed when no phone is connected; a preview revision belongs to one control session; a key and a scroll must have the form the platform accepts; typing stops when another app comes to the front. New test of the whole path, also against the real platform code. New text in all 14 languages. No dispatch key is pinned; no device proof. See `docs/supervised-effects.md`.
- **Moving to a new computer (ILK-09; OFF).** Behind `bv.flags.transcriptImport` (or a build with
  `VITE_BRAAVO_TRANSCRIPT_IMPORT=1`) "What can I recover?" checks an exported transcript against the local history and
  adds the chats that are not there, without changing or removing any. In all 14 languages. See
  `docs/moving-to-a-new-computer.md`.
- **A sign beside "Start" for the memory question (SOH-06; OFF).** While the question about a run that a playbook started stands
  further down than the screen reaches, a short line beside the pressed button says so. It never wraps and moves no button.
- **Shared policy pinned to a revision (BRA-479, EK3-02; OFF).** The pre-install permission preview behind `VITE_BRAAVO_EK302_POLICY=1` shows one policy revision for the whole answer, the same value the CLI prints. A second read of the same package and target must match it, otherwise the panel says that the policy changed and shows no restriction until it is read again. An answer without a revision, or one that moves while several tools are read, is refused. Needs the platform change of the same item.
- **Site permissions connected to the server (BRA-474, ONY-06 d; OFF).** New `src/site-permissions-client.ts` behind `bv.flags.siteRead`: asks for a permission, waits for the answer, checks it on the server before every read, lists what is held and ends it. One revoke ends all saved permissions of the person here and on the server; one the server did not confirm is repeated before anything saved is used and at the next start. Phone questions need a native sender that does not exist yet. No screen, and the native switch stays off. See `docs/site-read.md`.
- **Publish page: what is shown before sending (BRA-UI-10; OFF).** Behind `bv.flags.publish` the page asks GitHub which
  commits it already has before it shows anything, and again before each question. The list is held against that
  answer, so what an earlier push has sent is left out without a fetch. Each commit opens to the names of its files and names every link to a separate
  repository; the native question names them too. When GitHub has moved on, or cannot be reached, the page says so before
  a commit is made. In all 14 languages.
- **Gemini CLI stands in "Your CLIs" (AJS-07).** The list says whether `gemini` is installed, that it works with your own API key and where to hire it as a CLI employee. The app does not start it, and does not run it to look for it.
- **"May this run remember something?" (SOH-06; OFF).** Behind `bv.flags.memoryAsk` (or a build with
  `VITE_BRAAVO_MEMORY_ASK=1`) the app asks, as the web does, after a start (workflow, playbook, first job of the setup)
  and where a run's own messages are opened: one yes for one entry and five minutes, which can be taken back. The server
  names the questions (`GET /memory/options`) and takes the answer (`POST /memory/capture-consent`); where it names none,
  nothing is shown. The shown box keeps its height, so that no button beside it moves. `src/memory-ask.ts`, `src/memory-consent.ts`. In all 14 languages, in the words of the web.
- **The list of local conversations is read when the window comes back.** A conversation started in the terminal is there on return, without a change of the chat mode. The list is redrawn only while no pointer, finger or keyboard focus is on it.
- **Desktop executor client (BIL-02 d; OFF, refuses everything).** New `src-tauri/src/computer_executor.rs`: native enrolls this computer with a key that stays in the OS keychain, claims the step the user started, keeps the lease, asks the paired phone once for the execution grant, reads the signed work itself, and signs the settlement from what it saw. The webview can neither supply work nor report an outcome, and its proxy refuses the executor writes and the work read. A lost reply, a restart, a repeat or an expired window never repeats an input; an unknown outcome stays unknown. A known outcome that could not be delivered is kept on disk and sent later by the same account. The dispatch check now requires the phone grant. No dispatch key is pinned, so no key is made and nothing is sent; no screen starts it; no device proof. See `docs/supervised-effects.md`.
- **The first job of the setup says more (ILK-04; behind `bv.flags.setup`, OFF).** Before the start, the preview names an agent that runs the job without an instruction; the start stays possible. After the start it shows the run's state, its finished steps and its recorded cost once the run has ended, otherwise "Unknown". In all 14 languages. A new test walks each path of the setup to its end.
- **Native half of permitted site reads (BRA-475, BIL-03 b; OFF, refuses everything).** New `src-tauri/src/site_read.rs`: reads only the pinned top document on the permitted HTTPS origin (frame content removed, a reloaded page is another document), keeps revocations on disk so they hold after a restart, and hands out nothing without a saved audit line. New `src/site-read-native.ts` connects it to `site-read-host.ts`, where the audit sink is now required and a failed audit entry stops the read. The switch is off and no server check is wired. No UI, no device proof. See `docs/site-read.md`.
- **Signed dispatch check for supervised computer effects (BIL-02 c; OFF, refuses everything).** New `src-tauri/src/computer_dispatch.rs` replaces the missing spend verifier: an effect is armed only when the platform's ES256 dispatch proof verifies with a key pinned in the build and names this computer, a claimed assignment, the approval, the action, the app, the op, the point and the value, within at most 60 s. The effect id is recorded on disk before any input, so a signed effect runs at most once, also after a restart. No key is pinned and no executor client exists, so every dispatch is refused. New `src/computer-dispatch.ts` builds the ticket and the effect from the signed work (`bv.flags.computerEffect`, no port installed). A native attempt that failed after input could have been sent is now reported as uncertain, not failed. No device proof. See `docs/supervised-effects.md`.
- **The questions of a coding job from the phone are answered in the app (KOD-02; OFF).** Behind `bv.flags.phoneCode` (or a
  build with `VITE_BRAAVO_PHONE_CODE=1`) the Company screen lists what such a job asks on this computer: the change or the
  command in full, what the second model said and how long it waits. Allow and Reject go to the local daemon
  (`/v1/code-questions`), each question is answered once, and "Now" lists them too. A change too large to
  be shown line by line takes only Reject here. A daemon without these jobs shows nothing.
  `src/code-asks.ts`, `docs/phone-code-questions.md`. In all 14 languages.
- **German says "du".** The German texts of the app and of the system dialogs address you with "du".
- **Knowledge files on Windows, and a project folder (BRA-532 SOH-11, BRA-533 EK1-02; OFF).** `src-tauri/src/knowledge_files.rs`: Windows now checks the open handle (volume, 128-bit file id, link count, final path), so a replaced, linked or redirected file is refused there as well; before, Windows gave no document at all. "Open folder" lists the text files directly in a folder the user picks, and only the files the user ticks can be read (at most four, no subfolders). A stalled drive ends the request after 30 seconds, expired grants are dropped by a timer, a path that changed after the dialog closed is refused (also behind a link), and a file whose drive gives no lasting identity is held open with its grant. The screen shows file names, tells a refused file, a rate limit and a failed request from a miss, says when documents were released, and always says that the full text is sent (the old text said the files stay on this device). Rules: `docs/knowledge-files.md`. `KNOWLEDGE_SELECTION` stays OFF.
- **Receipt coverage and match in the run receipt view (BRA-392 MAL-03 c, BRA-394 GOZ-04 b; OFF).** New `src/receiptCoverage.ts`, behind the client flag `bv.flags.runReceiptUsage` (RUN_RECEIPT_USAGE, OFF): the run receipt read also shows `run-receipt-coverage.v1` (covered, or not covered with its reasons: open holds, unpriced calls with their tokens, paid-tool charges, cost outside receipts; "not known until the run finishes" when null), `run-receipt-match.v1` (matched, differs with per agent settled vs recorded, outside and short kept apart; pending and conflict show no number at all) and, in the session lookup, `work-session-coverage.v1` as "listed runs only, no session total". Strict parse: an absent or malformed block reads "unavailable", never covered or matched; `covered`/`matched` that contradict their own counters are rejected. New text in all 14 languages. Not covered: the open stream's frame is not used (the fresh run detail read is), CLI and mobile are separate tasks.
- **Where "Your CLIs" looks on Windows.** In the folders of `PATH` that are written with their full path, drive included, and
  in the person's own `.local\bin`, `.bun\bin` and, for codex, `.cargo\bin`. A tool found there is asked
  for its version in an empty folder of its own. On macOS and Linux it looks where it did.
- **The Windows installer is tried on a Windows machine in every pull request.** CI installs it, starts the app, updates it through the app's own updater and removes it (`scripts/windows-installer-trial.mjs`). The update is taken only when its signature fits; the trial uses keys made for that run.
- **The Windows driver of computer control is tried in real windows in every pull request (BIL-10; the driver stays OFF).**
  On the Windows machine of the CI a test takes a picture, types, presses combinations, clicks and scrolls in a window of its
  own, by the way every approved step takes. It also sees that nothing arrives in a password field, behind another window,
  after a stop, or while a key is held (`scripts/windows-live-test.sh`).
- **A model grant that needs a connected computer says what to do (EK1-06; OFF).** Under "Models per app" the answer names the next step: connect this computer, or, when it is connected already, check its date and time and connect it again. In all 14 languages.
- **More of the app speaks all 14 languages and says why.** Connector accounts, the Slack connection, the permission preview before an install, team files, phone pairing and member keys follow the chosen language. An answer that stopped at its length limit still says so when the saved chat is opened again. A question that is asked again says why. A job the server paused after repeated failures says so, and a paused run that waits for a milestone check names it where its evidence is read. The run receipt view also shows what explains a difference from the recorded cost, model by model (behind the same switch as the receipt view, OFF).
- **A table of which local models call tools safely (DGR-07; empty).** The model check shows "passed" or "failed" beside an installed model that was run, matched by name and digest. The test is described in `docs/local-tool-calls.md`. No model has been run yet.
- **Team knowledge (EKP-12; OFF).** A new section in the connector settings reads what the team has approved for a company to remember: facts, events and ways of working, the newest 50, by company and kind. Where the server allows it (an owner), a new entry can be written down: the yes is for exactly the text shown, and the entry then waits for a review. The server decides who is a member and what is open (`GET /memory/options`), and somebody outside the company is shown nothing. New `src/team-knowledge.ts`, mounted only in a build with `VITE_BRAAVO_EKP12_KNOWLEDGE=1`. In all 14 languages.
- **What each connector may cost.** Where the server offers it, the connector accounts show an administrator for every
  connected tool its own limit, a cost it has reported, or the mark that it is free. That mark is set with two presses and
  taken away with one. Everybody else sees which connectors have a limit of their own, and changes nothing. The server
  decides who may (`GET` and `PUT /marketplace/free-marks`). New `src/connector-cost.ts`. In all 14 languages.
- **Per-site browser session grant with egress limits (BRA-505, BIL-09; OFF, not mounted).** New `src-tauri/src/site_session.rs`: a grant binds a browser session to one exact HTTPS origin the user consented to (same origin grammar as the platform egress rules: no port, path, wildcard, credentials or IP) plus at most 8 explicit extra origins, with expiry (max 1 hour) and revoke. `CdpConnection::bind_site_session` (guarded connections only) makes the request interceptor of the bound page target and the page-address check refuse anything outside that set before name resolution (not yet covered: popups/new tabs, service workers, cross-site iframe targets, WebSocket/WebRTC, sockets already open at revoke; wall-clock expiry); the existing deny list and private-address policy still apply inside it. No command or UI mounts it yet.
- **Host sleep signal, bound to the server assignment (BRA-429, MOB-05; OFF, no transport yet).** New `src/sleep-signal.ts`: a timer that arrives far later than scheduled is read as "this computer was not running between A and B" (the webview has no suspend notice, so this is inferred: at least the gap minus one tick; it cannot tell a suspend from a forward clock step or a long frozen page, and gaps seen while the page is hidden are dropped because hidden webviews throttle timers; page visibility and a released screen lock are not evidence). A signal is built only when the caller's server state names a live assignment (lowercase UUID assignment and computer ids, never the 12-hex display suffix), goes to an injected sink once, is never retried or stored, and only when `bv.flags.sleepSignal` is `1`. No sink is wired: the platform executor contract (#742) has no sleep event and its HTTP route (#754) is not merged. No native suspend hook, no device proof.
- **"Stop everything" also stops the local daemon (BRA-231 PR-3).** The kill dialog now asks the daemon to stop its goals, routines, tasks and approvals and says plainly what happened: stopped, not running, not supported by this version (an older host that does not allow the route), unreachable, or — when the daemon could not save its stop gate — "NEW work is NOT blocked, press Stop again". The paired phone gets one audit line before the daemon step and one with its result, before the companion session is ended. New dialog texts in all 14 languages.
- **An uncertain answer from a picked document says so (SOH-11; OFF).** Where the server marks a line as one that may
  not answer the question, the answer card says it under the line. In all 14 languages.
- **"Your CLIs" on Windows (AJS-07).** An installed tool is looked for as `<name>.exe` or `<name>.cmd`, in every folder of `PATH` and in the neutral install folders. Claude's risk line on its card follows the chosen language, in all 14.

### Fixed
- **The local approval ledger says which decisions the phone started (BRA-251).** An approve or reject that came from the paired phone is written to the local ledger with an `origin` (`phone`; the desk's own click is `local`) and the activity list shows "approved · from phone". Before, a phone-started decision looked exactly like one made at the desk. The origin is a label only; it changes nothing about who may approve (the native dialog still needs the desk's own click). Older ledger lines keep no origin and show as before. New text in all 14 languages.
- **The desktop host now lets "Stop everything" reach the daemon and takes a terminal session's whole process group (BRA-260, Rust).** The host's route allow-list admits exactly `POST /v1/stop` (nothing else, no sub-path, no query); previously the stop request was refused there. Killing an in-app terminal session (and shutting the app down) now signals the vendor CLI's whole process group, so what it started goes with it (a descendant that starts its own session escapes: known limit); a repeated Kill of a session that already ended signals nothing, because its process id may belong to something else by then. Windows keeps its previous kill.
- **"Stop everything" can no longer hang on one slow step (BRA-260).** Authority invalidation, phone teardown and browser disconnect are each cut off after 4 s and reported as failed while the rest of Stop still runs; two presses in a row keep the phone refusal until both are done; a daemon that does not answer within 8 s is reported as "no answer — it may have stopped anyway" (with the resume hint), not as "unreachable".
- A phone reject (or approve) that arrives AFTER the desk already approved and got its grant is now refused with a visible line on the phone ("unknown or old request"), instead of being answered as a fresh "rejected" while the action had already run (review D1 of #54).

### Changed
- **A computer step says "Done" only where the change was read back.** That is a click, a scroll and "select all" in the background. A text, and every input in front, now reads "Sent to the app once. Whether it had any effect was not checked", in all 14 languages; the audit line says the same, and a program outside the app gets `"reaction":"not-checked"` with its answer. An app trial an agent asked for is called "running", no longer "open".
- **The default model of a direct Groq question is `openai/gpt-oss-20b`,** which Groq names in place of `llama-3.1-8b-instant` (ended on 2026-08-16). A model typed by hand is sent as before.
- **Phone approvals are bound to the request they answer (BRA-228, partial MOB-01).**
  A companion approve/reject only touches an approval this window showed to the
  phone, once; an unknown, replayed or already-settled one is refused and the
  phone is told. Approve still opens the native confirm on this computer and
  nothing runs unless you allow it there; if it is denied, dismissed or times out
  the waiting dialog says "not confirmed" and the phone is told. An approval now
  expires after 120 s (a countdown shows in the dialog); an expired one is
  rejected without opening the native dialog. A second phone approve while the
  native confirm is open changes nothing, and a phone reject always reaches the
  request and closes the waiting dialog.

### Added
- **Computer control (macOS, plan 5.8).** Off until you start a session (at most
  15 minutes and 50 actions; Stop ends it). The agent reads the screen and uses
  the mouse and keyboard only in apps you check under "Allowed apps"
  (`~/.braavo/computer.json`). Reading the screen asks once per session; every
  click, keystroke, key combination and scroll asks each time, with the app, the
  point and the text in the native dialog, and the token is bound to them. Never
  controllable: system settings, password and key stores, terminals and script
  runners, finance and identity apps, login and authentication prompts, web
  browsers (web pages go through the Braavo browser) and Braavolabs itself.
  Launcher and log-out key combinations are never sent. Right before each action
  the host brings the approved app forward and cancels when it is not frontmost;
  typing into a password field is refused. A setup screen explains Screen
  Recording and Accessibility and opens the right System Settings pane.

- **Distribution groundwork** (branch `feat/desktop-distribution`): the repo can
  now actually produce shippable native bundles. Previously `tauri:dev` was a
  human-gate `echo`, there was no `@tauri-apps/cli`, no build script, and the
  `bundle` block carried no per-platform sections — so no artifact had ever been
  built. Added the CLI, real `tauri:build` scripts (incl. a
  `universal-apple-darwin` target), and filled the macOS + Windows bundle
  sections. macOS declares `hardenedRuntime` (a notarization precondition) and a
  10.15 floor; Windows NSIS installs per-user so an unsigned build does not also
  demand elevation. The Linux section is deliberately left empty — Tauri derives
  `libwebkit2gtk-4.1-0, libgtk-3-0` correctly on its own, and hand-written
  package names would be a guess.
- **App icon was the Tauri placeholder.** `icon.png` was a plain orange square,
  so every bundle would have shipped with it in the Dock, Finder and installers.
  Regenerated the full icon set (`.icns` with a 1024px representation, `.ico`,
  Windows Store logos) from the brand mark already used by the mobile app
  (`mobile/assets/icon.png` — the Faceless Envoy). Signing is env-driven
  (`APPLE_SIGNING_IDENTITY`), so no machine-specific identity enters the repo.
- **R6 governed computer-use — host runtime** (branch `feat/r6-host-runtime`):
  the Rust host now *enforces* the pure-core contracts. Increment A wraps every
  `governed_command` spawn in a real OS sandbox (macOS `sandbox-exec` / Linux
  `bwrap`) built from a realpath-resolved least-privilege policy; increment B
  adds real-PTY vendor-CLI sessions (`portable-pty`) behind the same gate.
  Headed runtime verification (CDP browser driver + live sessions) is the
  remaining human-gated step.

## 2026-07-18 → 2026-07-19

### Added
- **R6 governed computer-use pure-core** — three self-contained increments,
  each opus-adversarial reviewed:
  - Lane-C governed computer-control action model (`src/browser.ts`) — every
    CDP action passes the approval gate; non-http(s) navigation hard-denied;
    typed values shown as length only; url-bound one-time token (#4).
  - Lane-B real-PTY core (`src/pty.ts`) — governed interactive vendor-CLI
    sessions; approval covers the (vendor, cwd) session; redacted audit
    (byte counts only, never buffer content) (#5).
  - OS-sandbox policy + SBPL/bwrap profile generation (`src/sandbox.ts`) —
    least-privilege capability model, validate-before-generate, realpath
    delegated to the host (#6).

### Changed
- **Forge → Braavolabs rebrand** — productName, keychain service, i18n, config,
  bundle id `com.braavolabs.desktop`. The internal `src/forge/` module path is
  kept (not user-visible) (#3).

### Fixed
- Sign-out revokes the refresh token with a shared-client drift-guard, so logout
  works even with an expired access token (audit C3/#1) (#2).

## 2026-07-17

### Added
- **R4** — `key_get` is gated on a one-time `direct.dispatch` governance token,
  closing an audit HIGH where a secret could be read without an approval (#1).

### Changed
- Extracted from the `braavolabs` monorepo into the standalone
  `kocakkmustafa/braavolabs-desktop` repo, with its own CI (pnpm pinned).

## 2026-07-16

### Added
- Tauri v2 Rust host scaffold + build tooling.
- Forge API client + obsidian 3-pane UI.
- BYOK key OS-store commands + Lane-A CSP hosts; Lane-A local (Ollama) + BYOK
  direct + key vault.
- P-D3 Lane-B safe-spawn (vendor CLI detect + launch command).
- P-D4 governance-by-default + sandbox choke point.
- P-D5 MCP client — registered servers + gated `tools/call`.
- **S-010** — secrets in the OS keychain (macOS Keychain / Windows Credential
  Manager), with fail-closed keychain, crash-safe migration, honest scope.
- **S-012** — native OS approval dialog the webview cannot forge; the dialog
  shows the *enforced* action (argv/cwd/…), never the webview's free-text
  summary.

### Fixed
- **S-011** — commit `src-tauri/Cargo.lock` for reproducible Rust builds.
- P-D4 audit-log secret leak closed; audit `seq` kept monotonic across restarts.
- P-D5 MCP stdout decoded per-line (not per-chunk).
