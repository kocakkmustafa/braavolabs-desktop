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
   stop it. The screen says how it ended: done (only when the change was read back, `docs/background-control.md`), sent
   without a look at what the app made of it (everything in front, and every text), refused, declined or out of time, stopped, no longer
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
   For a text, keys or a scroll native first reads where the input would go (`computer_review.rs`: app, window,
   focused field), before the claim. No window, a field the app does not name (for a text), a password field or
   a name too long to show whole: nothing is claimed, and the screen says which. The server puts that place next
   to the exact text into the grant the phone signs and sends the same review back; native compares it with its
   own reading and sends it to the main window (`computer-step-review`). The start screen shows it while the
   phone is asked (`computer-step-review.ts`), whole, with a mark for every character that shows nothing
   (`visible-text.ts`, the same file as in the mobile app). What was not shown is not done: native refuses work
   that is not the shown review, and the webview drops work whose review it could not draw.
   A click an agent asked for (platform `executor-contract.md`, "Proposed by an agent") is offered as `look`: the
   agent named a point, but nobody has seen a picture yet. Start then takes the pane's normal supervised preview
   (same gate, same allowed apps). Native claims the look (`computer_executor_look`), tells the platform which
   control session, window, revision and picture hash that preview has, and the phone is asked whether the point
   is the right one. The screen shows the point. A look carries no work: the lease ends with the preview, after
   60 s at most, or as soon as the server says that the run ended (a no on the phone). After the yes the platform offers the click as the next step of the same run, and it takes the
   path above, with its own question on the phone and the same preview. Without a fresh preview, or with
   another window in front than the one in it, nothing is claimed.
   Right before the input the window at the point must be the one of the picture (`window_point`). Any other window there
   refuses, and the screen says so. While a notification shows, the Notification Center of macOS has a window as large
   as the screen; it counts only where it would take the click itself. It is known by the program that runs, not by a
   name, and the window server is asked who gets the click: a notification at the point still refuses.
   That question comes first and once more after the picture is compared. The window must then show the approved picture
   again, byte for byte. A caret blinks, so where the two differ only at one place no larger than a caret (4 x 40
   points), the check looks for that same picture for at most 2.4 s (`Preview::verify_again`). Any other difference is
   refused at once, also when it would be gone a moment later. The list of windows alone is not enough either: the
   window server must give a click at the point to this window.
   The phone sees what it decides about (BIL-05). The title of the window is read right before and right after the
   capture; when it changed, that capture has no picture. The title is in the signed question. Native offers the
   picture every 3 s (`/approval-frames/v1/deposit`, in the name of the signed-in owner session; refused for the
   webview in `api_proxy.rs`), and the server takes it only once the phone has opened that question and only when
   its hash is the signed one. Until then the phone can say no, but not yes. The picture is taken back when the
   look ends: a yes, a no, Stop, a new capture, the end of the session or of the 60 s. What cannot be taken back
   (a sign-out, a crash, no network) can no longer be opened by the phone: at once after a sign-out, after the
   lease of 15 s otherwise. Its bytes end on the server after 60 s. The picture lives in memory only: it is never in a
   file, a log, an error or an answer to the webview.
   The click is claimed only when the phone had that picture, and done only when the signed work names that same
   question. A new capture makes the yes to the old one worthless.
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
   as before, when the screen no longer equals that preview. So it is when the window has another title.
4. `computer_effect_apply` takes the permit, records the effect id on disk
   (`computer-effects/<effectId>` in the app's config folder, written before any input) and only then
   acts. A second attempt is refused, also after a restart or from a second copy of the app. The window
   is checked again right before the input event (for text: before the first character, and that the app is still in front before every part of it).
   A key is given by name, and a name has another place on another keyboard. So `computer_keys.rs` asks macOS for
   the layout that is active at that moment, right before the press, and takes the place that gives the
   shown character (with cmd held, when the combination has it, because some layouts change then). No such
   place, or one that is a forbidden combination in another reading: nothing is pressed and the screen says
   so. Return, Tab, Space, Escape, arrows and F keys have the same place everywhere. All supervised input is sent
   without the modifier keys the person happens to hold.
   A text is not typed while an input method (Japanese, Chinese, Korean) is active, because the method could change
   it. Native asks macOS before the first part, when nothing has begun (the step is settled as failed and the screen
   says why), and before every further part. There a refusal leaves what was typed, and the effect is unknown.
   No answer from macOS within 2 s counts as an input method.
   Keys approved at this computer, without the phone, are looked up the same way (`computer_dispatch`).
5. Native signs the settlement from what it saw: `succeeded`, or `failed` when nothing had begun. When
   something may have been sent, or it was too late, nothing is settled: the effect stays unknown and the
   owner decides. A known outcome is first written to `computer-settlements/<effectId>.json`; a lost reply
   is resent or read back, and what is still open is sent after a restart (`computer_executor_recover`)
   by the same account, and only if this computer's key sealed the record. None of this repeats an input.

## In the background (BIL-07, OFF)

With `bv.flags.computerBackground` = `1` the session box has a box "Work in the background". It holds for that session: a Stop or any other end
of it takes it back, and the next session starts with the box off. A step started with
it does not bring the app to the front. It is part of every approval: the token of the native dialog is bound to
it, and for a step from the platform the phone is asked for exactly that and the signed review or question says
so. Native takes it from what was approved, not from the start screen, so a step approved for the front never runs
in the background and the other way round. Before such a step native writes one line in the audit log (started,
with the app and the kind of action, never the text) and afterwards one with the outcome. When the first line
cannot be written, nothing is done. What macOS cannot do in the background is refused with the reason and is not
done in front instead.

A dispatch that is refused means: no input and no settlement. Stop, a lost lease, another sign-in or the end
of the control session drops work that has not begun. An attempt that has begun sends no further input from
then on (a text stops at its next part, at most 16 UTF-16 units, because macOS drops what one event cannot carry) and is still reported.

### A Stop does not wait

A question to macOS can hang: the window list, the accessibility of a busy app, a screenshot. No Stop waits behind one
(`src-tauri/src/computer_step.rs`):

- The very last question before each input asks macOS nothing. It reads only what this process knows: the control
  session, the user's Stop, the trial app, the outside program, the time limit. So a Stop that came while an earlier
  question hung still ends the step there, however late that question is answered.
- The command answers within about 50 ms of a Stop, also when its thread still hangs. That thread is left behind; its
  late answer leads to no input. The same after 20 s without a sign of life: "this computer did not answer in time".
- An app is not opened or brought to the front either: that is asked directly before it too. "Stop waiting" also ends the
  picture that is taken for a step's click.
- An app on trial comes to the front through Braavolabs when another app is there: macOS lets only the app in front hand
  that on. So Braavolabs comes forward itself for a moment, only in a step with a yes of its own. A picture the session
  takes without asking again does not do that: with another app in front it ends with "did not come to the front".
- Limits: 2 s for each accessibility question (set for the whole app), 5 s for `open`, 10 s for a picture and for the
  place that is shown on the phone. The status of the pane is read off the main thread, because a Stop arrives there.
- When an input had begun, the end is told as "not known", never as "nothing was done".
- The page waits for no native call after a Stop either. The question for a picture leaves the screen with its step, the
  one macOS shows too, and a late yes gives nothing. Windows and Linux cannot close their own dialog; a yes there is
  thrown away.
- An app that does not say in time what kind of field has the focus counts as one that names no field: a signed text,
  the text of an outside program and a text in the background are refused there. On Linux the last question is asked
  again for every character, after its field was read; on Windows directly before every part.
- Known limits. Linux: between that question and the character stand only short questions to the X server, which must
  be done within a quarter of a second or the character is refused; a Stop in that moment can let this one character
  out. A click, a key and a scroll on Windows and Linux still ask the system a little after the last question. There
  the app of a step can also still come forward, for its window or for the reading of its field. macOS: the event
  itself is made after the last question; no case is known where that hangs. The questions before a step's thread
  starts (allowed apps, the two permissions) have no limit of their own; nothing is sent while they hang. After a Stop
  during the reading of the place, the next step can be told "busy" for up to 10 seconds.

## The agent's own look (BIL-02 with BIL-04, OFF)

Design and reasons: platform `docs/computer-look.md`. Built with `BRAAVO_BIL02_LOOK=1` and `BRAAVO_BIL04_TRIAL=1`; the
page flag `bv.flags.computerLook` only shows it. Without the first two no look is listed, no question is asked and no
picture is taken. macOS only.

- What: the topmost normal window of the app the user started as a trial, without network, and nothing else. Never the
  whole screen, another window or a notification.
- The question is native, before the first look: the app, the window, the step, the AI company, 12 pictures, at most
  10 minutes. A yes is for exactly that attempt, process and account, and lives in memory. Stop, the computer's sleep,
  the end of the control session, of the trial or of the time ends it. A no ends looking for that attempt; a question
  nobody answers is only over. The next pictures are taken only while the list with Stop is on the screen. Opening the app is the trial's own
  file dialog and question; the app has to be the one the agent asked for.
- Blacked out on the pixels, before the picture is made smaller, encoded or sent: marked password fields and texts the
  app reports that have a known form of a key, a card number or an IBAN, in the digits of the common scripts and with spaces, dashes, dots or slashes
  between them, each 6 points wider on every side. A longer number that holds such a run by chance is covered too.
- An app that has just started may name its window a moment after macOS shows it. For that alone the look asks again, for
  2 s at most, with the yes, the process, the window and its title checked anew each time.
- No picture at all when that is not certain: the app does not answer in 2 s, says something else half a second later,
  has more than 200,000 bytes of text, an element cannot be read, has no place or a wrong one, a part of the window
  tells nothing about what is in it (a web page, a drawing surface, a large empty box), two windows could be meant, title, place or content changed
  while it was taken, a password is being typed anywhere on this Mac.
- Each picture is signed, sent once and never sent again after a lost answer. The log gets the app, the number, the
  size and how many places were covered, not the picture, its hash or a title. It has its own lines for the yes and for
  a picture that was sent or may have been.
- The bytes that were sent stay on this Mac for the report: one private folder per account, at most 30 days, shown on a
  click, gone with "Delete pictures" and with "Forget this Mac", in no Time Machine backup. A picture whose arrival is not
  certain is there too. They are not encrypted beyond the disk itself.

Limits with the switch on:

- What is not recognised is not removed: names, addresses, messages, health data, passwords shown as plain text,
  one-time codes, recovery phrases, secrets in another form or in several parts, and anything inside images and
  drawings. The question says so.
- It believes what the app says about itself. An app that draws a password without marking the field shows it. That is
  why only an app the user built and started as a trial can be seen.
- A drawing that is no element at all cannot be noticed: beside other elements it is in the picture as it is.
- macOS' own zoom button of the window is not asked for its parts, because in a trial they are gone before they can be read. Its
  place is black, at most 40 x 40 points in the title bar. Parts an app puts below that button stay unnoticed too.
- An app that tells macOS nothing, or only empty boxes, gives no picture. Some web views and games are like that.
- The agent can write what it read into its output, and the AI company keeps the picture under its own terms.
- Nobody has looked at it on a real Mac yet.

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
   `vitest run src/modules/run/__tests__/computer-whole-path.db.test.ts` and the same with
   `computer-proposal.db.test.ts` (an agent's click with its picture and title, in front; a text also in the background;
   the loop of an agent that looks: open, look, act, look, a no, and Stop at every point).

Run the second form after every change of the contract on either side. The CI of either repo alone skips it.

## Known limits

- Without the switch `BRAAVO_BIL02_LOOK` a workflow's agent does not see the screen. It names a place, a text, keys or
  a scroll and gets a fixed word as the answer; no picture goes back to a model. The picture is for the person who
  approves. With it an agent sees one kind of app only, see "The agent's own look".
- No drag: a click, a text, keys and a scroll are all a workflow can ask for.
- A form with several fields is several steps, each with its own approval. Nothing fills a form in one go, and no step
  is chosen from what the step before it changed.
- On a Mac whose clock is more than 5 s slow, every dispatch looks issued in the future and is refused,
  after its grant was used.
- The phone can be asked only while this window holds a confirmed pairing (`BRAAVO_G16_OWNER` builds, at
  most 5 min). Without one nothing is claimed and the screen says that no phone is connected. A click waits
  60 s for the phone, because its preview is no older than that; the others wait 6 min.
- A sign-in refresh that hangs (up to 2 min) can outlast the 15 s lease; the turn then ends without an
  input. The page ends at once on a Stop; the next step is "busy" until native has given up the refresh.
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
- A text, keys and a scroll are approved by the execution grant itself, which shows them (platform
  `execution-grant.md`, "Readable review"); a click has its own approval with the picture.
- The place is read again before the first key and must be equal; between the parts of a text the window and the
  element with the focus must be the same (the title may change while typing). A text that moves the focus
  itself, for example with a Tab, stops there, and its outcome is not known. The system's own keyboard focus
  is compared too, because a panel of another app can take the keyboard while the approved app stays in front.
- The title shown for a text or keys is that of the window the focused element is in. The window number beside
  it is that of the app's topmost window; with two windows of the same place and size these can be two
  windows, and the element decides where the input goes.
- A key that gives its character only with shift (the digits of a French keyboard) or as an accent waiting for a
  letter is refused, not pressed another way. So is a letter, Space or ctrl with a letter, without cmd, while an input method
  (Chinese, Japanese, Korean) is active, because the method would make something else of it. Return, Tab, Escape
  and the arrows are pressed and reach the method first: they can end a word the person left unfinished there.
- An input method that is switched on between the check and a part of a text gets that part. The check itself has not
  been tried on a real Mac with such a method. A text approved at this computer, without the phone, is not checked.
- A keyboard layout that changes in the moment between the look-up and the key is not noticed.
- The focused element is what is compared. An app that shows another document or conversation in that same element
  between two parts of a text is not noticed.
- Between the last check and the key macOS sends there is a moment that nothing can lock. A window that takes
  the focus exactly then gets that part of the text.
- An app that reports its focused field only while it is in front cannot be typed into: the place is then
  another one than the approved one, and nothing is done.
- "Shown on this Mac" means that native sent the review to the window and the window answered that it drew it.
  A manipulated webview can hide the review, but cannot change what is typed or what the phone shows.
- Characters without a picture, long piles of combining signs and mixed writing directions are made visible.
  Letters that only look alike (Latin and Cyrillic "a") are not marked.
- A phone session that is ended after the work was released does not stop a text that is being typed. Stop on
  this Mac does.
- When the answer with the review is lost, this Mac never showed it. The work is then refused here even after a
  yes on the phone, and the effect stays unknown until the owner abandons it.
- A phone with an older app is given no review and can only say no. This Mac cannot see that; the start screen
  says to update the app when the phone shows nothing.
- Nothing is typed or pressed while a password field has the focus. When the window itself
  has the focus, a key can still be approved: the review then says that the app names no field. When macOS
  names no focus at all (some apps offer no accessibility), neither a text nor a key is possible.
- The blocks of the picture hide text by design, also that of buttons. The phone shows where in the window the
  point is, and the app and title in words; it cannot show what a button says.
- A window whose title changes by itself (a clock or a counter in it) can lose its approval between the picture
  and the click. Then nothing is clicked.
- When the phone opens the question and the server then does not take the picture, the phone can only say no.
- When the server took the picture but its answer was lost, it is offered again at once. A yes that comes in
  between is refused here, because this computer cannot know that the phone had the picture.
- For a click an agent asked for both answers on the phone have to come within the 60 s of one preview.
- A yes on the phone that comes after the preview has expired finds no click to make: the effect id is spent,
  nothing is clicked and the step is settled as failed.

## What is missing before it can be used

- **Key custody (founder).** No platform dispatch key exists. `PINNED` in `computer_dispatch.rs` is empty,
  which refuses everything. The public key is added there, by `kid`, in a release build; it is never
  fetched, configured or read from a file. When rotating, keep the old `kid` for one release.
- **Steps to run.** The platform writes a step when an agent asks for one action (`COMPUTER_ACTIONS`, off by
  default). Without that switch the list stays empty.
- **The picture on the phone.** The platform switch `APPROVAL_FRAMES` has to be on together with
  `COMPUTER_ACTIONS`, and the phone needs an app that can show the picture. Without either no click is possible.
- **Windows and Linux.** The client refuses to claim anything outside macOS.
- **macOS device proof.** No real input event was sent by a supervised effect in any test.
