# Personal data in text for a model (EK1-06)

Two build switches, both off by default; off, every request is byte for byte what it was:
- `VITE_BRAAVO_MODEL_TEXT_MASKING=1` (page): the chat modes Direct and Local, the two places where this app itself sends text to a
  model without the server.
- `BRAAVO_MODEL_TEXT_MASKING=1` (native host): handed to the background service this app starts, whose calls the command line masks
  (its `docs/model-text-masking.md`). A service installed or started by the command line has its own environment.
  The app starts the command line that is installed: one from before this switch ignores it without a word, so release that first.

Set both or none. A question that goes through the server is masked there, with the server's switch.

## What happens
Before the question leaves, values found by their shape are replaced by marks: `[EMAIL_1]`, `[PHONE_1]`, `[IBAN_1]`, `[CARD_1]`,
`[ID_1]`. The same value gets the same mark within one request. In the answer marks become values again, so the person sees the real
ones. One line in the system prompt tells the model to use the marks as they stand. If the text already holds such marks, others are
used (`[EMAIL_3f9a01bc_1]`); the eight signs are chance and say nothing about the value. A local model gets marks too (its address may be on another machine). The table of marks exists only in
memory for that one request; it is neither stored nor logged. A provider that repeats the request in an error repeats marks. The
reservation of a direct call is measured on the text that is sent. Code: `src/personal-data.ts` (the detector, the same file in the
command line, after the platform's), `src/model-text.ts` (a question).

A mark always stands for a whole value, because a model that writes to a cut address writes to somebody else. Where the begin or
the end of a value is not certain, the value is left as it is and goes to the model.

## What is found
- e-mail addresses made of letters, digits and `. _ + -`, with a domain that ends in letters;
- phone numbers
  - with `+` or `00`: countries with one fixed length (Turkey, USA and Canada, UK, France, Spain, Netherlands, Poland and others, the
    list `NATIONAL` in the code) in any grouping; other countries only as code, one short area code and one block (`+49 30 1234567`);
  - Turkish with the 0 or with 90, or a mobile number in groups (`532 123 45 67`); North American, French and British in their usual
    groups; any other number of ten or eleven digits in one piece that starts with 0;
- IBANs of the countries in the registry, with a correct checksum;
- payment cards that start with 2 to 6, of 13 to 19 digits in one piece or in the usual groups, with a correct check digit;
- Turkish identity numbers with correct check digits.

## What is NOT found
Nobody may promise more than the list above.
- names, user names, postal addresses, birth dates, health or other free descriptions of a person;
- identity, passport, tax and customer numbers of other countries; bank account numbers that are no IBAN; IP addresses;
- e-mail addresses with other characters in the name (`o'brien@`, `a&b@`), in quotes, on a bare IP, or glued to more text;
- numbers in another shape: ten Turkish digits without the 0 and without spaces, German and other national numbers in groups, foreign
  numbers in more groups than above, a national number right behind its country code without `+`, digits written as words or in
  non-Latin digits, or split by a line break; a number with a plus sign glued before it that is no foreign phone number, as in an added
  line of a diff (`+05321234567`);
- values that are encoded: a percent sign and 40 or a JSON escape in place of the @ sign, base64;
- a value typed with one wrong digit (checksum), or cut in two, by another process or by a limit on length here;
- text that goes elsewhere: a terminal or coding program started here (Claude Code, Codex and others) sends its text itself; web
  pages, connectors and MCP servers; pictures, sound and files;
- text already sent before the switch was turned on.

## Side effects
- A number that only looks like one of these is masked too (about one in ten long ids that start with 2 to 6 passes the check digit
  of a card). The person sees no difference, but the model cannot calculate with it or judge it ("is this address valid?").
- In plain text a backslash and n, r or t right before an address reads as a line end: `CORP\nancy@…` would give `ancy@…`.
- A mark that the model changes stays visible as a mark. One it invents does too, unless it is the mark of a value in this request:
  then the value stands there.
- It is no protection against hostile instructions in a page or file: a model that follows them can write a mark into a web address,
  and the value goes there, as it would without masking.
