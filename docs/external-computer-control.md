# External computer-control requests (BIL-11, OFF)

`src/computer-external.ts` is the only intake for computer-control requests that do not come from the
user's own pane (an SDK, a relay or an MCP client). It adds no new power: every request is run through
`governedComputer`, i.e. the same blocked-app list, launcher-key list and per-action approval token as a
click made in the pane. Nothing in the renderer calls it yet and `enabled` must be passed by the caller.

Rules, each covered by `src/__tests__/computer-external.test.ts`:

- Strict `external-computer.v1` shape; unknown fields, oversize text and unprintable labels are refused.
- Request is fresh (60 s) and its id is one-shot; a refused request still burns its id.
- Needs the user's live supervised session (same id) and an app in the user's allow list.
- Never uses the local screen-read grant: every external screenshot asks, and is not kept.
- One external request in flight; a second is refused while the user decides.
- Approval dialog and audit name the source (`[external sdk:<label>]`); typed text and keys are never audited.
- The caller receives pixels only for a screenshot.

Not covered (open): the Rust host does not yet know the request came from outside (the host enforces
the same checks on every token, so it is no weaker); no transport or renderer wiring; the signed phone
approval path (BIL-02 verifier) is not applied to external requests; no live SDK was run (no real client).
