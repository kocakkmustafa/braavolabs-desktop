# External computer-control requests (BIL-11, OFF)

`src/computer-external.ts` is the intake for computer-control requests that do not come from the user's
own pane (an SDK, a relay or an MCP client). It adds no new action: every request is run through
`governedComputer`, i.e. the same blocked-app list, launcher-key list and per-action approval token as a
pane action. Nothing in the renderer calls it yet; the caller must pass `enabled`, and the intake must be a
single instance (its replay set and busy flag are per instance).

Accepted: `screenshot`, and `click` with the preview `revision` (what the pane offers). Not accepted:
type, key, scroll, double and right click (no host-side fresh-preview proof for them yet).

Rules, each covered by `src/__tests__/computer-external.test.ts`:

- Strict `external-computer.v1` shape; unknown fields refused; the app is a bundle id only (no free name);
  the label is ASCII-printable.
- Fresh (60 s, at most 5 s in the future) and one-shot request id; a refused request still burns its id;
  a full id set refuses instead of evicting.
- Needs the user's live session (same id) and an app in the user's allow list.
- The TS-side read grant is never used: every external screenshot asks.
- One request in flight, 120 s decision timeout, 10 s cooldown after a refusal.
- Audit lines carry the source, op and bundle id, nothing typed. The caller gets pixels and sizes for a
  screenshot, `ok` for a click, nothing else; a failed action is reported as failed.

Known gaps (open, not hidden):

- The native approval dialog (Rust, S-012) ignores `summary`, so it looks the same as a pane approval. Only the
  in-app modal and the audit line name the external source. A host-side `origin` field is needed (Rust, later).
- After any approved screenshot the host sets its own `read_granted`, so a later token-less screenshot in the same
  session is not asked. An external screenshot therefore also opens the host grant, and it replaces the pane's
  preview. Fix belongs in `computer.rs` (not claimed here).
- `source.kind` and `label` are the caller's own claim; the transport that wires this must authenticate and set them.
- The signed phone approval path (BIL-02 verifier) is not applied; no transport or renderer wiring; no real SDK was run.
