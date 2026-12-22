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
- The read grant is never used: every external screenshot asks, and its approval covers that one screenshot.
- The source goes to the host in the gate detail (`externalSource`, part of the token binding) and in the dispatch.
- A host that does not report `externalSource: true` in `computer_status` is refused (`host-unready`) before anything is
  asked, because an older host drops the field silently and would show a pane-looking approval. **No host reports it yet.**
- An approval that arrives after the 120 s timeout does nothing. The timeout is for the user's answer only: an action
  that already started reports its own result, and other external requests stay `busy` until it ends.
- A label the audit log would redact as a key (32 or more characters in a row, or `sk-`) is refused.
- One request in flight, 120 s decision timeout, 10 s cooldown after a refusal.
- Audit lines carry the source, op and bundle id, nothing typed. The caller gets pixels and sizes for a
  screenshot, `ok` for a click, nothing else; a failed action is reported as failed.

Known gaps (open, not hidden):

- **Host wiring in `src-tauri/src/lib.rs` is missing (BIL-11 b).** The host rules exist and are tested in
  `src-tauri/src/computer.rs` (`ExternalSource`, `record_action_for`, `take_preview_for`, `read_open_for`,
  `shot_window_for`) and the dialog lines are translated in `native_presentation.rs`, but no command uses them yet. Until
  then the native dialog ignores the source and an approved screenshot sets `read_granted`, which is why the intake
  refuses such a host. The wiring must: add `external_source` to `ActionDetail` (refuse an invalid one or one on another
  kind, put `dialog_lines` first, replace the "for this session" line, append `binding()`), add it to `ComputerInput`
  (same check, only `ExternalSource::may` operations, same binding, `read_open_for`, `take_preview_for`, `shot_window_for`, `record_action_for`, source in the
  audit line), and only then report `externalSource: true` in `computer_status`.
- Any external action that reaches the host clears the pane's preview and uses one of the session's 50 actions, also
  when it fails. The pane, or an armed BIL-02 click, then needs a new capture (refused, never clicked on the wrong
  picture). Two callers that claim the same kind and label count as one source.
- `source.kind` and `label` are the caller's own claim; the transport that wires this must authenticate and set them.
  The host learns the source only from the webview: a request sent without it is a pane action in every respect.
- After the intake's timeout the native dialog can stay open for a while; a late Allow does nothing.
- The signed phone approval path (BIL-02 verifier) is not applied; no transport or renderer wiring; no real SDK was run.
