# Questions of a coding job from the phone (KOD-02)

A message from the phone can start a coding job on this computer when the command line program runs with its own
switches (command line repository, `docs/phone-code.md`). What such a job asks is answered only on this computer: in a
terminal (`braavo code --phone-answer <id>`) or here.

Off: `bv.flags.phoneCode` = `1`, or a build with `VITE_BRAAVO_PHONE_CODE=1`. Without it nothing is made and the daemon is
not asked. With it the daemon still decides: without these jobs it answers 404 and the screen is as before.

- **Where.** At the top of the Company screen, above the company of the local daemon, because a job belongs to a project
  and not to a company. "Now" lists the questions while that screen is open.
- **What is shown.** The project, the path and the whole change, or the whole command; the word of the second model; until
  when it waits. Characters that show nothing have a mark such as `[U+202E]`. A text with letters of both directions is
  shown a second time in the order it is typed.
- **What is not shown whole** takes only a Reject and names the terminal command: a kind of question this version does not
  know, and a change of which not every line is there. The lines of each part are counted against its `@@` line. For a file
  too large for a comparison the command line program sends only its size, so the terminal shows no more either.
- **Answers.** Only a press of a person is one. A question is answered once; a late look does not bring it back. When it is
  not known whether an answer arrived, only Reject is left for that question, and when it then goes, the screen says that it
  is not known whether the answer counted. Nothing is answered while "Stop everything" runs.
- **Moving buttons.** For 0.8 seconds after a question comes or goes, no press of the pointer counts on that screen, except
  on a stop: every button there that stops, pauses, ends or takes back something has the class `cc-stop`, a new one too. The keyboard goes to the line that says what was answered, never to the next question.
- **Looking.** Every 5 seconds while the screen is open and the window is seen, every 60 seconds when there is no daemon or
  none of these jobs, and at once when the window comes to the front.
- **The host** (`src-tauri/src/daemon.rs`) lets exactly `GET /v1/code-questions` and `POST /v1/code-questions/<8 hex digits>`
  through. The paired phone cannot answer: nothing of this is sent to it.
