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

It never holds a Google sign-in or calls a model. It has no draft table. It never sends a message built at send time, never asks Gmail to send without the owner's own call, and never asks Gmail to send one draft twice: no schedule, queue, retry or start-up step asks for a send. Its one table, the fence and claim of a draft, has no column for a word of a mail.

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
6. **Read and discard.** Read asks Gmail for the draft in full format and returns its current IDs, recipient headers, subject and text. A save of an existing draft and a discard each first take the draft's row as held, as step 10 says, so neither runs beside a send of Diligent's or beside one another. Step 15 says what each answers for a draft whose row is held or is a claim: `draft_busy`, `send_open` or `send_closed`, each before Gmail is asked to change anything. A read is never refused by a row. Discard checks the renewal's account version and asks Gmail to delete one resource in the mailbox's drafts collection. A missing target answers `gone`; Diligent never permanently deletes sent or received mail. Gmail removes the draft resource when it sends it, so Discard cannot target the sent message. Connections takes either the documented empty JSON object or an HTTP 204 as a successful discard. The proof of the Gmail boundary is under [connections](../connections/CONTEXT.md#mail-slice-3-unsent-drafts-complete).
7. **Records.** Draft words pass through a request's memory. No table, kept answer, activity line, log or failure description contains the draft's addresses, subject or text. The existing door stores a request-ID fingerprint and the save or discard result's name and fixed description, with IDs and the join result when applicable. A completed repeat with the same request ID and input returns that answer. A different input for the same ID answers `request_id_reused`. The read keeps no answer and no activity line. The only database writes used by drafts are the door's activity and request record, access's caller-seen write and connections' existing guarded mark when Google rejects a sign-in. A body or error from Gmail is never copied into a refusal.

| Operation | Input | Level | Named results |
| --- | --- | --- | --- |
| `draft_save` | `request_id`, `account`, `kind` (`new`, `reply`, `reply_all`, `forward`), `to`, `text`; optional `cc`, `subject`, empty `bcc`; `thread` and `message` for a reply; `draft` and `version` together for a replacement | You | `saved`, `draft_changed`, `gone`, `too_long`, `refused`, `draft_busy`, `send_open`, `send_closed`, `needs_wider_permission`, and mailbox failures |
| `draft_get` | `account`, `draft` | You | `draft`, `gone`, `too_long`, `needs_wider_permission`, and mailbox failures |
| `draft_discard` | `request_id`, `account`, `draft` | You | `discarded`, `gone`, `draft_busy`, `send_open`, `needs_wider_permission`, and mailbox failures |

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
| A save or a discard of a draft whose send is open answers `send_open` and asks Google nothing; of one another request holds, `draft_busy`; a save of one whose send has closed, `send_closed` | `test/send.test.ts`: "the program stops after the claim and before the send", "a send that holds the draft refuses a save and a discard", "a documented refusal closes the claim as not sent only after Sent is searched once" |
| A full-size reply replacement stays within outbound and D1 budgets | `test/drafts.test.ts`, "40,000 bytes in a reply replacement" |

That replacement made four Google requests including renewal and eleven D1 queries, four of them for its hold. `node modules/sources/test/time-mail-read.ts draft-save` measured local processing with immediate provider and database responses. Local workerd exposes time when there is no I/O. The Free plan tables list “Subrequests per invocation” at 50, “CPU time” at 10 ms, and “Queries per Worker invocation” at 50 for D1. [Worker limits](https://developers.cloudflare.com/workers/platform/limits/), [D1 limits](https://developers.cloudflare.com/d1/platform/limits/), [performance timers](https://developers.cloudflare.com/workers/runtime-apis/performance/)

### Open

- One install serves one owner. A completed sequential repeat returns the kept answer. Two saves of one existing draft do not run together: the second answers `draft_busy`. Gmail offers no conditional replacement for a version, so an edit made in Gmail's own app between the version read and the replacement can still be lost. A first save can create a draft before its answer is lost, and a later save with a new request ID can create a second. Discard targets the ID the owner asked for even if the draft was edited meanwhile.
- Gmail's subject matching details and exact rewrites of parent headers, From, Date or Message-ID are not promised on the method pages. A reply with an unusable parent or missing conversation metadata is refused. MIME, reply joining, empty drafts and discard are exercised with pretend Gmail only. Gmail-native drafts with attachments or arbitrary formatting should be edited in Gmail. This slice handles plain text and provides no attachment round trip.
- The screen, prepared replies and signature insertion into the editor remain later work. The [store](../store/CONTEXT.md) owns the install's signature setting.
- Local elapsed processing varies with the PC's load and is not a hosted CPU measurement. The full-size probe averaged 4.43 ms after warm-up, with a 15 ms single-run maximum on the measured run. Hosting on the Free plan has not been tried.

## Mail slice 3: send once (in review)

### Inputs

- Working: `src/send.ts`, `src/fence.ts`, `src/drafts.ts`
- Reference: [connections](../connections/CONTEXT.md)
- Reference: [store](../store/CONTEXT.md)
- Reference: [Operation](../../contracts/CONTEXT.md#operation)
- Reference: [Work](../../contracts/CONTEXT.md#work)

### Process

8. **One way to send.** `mail_send` asks Gmail to send one draft Gmail already holds, named by its ID, as it is. No message is built at send time, and no other operation, schedule, queue, retry or start-up step asks for a send. `send_status` reads what came of a send and never sends. `send_withdraw` is the owner's withdrawal of a draft whose send has no known outcome. All three are at You, so the door answers a signed-in agent `not_allowed` on the screen's request code, the command line and the agent connection. The command line is the owner's own way in and stays signed in on the owner's PC, by the owner's decision, so there a command is the tap. That has a limit, said plainly: any program able to run commands as the owner on that PC, an agent included, can act as the owner through it, and that includes sending a draft and withdrawing one ([rule 6](../../map/target.md#rules-every-part-keeps)). An agent's own sign-in cannot. A mailbox signed in with `gmail.readonly` is answered `needs_wider_permission` before any request to Google, the sign-in renewal included.
9. **A draft is sent at most once, ever.** effects' one table, `effects_send_claims`, has one row for a mailbox and a draft, which is its key. The row is first a hold, the fence of step 10, and then a claim. A claim is `open`, `sent`, `not_sent` or `withdrawn`, and no state of it allows another send request for that draft, by the same request or by any other, with a kept answer or without one. After a refusal or a withdrawal the owner sends a new draft: a new draft ID, a new Message-ID and a new row. A claim holds the mailbox's ID, the draft's ID, the request ID that opened it, which is a record and decides nothing, the draft's version, the draft's Message-ID, which is of the form Diligent writes, a state, for `not_sent` a reason from a fixed list, the time it was claimed, the time Gmail confirmed a withdrawal's delete, the time it closed, and for `sent` Gmail's IDs of the message and its conversation. A hold has a kind, its holder's token and a time, and nothing of a claim. The table itself refuses any other text in each column, so it has nowhere to put an address, a subject or a word of a mail. An install made before this slice gains the table the next time its database is opened, and no row of any other table changes. The table's step was rewritten once inside this pull request, before anything was merged or deployed, so there are no earlier rows to carry over.
10. **The fence.** A save of an existing draft, a discard and a send each first take the draft's row as `held`, in one statement, with a token made new for that one run of the operation. A hold belongs to a run, never to a request ID. A draft with no row is held. A held row refuses every other run with `draft_busy`, a repeat of the same request ID included, until the hold is let go or lapses. Only the run that holds a hold says it is still its own, or lets it go. A row that is a claim is never held again. A save and a discard say the hold is still their own in one statement just before they ask Gmail, and let it go when Gmail answers. When Gmail gives no usable answer to their write, the hold is kept, because the write may still be on its way. So Diligent issues no save and no discard for a draft whose claim is open, and a send reads the draft while its own hold refuses every other save and discard of Diligent's, save for one that got no usable answer or stalled past the lapse ([Open](#open-1)).

    A hold may be taken over once it is 60 seconds old, for a program that stopped while holding. That is the one place a clock is read. It applies to the state `held` only, never to a claim, and it cannot cause a send: a hold has no send behind it, and a holder that lost its hold takes nothing when it tries to turn it into a claim, or to say it is still its own.

    The [door](../operations/CONTEXT.md) names each run and hands the same name to the work when it runs that work again after a clash, and to no other call. So only that second pass makes the run's token again. If it finds the row still held as its own, it carries on from it at once. If the row is already a claim, open or closed, it answers from the row and never sends. Once a run has asked Gmail to save or discard a draft, its second pass is answered what the first was: Gmail is not asked twice.

    `draft_busy` says another run holds the draft and this run made no draft write and holds nothing (it may have opened the mailbox and, for a reply save, read its parent), so the door does not keep it as the request's answer: the same request ID sent again runs afresh, as after `unavailable`. Beside `draft_busy`, `mail_send` also names as not kept the eight results of opening the mailbox (`needs_wider_permission`, `unknown_account`, `disconnected`, `needs_sign_in`, `setup_refused`, `unreadable`, `not_reachable`, `refused_address`), and `draft_save` and `draft_discard` name the six account-state results that occur only before a hold (`needs_wider_permission`, `unknown_account`, `disconnected`, `needs_sign_in`, `setup_refused`, `unreadable`). Naming all eight on `mail_send` is safe because none of them can ever be answered once the claim is written or the send is issued: the two that can also follow a hold (`not_reachable` and `refused_address`, from the read of the draft or the connection check) happen before any write to Gmail and let the hold go first. `draft_save` and `draft_discard` leave out `not_reachable`, `refused_address` and the reply-parent results because those same names can also be answered after a write to Gmail, and every result after a write must stay kept. Every place that answers `draft_busy` has made no write to Gmail in that run and holds nothing: a run refused by another's hold, and a run that found its hold was no longer its own just before it would have claimed or written. A run that has asked Gmail to change a draft never answers `draft_busy`. It answers what Gmail said (`saved`, `discarded`, `gone`, a refusal, or `not_reachable` when no usable answer came), which the door keeps unless a repeat kept another answer first ([Open](#open-1)).
11. **The order of one send.**
    1. The door returns a kept answer for a request ID it already has.
    2. The row is read. A claim, open or closed, answers from the row alone: effects asks Gmail nothing and leaves its row as it is, whoever made the claim, this same request included. The door still records the call's one line and keeps its answer, as for any change. An open claim answers `outcome_unknown`.
    3. The mailbox is opened, which renews its sign-in.
    4. The row is taken as held. A request refused by another's hold answers `draft_busy` and never sends.
    5. The draft is read from Gmail by its headers, inside the hold. This read changes nothing. A version other than the one given answers `draft_changed`, a draft Gmail no longer has `gone`, one with no address in To or Cc `no_recipient`, one with a Bcc `has_bcc`, one that does not carry a Message-ID of the form Diligent writes `not_own_draft`, and a read that fails answers what a mailbox that cannot be read answers. Each of these lets the hold go and leaves no row. Then one query checks the mailbox is still connected with the sign-in it was opened with.
    6. The hold becomes the open claim, in one statement in a landing of its own, which takes nothing unless the hold is still this run's own.
    7. Gmail is asked to send, at once. Nothing stands between 6 and 7: no read, no write and no renewal.
    8. What came of it is written at once, in a landing of its own, apart from the door's, as step 12 says.

    The draft is read inside the hold and before the claim. So every claim has its Message-ID from its first moment, and a program that stops right after the claim can still be checked against Sent. A refusal found by the read leaves nothing to close. Nothing that can fail without the program stopping stands between the claim and the send. And the version and recipients are read while the hold refuses every other save and discard of Diligent's. That does not cover a save or discard that got no usable answer, or one that stalled for longer than the lapse: either can still be on its way at this read, as [Open](#open-1) says under what is not fenced.
12. **A claim closes on evidence only. No clock is read.**

    | Evidence | The claim becomes |
    | --- | --- |
    | Gmail's 200 to the one request, whose body reads as a message with an ID of Gmail's form | `sent` |
    | Gmail's 400, 401, 403 or 429 to the one request, with a body that reads as its error naming that status, and then one whole search of Sent finding no mail with the claim's Message-ID | `not_sent`, with `refused`, `rate_limited` or `domain_policy` |
    | A whole search of Sent finding exactly one mail with the claim's Message-ID | `sent`. This stands over every other state, and nothing stands over it |
    | The owner's withdrawal: Gmail confirms the delete of that draft, and a whole search of Sent after it finds no such mail | `withdrawn` |
    | Anything else: no answer inside the wait, a redirect, a 5xx, any other status, a body that does not read, a search of Sent that fails, does not read or is not whole, more than one match in Sent | stays `open` |

    A search of Sent is evidence only when it is whole and each entry reads as documented. Gmail's [list page](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/list) says of `maxResults`, “Maximum number of messages to return. This field defaults to 100. The maximum allowed value for this field is 500.”, of `nextPageToken`, “Token to retrieve the next page of results in the list.”, and that “each message resource contains only an `id` and a `threadId`” (both `string` fields on the [Message resource](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages)). So a result that carries a token is one page of the search and proves neither none nor exactly one, however few it lists. The page does not say how a search that finds nothing reads: here none found is a result with no list of messages, or an empty one, and no token. A list that is `null` or does not read, or an entry whose `id` or `threadId` is missing, `null`, non-string or not of Gmail's ID form, is no evidence either. This holds on every path that searches Sent: the close of a refusal, a 404 to the send or to a withdrawal's delete, Check and the withdrawal.

    A 404 to the send, or to a withdrawal's delete, proves only that the draft is gone: Sent is searched, and the answer is `sent`, or `draft_gone`, which stays open. `sent` means Gmail took the mail. It is not proof that it arrived.
13. **Check** is `send_status` for a draft. It reads Gmail and never sends. For an open claim: a draft still in Drafts, at any version, has not been sent yet, and a request may still be on its way however long ago it was asked, so the answer is `outcome_unknown` with `in_drafts`, and nothing closes. A draft that is gone is answered as step 12 says, from a whole search of Sent: exactly one mail is `sent`; none is `draft_gone`, or `withdrawn` when Gmail had confirmed the owner's delete; more than one, or a search that is not whole, is `outcome_unknown`. When Gmail cannot be read nothing closes, and the answer is what a mailbox that cannot be read answers. For a claim closed as `not_sent` or `withdrawn`, Check searches Sent once more: exactly one mail in a whole search turns it into `sent`, and otherwise the row answers what it said. With no draft, `send_status` lists the open claims of the mailbox by draft ID and time, oldest first, 100 at most.
14. **Withdraw** is `send_withdraw`, for an open claim only. Any other row answers what it says, and no row answers `no_send`. It asks Gmail to delete that one unsent draft, for good: this is the owner's own act, and the draft's words are gone with it, so a caller that wants them reads them first with `draft_get`, which no row refuses. A delete Gmail confirms is written to the row at once. Then Sent is searched: from a whole search, exactly one mail is `sent` and none is `withdrawn`; a search that fails or is not whole, or more than one match, is `outcome_unknown`, which the next Check settles. A delete answered 404 is step 12's draft gone. A delete with no usable answer changes nothing and answers what a mailbox that cannot be read answers. After `outcome_unknown` the owner's choices are Check and Withdraw. There is no way to send that draft again.
15. **What a draft's row means for the draft operations.**

    | The draft's row | `draft_save` | `draft_discard` | `draft_get` |
    | --- | --- | --- | --- |
    | None | Saves, under its own hold | Discards, under its own hold | Reads |
    | Held by another run | `draft_busy` | `draft_busy` | Reads |
    | An open claim | `send_open` | `send_open` | Reads |
    | `not_sent` | `send_closed`: the draft will not be sent, and its words go as a new draft | Discards the draft, which Gmail still has. The row stays | Reads |
    | `sent` or `withdrawn` | `send_closed` | `gone`: Gmail no longer has it | `gone` |

    The table says what Gmail usually holds. Where it says a draft is saved, discarded or read, Gmail may still fail, and the answer is then what any draft operation answers for a mailbox that cannot be reached. A `not_sent` draft that was already discarded, or deleted in Gmail, answers `gone` to a discard and to a read.
16. **Records.** A send's words never reach effects. The request names a draft, and the read before it hands on the draft's version, whether its To, Cc and Bcc hold anything, never what they hold, and its Message-ID only when it is of the form Diligent writes. The row, the kept answer and the activity line hold IDs, a result's name and a reason's name. An error or body from Gmail is never copied into an answer. A hold, the claim, its outcome, a check's close and a withdrawal's mark each land by themselves, apart from the door's landing, as [rule 11](../../map/target.md#rules-every-part-keeps) says of a send. `mail_send` and `send_withdraw` each leave one activity line whatever they answer and keep their answer without the wait, except for the unkept results `mail_send` names in step 10. `send_status` is a read that may write a claim's outcome: no request ID, no kept answer and no line. The [host](../host/CONTEXT.md)'s one log line for an eligible invocation (requests whose address has a query string write no trial line) counts each request of a send path by the client's own call name, its status and a fixed outcome name, and holds nothing else of it. That count is taken after a reply is read, adds no request, and cannot change what a send does: a failure while counting leaves the answer as it was.

    **Which drafts Diligent sends.** Diligent writes a Message-ID of one form, a random UUID at `diligent.invalid`, on every draft it saves, and sends only a draft that carries a Message-ID of that form. That form is all it goes by: it keeps no record that binds an ID to the draft it saved, so it cannot tell its own draft from a copy that carries the same ID. A draft with any other Message-ID, as one written in Gmail's own app has, answers `not_own_draft`, and Gmail is not asked to send. The owner sends such a draft from Gmail, or makes a new draft from its words in Diligent and sends that. The screen will offer the second, in its own pull request. From the command line it is `draft_get`, then `draft_save` with no draft ID, then `mail_send`.

    **A repeat of a send that finds the claim open.** A repeat of a send's request ID that arrives while the claim is open is answered `outcome_unknown` from the row, and the door keeps that under the request ID. The run that sent is then given that kept answer as well, whatever Gmail answered it, and so is every later repeat of that ID. It says what the repeat found, and it never says the mail did not go. The row holds what came of the send: `send_status` answers it, and so does `mail_send` with any other request ID.

| Operation | Input | Level | Named results |
| --- | --- | --- | --- |
| `mail_send` | `request_id`, `account`, `draft`, `version` | You | `sent` (`message`, `thread`), `not_sent` (`reason`), `withdrawn`, `outcome_unknown`, `draft_gone`, `draft_busy`, `draft_changed`, `gone`, `no_recipient`, `has_bcc`, `not_own_draft`, `needs_wider_permission`, and mailbox failures |
| `send_status` | `account`; `draft` or none | You | With a draft: `sent`, `not_sent`, `withdrawn`, `outcome_unknown`, `draft_gone`, `no_send`, `needs_wider_permission`, and mailbox failures. With none: `listed` |
| `send_withdraw` | `request_id`, `account`, `draft` | You | `withdrawn`, `sent`, `not_sent`, `outcome_unknown`, `draft_gone`, `no_send`, `needs_wider_permission`, and mailbox failures |

What each result says, in the words the owner is given:

| Result | Description |
| --- | --- |
| `sent` | "Gmail took the mail. That does not say it arrived." |
| `outcome_unknown` | "Diligent could not tell whether Gmail sent this mail. It has not been sent again." A check that saw the draft says "It is still in Drafts." between the two |
| `draft_gone` | "Diligent could not tell whether Gmail sent this mail. It is no longer in Drafts and was not found in Sent. It has not been sent again." |
| `not_sent` | "Gmail refused to send this draft. It was not sent, and Diligent will not send this draft again." |
| `withdrawn` | "Gmail deleted the draft, and it was not in Sent." |
| `draft_busy` | "Diligent is saving, discarding or sending this draft right now." It is not kept as the request's answer |
| `draft_changed`, `gone`, `no_recipient`, `has_bcc` | What was found, and "Gmail was not asked to send." |
| `not_own_draft` | "Diligent sends only a draft that carries the kind of Message-ID it writes on its own drafts. This draft does not. Gmail was not asked to send." |
| `no_send` | "No send of that draft is recorded." |
| `send_open`, from a save or a discard | "Gmail was asked to send this draft, and whether it did is not known. The draft was left as it is." |
| `send_closed`, from a save | "A send of this draft was already asked for and has closed. Diligent sends a draft once, so this draft will not be sent. The draft was left as it is." |

In `mail_send`, a mailbox failure is found before any claim, so Gmail was not asked to send.

Gmail facts these rules rest on, read on 2026-12-01. The request shapes are quoted in [connections](../connections/CONTEXT.md#mail-slice-3-the-send-and-the-sent-search-in-review).

| Rule | Current wording and where it is stated |
| --- | --- |
| A sent draft leaves Drafts, so a draft still there is unsent | “When the draft is sent, the draft is automatically deleted and a new message with an updated ID is created with the SENT system label.” [Draft guide](https://developers.google.com/workspace/gmail/api/guides/drafts) |
| A sent mail has the label the search asks for | The labels table says of `SENT`: “Applied automatically to messages that are:”, and first in its list, “sent with `drafts.send` or `messages.send`.” [Labels](https://developers.google.com/workspace/gmail/api/guides/labels) |
| A draft's version | “the drafts resource is a container that provides a stable ID because the underlying message IDs change every time the message is replaced” [Draft guide](https://developers.google.com/workspace/gmail/api/guides/drafts) |
| `sent` is not proof of arrival | “You can't assume that a 200 response means the email was successfully sent.” [Errors](https://developers.google.com/workspace/gmail/api/guides/handle-errors) |
| The four statuses that are a refusal | 400: “The server couldn't fulfill the request due to a client error.” 401: “The request contains invalid credentials.” 403: “The server received and understood the request, but the user doesn't have permission to perform the request.” 429: “Too many requests to the API.” [Errors](https://developers.google.com/workspace/gmail/api/guides/handle-errors) |
| A refusal's body names its status | The page gives each error as “A JSON object in the response body”, and its samples begin `{ "error": { "code": 400,` and so on for each status. [Errors](https://developers.google.com/workspace/gmail/api/guides/handle-errors) |
| A sending limit is a 429 | “the API returns an HTTP 429 "Too many requests: User-rate limit exceeded (Mail sending)" error with a retry time” [Errors](https://developers.google.com/workspace/gmail/api/guides/handle-errors) |
| A 404 says the draft is not there | “The requested resource couldn't be found.” [Errors](https://developers.google.com/workspace/gmail/api/guides/handle-errors) |
| A 5xx says nothing of the send | 500, 502, 503 and 504: “An unexpected error occurred while processing the request.” [Errors](https://developers.google.com/workspace/gmail/api/guides/handle-errors) |
| A withdrawal deletes the draft for good | “Immediately and permanently deletes the specified draft. Does not simply trash it.” [Delete draft](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts/delete) |
| A call can end part way | “When the client disconnects or the response is complete, tasks associated with that request may be canceled.” [Worker limits](https://developers.cloudflare.com/workers/platform/limits/) |

### Outputs

- The owner's send of one draft, once, and the read of what came of it

### Check

Every test here counts the send requests that reached the pretend Gmail. For one draft there is never more than one. The pretend Gmail can hold a send and apply it when the test says, before or after a delete of the same draft. No test and no check sends to a real mailbox.

| Rule | Proof, in `test/send.test.ts` unless another file is named |
| --- | --- |
| One send carries the draft's ID alone; the row and the answer hold IDs; a repeat asks Google nothing; a sent draft is not saved again | "the owner sends a draft" |
| The answer lost and the request repeated with the same ID: the kept answer or the row answers; the outcome is written at once, apart from the door's landing | "the answer is lost and the request is repeated with the same ID" |
| A request that finds a claim answers from the row alone: nothing asked of Gmail, nothing written, nothing sent | "a request that finds a claim answers from the row alone" |
| Two requests at the same moment, each held after it read the row and before either took the hold: one claim, one send | "two requests at the same moment", from two tabs and with one request ID |
| The door running the work again after a clash answers from its own claim, sent, refused or open, and does not send | "the door runs the work again after a clash" |
| A hold belongs to one run: a repeat of the same request ID, like any other tap, save or discard, is refused by it with no draft write and no hold (the mailbox may have been opened and, for a reply save, its parent read) until it lapses, and that `draft_busy` is not kept, so the same ID then runs afresh and sends once | "a hold belongs to one run" |
| The door's own second pass is the same run: it carries on from a hold it could not let go; a run that has asked Gmail to save or discard answers the same again, asks Gmail nothing more and never answers `draft_busy`, and that answer is kept when no repeat kept another first | "the door's own second pass is the same run" |
| Two live runs of one request ID, for a send, a save and a discard, the first held at Gmail: the repeat is answered `draft_busy` and keeps nothing; the first run's answer is kept; a later repeat gets it and asks Gmail nothing; no send goes with the version from before a write on its way; send requests counted in each | "a repeat answered busy while the first run works keeps nothing" |
| A repeat of a send's request ID hitting a pre-hold renewal failure keeps nothing and the sending run's `sent` is kept; a send whose draft read fails after its hold lets the hold go, keeps nothing and sends once on repeat; a save repeat hitting a pre-hold account-state failure keeps nothing and the saving run's `saved` is kept | "a repeat hitting a pre-hold mailbox failure keeps nothing" |
| A repeat of a send's request ID that finds the claim open is answered `outcome_unknown` from the row and that is kept; the run that sent is given the same; the row says `sent` and Check answers it; one send request | "a repeat of a send's request ID that finds the claim open" |
| Nothing stands between the claim and the send; the renewal, the hold, the read inside it and the connection check come first | "nothing stands between the claim and the send" |
| A save on its way refuses a send and a discard; a send reads the version only after its own hold lands | "a save of the draft that is on its way refuses a send and a discard" |
| A send that holds the draft refuses a save and a discard, and no write of theirs reaches Gmail | "a send that holds the draft refuses a save and a discard" |
| A hold lapses after 60 seconds and not before; a holder that lost its hold cannot claim, a save that lost its hold before writing does not write, and a save or discard whose hold lapsed while its write was on its way answers what Gmail said, keeps it, and leaves the new holder alone | "a hold lapses after 60 seconds and not before" |
| A send that lost its hold to a save takes nothing and does not send; a save or a discard whose write got no usable answer keeps its hold until it lapses | "a send that lost its hold to a save cannot claim" |
| No clock closes a claim: with every time in the table moved back a year an open claim is exactly as it was and no send is issued, while a hold of that age is taken over | "no clock closes a claim" |
| A first send held at Gmail: while it is held, checks, taps with the same and new IDs, a save, a discard and the schedule send nothing more and close nothing; let go, the check finds it sent | "a first send held at Gmail and applied late" |
| Withdrawn while the first send is held: the delete, then the search of Sent; the late request finds no draft; one mail goes, for the new draft | "the owner withdraws while the first send is still held at Gmail" |
| The first send applied late, then a withdrawal: the delete finds no draft, Sent has the mail, the answer is `sent` | "the first send is applied late and then the owner withdraws" |
| The claim landing and its answer reaching the program late: the late send is the draft's one request, and after a withdrawal it finds no draft | "the claim lands and its answer reaches the program late" |
| A request that only found a claim, lost its answer and is replayed after the claim closed never sends; nor do fifty new requests | "a request that only found a claim, lost its answer and is replayed" |
| The program stopping before the hold or while holding | "the program stops before the hold or while holding" |
| The program stopping after the claim and before the send: open now and a year on; a save and a discard answer `send_open`; the owner withdraws and sends a new draft | "the program stops after the claim and before the send" |
| The program stopping after the send and before the outcome is written | "the program stops after the send and before the outcome is written" |
| Gmail answering after the wait | "Gmail answers after the wait" |
| No answer, a 5xx, a redirect, a 200 that does not read, a status the errors page does not list, and a listed status whose body does not read, all leave the claim open | "only what Gmail documents as a refusal closes a claim" |
| A documented refusal closes the claim only after one search of Sent; the wait is shown once; no request sends that draft again; a save answers `send_closed`; the draft can be read, discarded and sent as a new draft | "a documented refusal closes the claim as not sent only after Sent is searched once" |
| A refusal with a mail in Sent is `sent`; one whose search fails, or finds two, stays open | "a refusal with a mail in Sent is sent" |
| A search with more to come, with no match or with one, and a result that does not read, a `null` list or an entry with a missing, `null`, non-string or malformed `threadId` included, close nothing: after a refusal, after a 404 to the send or to a withdrawal's delete, at Check, at the withdrawal, and at the Check of a claim closed as `not_sent`; a whole result with no list or an empty one is none, and exactly one is `sent` | "a search of Sent is evidence only when it is whole" |
| A 404 to the send is draft gone, with Sent searched | "a 404 to the send proves only that the draft is gone" |
| The copy in Drafts never counts; a copy outside Sent does not count; two matches prove nothing; one found later, in Trash included, is `sent`; `draft_gone` stays open and listed | "only exactly one mail in Sent with the Message-ID is proof" |
| A check that cannot read Gmail closes nothing | "a check that cannot read Gmail closes nothing" |
| A refusal found by the read leaves no row: changed, gone, no recipient, a Bcc in any header, a draft whose Message-ID is not of Diligent's form, a mailbox disconnected meanwhile | "a refusal found by the read of the draft leaves no row behind" |
| A withdrawal is for an open claim only; a mail found in Sent later stands over it; a delete answered 404 is draft gone; a confirmed delete is kept when the search fails; a delete with no answer changes nothing | "a withdrawal is for an open claim only" |
| Gmail's 200 stands over anything written meanwhile, and nothing stands over `sent`, a withdrawal that read the claim as open included | "Gmail's own word that it took the mail stands" |
| An agent, a caller with no sign-in and a read-only mailbox never reach Google | "an agent, a caller with no sign-in and a mailbox signed in only to read", and `test/ways.test.ts` for the three ways in on a running install |
| The table refuses a word of a mail in every column of a hold and of a claim; no row, kept answer, activity line, answer or failure text holds a marked word, on failure paths too | "the table has nowhere to put a word of a mail", and `test/ways.test.ts` for the log |
| Nothing on the server sends by itself, the send's own file compares no time and never returns an unkept result after the claim, and the entry's one piece of work after an answer is an agent's streamed answer and the log line | "nothing on the server sends by itself" |
| The trial tallies count a send, each documented refusal with its search, a send of unknown outcome, a check and a withdrawal under the client's own call names, and hold no word, address or ID of the mail | "the trial tallies count a send", and [host](../host/CONTEXT.md)'s `test/trial-tallies.test.ts` for the log of a running install |
| An observer that fails changes nothing of a send, a check or a withdrawal; it runs after the reply is read and adds no request | "an observer that fails changes nothing of a send" |
| An install made before this slice gains the table when its database is next opened, and then sends | "an install made before this slice gains the table" |
| One send call exists, by draft ID, with no message in its body; `messages.send`, an upload and a mail transport do not | [connections](../connections/CONTEXT.md)' `test/never-delete.test.ts` |

One send made 3 requests to Google, which are the renewal, the read of the draft and the send, and 12 D1 queries, counted from the opening of the database as the host makes it: "one send fits the outgoing and database budgets". `node modules/sources/test/time-mail-read.ts mail-send` measured the processing of one send of a draft with 100 recipients in the local runtime, with Gmail and the database answering at once: 0.21 ms on average after warm-up, and 1 ms for the slowest single run on a clock of whole milliseconds. That figure is a local benchmark, not a measurement on the host. The Free plan's limits are quoted above, under drafts. Of Gmail's quota units, a send costs 120, a refused send 5 more for its search, a check at most 25 and a withdrawal 15: its [quota page](https://developers.google.com/workspace/gmail/api/reference/quota) lists `drafts.get` at 20, `drafts.send` at 100, `drafts.delete` at 10 and `messages.list` at 5.

### Open

- **One install serves one person.** What is promised under overlapping requests is this alone: at most one send request ever reaches Gmail for one draft. Which of two overlapping requests answers `sent`, and whether the other answers `draft_busy`, `outcome_unknown` or `sent`, is not promised. A request whose kept answer is `outcome_unknown` keeps that answer after a check has found the mail sent: `send_status` is what says so. A Check that read an older state of the row can answer from it while another request's result lands as `sent`. The row, not that answer, is the record, and the next Check answers from it.
- **Overlapping repeats and kept answers.** A repeat of a request ID that arrives in the moment between the first run letting its hold go and the door keeping its answer can do work of its own and have its answer kept first: a discard's repeat answers `gone` where the first answered `discarded`; a save's repeat answers `draft_changed` where the first answered `saved`; a send's repeat that finds the claim open keeps `outcome_unknown`. Because `draft_save` and `draft_discard` keep `not_reachable` and `refused_address` (the same names can follow a Gmail write), a save's or discard's repeat that hits a passing renewal failure while the first run works can still have `not_reachable` kept in place of `saved` or `discarded`; it is a save or discard, the draft's own state is the record, and no mail is involved. Each kept answer is true of the draft or claim when it was made, none says a mail did not go, the row is the record of a send, and `send_status` reads it.
- **Withdraw rests on one thing no page promises:** that Gmail never both confirms the delete of a draft and sends that draft for a request it was already holding. The trial is to send and delete one draft together, many times, and count mails against confirmed deletes. Two things narrow it: Sent is searched after the delete, and a later Check that finds the mail turns `withdrawn` into `sent`.
- **Not fenced, for want of a conditional send:** an edit made in Gmail's own app, a Bcc added there included, and a save or discard of Diligent's that got no usable answer and that Gmail applies after its hold lapsed, or that stalled for over 60 seconds between saying its hold was its own and asking Gmail. Either can change what a later send sends. Neither can cause a second send.
- **No page says of a send that the four refusal statuses are final.** That is why Sent is searched before a claim is closed as `not_sent`, and why a mail found in Sent stands over every other state. Whether Gmail's 429 for a sending limit carries its status in its body, as the page's other samples do, is for the trial: if it does not, that refusal reads as not known, which is the safe side.
- **No page promises that Gmail keeps the Message-ID it is given**, or the From or Date. A mail not found by its Message-ID is `draft_gone`, never not sent. Such a claim stays open and listed until a check finds the mail. Dismissing one is the screen's pull request, and nothing removes a closed row yet either.
- **No page says what a send of a draft already sent answers, or that two sends of one draft cannot both go.** Diligent never makes two.
- **No page promises that Bcc is hidden from the other recipients.** Bcc stays off: a save refuses one, and a draft that has one is not sent.
- **What "must match" allows in a reply's subject** is not promised, as the drafts section says under Open. A send changes nothing of it.
- **A draft is known as Diligent's by the form of its Message-ID alone.** No record binds that ID to the draft Diligent saved. A copy of such a draft made by another program carries the same ID. The copy can be sent once on the owner's call, like any draft. A copy sent somewhere else makes one mail in Sent read as this draft having been sent. And when both a draft and its copy have gone, Sent holds two mails with the one ID, which proves nothing, so a claim whose answer was lost stays open. The error is toward `sent` or toward not known, never toward a second send of one draft, and never toward a send without a request at the owner's level.
- **A draft with any other Message-ID is not sent,** because its send could never be checked against Sent. That includes a draft of Diligent's whose Message-ID Gmail rewrote after an edit in its own app, if Gmail does that: no page says. Making a new draft from one is the screen's pull request.
- **Two mails in Sent with the claim's Message-ID prove nothing.** A Check of a claim closed as `not_sent` that finds two leaves it `not_sent`, and one of an open claim leaves it open.
- **A program that stops after the claim and before the send** costs the owner a withdrawal though nothing went: no evidence can tell that case from a request still on its way.
- **After a refusal, such as a sending limit, the owner sends a new draft.** The refused draft stays in Drafts until it is discarded.
- **A save or discard with no usable answer holds the draft for up to 60 seconds.** A save, a discard or a send of it meanwhile answers `draft_busy`.
- **Search.** Gmail's method page writes the search word as `rfc822msgid:<id>` and its search help without the angle brackets. The code sends the method page's form. The page does not say how a search that finds nothing reads, with no list of messages or with an empty one. Both are taken as none when no token comes with them, and which Gmail gives is for the trial. No page says how soon a sent mail can be found, so a check right after a send may answer `draft_gone` and a later one `sent`. A sent mail deleted for good is never found.
- **The names** `has_bcc`, `no_send`, `not_own_draft`, `draft_busy`, `send_closed` and `withdrawn` are this pull request's.
- **The command line is the owner's tap.** It stays signed in on the owner's PC, so any program able to run commands as the owner there can send a draft or withdraw one through it, as [rule 6](../../map/target.md#rules-every-part-keeps) says. Nothing in this slice narrows that.
- **A run that has asked Gmail to save or discard is remembered only while the program runs.** That is what lets the door's second pass answer the same again without asking Gmail twice. The door makes that pass at once, inside the same call, so nothing is kept for it in the database.
- The wait on the send is the client's one wait, 10 seconds. Nothing here has been tried against Gmail: the send, the Sent search, the delete and every status are exercised with the pretend Gmail only.
- Local elapsed processing is a local benchmark, not a hosted CPU measurement, and hosting on the Free plan has not been tried.
