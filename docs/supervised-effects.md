# Supervised computer effects: the signed dispatch (BIL-02, OFF)

One click, text, key or scroll that the owner approved on the phone can run on this Mac only when the
platform signed exactly that effect for exactly this computer. The contract is the platform's
`packages/api/src/modules/run/executor-contract.md` ("Dispatch proof", "Supervised effect input", "BIL-02 signed-spend verifier"). Both are version 2 here;
version 1 of either is refused.

## Path

1. The start screen (`computer-work.ts`, in the computer pane) shows only when `bv.flags.computerEffect`,
   `computerStep` and `computerHandoff` are all `1`. It lists the steps the server offers
   (`computer_executor_offers`: task, step, app and kind of action; never the text or the point), and
   starts one when the user presses the button in an app they allowed. `applyDispatch` then runs one turn:
   it asks native for the work and waits, because the phone may take minutes. While it waits the user can
   stop it. The screen says how it ended: done, refused, declined or out of time, stopped, no longer
   waiting, no phone connected, no answer, or not known. "Nothing was done" is shown only when native
   said so. An effect that was attempted here before is "not known", never "refused".
2. `computer_executor.rs` is the executor client of the contract. The webview names the step as it was
   shown (app, kind of action, name); the signed work must be that step, because the list itself is not
   signed. Native does the rest: it refuses before the claim when no phone can be asked, enrolls this computer once per server, tenant and user (P-256 key, OS keychain only),
   claims the offered attempt, reports every 5 s to keep the 15 s lease, asks the paired phone once for
   the execution grant, polls the signed read, and counts the grant window from the moment that read was
   sent. It then holds the work. `computer-dispatch.ts` gets a copy to build the ticket from; the webview
   can neither supply work nor report an outcome, and `/executor/...` writes and the work read are refused
   for it in `api_proxy.rs`.
3. `computer_dispatch.rs` decides. It accepts the work only when all of this holds:
   - a dispatch key is pinned in this build and the proof names its `kid`;
   - the ES256 signature verifies over the text built from our own tenant and user;
   - the computer is ours and the assignment is one we claimed;
   - the window is at most 60 s, not expired, and issued at most 5 s ahead of our clock;
   - the phone's execution grant is named in the signed text, with the time it leaves to begin;
   - the step is one this app can carry out, by the same rules as the platform's: points up to 65535, a
     scroll of at most 5000 each way, a key in one spelling and not a blocked one;
   - the received step has the signed digest, and approval, action, app, op, point and value of the
     request equal it.
   The permit lasts for the shortest of the proof, the grant and the ticket, never more than 60 s, on
   the monotonic and on the wall clock (the first does not count while the Mac sleeps).
   A click also names the picture the phone showed (`pngSha256`). `computer_frame.rs` makes that picture
   natively from the supervised capture: averages of blocks at least 24 points wide in 16 levels, encoded and hashed in one place. The click's
   value is the preview revision, which starts at another number in every control session, so an approval
   for one session's picture cannot fit another session. The
   webview only carries it. The click is refused when the preview native holds has another hash, and,
   as before, when the screen no longer equals that preview.
4. `computer_effect_apply` takes the permit, records the effect id on disk
   (`computer-effects/<effectId>` in the app's config folder, written before any input) and only then
   acts. A second attempt is refused, also after a restart or from a second copy of the app. The window
   is checked again right before the input event (for text: before the first character, and that the app is still in front before every part of it).
5. Native signs the settlement from what it saw: `succeeded`, or `failed` when nothing had begun. When
   something may have been sent, or it was too late, nothing is settled: the effect stays unknown and the
   owner decides. A known outcome is first written to `computer-settlements/<effectId>.json`; a lost reply
   is resent or read back, and what is still open is sent after a restart (`computer_executor_recover`)
   by the same account, and only if this computer's key sealed the record. None of this repeats an input.

A dispatch that is refused means: no input and no settlement. Stop, a lost lease, another sign-in or the end
of the control session drops work that has not begun. An attempt that has begun sends no further input from
then on (a text stops at its next 16 characters) and is still reported.

## Forget this Mac

`computer_executor_forget` (button on the start screen) asks first, in a native dialog that says what is
lost. It first writes locally that the key may not be used, then closes it on the server (`DELETE
/computers/:id`), then removes it from the keychain. When the server does not confirm, the unusable record
stays, so that the closing can be finished later; the screen says so. A crash at any point leaves no usable
key. Outcomes not yet delivered are tried once more and then dropped. It is refused while a step runs.
Starting a step again enrolls a new key, which is another computer to the server.

## Tests of the whole path

`computer_executor/tests/whole_path.rs` runs enroll, claim, grant, signed dispatch, arm, one click and
settlement with a dispatch key made for the test. Only the macOS calls are replaced. It runs always against
the server of the tests, and against the real platform code when the platform repo starts it:

1. here: `cargo test --lib --no-run` prints the path of the test program;
2. in the platform repo, with its test databases: `DESKTOP_TEST_BINARY=<that path>` and
   `vitest run src/modules/run/__tests__/computer-whole-path.db.test.ts`.

Run the second form after every change of the contract on either side. The CI of either repo alone skips it.

## Known limits

- On a Mac whose clock is more than 5 s slow, every dispatch looks issued in the future and is refused,
  after its grant was used.
- The phone can be asked only while this window holds a confirmed pairing (`BRAAVO_G16_OWNER` builds, at
  most 5 min). Without one nothing is claimed and the screen says that no phone is connected. A click waits
  60 s for the phone, because its preview is no older than that; the others wait 6 min.
- A sign-in refresh that hangs (up to 2 min) can outlast the 15 s lease; the turn then ends without an
  input, and Stop takes effect only after it.
- A computer key the owner revoked elsewhere is refused by the server from then on. "Forget this Mac"
  removes it here; the next start makes a new one.
- If a settlement cannot be written to disk and the app ends before it is sent, the effect stays unknown.
- A permit that was armed but stopped before it was used is remembered only until the app restarts. The
  same dispatch can then be armed again within its 60 s; it still runs at most once.
- One approval id arms once per app run, which is stricter than the contract (one use per effect id): the
  same step dispatched again after a failure needs a new approval id or a restart.
- A click whose own hover changes the picture is stopped before the button goes down, but the pointer has
  moved, so it counts as unknown and is not settled: the owner has to abandon it.
- The picture is redacted, so two captures that differ only in small details have the same hash. The click is
  bound to them more tightly by the exact comparison of the screen with native's own preview.
- Only a click has a review on the phone. The execution grant shows no text, so the platform refuses text, key
  and scroll until they have a review of their own; this app would carry them out only with a signed dispatch.
- A key is refused when the field in front is a password field. When macOS cannot say which field is in
  front, a signed key still goes through, because it was approved for that app.
- A yes on the phone that comes after the preview has expired finds no click to make: the effect id is spent,
  nothing is clicked and the step is settled as failed.

## What is missing before it can be used

- **Key custody (founder).** No platform dispatch key exists. `PINNED` in `computer_dispatch.rs` is empty,
  which refuses everything. The public key is added there, by `kid`, in a release build; it is never
  fetched, configured or read from a file. When rotating, keep the old `kid` for one release.
- **Steps to run.** Nothing on the platform writes `computer.effect` steps yet, so the list stays empty.
- **Windows and Linux.** The client refuses to claim anything outside macOS.
- **macOS device proof.** No real input event was sent by a supervised effect in any test.
