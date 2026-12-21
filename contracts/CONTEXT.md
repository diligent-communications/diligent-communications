---
consumes: []
produces: []
---
# contracts — Shapes parts share

`record-fields.ts` is four checks a record can be given: is it a record, has it exactly these fields, is it text, and is it a UTC time.

## Version rule

Each shape that has a version number has its own whole number, starting at 1. Any change to its fields raises it. A reader accepts the versions it knows and refuses a newer one with a clear message, without rewriting it. All times are UTC.

A shared shape is added here by the piece whose code first uses it, first and alone.

## Shapes

None of these shapes is stored with a version number yet. Each heading names the file that holds the shape and its check.

### Level

`who.ts`. `read`, `prepare`, `act` or `you`. Each level includes the ones before it. An agent can hold Read, Prepare or Act. Only the person's session holds You. A [device](#caller) holds no level.

### Who did it

`who.ts`. The name a change is recorded under: `you` for the person, `diligent` for the install acting by itself, `agent:<id>` or `device:<id>`. An ID is lowercase letters and digits.

### Caller

`who.ts`. The caller of one request, as access identified it. It is one of:

- `nobody`: a caller with no sign-in.
- `you`: the person, with the ID of the session row. The ID is not the session.
- `agent`: an agent's `id`, `name`, `level`, and whether it is `on`.
- `device`: a capture device, which is anything that brings texts or calls in with a sign-in of its own, such as the phone app. Its `id`, whether it is `on`, and its [doors](#doors). It has no level, and what it does is recorded as `device:<id>`.

A caller is a device when its request to an operation's address presents a capture device's token. [access](../modules/access/CONTEXT.md) says how a device is paired and how its token is read, and the [door](../modules/operations/CONTEXT.md), in its step 3, what a device may call: only an [operation](#operation) that carries the device mark. What is read of a device here is as it was when the request was identified. The door ties what it lands to the device as it is then, with the device's [standing](#standing).

Code that reads a caller names the kind it means. A caller that is not an agent is not thereby the person: it may be a device, or nobody.

On the agent connection a device's sign-in is no sign-in: step 4 of the [host](../modules/host/CONTEXT.md) contract refuses every request there that has no agent sign-in. Google's return reads no token at all: step 8 of that contract.

### Doors

`who.ts`. The four switches of a capture device, each on or off: `texts`, `calls`, `contacts_in` and `people_out`. The first three are for what it may bring in: texts, calls, and contacts it suggests. `OPEN_DOORS` lists them, and the person switches each with [access](../modules/access/CONTEXT.md)'s `capture_set`. `people_out` is reserved: it is off, a set of doors with it on is not one, and no operation reads through it, because in these pieces a device reads nothing. Its type is the one value `false`, so code that would switch it on does not compile. A device's doors travel with its [caller](#caller). An [operation](#operation) that is open to a device says which door a device's call comes through, and the [door](../modules/operations/CONTEXT.md) answers `door_off`, in that operation's own words, for a device whose door is off. `text_add` comes through `texts`. Calls wait for their intake slice.

### Capture device

`capture-device.ts`. A capture device as [access](../modules/access/CONTEXT.md) lists it: `id`; `name`, 1 to 60 characters on one line; `kind`, `phone` for the phone app or `feeder` for a small program such as one for a call service; `on` (true or false); its [doors](#doors); `made_at`; and `last_seen_at`, which is empty until the device's first call with its token. It has no field for the token or for the pairing code. `doorsWhenMade` gives the doors a device is made with: a phone with `texts`, `calls` and `contacts_in` on, a feeder with `calls` only. The name's upper limit was chosen while building and is a proposal, one constant in `capture-device.ts`.

### Agent

`agent.ts`. `id`, `name`, `level` (`read`, `prepare` or `act`), `on` (true or false), `made_at`, and `last_used_at`, which is empty until the agent's first call. It has no field for the token.

### Matter

`matter.ts`. One line on the Brief, however many messages are behind it.

- `id`, which never changes and is never used again, and `version`, a whole number from 1 that goes up with every change to the matter's own fields.
- `kind`: `money`, `do` or `reply`. `lane`: a short tag of lowercase letters, digits and dashes, at most 40 characters.
- The line: `title` (1 to 200 characters), `next_action` (at most 200), `owed_by` (at most 100: `you` for the person, or the other party's name), `summary` (at most 1,200), `latest_update` (at most 600) and `timing` (at most 100). All but `title` may be empty.
- `state`: `open`, `waiting`, `snoozed`, `done` or `dismissed`. `snoozed_until` is the UTC time a snoozed matter comes back, and is empty in every other state.
- `main_action`: `reply`, `schedule`, `contact` or `none`.
- `notes` (at most 2,000, may be empty) and `due` (a calendar date, `YYYY-MM-DD`, or empty) are the person's only.
- `set_by_you`: the fields the person has edited, each once, from `title`, `notes`, `due`, `kind` and `lane`.

The limits on the summary and the quote are the target map's proposals. The others were chosen while building and are proposals too. Each is one constant, in `matter.ts` or `link.ts`.

### History line

`matter.ts`. One dated line of a matter's history: `at` (a UTC time), `who` (who did it) and `what`, a line of at most 300 characters.

### Link

`link.ts`. What belongs to what. `kind` is `message`, a source message to a matter, or `person`, a matter to a person.

- `id`, `matter`, and the other end: `message` for a message link, `person` for a person link. The other is empty.
- `state`: `proposed`, `active` or `removed`. A link is never deleted, only marked removed.
- `made_by` and `made_at`, `accepted_by` and `accepted_at`, `removed_by` and `removed_at`. Each pair is both filled or both empty, and a link is removed exactly when it says who removed it.
- A message link carries a short `quote` (at most 300 characters), the `sender`'s name (at most 100) and `sent_at`, the UTC time the message happened. The quote is empty when [sorting](../modules/sorting/CONTEXT.md) found no room to quote anything of the message. A person link carries none of them.

### Brief line

`brief-line.ts`. What the Brief shows of one matter beside the matter's own fields. It holds no word of a message.

- `since`: the UTC time the Brief orders the matter by, so how long it has waited is counted from the same time as its place.
- `from`: where it came from, the `kind` (`mail`, `text` or `call`) of the matter's newest message in force and this install's ID for that message's `account`, never a mail address. Only a call marked as voicemail at intake adds `via: 'voicemail'`. Older lines without `via` still fit. Empty when the matter has no message in force.
- `person`: who it is with, the matter's first person in force, an accepted one before a proposed one: the person's `id` and `name` (at most 100 characters), the link's `state` (`active` or `proposed`), and `more`, how many other people are in force on the matter. Empty when there is none. It is never a sender's name.

### View

`view.ts`. A saved layout of the Brief's grid, under a name the person gave.

- `id`, which never changes, `version`, a whole number from 1 that goes up with every change to the view, and `name`, 1 to 60 characters on one line, with no space at either end.
- `layout`: `columns`, `sort` and `group`, and nothing else. `columns` lists columns in their order, each once, each with its `key` and, when given, its `width` (a whole number of pixels from 40 to 1,200), `hidden` (only ever true) and `pin` (`left` or `right`). `sort` holds at most one sort, its `key` and `dir` (`asc` or `desc`). `group` is a key, or empty for no grouping.
- A key is one of the grid's own columns, in lowercase letters, or `f-` and the 16-digit ID of one of the person's [fields](#field). So a layout holds no word of a matter or a message, no row, no filter words and nothing about the install. Which keys a stored view may hold is said by [brief](../modules/brief/CONTEXT.md).
- Written as JSON, a layout is at most 4,000 characters.

The limits here, with how many views there may be, were chosen while building and are proposals. They are one constant in `view.ts`.

### Field

`field.ts`. One of the person's own fields on matters.

- `id`, which never changes, `version`, which goes up with every change to the field, and `name`, 1 to 40 characters on one line.
- `type`: `text`, `number`, `date` or `choice`. `choices`: for a choice field, 1 to 20 choices, each an `id` (`c` and a number) and a `name` of 1 to 40 characters, no two alike in A to Z case; any other field has none.
- `archived`: true once the person removed it. A field is never deleted.
- A value of a field, as `isFieldValue` checks it, is text of 1 to 200 characters on one line, a number of at most 13 digits with at most 4 after the point, a real date from the year 1 written `YYYY-MM-DD`, or the ID of one of the field's choices. An empty value is no value and is never kept.

The limits here, with how many fields there may be, were chosen while building and are proposals. They are one constant in `field.ts`.

### Person

`person.ts`. As much of a person as a matter needs: `id`, `name` (at most 100 characters) and `confirmed`, `yes` or `no`. Ways to reach a person are a shape of their own, [below](#way-to-reach). The person's page is a later piece.

### Way to reach

`reach.ts`. One way to reach a person: `id`; `person`, the person's ID; `kind`, `phone` or `mail`; `shown`, the value as the person typed it, one line of at most 254 characters; and `key`, its identity. A phone number, a short code and a lettered sender are `phone`, a mail address `mail`. The limit was chosen while building and is a proposal, one constant in `reach.ts`.

`reachKey` is the one normaliser. It turns a number or an address, as typed or as a phone or a mailbox reported it, into one opaque key. It is pure: no clock, no database, no setting. It never throws. Blank input has no identity and gives an empty key. Two values are the same way to reach someone only when their whole keys are equal. No rule compares endings, so `+443605550142` and `+13605550142` never match. The phone rules are those of the owner's earlier app, carried over unchanged; mail addresses are added:

| Given, after a `tel:` start and an MMS `/TYPE=` ending are taken off | Key | Example |
| --- | --- | --- |
| A mail address: one `@`, no space, a dot after the `@` | `mail:` and the address in lower case | `Dana@Example.com` gives `mail:dana@example.com` |
| Anything else with a letter, or with no digit | `sender:` and the value in lower case | `CedarBank` gives `sender:cedarbank` |
| One to six digits | `short:` and the digits, leading zeros kept | `22395` gives `short:22395` |
| `+`, `011` or `00`, then 8 to 15 digits not starting with 0 | `e164:+` and the digits after the prefix | `011 44 20 7946 0958` gives `e164:+442079460958` |
| Ten digits | `e164:+1` and the digits | `(360) 555-0142` gives `e164:+13605550142` |
| Eleven digits starting with 1 | `e164:+` and the digits | `1-360-555-0142` gives `e164:+13605550142` |
| Eleven to fifteen digits not starting with 0 | `e164:+` and the digits | `442079460958` gives `e164:+442079460958` |
| Anything else: seven to nine digits, a leading 0, too many digits | `dial:` and the digits | `555-0142` gives `dial:5550142` |

What it supports, and what it leaves out:

- The home numbering plan is North American. A bare ten-digit number is read as one, which is a stated limit for anyone outside it. A number from any other country is recognized only with its country code: after `+`, `011` or `00`, or as all its digits.
- A local number of seven to nine digits, a number with a leading 0 and no country code, and a malformed long dial string match only the same digits. No area code or country is guessed.
- A short code and a lettered sender match only themselves, in any case. A number spelled with letters, or with an extension written in words, is a lettered sender. Marks are taken out of digits, so an extension written with a mark such as `;` joins the digits and is no longer the bare number.
- A mail address is folded to lower case only. Dots and `+tags` are not folded.

`reachKindOf` gives the kind of a key: `mail` for a `mail:` key, `phone` for any other. `isReach` checks a way to reach: its key must be `reachKey` of what is shown, and its kind that key's kind. The screen's files cannot import it and never normalise. [people](../modules/people/CONTEXT.md) does, on the install.

### Source message

`source-message.ts`. One mail, text or call that came in, as Diligent keeps it. A text or a call is the same row as a mail: IDs and times only. It has no field for a subject, a sender or a body, whatever its kind.

- `id`, Diligent's own ID for the message. A [link](#link)'s `message` end is this ID.
- `kind`: `mail`, `text` or `call`. `account`: this install's ID for the mailbox of a mail, or for the [line](#line) of a text or a call, never a mail address or a phone number. `provider_id`: the provider's own ID for the message, or for a text, `sms:` or `mms:` followed by the phone's own ID. `thread` is the provider's ID for the thread or empty.
- `happened_at` and `noticed_at`, both UTC times, and `hints`, at most 50 marks its source gave it: label IDs from the mail client for a mail, and for a text or a call what the capture device said of it. `CAPTURE_HINTS` lists those words: `in` and `out` for which way it went, `sms`, `mms` and `rcs` for how a text travelled, and `missed` and `voicemail` for a call. A text or a call carries no hint but these, so its row has no free place for words. A mail's hints are checked as before. A text carries exactly two: `in` or `out`, and `sms` or `mms`. The call slice says which hints a call carries.
- `reachable`: `yes`, `gone` or `not_reachable`.
- `outcome`: empty while the message waits to be sorted, then `no_action`, `linked` or `held`. `reason` is one line of at most 200 characters: needed for `held`, allowed for `no_action`, empty otherwise.
- `outcome_by`, `outcome_at` and `run`: who recorded the outcome, when, and in which [sort run](#sort-run). All three are empty exactly while the outcome is.

A provider's ID, a thread's and a hint are letters, digits and the marks `_ . : @ + = -`, with no space, so none of them can hold a sentence. The limits here were chosen while building and are proposals. Each is one constant in `source-message.ts`.

### Handover level

`source-message.ts`. How much of a mail is handed to an agent that sorts: `full`, the words, or `reference`, only the message's IDs. The level applies to mail only. A text or a call has no outside place to be read from, so it is always handed whole: `handoverOf` gives the level for one message, which is the setting for a mail and `full` for a text or a call. The [sorting contract](../modules/sorting/CONTEXT.md) describes the text hand-over. Calls wait for their slice.

### Reading

`source-message.ts`. What one read of a message at its source returns. A `Reader` is the function that makes one.

- `read`, with `words`: the `sender`, the `subject` and the `body`. The words go to the caller that asked for the read. What the program keeps of a mail is [rule 2](../map/target.md#rules-every-part-keeps).
- `gone`: the provider no longer has the message.
- `needs_sign_in`, `not_reachable`, `refused_address`, or `rate_limited` with `wait_seconds`, the wait the provider asked for, or empty when it named none. Each means the message could not be read now, which is never the same as gone.

The source of a text or a call is the install's own [kept words](#kept-words). Sorting asks sources for the batch's texts in one query. The running install's `Reader` reads Gmail. Calls wait for their slice.

### Kept words

`kept-words.ts`. The words of one text, or of one call's transcript, as Diligent keeps them.

- `message`: the ID of the [source message](#source-message) they belong to.
- `with`, who the text or call was with, and `sender`, who sent a text or the reported number of a call. Each is one line, as reported at intake, or empty. `direction` is `in` or `out` for texts. A call without a reported direction keeps `unknown`.
- `words`: the text of a text, or the transcript of a call, which is empty for a call that has none. `attachments`: how many pictures or files came with it, as a count. `words_by`: what made a transcript, one line, empty for a text.
- `by`: who brought the text or transcript in, `you` or `device:<id>`, as the activity record writes a caller. It does not change.
- `remove_after`: the UTC time at and after which none of it may be returned.

Once whole, the words are kept in this shape and in no other. A source message, a [line](#line) and an activity line have no field of it, and it has no field for audio or a picture. The parts of a long transcript wait apart until the last one arrives: a staged part is never kept past the earlier of seven days and its call's `remove_after`, and a transcript's staged parts are removed when it is completed or replaced. What an agent writes while sorting is not this shape: the [target map](../map/target.md#what-is-stored-and-for-how-long) says what stays of that.

`text_add` accepts up to 20,000 UTF-16 units of text after normalizing Windows line endings. It sets `remove_after` to 365 days after the earlier of when the text happened and when it was stored, using the database clock. Any landing that releases a text's words must hold them unexpired. Sorting reads texts in S3b, and `text_threads` and `text_thread` read them back in S6. The [Calls intake contract](../modules/sources/CONTEXT.md#calls-slice-v1-a-call-comes-in) specifies how the call's revision and staged parts are stored and expired.

A call's words can arrive after the call was sorted. A call sorted as needing no action before its words arrived goes back to wait when they arrive. A call already linked to a matter stays linked, and the matter shows the new words. Both are built by the call slice.

### Sort run

`sort-run.ts`. `id`, `by` (who owns it), `started_at`, `active_at` (when it was last used), and `ended_at`, `ended` and `ended_by`, all three empty while the run is open. `ended` is `finished`, `stopped` or `timed_out`. `ended_by` is its owner, the person, or `diligent` for a run that timed out.

### Receipt

`sort-run.ts`. What a sort run that has ended gives: the `run`, `complete` (true or false) and `accounts`, one set of counts for each account, each account once. A receipt holds counts only.

- `offered`: the messages offered to the run: handed over to be sorted, or found gone, or left because they could not be read. Each of them is in exactly one of `no_action`, `linked`, `held`, `gone` and `left_waiting`, so those five add up to `offered`.
- `not_offered`: the messages that were waiting when the run ended and were never offered to it.
- `complete` is true exactly when `left_waiting` and `not_offered` are zero for every account.

### Account

`account.ts`. A mailbox the install is connected to, as [connections](../modules/connections/CONTEXT.md) lists it: `id`, this install's own ID for it, never a mail address; `label`, the person's name for it, 1 to 60 characters; `address`, the mailbox's mail address as Google last gave it, at most 254 characters, which is shown and never identifies the account; `state`, `connected`, `needs-sign-in` or `disconnected`; `state_at`, the UTC time the state last changed; `can_change`, whether its last sign-in let Diligent organise its mail as well as read it; and `can_calendar`, whether the owner granted its calendar, apart from its mail, so an event can be added to its primary calendar, false for a disconnected account. It has no field for a sign-in, a Google set-up, the permissions granted or the provider's own ID for the account. The label's limit was chosen while building and is a proposal, one constant in `account.ts`.

### Line

`line.ts`. What a text or a call arrives on, as it is shown: `id`, this install's own ID for it, which is the `account` of each of its texts and calls; `label`, the person's name for it, 1 to 60 characters on one line; and `number`, the line's number as the phone reported it, at most 40 characters, or empty when it reported none. The number is shown and never identifies the line. A line's ID is minted by the install, and its form alone does not prove whose line it is: pairing makes a line for each capture device, and a device can add a text only to its own line. The person can add a text to any existing line. The two limits were chosen while building and are proposals, each one constant in `line.ts`.

### Line freshness

`line.ts`. How fresh a line is, as two facts kept apart, in the shape step 7 of the [sorting](../modules/sorting/CONTEXT.md) contract gives a mailbox's last mail check and last try.

- `last_check_in`: the line's last complete check-in, one that said nothing was left to send: `at` and `by`.
- `last_try`: its last check-in of any kind: `at`, `by`, `result`, the name of what it found, and `complete`.

Each is empty until there has been one. Check-ins, and where a line's freshness is shown, are built by the capture status slice.

### Activity line

`activity.ts`. `at` (a UTC time), `who` (who did it), `operation`, `on` (a kind and an ID such as `agent:4f2a`, or nothing) and `result` (the result's name). It has no field that could hold message content or a secret.

### Answer

`operation.ts`. What an operation answers: `result`, the result's name, `description`, a plain sentence that names what the result is about, and the fields that result carries. `ANY_OPERATION_RESULTS` lists the results any operation can return, each with its meaning.

### Operation

`operation.ts`. One entry in the operations list:

- `name`, in lowercase and underscores, the `part` that owns it, and its `meaning`.
- `level`: `read`, `prepare`, `act`, `you`, or `none`. A level is required for every operation. Act includes Prepare and the operations explicitly marked Act in the catalog. `none` means it needs no session: its part's contract says what the call itself must prove. An agent sign-in is answered `not_allowed`.
- `changes`: true when the caller asks it to change something. A read is false.
- `bookkeeping`: true for a read that may make the install write bookkeeping of its own when it is called. It is said of a read only. The caller still asks for no change: no line is recorded for the call and no answer of it is kept. Which bookkeeping, and why, is in the contract of the part that owns the operation.
- `agent_standing`: true for a Prepare read whose result requires current named agent standing at landing. The agent must still have the same token, be switched on and hold Prepare or Act.
- `device`: true when a capture [device](#caller) may call it. A device may call an operation that says so and no other, whatever the other's level, one at `none` included. It is said only of an operation at the level `you`, so such an operation is open to a device or the person, and an agent, whose level never reaches `you`, is answered `not_allowed`. The [door](../modules/operations/CONTEXT.md) checks the mark, in its step 3. No operation in the list carries it yet.
- `door`: said with the mark and never without it. It is the [door](#doors) a device's call comes through, `texts`, `calls` or `contacts_in`, or `none` for an operation that comes through no door, such as a check-in. It is on the operation's entry, not in what its work hands back, so that it cannot be left out by one path of the work and is known before the work runs and when a kept answer is given again. A marked operation that says nothing of its door is not an operation: `isOperation` refuses it, the `Operation` type does not compile without it, and the door of operations does not open with it in its list. An operation that comes through a door lists `door_off` among its results, with its own words for it, and no other operation lists that result. Only the door answers it: a [work](#work) that hands it back is an error.
- `request_id`: true when it takes a request ID and its answer is kept. Only an operation that changes something may.
- `file`: true when it hands over a file. It is said only of a read at the level `you` that lists the result `file`, so an agent is answered `not_allowed` and no answer of it is kept. Its work hands the door an answer with the file's letters beside it, under the symbol `FILE_LETTERS` (`withFile`, `fileOf`), never in a field: the answer's JSON never holds them. The host sends such an answer as a [file frame](#file-frame). `attachment_get` is the one such operation.
- `input`: each input's kind (`text`, `choice`, `yes_no` or `count`), its limits, whether it is required, and whether it is `secret`. A secret is a sign-in the person types. A text may be declared many-lined (`lines: 'many'`).
- `results`: its own named results, each with its meaning.
- `shown_once`: answer fields left out of the kept answer and of a repeat.
- `not_kept`: named results of its own that the door keeps no answer of, as it keeps none of `unavailable`. Each says nothing was done and to ask again, so the same request ID later runs afresh. Only an operation that takes a request ID may name any, and each must be one of its results.
- `refusals`: named results of its own that refuse the call. The work stores nothing for them, and any writes it hands back with one are only checks. Each must be one of its results; a read may name some too. For a caller with a token, the [door](../modules/operations/CONTEXT.md) holds each one's line, last-seen note and kept answer to that caller's daily refusal bound, as it holds the shared results that refuse a call, and decides by these names alone.

`checkInput` accepts an input only when it is exactly what the operation takes. A refusal names a recognized field and the rule and never repeats the value. An unknown field's name is not returned. A text that is not a secret is refused when it starts or ends with a space or holds a control character. A many-lined text may also hold line breaks. Only a many-lined field marked `keep_space: true` can hold tabs and keep its starting and ending spaces or line breaks. In a many-lined text each Windows line ending becomes a plain line break, and its length is counted after that. The input `checkInput` accepts is the one the operation's work is given.

### File frame

`operation.ts`. How a [file](#operation) is sent, as `FILE_FRAME_TYPE`, `text/plain; charset=us-ascii`: the file's base64url letters, unpadded, then one line break, then the answer as JSON, whose `result` is `file` and whose `size` is the file's size in bytes. Its whole length is declared. A frame is whole only when it ends in that answer and its letters are exactly `lettersFor(size)`; `readFileFrame` gives the answer and letters of a whole frame, and null for any other, and `bytesOfLetters` turns the letters back into bytes. The answer is sent only once the file's source has ended as complete, so a source that fails after its last letter, or a frame cut anywhere, is no file, and a caller never saves one.

### Work

`operation.ts`. The door gives a work the `caller`, the checked `input`, the time as `now`, and `run`, a name for this one run of the operation: the door gives the same name when it runs the work again after a clash, and to no other call. A work called with no `run` is a run of its own. What a part's work hands the door for one call: the `answer`; `on`, what was changed; `writes`, the database changes that must land together; `as`, who the call is recorded under when the call itself proved the person, proved a capture device by its pairing code, or the install acted by itself; and `session`, a session to begin or end on the calling device, which travels beside the answer and is never in it.

A work may supply a `finalCheck`, a guard that goes last in its landing, after activity, the kept answer and last-seen bookkeeping. The guard can make the whole landing clash, so any time-sensitive answer it protects is checked at the end of the landing.

A part may also supply a `KeptAnswerCheck` for a marked operation. For a matching device replay the door gives the check the same `Call` as the work. It returns a guard for the decision at landing and, when the answer must be withheld, a refusal. A denied or interrupted device replay writes no rows. Only a committed replay landing that authorizes the reply can write its last-seen note. The kept answer stays.

### Standing

`operation.ts`. [Access](../modules/access/CONTEXT.md) hands standing to the [door](../modules/operations/CONTEXT.md) alongside a capture device or a Prepare or Act agent.

- `holds` makes a [write](#work) that changes nothing and makes the whole landing clash unless the caller still exists, is on and holds the same token. A capture device must still have the operation's named door on, if any. An agent must still hold Act by default. Operations marked with `agent_standing` require Prepare or Act.
- `again` identifies the same token as a new request would, returning the current caller or nobody.

Step 7 of the door's contract applies this check to capture-device results, agent results of operations at Act and agent results of marked Prepare operations. It also checks standing before returning a protected kept answer.

A write is one SQL statement and its values. Only [store](../modules/store/CONTEXT.md) runs one.

### GitHub issue sync

`github-issue-sync.ts`. The shared check for issues in the one private repository the [GitHub connection](../modules/connections/CONTEXT.md#github-issues) already pins by name, numeric id and node. It does not create an issue, save one, or say that a Brief line is done. Creating an issue, and recovering a create whose answer was lost, stay in [effects](../modules/effects/CONTEXT.md#github-issues-from-the-brief). Which conversations reference an issue, and the list of issues with none, are not this shape.

An issue is that repository's numeric id and node, together with the issue's own node. The numeric id is a positive safe integer stored as a number. Null, zero, a negative number, and a numeric string are not that id. A node is any nonempty well-formed text the connection stored, including a padded, dotted, or longer id. This check keeps that text as given and compares it byte-for-byte with case preserved. It does not decode, trim, or rewrite it, and it does not decide from the text whether the node is an issue. An empty or missing node is not an id. The displayed name can change without becoming a different repository. The number and the `https://github.com/<name>/issues/<number>` link are how it is shown. A number that now points at a different node is not the held issue. A different node at the held number is a stale number; once the closed-envelope private repository, valid replacement issue node, held number, and canonical `https://github.com/<name>/issues/<number>` URL are verified, `readIssue` returns only that stale-number identity metadata before inspecting unrelated membership fields or getters (while an unrelated number, bad URL, invalid identity, foreign response, or unreadable same-issue read never returns `stale_number`). A different node at another number is refused or unavailable rather than a stale number. A pull request that uses the number is not an issue. When classifying a held issue, a number-only reply (`pull_request` or `number_empty`) must match the held number and otherwise returns `unavailable` (a move is never inferred from a number-only reply; only a verified issue node carries a new number, and an unheld lookup verifies its requested number at the connection). A repository with a different numeric id or node is a different destination, including when its name is unchanged. On `readIssue`, a closed-envelope payload whose verified repository identity differs from the pinned repository is classified as `foreign_destination` before inspecting issue fields, lists, or getters (including when `assignees` or `labels` are malformed or omitted), while extra unknown fields, unverified repositories, and `PUBLIC` visibility on the pinned repository stay `unavailable`. A read that did not succeed is unavailable. It is not an empty issue, and it is not gone. Gone is an explicit signal the connection can defend, and only when that signal names the observed private repository and the known issue node. A missing repository, a null, a number alone, or another private repository is not gone. This check does not sign in to GitHub. The caller passes the repository and the issue it already verified.

What a read keeps is the title, the description, the assignees, the labels, whether it is open or closed, and the reason when GitHub gives one: `completed`, `not_planned`, `duplicate`, or `reopened` on an issue that was opened again. Those are [GitHub's issue state reasons](https://docs.github.com/en/graphql/reference/enums#issuestatereason). Assignees and labels keep every node, in the order they were read. A login may name a person or a bot. An identical member repeated within a page or on a later page stays visible once, marks the walk repeated so it is incomplete, and keeps the normalized repeat in the saved pages so a later read still treats it as incomplete. Two different names for one node are not chosen between: that node stays out for the rest of the walk, including when the first name appears again, and neither name is saved; saved evidence marks that conflict with an explicit disputed marker (`disputed: true` plus `node` or `id`, with no name, login, or body) distinct from an unreadable entry missing a field, which records `{ failed: true }` and keeps readable entries visible. A description or a comment may contain more than one line. A Windows line ending is stored as a plain line break. A title stays one line.

A set or a comment list is complete only when its pages are one contiguous walk for that issue: the first page was requested with no cursor, each later page was requested with the cursor the previous page returned, and the last page says nothing follows. The word `complete` on a saved summary is not that walk. A single-page complete walk was observed in one response and needs no second read or observation id. A multi-page complete walk is for display alone and cannot authorize a membership replacement, clear, member-level change, unchanged multi-page first-read proof, or comment absence until a second independent complete walk for the same pinned repository, issue, and collection matches its actual normalized identities and values via `confirmIssue` or `confirmComments` and carries a distinct opaque `observation` id. The trusted reader mints one opaque nonempty `observation` id (at most 200 non-whitespace characters, separate from `requested`/`returned` cursors and never a content hash or client-supplied value) once per fresh acquisition and stamps every page of that walk with it. Within a walk, all accepted pages must share the same `observation` (or all omit it); mixing two `observation` values or mixing tagged and untagged pages marks the walk `failed` while keeping readable entries visible. Validation, serialization, comparison, and reassembly never invent an `observation` id: saved multi-page data missing `observation` stays displayable but cannot confirm or authorize multi-page mutations or comment absence, and replaying the same observation (directly, through saved `pages`, or via copied JSON) is refused at both confirmation and later revalidation. That confirmation is stored as flat normalized page records in optional `confirmed` (opaque `unknown` entries that cannot nest recursively) and is revalidated from plain JSON alongside `pages` on every comparison, write, or absence check; unrelated fields such as the title stay editable while a multi-page list is unconfirmed. A clear, a replacement, an echoed set, or a missing comment walks the saved pages again, including after those pages have been stored and read back, and that walk has to be the same identities and values as the list on display, including an empty list. Displayed entries, saved page entries, confirmed page entries, and repository identities are independent value copies separated from caller input, so editing a displayed, saved, confirmed, or incoming object in memory does not alter the other evidence. Stored `pages` and `confirmed` entries stay opaque (`unknown`) until a consumer checks them or the completeness walk validates them: caller-supplied arrays (members, proposals, comments, saved pages, and confirmation pages) are read strictly by their dense own indexed data properties without invoking caller iterators, methods, or species; a dense array with a wrong-shaped page entry or accessor property descriptor (checked before dereferencing any page field) leaves only that collection uncomparable (never an empty list) while keeping other fields such as the title editable, whereas a sparse array hole or array-index accessor is refused. A disagreement leaves that field uncomparable and does not block a title, including when a stored displayed membership list repeats a valid node while the saved pages show it once (bad entries, sparse holes, and accessors are still refused). A comment is not reported absent in either direction when the displayed comments and the saved pages disagree. The connection supplies the cursor it asked for and the cursor that came back. This check compares those strings and does not interpret them. A missing cursor is not the cursor text `*`. Every non-null returned end cursor on an accepted page, including the final page, must advance to a fresh cursor that has not already appeared as a requested or returned cursor in that walk, and an empty page cannot carry a non-null returned cursor; a final page with no continuation may return either a fresh cursor or null. A walk that starts later and reaches the end is a tail. One that starts later and is still open is resumed. One that starts at the beginning and is still open is partial. A break in the cursors is a gap. A page for another issue is a different parent. Its members are not kept, and it does not remove a member already read, even when it repeats that node under another name. A rejected page whose collection matches and whose own data envelope safely proves it is for another repository, another issue, or a pull request is recorded as a rejection marker and skipped without inspecting its list, cursors, or accessors, leaving cursor progress to accepted pages for the requested issue and allowing later valid pages to be kept while still keeping the walk incomplete so it cannot clear the set or prove a comment absent. A failed page on the selected subject, a wrong collection, or an envelope whose identity cannot be established still fails and stops the walk. The same requested cursor twice, or the same node repeated identically within or across pages of one walk, is repeated and cannot authorize a clear, replacement, or comment absence. A page that failed, or that says another page follows without a cursor, is failed. A repeated or unreadable page does not remove members already read. Any incomplete walk keeps the members that were actually read. None of them can clear the set or prove that a comment is absent. An empty list of pages was not read. A known empty set is one page from the start, with no members, that says it is the end. That complete set is the one that can be cleared. Any other empty accepted page (leading with continuation, trailing after continuation, or at a non-head cursor) is failed, because a promised next page requires another entry and no request uses a zero page size. A comment is its node and its whole text. The same words are not the same comment. A page of assignees, labels, or comments names that collection, its subject type, the repository it was read from, and the issue node. An empty assignee page is not an empty label list. A wrong collection, including a middle page, a last page, or one empty page, keeps members already read and is not a complete list. A page is kept only when the collection is the one being read, the type is an issue, the repository's numeric id and node are the selected repository, and the issue is the one being read. Anything else is stored as a marker that carries none of that page's fields, cursors, or text. Reading the saved pages again cannot turn a failed or partial walk into a complete one. When a page supplies a total count, a finished walk has to contain that many members, every supplied total has to agree, and no page that promises another page may already have reached or exceeded that total, even when the total first appears on a later page or is omitted on some pages. Another repository, another issue, or a pull request adds no member and no text, and it is not relabeled as the selected repository. Members already read stay visible, and that incomplete set cannot replace or clear the assignees or the labels. The comment list keeps the repository name from the accepted page. A comment is absent only from two complete lists for that same repository and issue. A loose id, a partial list, or another subject is not that comparison.

An edit names only the fields to change. A field counts only when it is that object's own data field, including a field read from JSON. A title does not bring a description, an assignee or label clear, or a state that sits on another object. Both the earlier read and the latest read have to be the selected repository and the same issue. For assignees and labels, an array is a whole-set replacement (an empty list `[]` is an explicit clear), whereas an object `{ add?, remove? }` expresses member-level intent affecting only the named node ids (`add` carries actor/label entries and `remove` carries node id strings, with at least one id, no duplicates, no id in both lists, and no extra fields). A set can be replaced, cleared, or changed at the member level only when both reads have complete verified walks (single-page complete or confirmed multi-page). The wire request carries that repository and the issue node, a changed title, the description as `body`, either whole-set `assigneeIds`/`labelIds` (for array replacements and explicit clears) or member-level `addAssigneeIds`/`removeAssigneeIds`/`addLabelIds`/`removeLabelIds` (for `{ add?, remove? }` changes, never sending a whole-set replacement list for a member-level intent), and the open or closed state with its reason. It does not carry a note, a message, a sign-in, a Brief field, or a client mutation id. A comment is a separate request for a subject whose type is an issue: the repository, the issue node, and the text. A pull request, another repository, or a different issue is refused. The check does not decide the type by looking at the shape of the node.

The check keeps the selected repository, the issue as it was first read, the issue as it was last read, and the proposed edit. Two snapshots that match each other but belong to another repository do not return that repository's text, members, or status. It can say that only one side changed, that the remote already has the edit, or that the field did not change. Assignees and labels are compared as sets of node ids, so a different order is not a change and neither order is written over the other. When a whole-set edit applies without conflict, retained node ids display their confirmed latest names from the latest read; on a real conflict, both original proposed and latest remote sides are retained. For a whole-set array selection, repeating the verified complete selection from the first read, including that same set of node ids reordered, empty, or with renamed display text, leaves any remote change in place, emits no membership write, and does not block an edit of another field even when the latest read's list is incomplete or uncomparable (while keeping that list visibly uncomparable on the comparison). For a member-level `{ add?, remove? }` intent on verified complete reads, disjoint remote additions, removals, and current display names are preserved and only the remaining unsatisfied node ids are written (for example, original `[Lee]`, remote `[Lee, Sam]`, local `{ add: [Rae] }` yields display `[Lee, Sam, Rae]` and `addAssigneeIds: ['U_rae']`; if remote already has `[Lee, Sam, Rae]`, the comparison is `echo` with no assignee write and does not block a title edit). An opposite-direction race on the same node id (adding a node remote removed since the first read, or removing a node remote added since the first read), like an explicit whole-set clear `[]` or array replacement racing a remote change, conflicts with both choices retained. An actual change to assignees or labels, or an incomplete first read, still requires complete comparable evidence on both sides. Open with no reason and open with `reopened` are the same selection in the first read, the proposal, and the latest read. A requested edit state is intent rather than an observed record: a plain close (`closed` with no reason) requests only that the issue be closed, so when both sides are closed it preserves the provider's actual close reason without a state write, when the issue was already closed in the first read it does not reverse a later reopen, and when the issue is still open it closes it. An expressly chosen close reason (`completed`, `not_planned`, or `duplicate`) conflicts when a different reason was observed remotely after the first read. Keeping a selection already satisfied by the first read does not write a status and does not block another field, including when the latest read has since changed. The latest observed reason stays on the comparison when no status is sent. An observed change is not written unless the edit asks for a different selection. When the local value and the remote value are both different from the first read, both full values stay and nothing is written. An unfinished set refuses an edit of that set. A disagreement on one field refuses the whole edit, so a safe field is not sent alongside it. Agreeing values are not written again. None of this is a lock, and a repeated comment with the same words is still a new comment until its node says otherwise.

The connection maps GitHub's pages, cursors, and names onto this check, minting one fresh opaque `observation` id per acquisition walk (separate from GraphQL cursors) and stamping it on every page fetched during that walk. Each assignee, label, and comment page carries the repository that page was read from. The connection still refuses a repository that is not the pinned private one, and still has to choose the mutation that sets or clears each field. [Updating an issue](https://docs.github.com/en/graphql/reference/input-objects#updateissueinput) is separate from adding a comment. Local association, approval, saving, the request itself, and what to do when a response is lost stay with the parts that use this check.
