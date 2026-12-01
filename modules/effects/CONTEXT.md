---
build_step: 2
status: draft
consumes: ["../connections/CONTEXT.md", "../store/CONTEXT.md", "../../contracts/CONTEXT.md#operation", "../../contracts/CONTEXT.md#work"]
produces: ["Owner operations to create, replace, read and discard unsent Gmail drafts", "The owner's send of one draft, once, and the read of what came of it"]
---
# effects — Drafts and what leaves after a tap

One job: prepare the owner's outgoing changes, and carry them out when the owner asks.

## What it owns

The content of an outgoing draft, the owner's draft operations, the one send and the send claim. Gmail holds the saved drafts. Prepared actions are still planned.

## What it never does

It never holds a Google sign-in or calls a model. It has no draft table. It never sends a message built at send time, and never asks Gmail to send without the owner's own call: no schedule, queue, retry or start-up step asks for a send. Its one table, the send claim, has no column for a word of a mail.

## Mail slice 3: unsent drafts (complete)

### Inputs

- Working: `src/drafts.ts`, `src/message.ts`
- Reference: [connections](../connections/CONTEXT.md)
- Reference: [Operation](../../contracts/CONTEXT.md#operation)
- Reference: [Work](../../contracts/CONTEXT.md#work)

### Process

1. The same door serves the screen's request code, the command line and the agent connection. All draft operations are at You. The agent connection answers `not_allowed` to a signed-in agent. The inputs are checked before opening a mailbox. A connected account granted `gmail.readonly` is answered `needs_wider_permission` before a request to Google, including the sign-in renewal.
2. **Build.** The owner supplies the recipient addresses as comma-separated, bare ASCII addresses, each with one `@` and a domain with a dot, up to 100 addresses in To and Cc together. Empty fields are allowed in an unsent draft. Bcc stays off and a nonempty Bcc is refused. Text is limited to 40,000 UTF-8 bytes after the door normalises line endings. A refusal names a field or rule, and carries no field value. The server uses the mailbox's own address for From, the call time for Date, and makes its own Message-ID. All header values are checked for controls and line breaks before MIME encoding. The plain part preserves text and spacing. In the HTML part the five special characters `&`, `<`, `>`, `"` and `'` are escaped and the same text is placed inside a fixed `white-space: pre-wrap` container. The server builds the text it is given. The signature setting belongs to the editor and is never appended here.
3. **MIME.** The project uses only [Nodemailer 10.6.2 MailComposer](https://nodemailer.com/extras/mailcomposer), under the [MIT-0 licence](https://github.com/nodemailer/nodemailer/blob/v10.6.2/LICENSE), with no npm dependencies. It encodes non-ASCII header text as RFC 2047 words, folds headers, writes the MIME boundary and writes the two UTF-8 parts in base64 on lines at most 76 characters, plain before HTML. The project controls the addresses, Date, Message-ID, subject and reply headers, rejects embedded line breaks, and supplies exactly two explicit byte-buffer alternatives with file and URL content access disabled. The project encodes the completed MIME as base64url for Gmail. No transport is imported.
4. **Reply or forward.** For `reply` and `reply_all`, the server asks for a live parent from the signed-in mailbox on every save. Its returned conversation must equal `thread`. Only RFC folding is unfolded. In-Reply-To is the parent's Message-ID. References is the parent's References followed by its Message-ID. The subject comes from the parent with one `Re: ` prefix. The server accepts no caller-supplied reply header or guessed recipient. It gives Gmail `threadId` and reports `joined` only if Gmail returns that conversation. A forward starts a conversation without reply headers and uses `Fwd: ` and the provided text. The three criteria and the response shapes are quoted in [connections](../connections/CONTEXT.md#mail-slice-3-unsent-drafts-complete). For the two reply headers, [RFC 2822 §3.6.4](https://www.rfc-editor.org/rfc/rfc2822#section-3.6.4) says “the contents of the parent's ‘References:’ field (if any) followed by the contents of the parent's ‘Message-ID:’ field (if any)”.
5. **Save.** With no draft ID, ask Gmail to create one. With a draft ID and version, read the live draft in minimal format and compare its message ID to `version`. A mismatch answers `draft_changed` before any replacement. The account must still be connected at the version connections renewed before either write. A successful save answers with the Gmail draft ID, current message ID (`version`), conversation ID when supplied by Gmail, and `joined`.
6. **Read and discard.** Read asks Gmail for the draft in full format and returns its current IDs, recipient headers, subject and text. A save or a discard of a draft whose send is open (step 12) answers `send_open` before Google is asked anything, so the draft a check will look at stays as it was when Gmail was asked to send it. Discard checks the renewal's account version and asks Gmail to delete one resource in the mailbox's drafts collection. A missing target answers `gone`; Diligent never permanently deletes sent or received mail. Gmail removes the draft resource when it sends it, so Discard cannot target the sent message. Connections takes either the documented empty JSON object or an HTTP 204 as a successful discard. The proof of the Gmail boundary is under [connections](../connections/CONTEXT.md#mail-slice-3-unsent-drafts-complete).
7. **Records.** Draft words pass through a request's memory. No table, kept answer, activity line, log or failure description contains the draft's addresses, subject or text. The existing door stores a request-ID fingerprint and the save or discard result's name and fixed description, with IDs and the join result when applicable. A completed repeat with the same request ID and input returns that answer. A different input for the same ID answers `request_id_reused`. The read keeps no answer and no activity line. The only database writes used by drafts are the door's activity and request record, access's caller-seen write and connections' existing guarded mark when Google rejects a sign-in. A body or error from Gmail is never copied into a refusal.

| Operation | Input | Level | Named results |
| --- | --- | --- | --- |
| `draft_save` | `request_id`, `account`, `kind` (`new`, `reply`, `reply_all`, `forward`), `to`, `text`; optional `cc`, `subject`, empty `bcc`; `thread` and `message` for a reply; `draft` and `version` together for a replacement | You | `saved`, `draft_changed`, `gone`, `too_long`, `refused`, `send_open`, `needs_wider_permission`, and mailbox failures |
| `draft_get` | `account`, `draft` | You | `draft`, `gone`, `too_long`, `needs_wider_permission`, and mailbox failures |
| `draft_discard` | `request_id`, `account`, `draft` | You | `discarded`, `gone`, `send_open`, `needs_wider_permission`, and mailbox failures |

The mailbox failures are `unknown_account`, `disconnected`, `needs_sign_in`, `setup_refused`, `unreadable`, `not_reachable`, `refused_address`, `rate_limited` and `domain_policy`. A rate limit may include a wait in the current response.

### Outputs

- Owner operations to create, replace, read and discard unsent Gmail drafts

### Check

| Rule | Proof |
| --- | --- |
| Rights, three ways in, no Google request on read-only or invalid input | `test/drafts.test.ts`, `test/ways.test.ts` |
| Saved draft, replacement version, serial repeat, reply headers and returned conversation, plain and escaped formatted alternatives, exact limits | `test/drafts.test.ts` |
| Draft words stay out of records and failure responses, including a redirect or a request that did not answer | `test/drafts.test.ts`, `test/ways.test.ts` |
| Only one unsent draft is discarded, and no draft operation sends | `test/drafts.test.ts`, [connections](../connections/CONTEXT.md)' `test/never-delete.test.ts` |
| A save or a discard of a draft whose send is open answers `send_open` and asks Google nothing | `test/send.test.ts`: "the program stops after the claim and before the send" |
| A full-size reply replacement stays within outbound and D1 budgets | `test/drafts.test.ts`, "40,000 bytes in a reply replacement" |

That replacement made four Google requests including renewal and seven D1 queries. `node modules/sources/test/time-mail-read.ts draft-save` measured local processing with immediate provider and database responses. Local workerd exposes time when there is no I/O. The Free plan tables list “Subrequests per invocation” at 50, “CPU time” at 10 ms, and “Queries per Worker invocation” at 50 for D1. [Worker limits](https://developers.cloudflare.com/workers/platform/limits/), [D1 limits](https://developers.cloudflare.com/d1/platform/limits/), [performance timers](https://developers.cloudflare.com/workers/runtime-apis/performance/)

### Open

- One install serves one owner. A completed sequential repeat returns the kept answer. Overlapping requests can pass the same version read, and Gmail offers no conditional replacement for that version. A first save can create a draft before its answer is lost, and a later save with a new request ID can create a second. Discard targets the ID the owner asked for even if the draft was edited meanwhile.
- Gmail's subject matching details and exact rewrites of parent headers, From, Date or Message-ID are not promised on the method pages. A reply with an unusable parent or missing conversation metadata is refused. MIME, reply joining, empty drafts and discard are exercised with pretend Gmail only. Gmail-native drafts with attachments or arbitrary formatting should be edited in Gmail. This slice handles plain text and provides no attachment round trip.
- The screen, prepared replies and signature insertion into the editor remain later work. The [store](../store/CONTEXT.md) owns the install's signature setting.
- Local elapsed processing varies with the PC's load and is not a hosted CPU measurement. The full-size probe averaged 5.42 ms after warm-up, with a 13 ms single-run maximum on the measured run. Hosting on the Free plan has not been tried.

## Mail slice 3: send once (in review)

### Inputs

- Working: `src/send.ts`, `src/drafts.ts`
- Reference: [connections](../connections/CONTEXT.md)
- Reference: [store](../store/CONTEXT.md)
- Reference: [Operation](../../contracts/CONTEXT.md#operation)
- Reference: [Work](../../contracts/CONTEXT.md#work)

### Process

8. **One way to send.** `mail_send` asks Gmail to send one draft Gmail already holds, named by its ID, as it is. No message is built at send time, and no other operation, schedule, queue, retry or start-up step asks for a send. `send_status` reads what came of a send and never sends. Both are at You, so the door answers a signed-in agent `not_allowed` on the screen's request code, the command line and the agent connection. A mailbox signed in with `gmail.readonly` is answered `needs_wider_permission` before any request to Google, the sign-in renewal included.
9. **The claim** is effects' one table, `effects_send_claims`: one row for a mailbox and a draft, which is its key. It holds the mailbox's ID, the draft's ID, a serial that goes up each time a new claim is opened on that draft, the request ID of the call that holds it, the draft's version, the draft's own Message-ID when it is one Diligent wrote, a state (`open`, `sent` or `not_sent`), for `not_sent` a reason from a fixed list, the time it was claimed and the time it closed, and for `sent` Gmail's IDs of the message and its conversation. The table itself refuses any other text in each column, so it has nowhere to put an address, a subject or a word of a mail. A Message-ID that is not of Diligent's own form, `<a random UUID@diligent.invalid>`, is not kept. An install made before this slice gains the table the next time its database is opened, as every part's tables are added, and no row of any other table changes.
10. **The order of one send.**
    1. The door returns a kept answer for a request ID it already has.
    2. The claim row for the mailbox and draft is read. A claim that closed as `sent` answers `sent`, with Gmail's IDs. One that closed as `not_sent` answers so to the request that held it: the same request ID again is not a new tap. An open claim never sends: step 12 reads what Gmail shows, whoever made the claim, this same request included.
    3. The mailbox is opened, which renews its sign-in.
    4. The draft is read from Gmail by its headers. This read changes nothing. A version other than the one given answers `draft_changed`, a draft Gmail no longer has `gone`, one with no address in To or Cc `no_recipient`, one with a Bcc `has_bcc`, and a read that fails answers what a mailbox that cannot be read answers. None of these leaves a claim. Then one query checks the mailbox is still connected with the sign-in it was opened with.
    5. The claim is written, whole, in one statement that lands by itself. It takes the draft only when no row holds it, or when the row is still the one read in 2, by its serial, and closed as `not_sent`. Its time is read as it is written. A request whose statement takes nothing has met another request's claim: it never sends, and answers from that row as 2 does.
    6. Gmail is asked to send, at once. Nothing stands between 5 and 6: no read, no write and no renewal.
    7. What came of it is written at once, in a landing of its own, apart from the door's: `sent` with Gmail's IDs, or `not_sent` with its reason. When Gmail gave no usable answer nothing is written, the claim stays open and the answer is `outcome_unknown`.

    The draft is read before the claim, not after, for four reasons. Every claim then has its Message-ID from its first moment, so a program that stops right after the claim can still be checked against Sent. The two minutes of step 12 start at the send, not at a read that may take the whole wait before it. A refusal found by the read leaves nothing to close. And nothing that can fail without the program stopping stands between the claim and the send. The read is not what decides which request sends: two requests may both read the draft, and the one statement of 5 lets one of them through.
11. **What Gmail's answer to the send means.** A 200 whose body reads as a message, with an ID of Gmail's form, is `sent`: Gmail took the mail. That is not proof that it arrived. A 4xx is Gmail's refusal of this request, so the claim closes as `not_sent`: `rate_limited` for a 429 or a 403 that names a rate limit, with the wait Gmail asked for shown once; `gone` for a 404; `domain_policy` for a 403 that names the organisation's policy; `refused` for any other. Everything else is `outcome_unknown`: no answer inside the wait, a redirect, a 5xx, a 200 that does not read, any other status. It is never read as not sent, and Diligent never sends it again.
12. **The check** is the whole of `send_status` for a draft, and what `mail_send` does when it finds or meets an open claim. It reads Gmail and never sends.
    - The draft is still in Drafts, at any version: Gmail has not sent it. Until two minutes have passed since the claim the answer is `outcome_unknown`, because a send asked for a moment ago may still be on its way. After two minutes the claim closes as `not_sent`, with the reason `still_in_drafts`.
    - The draft is gone, and a mail in Sent carries the claim's Message-ID: the claim closes as `sent`, with that mail's IDs. The search asks for the label `SENT`, so the draft's own copy, which carries the same Message-ID, never counts, and includes Trash, because a sent mail moved to Trash was still sent.
    - The draft is gone, and no such mail is found, or the claim has no Message-ID to look for: `draft_gone`. Diligent cannot tell. The claim stays open, so a later check can still find the mail sent, and it is never called not sent.
    - Gmail cannot be read: nothing closes. `send_status` answers what a mailbox that cannot be read answers, and `mail_send` answers `outcome_unknown`.

    A close is one statement that lands by itself and only while the claim is still open at the serial read, so two checks, or a check and the send's own outcome, write one outcome. Gmail's own 200 to the send stands over a `not_sent` a check wrote meanwhile.
13. **A new claim.** A claim that closed as `not_sent` is opened again only by `mail_send` with another request ID than the one that held it, which is the owner's new tap, and only after that call's own read shows the draft still in Drafts at the version given. Nothing else opens one: not a check, not the same request again, not the door running the work again. After `outcome_unknown` that means Gmail showed the draft still unsent two minutes or more after the claim, and then the owner tapped again.
14. **Records.** A send's words never reach effects: the request names a draft, and the read before it takes only the draft's version, whether To, Cc and Bcc hold anything, and its Message-ID. The claim, the kept answer and the activity line hold IDs, a result's name and a reason's name. An error or body from Gmail is never copied into an answer. The claim, its outcome and a check's close each land by themselves, apart from the door's landing, as [rule 11](../../map/target.md#rules-every-part-keeps) says of a send. `mail_send` leaves one activity line whatever it answers and keeps its answer without the wait. `send_status` is a read that may write a claim's outcome: no request ID, no kept answer and no line.

| Operation | Input | Level | Named results |
| --- | --- | --- | --- |
| `mail_send` | `request_id`, `account`, `draft`, `version` | You | `sent` (`message`, `thread`), `not_sent` (`reason`), `outcome_unknown`, `draft_gone`, `draft_changed`, `gone`, `no_recipient`, `has_bcc`, `needs_wider_permission`, and mailbox failures |
| `send_status` | `account`; `draft` or none | You | With a draft: `sent`, `not_sent`, `outcome_unknown`, `draft_gone`, `no_send`, `needs_wider_permission`, and mailbox failures. With none: `listed`, the open claims of the mailbox by draft ID and time, oldest first, 100 at most |

What each result says, in the words the owner is given:

| Result | Description |
| --- | --- |
| `sent` | "Gmail took the mail. That does not say it arrived." |
| `outcome_unknown` | "Diligent could not tell whether Gmail sent this mail. It has not been sent again." |
| `draft_gone` | "Diligent could not tell whether Gmail sent this mail. It is no longer in Drafts and was not found in Sent. It has not been sent again." |
| `not_sent`, `still_in_drafts` | "Gmail still held the draft unsent two minutes or more after it was asked to send it. It was not sent." |
| `not_sent`, `refused`, `rate_limited`, `gone` or `domain_policy` | What Gmail refused, and that the draft was not sent |
| `draft_changed`, `gone`, `no_recipient`, `has_bcc` | What was found, and "Gmail was not asked to send." |
| `no_send` | "No send of that draft is recorded." |
| `send_open`, from a save or a discard | "Gmail was asked to send this draft, and whether it did is not known. The draft was left as it is." |

In `mail_send`, a mailbox failure is found before any claim, so Gmail was not asked to send.

Gmail facts these rules rest on, read on 2026-12-01. The request shapes are quoted in [connections](../connections/CONTEXT.md#mail-slice-3-the-send-and-the-sent-search-in-review).

| Rule | Current wording and where it is stated |
| --- | --- |
| A sent draft leaves Drafts, so a draft still there is unsent | “When the draft is sent, the draft is automatically deleted and a new message with an updated ID is created with the SENT system label.” [Draft guide](https://developers.google.com/workspace/gmail/api/guides/drafts) |
| A sent mail has the label the search asks for | The labels table says of `SENT`: “Applied automatically to messages that are:”, and first in its list, “sent with `drafts.send` or `messages.send`.” [Labels](https://developers.google.com/workspace/gmail/api/guides/labels) |
| A draft's version | “the drafts resource is a container that provides a stable ID because the underlying message IDs change every time the message is replaced” [Draft guide](https://developers.google.com/workspace/gmail/api/guides/drafts) |
| `sent` is not proof of arrival | “You can't assume that a 200 response means the email was successfully sent.” [Errors](https://developers.google.com/workspace/gmail/api/guides/handle-errors) |
| A 4xx is a refusal | 400: “The server couldn't fulfill the request due to a client error.” 404: “The requested resource couldn't be found.” [Errors](https://developers.google.com/workspace/gmail/api/guides/handle-errors) |
| A sending limit is a 429 | “the API returns an HTTP 429 "Too many requests: User-rate limit exceeded (Mail sending)" error with a retry time” [Errors](https://developers.google.com/workspace/gmail/api/guides/handle-errors) |
| A 5xx says nothing of the send | 500, 502, 503 and 504: “An unexpected error occurred while processing the request.” [Errors](https://developers.google.com/workspace/gmail/api/guides/handle-errors) |
| A call can end part way | “When the client disconnects or the response is complete, tasks associated with that request may be canceled.” [Worker limits](https://developers.cloudflare.com/workers/platform/limits/) |

### Outputs

- The owner's send of one draft, once, and the read of what came of it

### Check

Every test here counts the send requests that reached the pretend Gmail. For one claim there is never more than one, and a request that finds or meets a claim sends none. No test and no check sends to a real mailbox.

| Rule | Proof, in `test/send.test.ts` unless another file is named |
| --- | --- |
| One send carries the draft's ID alone; the claim and the answer hold IDs; a repeat asks Google nothing | "the owner sends a draft" |
| The answer lost and the request repeated with the same ID: the kept answer or the claim answers; the outcome is written at once, apart from the door's landing | "the answer is lost and the request is repeated with the same ID" |
| A repeat with a new ID never sends while a claim is open or sent | "a repeat with a new ID never sends" |
| Two requests at the same moment, each held after its read of the draft and before either claims: one claim, one send, and the claim's time is after the read | "two requests at the same moment", from two tabs and with one request ID |
| The door running the work again after a clash: the second run finds its own claim and does not send, whether the claim is sent, not sent or open | "the door runs the work again after a clash" |
| Nothing stands between the claim's landing and the send; the renewal, the reads and the connection check come first | "nothing stands between the landing of the claim and the send" |
| A claim is taken only while the row is the one read: a row that changed or appeared during the read is never taken, and a mailbox disconnected during the read is not claimed | "a claim is taken only while the row is the one the request read" |
| Gmail's 200 stands over a check's close, and a check never writes over an outcome that landed while it read Gmail | "Gmail's own word that it took the mail stands", "a check never writes over an outcome" |
| An install made before this slice gains the claim table when its database is next opened, and then sends | "an install made before this slice gains the claim table" |
| The program stopping after the claim and before the send: nothing went, a save and a discard answer `send_open`, the same request never opens another claim, and only a new tap after two minutes sends | "the program stops after the claim and before the send" |
| The program stopping after the send and before the outcome is written | "the program stops after the send and before the outcome is written" |
| Gmail answering after the wait | "Gmail answers after the wait" |
| No answer, a 5xx, a redirect, a 200 that does not read and any other status are never read as not sent | "no answer, a failure on the side of Gmail, a redirect" |
| After two minutes with the draft still unsent, the next tap opens a new claim: one send for each claim | "after Gmail shows the draft still unsent and two minutes have passed" |
| A draft still in Drafts, or a copy with its Message-ID outside Sent, is never taken as sent; `draft_gone` leaves the claim open and listed; a mail found later, in Trash included, is `sent` | "a draft still in Drafts with its Message-ID is never taken as sent" |
| A check that cannot read Gmail closes nothing | "a check that cannot read Gmail closes nothing" |
| The draft changed since the version given | "the draft changed since the version given" |
| The draft already gone, before the send and at it | "the draft is already gone" |
| A 4xx closes the claim as not sent, with a 429's wait shown once, and the owner's new tap may send | "a refusal by Gmail closes the claim as not sent" |
| No recipient and a Bcc are refused before any claim; a draft Diligent did not write keeps no Message-ID | "a draft with no recipient or with a Bcc is not sent" |
| An agent, a caller with no sign-in and a read-only mailbox never reach Google | "an agent, a caller with no sign-in and a mailbox signed in only to read", and `test/ways.test.ts` for the three ways in on a running install |
| The claim table refuses a word of a mail in every column; no row, kept answer, activity line, answer or failure text holds a marked word, on failure paths too | "the claim table has nowhere to put a word of a mail", and `test/ways.test.ts` for the log |
| Nothing on the server sends by itself: the schedule, a start-up, a mail check, a status read and the draft operations | "nothing on the server sends by itself" |
| One send call exists, by draft ID, with no message in its body; `messages.send`, an upload and a mail transport do not | [connections](../connections/CONTEXT.md)' `test/never-delete.test.ts` |

One send made 3 requests to Google, which are the renewal, the read of the draft and the send, and 10 D1 queries, counted from the opening of the database as the host makes it: "one send fits the outgoing and database budgets". `node modules/sources/test/time-mail-read.ts mail-send` measured the processing of one send of a draft with 100 recipients in the local runtime, with Gmail and the database answering at once: 0.22 ms on average after warm-up, and 2 ms for the slowest single run on a clock of whole milliseconds. The Free plan's limits are quoted above, under drafts. One send costs 120 of Gmail's quota units and a check at most 25: its [quota page](https://developers.google.com/workspace/gmail/api/reference/quota) lists `drafts.get` at 20, `drafts.send` at 100 and `messages.list` at 5.

### Open

- **One install serves one person.** What is promised under overlapping requests is this alone: one claim makes at most one send request, and a draft has at most one open claim. Which of two overlapping requests answers `sent`, and whether the other answers `sent` or `outcome_unknown`, is not promised. A request whose kept answer is `outcome_unknown` keeps that answer after a check has found the mail sent: `send_status` is what says so.
- **Two claims can each send.** After `outcome_unknown`, once Gmail has shown the draft still unsent for two minutes, the owner's new tap opens a new claim. If Gmail then acted on the first request more than two minutes after it was asked, two requests for one draft would reach it. What keeps that from being two mails is Gmail deleting a draft when it sends it, and no page promises that two sends of one draft cannot both go, or says what a send of a draft already sent answers. The code copes by reading any 4xx as this request not sending, and by never making two requests for one claim.
- **No page promises that Gmail keeps the Message-ID it is given**, or the From or Date. A mail not found by its Message-ID is `draft_gone`, never not sent, and nothing is sent again. Such a claim stays open and listed until a check finds the mail. Dismissing one is the screen's pull request, and nothing removes a closed claim yet either.
- **No page promises that Bcc is hidden from the other recipients.** The send's page names the Bcc header and says no more. Bcc stays off: a save refuses one, and a draft that has one is not sent.
- **What "must match" allows in a reply's subject** is not promised, as the drafts section says under Open. A send changes nothing of it: the draft goes as it was saved.
- **Search.** Gmail's method page writes the search word as `rfc822msgid:<id>` and its search help without the angle brackets. The code sends the method page's form. No page says how soon a sent mail can be found, so a check right after a send may answer `draft_gone` and a later one `sent`. A sent mail deleted for good is never found.
- **A draft Diligent did not write** is sent by its ID like any other, with its Bcc and recipient checks. Its Message-ID is not kept, so after a lost answer the check can only answer `draft_gone`. A draft's recipients are checked by Gmail, not again here.
- **A draft changed in Gmail between the read and the send** goes as changed: Gmail offers no send of one version.
- **A new tap is a request with a new ID.** The command line makes one for each command. The screen's Send, its 10 seconds of Undo and the "could not tell" line come with the screen's pull request.
- **The names `has_bcc` and `no_send`** are this pull request's. The design named no result for a draft with a Bcc, and called the second `none`, which the sorting guide already uses for something else.
- The wait on the send is the client's one wait, 10 seconds. Nothing here has been tried against Gmail: the send, the Sent search and every status are exercised with the pretend Gmail only.
- Local elapsed processing is not a hosted CPU measurement, and hosting on the Free plan has not been tried.
