# External computer-control requests (BIL-11, OFF)

A program on this Mac that is not Braavolabs (built on an SDK, a relay or an MCP client) can ask for
computer control. It gets nothing the user's own pane does not have: the same blocked apps, launcher
keys, one-time approval per action and host checks. On top of that the native dialog says who asks, and
every screenshot asks again.

OFF. **Only the switch of the build protects.** The page flag is no barrier: it only decides what the pane
shows, and a page under foreign control can set it.

- The barrier, in native code: a build made without `BRAAVO_BIL11_EXTERNAL=1` in its environment refuses to make a key
  and to listen, whatever a page asks for. No socket is opened. A page cannot change this. Programs that are
  already on the list can still be seen and removed.
- What the pane shows: it mounts this only with `bv.flags.computerExternal` = `1`. Without it the pane looks
  and works as before.

macOS only. To try it, build with `BRAAVO_BIL11_EXTERNAL=1` and set the page flag.

## The way of a request

1. The user adds the program in the computer pane under "Programs outside this app": a kind (`sdk`,
   `mcp`, `relay`) and a name. The app shows a key once. `~/.braavo/computer-sources.json` (0600) keeps
   only its SHA-256.
2. While the user's own session is live, `src-tauri/src/computer_external.rs` listens on
   `~/.braavo/computer-external/ask.sock` (folder 0700, socket 0600, same user only).
3. The program connects and sends one JSON line with its key. Native looks the key up and writes the
   `source` itself; a request that names its own source is refused.
4. The main window gets the request (`computer-external-request`). `src/computer-external-bridge.ts`
   gives it to the intake, `src/computer-external.ts`, which runs it through `governedComputer`.
5. The host asks in its native dialog. The source stands first, and for an input the window; for text and
   keys also the field that had the focus when the program took its picture. `request_action` and
   `computer_dispatch` refuse a source that has no request open at that moment, so the page cannot make one up.
6. The approval is bound to this one open request, the source, the session, the app, the exact action and
   the picture. The answer goes back as one JSON line on the same connection.

## Protocol `external-computer.v1`

One request per connection, one line up to 64 KB, within 5 seconds of connecting:

```json
{"version":"external-computer.v1","token":"bvx_…","requestId":"r1","issuedAtMs":1800000000000,
 "sessionId":"cs_1","app":{"bundleId":"com.apple.Notes"},"action":{"op":"screenshot"}}
```

Keep the connection open until the answer comes. **Closing it, closing only its write side, or sending
anything more takes the request back**: an approval that comes later does nothing, and a text that is being
typed stops where it is. A native question that is still open leaves the screen, and that is a no.

| action | fields | asks |
|---|---|---|
| `session` | none, and no `sessionId` or `app` | nobody. Answers `{session: {id, apps}}` |
| `screenshot` | | the native dialog, every time |
| `click`, `double_click`, `right_click` | `x`, `y` in points of the picture's window, `revision` | the native dialog |
| `type` | `text`, `revision` | the native dialog |
| `key` | `keys`, for example `cmd+s`, `revision` | the native dialog |
| `scroll` | `x`, `y`, `dx`, `dy`, `revision` | the native dialog |
| `step` | `runId`, `stepId` | the native dialog, then the user's phone, see below |

`revision` comes with a screenshot. An input spends it: take a new screenshot after every action. A picture
is good for 60 seconds, and the user's decision is part of them.
`text` is one line of up to 3,000 characters with single spaces and nothing invisible, because the dialog
must show it whole. A line end is the key `enter`.

Answers: `{"ok":true,"requestId":"r1","result":{…}}` (pixels and sizes only for a screenshot; every input, and a
`step`, has `"reaction":"not-checked"`: it was sent, and whether the app did anything with it is for the program to
see in its next screenshot) or
`{"ok":false,"requestId":"r1","code":"…","reason":"…"}`. What native
refuses itself (`unauthorized`, `off`, some `malformed` and `busy`) has `requestId: null`. Codes: `unauthorized`, `malformed`, `off`,
`host-unready`, `stale`, `replayed`, `busy`, `no-session`, `wrong-session`, `app-not-allowed`, `blocked`,
`denied`, `unconfirmed`. **`unconfirmed` means that something may have been sent. Look at the screen; never
simply ask again.**

Example client: `scripts/external-computer-client.mjs`.

## A step the phone approves

`step` starts one step the platform already offers this computer (BIL-02, `docs/supervised-effects.md`). The
program only names it. The phone's signed question has no place for the program, so this Mac asks first: the native
dialog names the program, the app and the step as the server offers it. That yes is for this one step and is used up by
the first try; after a look at the point of a click it leaves exactly the click of the same run and app. Allow there approves nothing, it only lets the step go to
the phone. The approval is the phone's signature over exactly that step, checked in native code; the
program's request is never an approval. When the program hangs up or the user stops, the question goes away. Available only when the
computer effect flag is on too. An external action that is not such a step cannot be approved on the phone.

## Rules

- Fresh (60 s, at most 5 s in the future) and one-shot request id. A refused request still burns its id;
  a full id set refuses instead of evicting.
- The user's live session (same id) and an app on the user's allow list.
- One request at a time and 30 a minute for a program, 120 s for the answer (the screen moves on and no other request is taken meanwhile; when the time runs out nothing was done, and the program can ask again). After a refusal, a timeout, a
  hang-up, a blocked app or a step that was not done that program waits 10 s, also in a session that starts meanwhile. It gets `busy`, and the reason says how its last request ended:
  not allowed, never allowed, not answered in time, its connection closed, a step not done or not known, or computer control stopped (the
  same words whenever this Mac stops taking requests: a Stop, the end of the session, control taken by hand, a state that cannot be read). A wrong key costs 1 s. At most
  16 programs on the list, and four with a good key at one time (one more gets `busy`).
- At most 16 connections that have not shown a good key. One more closes the oldest of them without an
  answer, so nobody keeps the places by only holding connections open.
- In the native dialog for a request from outside, Deny is the first button and Return presses it.
- An external screenshot never opens the session's read grant, and an external input needs that program's own
  latest screenshot. The host takes the picture again right before the input; it must be the same. For keys and
  text it also compares the window and the focused field, as for a phone step.
- Removing a program, stopping the session or closing the pane ends what is open, the native question too.
- The audit log names the source, the kind of action and the app, never typed text. A name the log would
  redact as a key is refused.

## Limits

- The key says which program the user gave it to. Another program of the same user that can read that program's
  settings can use the key too. The dialog therefore says "claimed source", and every action still asks.
- Every external action uses one of the session's 50 actions and retires the pane's own preview.
- An app whose window changes by itself (a video, a clock with seconds) cannot get an external input: the
  picture is never the same twice. A blinking caret is waited out.
- The key and the pane's own page are the border. Another process of the same user can read that user's files,
  and it can put its own socket in the place of this one while no session is live and so collect keys. In a
  build with the native switch the page flag and the list of programs are kept by the page: a page under
  foreign control could turn them on, or leave the source out so that the dialog reads like one of the pane. A step
  without its source is refused only while a program asks for a step of the same run; a page that waits until that
  request is over can send the step to the phone without the question here. It still could not approve anything.
- When a click's picture needs the session's permission to read the screen, that second dialog looks like one of
  the pane. The program does not get the picture.
- An approval of the pane that times out behind an outside question closes that question too, as a no.
- Letters written from right to left, mixed with digits or signs, can stand in the dialog in another order than
  they are typed. Characters that turn the order around are refused.
- A program that opens new connections without a pause can still push others out before they show their key.
- The native question ends with the request. When the session ends without a Stop (signed out, expired, taken over
  by hand) the page ends the request; if the page hangs, the question can stay for up to 120 s. Allow then does nothing.
