# Supervised computer effects: the signed dispatch (BIL-02 c, OFF)

One click, text, key or scroll that the owner approved on the phone can run on this Mac only when the
platform signed exactly that effect for exactly this computer. The contract is the platform's
`packages/api/src/modules/run/executor-contract.md` ("Dispatch proof", "BIL-02 signed-spend verifier").

## Path

1. `computer-pane.ts` `applyDispatch(app)` runs one turn when `bv.flags.computerEffect` is `1` and a
   `DispatchPort` is installed. The app installs none.
2. `computer-dispatch.ts` reads the work once, builds the ticket and the effect from it, and hands the
   untouched answer to `computer_effect_arm`. Its checks are about shape only.
3. `computer_dispatch.rs` decides. It accepts the work only when all of this holds:
   - a dispatch key is pinned in this build and the proof names its `kid`;
   - the ES256 signature verifies over the text built from our own tenant and user;
   - the computer is ours and the assignment is one we claimed;
   - the window is at most 60 s, not expired, and issued at most 5 s ahead of our clock;
   - the received step has the signed digest, and approval, action, app, op, point and value of the
     request equal it.
   The permit lasts for the shortest of the proof, the grant and the ticket, never more than 60 s.
4. `computer_effect_apply` takes the permit, records the effect id on disk
   (`computer-effects/<effectId>` in the app's config folder, written before any input) and only then
   acts. A second attempt is refused, also after a restart or from a second copy of the app. The window
   is checked again right before the input event.
5. The turn settles `succeeded` or `failed`. When it is not known whether the input happened, nothing is
   settled: the effect stays unknown and the owner decides.

Any refusal means: no input and no settlement.

## What is missing before it can be used

- **Key custody (founder).** No platform dispatch key exists. `PINNED` in `computer_dispatch.rs` is empty,
  which refuses everything. The public key is added there, by `kid`, in a release build; it is never
  fetched, configured or read from a file. When rotating, keep the old `kid` for one release.
- **The desktop executor client.** Enrollment, claims, signed reads and signed settlements are not built.
  `own_executor()` returns `None`, which refuses everything as well. Its values must come from native
  state, never from the webview.
- **macOS device proof.** No real input event was sent by a supervised effect in any test.
