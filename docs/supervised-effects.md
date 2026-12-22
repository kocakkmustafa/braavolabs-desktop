# Supervised computer effects: the signed dispatch (BIL-02 c and d, OFF)

One click, text, key or scroll that the owner approved on the phone can run on this Mac only when the
platform signed exactly that effect for exactly this computer. The contract is the platform's
`packages/api/src/modules/run/executor-contract.md` ("Dispatch proof", "BIL-02 signed-spend verifier").

## Path

1. `computer-pane.ts` `applyDispatch(app, { runId, stepId })` runs one turn when
   `bv.flags.computerEffect` is `1`. It asks native for the work and waits, because the phone may take
   minutes. No button calls it yet.
2. `computer_executor.rs` is the executor client of the contract. The webview names the step; native does
   the rest: it enrolls this computer once per server, tenant and user (P-256 key, OS keychain only),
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
   - the received step has the signed digest, and approval, action, app, op, point and value of the
     request equal it.
   The permit lasts for the shortest of the proof, the grant and the ticket, never more than 60 s, on
   the monotonic and on the wall clock (the first does not count while the Mac sleeps).
4. `computer_effect_apply` takes the permit, records the effect id on disk
   (`computer-effects/<effectId>` in the app's config folder, written before any input) and only then
   acts. A second attempt is refused, also after a restart or from a second copy of the app. The window
   is checked again right before the input event (for text: before the first character).
5. Native signs the settlement from what it saw: `succeeded`, or `failed` when nothing had begun. When
   something may have been sent, or it was too late, nothing is settled: the effect stays unknown and the
   owner decides. A known outcome is first written to `computer-settlements/<effectId>.json`; a lost reply
   is resent or read back, and what is still open is sent after a restart (`computer_executor_recover`)
   by the same account, and only if this computer's key sealed the record. None of this repeats an input.

A dispatch that is refused means: no input and no settlement. Stop, a lost lease, another sign-in or the end
of the control session drops work that has not begun; an attempt that has begun is still reported.

## Known limits

- **The grant is not covered by the platform's signature.** Native requires it and only ever shortens the
  window with it, but a server front without the signing key could add one to signed work that was
  released without a phone grant (`EXECUTION_GRANTS` off). Before a key is pinned, the platform must sign
  a dispatch only after a grant was consumed, or name the grant in the signed text.
- On a Mac whose clock is more than 5 s slow, every dispatch looks issued in the future and is refused,
  after its grant was used.
- The phone can be asked only while this window holds a confirmed pairing (`BRAAVO_G16_OWNER` builds, at
  most 5 min). Without one the turn waits 6 min for a grant asked for elsewhere and then ends.
- A sign-in refresh that hangs (up to 2 min) can outlast the 15 s lease; the turn then ends without an
  input, and Stop takes effect only after it.
- A computer key the owner revoked is refused by the server from then on. There is no command yet to forget
  it and enroll again.
- If a settlement cannot be written to disk and the app ends before it is sent, the effect stays unknown.
- A permit that was armed but stopped before it was used is remembered only until the app restarts. The
  same dispatch can then be armed again within its 60 s; it still runs at most once.
- One approval id arms once per app run, which is stricter than the contract (one use per effect id): the
  same step dispatched again after a failure needs a new approval id or a restart.
- A click whose own hover changes the picture is stopped before the button goes down, but the pointer has
  moved, so it counts as unknown and is not settled: the owner has to abandon it.
- A click's `value` is the number of the picture in the session, not its content. The signed effect does
  not name the control session or the picture's hash, so number 1 of a new session also matches. Binding
  the picture needs a contract change on the platform.

## What is missing before it can be used

- **Key custody (founder).** No platform dispatch key exists. `PINNED` in `computer_dispatch.rs` is empty,
  which refuses everything. The public key is added there, by `kid`, in a release build; it is never
  fetched, configured or read from a file. When rotating, keep the old `kid` for one release.
- **A way to start it.** No screen lists the offered steps or calls `applyDispatch`.
- **Windows and Linux.** The client refuses to claim anything outside macOS.
- **macOS device proof.** No real input event was sent by a supervised effect in any test.
