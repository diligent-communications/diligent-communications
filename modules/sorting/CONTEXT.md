---
build_step: 1
status: draft
consumes: ["../brief/CONTEXT.md", "../links/CONTEXT.md", "../people/CONTEXT.md", "../sources/CONTEXT.md", "../store/CONTEXT.md", "../../contracts/CONTEXT.md#handover-level", "../../contracts/CONTEXT.md#link", "../../contracts/CONTEXT.md#matter", "../../contracts/CONTEXT.md#operation", "../../contracts/CONTEXT.md#person", "../../contracts/CONTEXT.md#reading", "../../contracts/CONTEXT.md#receipt", "../../contracts/CONTEXT.md#sort-run", "../../contracts/CONTEXT.md#source-message", "../../contracts/CONTEXT.md#who-did-it", "../../contracts/CONTEXT.md#work"]
produces: ["One outcome for every source message, and its history", "Sort runs and their receipts", "The freshness numbers at the top of the Brief", "The held list, and a held message sent back"]
---
# sorting — One outcome for every message

One job: every source message ends with exactly one outcome.

## What it owns

Outcomes, sort runs and receipts, and the freshness numbers at the top of the Brief.

## What it never does

It never decides a message: the agent or the person decides, and it records. It never calls a model, and it never starts or wakes an agent. It never reaches a mailbox itself: it reads mail through the reader it is given and asks sources for a batch's texts.

## Slice 3: sorting a pretend mailbox (complete)

### Inputs

- Working: `src/sorting.ts`, `src/operations.ts`
- Reference: [brief](../brief/CONTEXT.md)
- Reference: [links](../links/CONTEXT.md)
- Reference: [people](../people/CONTEXT.md)
- Reference: [sources](../sources/CONTEXT.md)
- Reference: [store](../store/CONTEXT.md)
- Reference: [Source message](../../contracts/CONTEXT.md#source-message)
- Reference: [Handover level](../../contracts/CONTEXT.md#handover-level)
- Reference: [Reading](../../contracts/CONTEXT.md#reading)
- Reference: [Sort run](../../contracts/CONTEXT.md#sort-run)
- Reference: [Receipt](../../contracts/CONTEXT.md#receipt)
- Reference: [Matter](../../contracts/CONTEXT.md#matter)
- Reference: [Link](../../contracts/CONTEXT.md#link)
- Reference: [Person](../../contracts/CONTEXT.md#person)
- Reference: [Operation](../../contracts/CONTEXT.md#operation)
- Reference: [Who did it](../../contracts/CONTEXT.md#who-did-it)
- Reference: [Work](../../contracts/CONTEXT.md#work)

### Process

Operations, from the [operations table](../../map/target.md#operations). Each call that acts on a run names it: `run` is the ID that `sort_start` gave, and `sort_status` gives it again. The call's own work acts on that run and on no other. Before its work, like every sorting operation, it closes whichever run has gone quiet (step 9). `run_ended` is the answer to a fresh `sort_next`, `sort_record`, `sort_finish` or `sort_stop` that names a run which is not open, or which the caller may not act on (step 6), even if another run has opened since. This is the one place that says when. It is not the answer to `sort_receipt`, which reads a run that has ended. Nor is it the answer to a change sent again with its request ID after it had landed, which gets its kept answer ([rule 5](../../map/target.md#rules-every-part-keeps)).

| Operation | Input | Level | Named results |
| --- | --- | --- | --- |
| `sort_status` | none | Read | `status` with `accounts`, `run` and `lines` |
| `sort_start` | `request_id` | Prepare | `started` with `run`, the [sort run](../../contracts/CONTEXT.md#sort-run), and `waiting`; `resumed` with `run`; `run_open_elsewhere` with `run`; `nothing_waiting` |
| `sort_next` | `run` | Prepare | `messages` with `run`, the run's ID, `handover_level`, `messages`, `gone` and `left`; `none_left` with `run` and `unread_accounts`; `run_ended` |
| `sort_record` | `request_id`, `run`, `message`, `outcome`, and what step 4 lists | Prepare | `recorded`; `owner_field`; `not_in_run`; `call_changed`; `run_ended`; `unknown_matter`; `matter_dismissed`; `unknown_person`; `too_long` with `field` and `limit` |
| `sort_finish` | `request_id`, `run` | Prepare | `receipt` with `receipt`; `run_ended` |
| `sort_stop` | `request_id`, `run` | Prepare, and step 6 | `receipt` with `receipt`; `run_ended` |
| `sort_receipt` | `run` | Read | `receipt` with `receipt`; `unknown_run` |
| `held_list` | none | Read | `listed` with `held` |
| `held_release` | `request_id`, `message` | You | `released` with `message`; `not_held` |

The person holds every level, so the person can sort by hand with the same operations. The numbers named below (10, 30 minutes, 100, 200 characters, 50 people) were chosen while building, apart from the quote's and the summary's limits, which are the target map's. Each is one constant, in `src/operations.ts` or in [contracts](../../contracts/CONTEXT.md). The table steps hold the reason's limit written out as well, as a shipped step never changes.

1. **Rows.** Four tables: sort runs, what each run was handed, the history of every outcome, and how fresh each account is. None has a column for a message's words. What they are given is IDs, times, the names of outcomes, a reason, which is one line of at most 200 characters, a run's receipt, which holds counts, a run's list of the accounts it could not read, and how many characters the mail body held that a run was handed. A message's current outcome is on its own row, which [sources](../sources/CONTEXT.md) keeps. That outcome and the newest line of this part's history are one fact in two tables: both are written by one function here, `recordedWrites` (or `goneRecordedWrites`, or `releasedWrites` for a release), and so they always land in the same landing.

2. **Starting.** `sort_start` opens a run for the caller, who owns it, and answers `started`. One run is open at a time, which an index holds: a second run cannot be written while one is open. While another caller's run is open the answer is `run_open_elsewhere`. While the caller's own run is open the answer is `resumed`, and the run is noted as used. With no message waiting the answer is `nothing_waiting`, and no run is opened. A run is opened only while as many messages wait as the start counted. If another sorter sorted some of them meanwhile, and its run has ended, the start is made again and answers from the count as it then is.

3. **Handing over.** `sort_next` asks [sources](../sources/CONTEXT.md) for the oldest messages that have no outcome, at most 10, and offers them to the run named: each is handed over to be sorted, or found gone, or left because it could not be read. A message handed over before and still unrecorded is handed over again while it is available. A mail account the run could not read stays out. An expired text the run already holds is skipped before the batch limit. The run keeps its unrecorded offer and can still record it while open. When no message is left to offer, the answer is `none_left`. The [handover level](../../contracts/CONTEXT.md#handover-level) is read from [store](../store/CONTEXT.md)'s settings on every call, so a change of it holds from the next call, even inside an open run.
   - Each handed message has `id`, `kind`, `account`, `provider_id`, `thread`, `happened_at` and `hints`. At `reference`, mail comes with these fields only and no request goes to Gmail.
   - At `full`, the reader reads each mail in the batch and one that was read is handed over with its `words`. The words go to the caller. The offer notes the length of the body handed over, and none of its words, for the limit on the mail's quote (step 4). What the program keeps of a mail, and what it does not, is [rule 2](../../map/target.md#rules-every-part-keeps).
   - A text comes whole at either level. Its `account` is the line and its `hints` give direction and how it travelled. It carries `text` with `with`, `sender`, `direction`, `words` and `attachments`. The top-level `words` field belongs to mail. The description identifies the text as reported at intake.
   - A call comes whole at either level. It carries `call` with `with`, `direction`, `words`, `words_by` and `revision`. Revision zero has no transcript. The run's offer records the revision it handed over.
   - Diligent records a mail the provider no longer has or an unavailable text or call the run has never held as no action with the reason "gone before sorting". It marks the source gone and names its ID in `gone`. An expired text or call with an unrecorded offer appears in none of `messages`, `gone` and `left`. The run can still record it using the offer it already holds. A failed kept-words read answers `unavailable` without dropping its offer.
   - A mail that could not be read is left waiting and named in `left`, with its account and why. Not reachable is never gone. A reader that fails, or returns something that is not a [reading](../../contracts/CONTEXT.md#reading), could not read it. It was offered and not handed over, so it cannot be recorded in this run. The run is offered no more messages of that account, ones it was handed earlier included: they stay waiting, and `none_left` names the account in `unread_accounts`.

   `sort_next` is a read, and the [door](../operations/CONTEXT.md) treats it as it treats any read: no request ID, no kept answer, no activity line. What it does write is in step 9.

4. **Recording.** `sort_record` records the outcome of one message that the run named was handed and that still has none. Any other message answers `not_in_run`: one the run was never offered, one it was told it could not read, one found gone, and one that already has its outcome. Its inputs:
   - `message` and `outcome`: `no_action`, `held` or `linked`.
   - `call_revision` comes with a call only. Give the revision from its current offer. `call_changed` asks the sorter to fetch the call again.
   - `reason`, one line of at most 200 characters: needed with `held`, allowed with `no_action`.
   - With `linked` only: `matter`, the ID of an existing matter, or none, which makes a new matter and needs `title`, `kind` and `lane`; the sorted fields `title`, `next_action`, `owed_by`, `summary`, `latest_update`, `timing`, `kind`, `lane` and `main_action`; `quote` and `sender`, both needed, but for the one mail below that takes no quote; `close`, true when the message shows the matter is finished; and `person`, the ID of a person on record, or `person_name`, the name of one who is not, to propose for the matter.

   An input given with the wrong outcome, or a needed one left out, answers `invalid_input`. Ten texts answer `too_long`, with the `field` and its `limit`, when they are over their limits: `reason`, `title`, `next_action`, `owed_by`, `summary` (1,200), `latest_update`, `timing`, `quote` (300, and less of a mail, as below), `sender` and `person_name`. Those inputs are declared far wider than their limits, at 60,000 characters, so that such a text reaches this check; past that, and for a `lane` or an ID over its own length, the answer is the door's `invalid_input`. With `unknown_matter`, `matter_dismissed`, `unknown_person`, `too_long`, `not_in_run` or `run_ended`, nothing of the record lands, and the message is as it was. So after `matter_dismissed` the message still waits, and can be recorded again with any outcome that does not name that matter. A new matter that lacks its `title`, `kind` or `lane`, a `lane` that is not a lane, and `person` given together with `person_name` answer `invalid_input` the same way.

   **A mail's quote.** Of a mail, `quote` takes the lesser of 120 characters and half of the body the run was handed, rounded down, counted as the other texts are. Of a mail too large to read whole, that body is what was handed over in its place. A mail handed over by reference takes 120, and so does an offer made before lengths were noted. Within one run, a mail handed over again keeps the shortest length noted, and a hand-over by reference takes none away. Each run notes its own, so a new run starts with none. A body of one character or none has a limit of 0. Such a mail is linked with `quote` left out, and its link's quote is empty. Leaving `quote` out of any other linked record answers `invalid_input`: a mail with room for one, a mail handed over by reference or offered with no length noted, a text and a call each need theirs. A text's quote and a call's take 300. The limit is checked when a record is made: a quote already on a link stays, and moving a message keeps it. It holds the quote alone. The other texts keep their own limits, and the program still cannot tell whose words they are.

   A linked record writes, in one landing: the outcome and its line of history; the matter, as [brief](../brief/CONTEXT.md#what-a-sort-writes-on-a-matter) says, which is also where the two state changes a sort may make are stated; the message's link, in force at once, with the quote, the sender's name and the message's own time; and the person, if one is proposed. A dismissed matter is never changed: the answer is `matter_dismissed`.

   **A field the person set.** A sorted field that the person has set keeps its value, and everything else of the record lands. The answer is then `owner_field`, not `recorded`: its description says the outcome was recorded, and `left` names the fields that were left as they were. A field the person set is left by rule; it is not a failed part of the change, so [rule 11](../../map/target.md#rules-every-part-keeps) holds as written: everything that lands, lands together. A field given the value it already has is not a change, and is not named.

   **A proposed person.** A person an agent names is linked as proposed, and stays unconfirmed until the person accepts. A person the person names themself is on the matter at once. `person_name` makes a new person record, unconfirmed. A person who is already on the matter is not linked twice, and one whom the person took off that matter is not proposed for it again: the answer's `person` says `proposed`, `added`, `already_on`, `removed_earlier`, `matter_full` or `none`. For `person_name`, "the same person" means a person linked to that matter whose name is exactly the same. A matter takes at most 50 people, the ones taken off it included. One more is not added: `person` says `matter_full`, and the rest of the record lands.

   The answer of a linked record carries `matter`, the matter as the record left it, `made`, `link`, `left`, `closed`, `reopened`, `person` and `person_link`.

5. **A message's history.** Every outcome a message is given adds a line to this part's history: what, the reason, who, when and in which run. A release adds a line too. No line is ever removed, so a message's earlier outcomes stay.

6. **Ending a run.** `sort_finish` ends the run named, which is the caller's own. `sort_stop` ends the run named when the caller is the person, or when the caller owns it: an agent cannot stop another's run. A run that is not used for 30 minutes ends as `timed_out`, by `diligent`, as of the moment its time ran out (step 9).

   A run keeps two times, apart. One is when its sorter last used it, which the 30 minutes are measured from, and which is never moved back. What uses a run is starting it, picking it up, `sort_next`, and a `sort_record` that records. The other is the floor of its end: the earliest moment the run may end at.

   One write notes every change to an open run: `changed`, in `src/sorting.ts`. Every landing that uses a run, or that changes what a run was offered or the outcome of something it was offered, includes it, and nothing else writes these parts of a run's row. A hand-over, a record, a message found gone and a held message sent back all go through it. It moves two things together. One is the run's count of changes, which an end rests on (step 10). The other is the floor: it is never moved back, and it is left no earlier than the moment the call began and the moment each message the landing touches was noticed. A call is dated when it began and can land later, and a hand-over can take in a message that was noticed after it began, which is why the floor is kept.

   A held message sent back is the person's act and not the sorter using the run. It moves the floor and not the last-used time, so it does not keep a quiet run open.

   A run ends at the time its end was asked for, or at its floor if that is later, and the table refuses an end before the floor. So nothing a run's receipt counts was done, or noticed, after the run's end.

   Each end gives the run its [receipt](../../contracts/CONTEXT.md#receipt), which is stored with the run and returned as stored by `sort_receipt`, so it never changes. For each account, `offered` counts the messages the run was offered: the ones handed over, the ones it could not read and the ones found gone. `left_waiting` counts those of them with no outcome at the end, expired texts with unrecorded offers included. `not_offered` counts the account's other waiting messages that were noticed by the run's end. Mail noticed after a run's end is not in its receipt. No count is ever below zero. An account with nothing in either `offered` or `not_offered` is left out. After a stop or a time-out, `sort_start` opens a new run, which is handed only what still waits.

7. **Freshness.** When a run ends, the last attempt is noted for every account that has a message noticed by the run's end, which is the same cutoff as the receipt's count of waiting mail: when, how the run ended, who owned it, and whether the account had nothing left waiting. "Last complete sort" moves for an account only when the run ends with nothing left waiting for that account: then it is the run's end time and its owner. `sort_status` returns, for each account, `waiting` and `held`, counted by [sources](../sources/CONTEXT.md), `last_mail_check` (when and by whom its mail was last checked to the end) and `last_mail_attempt` (when, by whom, what it found and whether it completed) and `look_back` (while a look back is under way, `reached`, how far back it has got, and `reaches`, the edge of its reach; otherwise none), which sources keeps, `last_complete_sort` and `last_attempt`, and the open `run`, if any. An account whose mail has been checked and that has no message yet is listed too, with nothing waiting. A `nothing_waiting` answer ends no run, so it moves nothing. The separate `lines` list gives every capture line by ID with its [last complete check-in and last try](../../contracts/CONTEXT.md#line). Both are null before a report. It leaves the `accounts` list unchanged.

8. **Held.** `held_list` returns the held messages, the longest held first, at most 100, each with its IDs, its reason, who held it, when and in which run; its description says when there are more. `held_release` sends a held message back to be sorted: it has no outcome again, and its history gains a line. If the run that held it is still open, that run has it back without an outcome, and its receipt counts it as it ends up. A release lands only on the hold it read: if the message is sent back and held again before it lands, it clashes and is made again, and the call made again reads the message as it then is and releases the newer hold by the ordinary path, with both holds in the message's history. A message that is not held, or an ID no message has, answers `not_held`.

9. **Diligent's own bookkeeping.** Three things are written by Diligent itself and are asked for by no caller: closing a run that has gone quiet, recording a message that was gone before sorting, and noting what a run was handed and when it was used. Any sorting operation closes a quiet run when it finds one, the reads `sort_status`, `sort_receipt` and `held_list` included; `sort_next`, which the door also treats as a read, does the other two. What is written never depends on anything the caller sent: the close rests on the clock and the rows, and the rest on the run, the waiting messages and what the reader answered. Each lands whole and is guarded on what was read, so two callers at once write it once. The close lands by itself, before the operation's own work, so it stands even when that call then fails or is refused, as [rule 11](../../map/target.md#rules-every-part-keeps) says. A close that clashes, because something landed between its count and its landing, is counted again and tried once more. When that second close lands, the call goes on to its own work and gives its own answer. Only a run still open and quiet after two tries stops the call. None of it adds an activity line or keeps an answer, because the [door](../operations/CONTEXT.md) writes those for a call that asks for a change, and this is not one. The rows say who: the run says it ended as `timed_out`, by `diligent`, and when, and the gone message's outcome and its line of history say `diligent`. So a Read agent can change nothing by its own choice, and a read may still cause this bookkeeping to be written. These four reads say so in the operations list, as `bookkeeping`.

10. **Arriving together.** Every write rests on what was read, and is guarded in the same landing.
    - Two records for one message: each lands only while the message still waits in the run. One is recorded. The other is made again by the [door](../operations/CONTEXT.md) and answers `not_in_run`.
    - A record and a stop: a record lands only while the run is open, and an end lands only while nothing of the run has changed since its counts were read. Whichever lands first, the other is made again: the record answers `run_ended`, or the receipt counts the record.
    - A record and the person's edit of the same matter: the record lands only while the matter is at the version read. If the person's edit landed first, the record is made again on the matter as it is, so a field the person just set is left.
    - Two callers starting: the index lets one run be written. The other is made again and answers `run_open_elsewhere`, or `resumed` for the same caller.
    - A start and a whole run by another sorter: a start that counted the waiting mail, and then lands after another sorter's run opened, sorted that mail and ended, is made again. The table under Check lists what every landing rests on.
    - An end also rests on how many messages wait, counted by sources, so a message noticed in between is never missed by a receipt. Its two counts are read one after the other. A record that lands between them changes the run, so the end is made again and counted afresh.
    - A call and the end of its run: a record, a hand-over, a finish or a stop that lands after its run ended is made again, and then finds the run it names ended, as the top of this section says.
    - A hand-over and a message noticed after it began: the hand-over takes the message into the run, and the floor of the run's end moves to when that message was noticed (step 6).
    - An end and a held message sent back: the release moves the run's count of changes, so the end is made again. It counts the message as waiting, and the run ends no earlier than the release (step 6).
    - A close of a quiet run and a record that began before its time ran out: if the record lands between the close's count and its landing, the close clashes and is counted again (step 9).
    - A hand-over and a record of a message it read: a hand-over lands only while every message it read as waiting still waits. If one was recorded while the mail was being read, nothing of the hand-over lands and it is made again, so a message that has its outcome is never handed over and never noted as unread.
    - A record of a mail and a hand-over of its words: a record lands only while the body length its quote was measured against is still the one noted. If the run was handed the body in between, the record is made again and measured against it.
    - Two records that each propose a person for one matter: each lands only while the matter has as many people as it read. The other is made again on the matter as it is.
    - A record that names a person, and that person taken off the matter: the record lands only while as many of the matter's people are in force as it read. If the person was taken off in between, it is made again and says `removed_earlier`.

11. **Inside the hosting plan's limits.** The [door](../operations/CONTEXT.md) makes a call's work again when its landing clashes, so the most one call can cost is two passes. One `sort_next` hands over at most 10 messages. Each pass reads a batch's texts in one query. At `full` it reads each mail from Gmail, one request each, and a second for a mail too large to read whole. The reader [sources](../sources/CONTEXT.md) makes for one call counts its requests across both passes together and sends at most 20, a message past them read as not reachable this time, and opens mailboxes in at most 16 queries, so at most 13 openings, each one renewal of a sign-in. So one call makes at most 33 outside requests: inside the free plan's limit of [50 outside requests for one call](https://developers.cloudflare.com/workers/platform/limits/). The same plan allows [50 database queries for one call](https://developers.cloudflare.com/d1/platform/limits/), and counts a landing as one. The counted case is one operation: a `sort_record` that links a message to an existing matter, changes two of its fields and names a person by name. It was measured on a whole request, with the tables checked and the caller identified: 10 queries on one pass, and 19 when the door ran it twice and recorded the refusal. The number of statements does not grow with the batch: handing over 10 messages writes one statement for each kind of row, and two for the messages found gone, their outcome and their mark, however many messages there are, and no statement takes more than 60 values, under the database's limit of 100. Ending a run writes one statement for each account. Proposing a person by name reads the matter's people in one query of links and one of people, however long the matter has lived, because a matter takes at most 50. Closing a quiet run takes at most nine queries of a call: three looks at the run, and two tries of three queries each. A run that is not quiet takes one look, so that is at most eight more. Three checks hold this. One counts every statement of every call of a whole sort of 10, counting each statement of a landing by itself, which is stricter than the plan counts, and fails at 50. Another is the counted case: it fails when either number differs from the ones here. The third counts a close that cannot be written, and one that lands on its first try.

12. **Who.** The [door](../operations/CONTEXT.md) records the calls that ask for a change, as its contract says. What a line names:
    - `sort_start`: `run:<id>` for `started` and `resumed`. Its other answers name nothing.
    - `sort_record`: `matter:<id>` for a linked record, `owner_field` included, and `message:<id>` for `no_action` or `held`. Every other answer names nothing.
    - `sort_finish` and `sort_stop`: `run:<id>` for `receipt`. `run_ended` names nothing.
    - `held_release`: `message:<id>` for `released`. `not_held` names nothing.
    - A refusal the door makes before the work runs, such as `not_allowed`, names nothing.

   **MCP wire size.** For the running install, the Mail parser caps sender and subject at 500 UTF-16 units each and body at 6,000. A control character accepted in all three fields costs six serialized bytes in structured content and seven in the escaped text copy. The largest mail in the fixture also has 200-character message and thread IDs, 50 label hints of 100 characters each, and the usual generated IDs and millisecond timestamp. A text's accepted content contributes up to 126,000 bytes across both forms. A mail's words contribute up to 91,000 bytes, and its bounded metadata still makes the largest mail smaller than the largest text. The largest mixed message payload therefore has nine maximum-size texts and one maximally escaped mail at the full mail handover level.

   The local whole response body, including both result representations and the protocol framing, was 1,274,635 bytes in the older protocol and 1,274,717 in the newer protocol for ten maximum-size texts. The mixed fixture was 1,249,871 and 1,249,953 bytes respectively. Two such mixed hand-overs in one older-protocol request returned 2,499,742 bytes and used 18 local D1 queries. These are measurements with short numeric JSON-RPC IDs. A longer protocol ID can increase the whole response, within the host's request-body constraint on the input. Deployed capacity is checked separately.

### Outputs

- One outcome for every source message, and its history
- Sort runs and their receipts
- The freshness numbers at the top of the Brief
- The held list, and a held message sent back

### Check

`npm test` passes, and each hard rule below has a test that fails when the rule is broken. The tests are in `test/sorting.test.ts`, which goes through a running install by the three ways in, unless another file is named: `test/overlap.test.ts` opens the parts over a test install's database so that one call can be held while another lands, and `test/quote.test.ts` goes through a running install over mail whose bodies are of exact lengths. Both use the pretend mailbox of [sources](../sources/CONTEXT.md), which is test code. Every test in those two files that starts an install ends by checking that each message's outcome and the newest line of its history agree. `test/guide.test.ts` holds the [sorting guide](../../guides/sorting.md) to the operations list.

| Hard rule | Test |
| --- | --- |
| A full sort leaves every message with exactly one outcome, and its receipt accounts for every message handed over | "a full sort leaves every message" |
| The same record twice with one request ID gives the same answer and makes one matter; the same ID with another outcome is refused | the same test |
| The body, the sender and the subject a reader returned are not kept by the program's own paths: after a full sort at `full`, the marks the pretend provider puts in each of the three are in no table, kept answer or activity line, and in nothing the program logged. What the agent wrote from them is kept: the same search finds the agent's quote and the sender's name it wrote down. [Rule 2](../../map/target.md#rules-every-part-keeps) is the rule | the same test |
| A run stopped after 3 of 8 is handed the other 5 on resume, makes no second matter, and its receipt accounts for all 8; a second agent is told a run is open and can do nothing in it | "a run stopped after 3 of 8" |
| `sort_next` hands over again what was handed over and not recorded | the same test |
| A receipt never changes once given | the same test, and "a run with no activity for 30 minutes" |
| A partial run does not move "last complete sort"; mail that arrives after a complete sort shows as waiting; held is counted apart; it moves account by account | "a run stopped after 3 of 8", "\"last complete sort\" stays honest", "a message gone before sorting" |
| A Read agent cannot start, hand over, record, finish or stop; a Prepare agent cannot do what is the person's, `held_release` included; a switched-off agent is refused | "a Read agent cannot start" |
| A quote of a long mail over 120 characters or a summary over 1,200 is refused as `too_long`, and so is each of the other eight texts over its limit; nothing is recorded | "a quote of a long mail over 120 characters" |
| A mail's quote takes the lesser of 120 characters and half of the body handed over, rounded down: one character more is refused and nothing is recorded, and of the body only its length is kept | `test/quote.test.ts`: "a quote of a mail holds at most half", "of the body a run was handed", "a refused quote is a kept answer" |
| A mail handed over by reference, or offered with no length noted, takes 120; the shortest body one run was handed holds; the person's own record has the same limit | `test/quote.test.ts`: "a mail handed over by reference", "an offer with no length saved" |
| A text's quote and a call's take 300, however short their words | `test/texts.test.ts` and `test/calls.test.ts`: the tests that link them |
| A mail handed over with a body of one character or none is linked without a quote, and the link is read and moved like any other; no other linked record may leave its quote out | `test/quote.test.ts`: "a mail whose body leaves no room", "still needs its quote"; `test/texts.test.ts` and `test/calls.test.ts`: the tests that link them |
| A record measured before the run was handed the mail's body is made again, and then refused | `test/overlap.test.ts`: "a quote measured before" |
| A field the person set is left, the rest of the record lands, and the answer and the record say `owner_field` | "what the person set stays theirs" |
| An agent's close shows in the history and one operation by the person reopens it; a later message reopens a done matter and an earlier one does not; a close needs a message later than the matter's return to the Brief; a dismissed matter is not changed | "an agent may close a matter" |
| A held message is listed with its reason, only the person releases it, and its earlier outcomes stay | "a held message is listed" |
| The held list holds at most 100, the longest held first, and says when there are more | "the held list holds at most 100" |
| A person the person took off a matter is not proposed for it again, one already on it is not proposed twice, and one the person names is on it at once | "a person the person took off a matter" |
| A message gone before sorting is recorded as no action by Diligent; one that cannot be read is left waiting, counted so, never called gone, and cannot be recorded in that run | "a message gone before sorting" |
| `sort_next` leaves no activity line and no kept answer, and refuses a request ID | the same test, "a Stop for a run that has ended", and [operations](../operations/CONTEXT.md)' `test/door.test.ts`: "the levels, request IDs and named results" |
| At `reference` only mail IDs are handed over, and a change of the level holds from the next call | "the handover level is the person's setting" |
| At `reference` a full sort makes no request to the pretend mail provider from anything an agent started | `test/overlap.test.ts`: "at the reference level" |
| A run not used for 30 minutes ends as `timed_out`, by `diligent`: a Read agent's read closes it once, with no activity line and no kept answer | "a run with no activity for 30 minutes", and `test/overlap.test.ts`: "two callers that find a run past its time" |
| Each sorting operation gives the same result from the screen, the command line and an agent connection, an agent's stop of its own run included | "each sorting operation gives the same result" |
| Each change is recorded on what it changed, and an answer that changed nothing names nothing | "each sorting change is recorded" |
| Two records for one message, a record and a stop, a record and the person's edit, and two callers starting: nothing is lost, nothing lands twice, and every answer is true | `test/overlap.test.ts`: "two records for the same message", "a record racing a stop", "a record racing the person's edit", "two agents starting at once" |
| A second record for one message is stopped by the run's own guard and by sources' guard, each alone, and for a linked record by links' index as well; the test fails only when all that stand are gone | `test/overlap.test.ts`: "two records for the same message", and for sources' guard alone [sources](../sources/CONTEXT.md)' `test/sources.test.ts`: "waiting messages come oldest first" |
| An end read before the run was handed more, or before a message was noticed, is made again and counts both | `test/overlap.test.ts`: "an end read before the run was handed more" |
| One sort batch of 10, and every call of the sort that follows, stays under 50 database queries | `test/overlap.test.ts`: "one sort batch of 10" |
| A message's outcome and the line of its history are written in one place only | `test/overlap.test.ts`: "a message's outcome and the line of its history" |
| A record lands whole or not at all: when either the outcome or its line of history cannot be written, neither is, and nothing else of the record is | `test/overlap.test.ts`: "a record lands whole or not at all" |
| The work of a call acts on the run it names and no other: a finish, a stop, a record or a hand-over that lost its run changes nothing of the run that opened after it, which is not quiet | `test/overlap.test.ts`: "a call acts on the run it names" |
| A Stop for a run that has ended stops nothing, from the screen or the command line, even when another run has opened since; a call that names no run is refused | "a Stop for a run that has ended" |
| A later landing never moves a run's last-used time backward, and a run ends no earlier than the activity its receipt counts | `test/overlap.test.ts`: "a later landing never moves a run backward" |
| Mail noticed after a run ended is not in that run's receipt, and mail noticed before is | `test/overlap.test.ts`: "mail that arrived after a run ended" |
| An end whose two counts were read either side of a record is made again, and no count is below zero | `test/overlap.test.ts`: "an end whose two counts" |
| A hand-over read before its message was recorded is made again, for a message it would have handed over and for one it would have noted as unread | `test/overlap.test.ts`: "a hand-over read before its message was recorded" |
| A close racing a reopen of the same matter: whichever lands first, the other is made again, and every answer is true | `test/overlap.test.ts`: "a close racing a reopen" |
| Proposing a person by name reads a matter's people in one query of each kind, however many links the matter has; a matter takes at most 50 people | `test/overlap.test.ts`: "proposing a person by name" |
| Two records that propose the same new person for one matter at once add one person: the other is made again and finds the person on it | `test/overlap.test.ts`: "two records that propose the same new person" |
| A person read as on a matter and taken off before the record lands: the record is made again and says `removed_earlier` | `test/overlap.test.ts`: "a person read as on a matter and taken off" |
| An account is part of a run's end only when it has a message noticed by the end: mail for a new account noticed later gets no attempt and no "last complete sort" from that end, whenever the end reads it | `test/overlap.test.ts`: "an account is part of a run's end" |
| A time-out is written apart from the call that found it, and stands when that call fails | `test/overlap.test.ts`: "a time-out is written apart" |
| A call the door runs twice stays inside the limits: a hand-over makes at most 20 reads of the provider, and the counted record makes the 10 and 19 queries step 11 states | `test/overlap.test.ts`: "a call the door runs twice" |
| A hand-over that began before a message was noticed takes it into the run, and the run then ends no earlier than the message was noticed | `test/overlap.test.ts`: "a hand-over that began before a message was noticed" |
| A held message sent back while a finish waits: the finish is counted again, and the run ends no earlier than the release | `test/overlap.test.ts`: "a held message sent back while a finish waits" |
| A held message sent back does not keep a quiet run open: the run times out 30 minutes after its sorter last used it | `test/overlap.test.ts`: "a held message sent back does not keep a quiet run alive" |
| A release lands only on the hold it read, even when two holds have one recorded time: a release that waits, before it lands or between its two reads, while the message is sent back, sorted and held again, clashes and is made again, and then releases the newer hold, with both holds in the history | `test/overlap.test.ts`: "a release that waits" |
| Every operation in the operations list is called, and each one that changes what a run was offered, or a message's outcome, moves the open run's count of changes and the floor of its end together | `test/overlap.test.ts`: "every operation that changes what a run was offered" |
| One write notes a change to an open run, and the table refuses a run that ends before its floor | `test/overlap.test.ts`: "one write notes a change to an open run" |
| A time-out that lands on its second try: the call goes on to its own work and gives its own answer, and one time-out is stored | `test/overlap.test.ts`: "a time-out that lands on its second try" |
| The close of a quiet run takes at most nine queries: three looks at the run and two tries of three. A close that lands on its first try takes five | `test/overlap.test.ts`: "the close of a quiet run takes at most nine queries" |
| A start whose count of waiting mail went stale is made again: after another sorter sorted everything and finished it opens no run, and after one that sorted some it opens a run with the count as it then is | `test/overlap.test.ts`: "a start whose count of waiting mail went stale" |

**Every landing.** Each landing this part hands to the door or makes by itself: what it writes, the read in the same call that it rests on, and the guard that makes it clash when that read has gone stale. A landing that clashes is made again: by the [door](../operations/CONTEXT.md), or for the close of a quiet run by this part (step 9). Each guard is a write in the landing itself, made with [store](../store/CONTEXT.md)'s `stillTrue`, unless the row says it is an index.

| Landing | What it writes | The read it rests on | The guard |
| --- | --- | --- | --- |
| `sort_start`, a new run | The run's row | No run is open | The index that lets one run be open |
| | | How many messages wait | `stillWaiting` on that count |
| `sort_start`, picked up | That the run was used (`changed`) | The caller's run is open | `stillOpen` on the run |
| `sort_next`, messages | The offers: handed over, left unread, found gone. For a gone message, its outcome and its line of history. The run's list of unread accounts. `changed` | The run is open, with its list of unread accounts | A guard on the run being open with that same list |
| | | The messages read as waiting | `stillWaitingThese` on those messages |
| | | The handover level | None. A change of the level holds from the next call (step 3), so a call keeps the level it read |
| | | What the mail reader answered | None. It is not in the database |
| | | The texts handed over | Sources holds all of them unexpired in the last statement of the landing |
| | | A text is to be marked gone | The run has no unrecorded offer for it. A racing first offer makes this landing retry |
| `sort_next`, nothing left | `changed` | The run is open | `stillOpen` on the run. That no message waited is in the answer, and in no write |
| `sort_record`, any outcome | The message's outcome and its line of history. The offer's outcome. `changed` | The run is open | `stillOpen` on the run |
| | | The offer is in the run, with no outcome, was not left unread, and notes the body length a quote was measured against | A guard on that offer |
| | | The message has no outcome | The guard in sources' `outcomeWrites` |
| `sort_record`, linked, as well | The matter, new or changed, and its history. The message's link. A person, and a person's link | The matter as read: its fields, its state and what the person set | The matter's version, in brief's `sortedMatter`. A new matter was not read |
| | | The matter's person links, and which of them are in force | `stillPersonLinks` on how many there are and on how many are in force. A link's state changes from in force to removed and never back, so the two numbers hold which are in force |
| | | That a person named by ID is on record, and the names of the people on the matter | None. No operation removes a person or changes a person's name |
| | | Nothing more is read for the link | The index that keeps a message in force once stands behind the guards on the message |
| `sort_finish`, `sort_stop`, and the close of a quiet run | The run's end and its receipt. Freshness for each account | The run: that it is open, its floor, and when it was last used | A guard on the run being open at the count of changes that was read. Every use of the run moves that count |
| | | What the run was offered, and how each ended | The same guard. Every change to an offer moves that count (step 6) |
| | | How many messages waited, of those noticed by the end | `stillWaiting` on that count, as of the end |
| | | Which accounts have a message noticed by the end: freshness is written for these | None of its own. The read and the landing use the one cutoff, so a message noticed after the end is in neither. A message noticed by the end that arrives in between waits, and so moves the count above |
| `held_release` | The message back to waiting, and its line of history. The open run's offer of it. `changed` on whichever run is open | The message is held, and which hold it is: the newest line of its history, read before the message | A guard that the newest line of the message's history is still the one read. Every outcome and every release adds a line in the same landing, and no line's ID is used twice, so no two holds share one, whatever their times. With it, the guard in sources' `releaseWrites`: still held |
| | | No run is read | None is needed. The two writes that touch a run name whichever run is open when they land |

A call that answers with no write lands nothing of this part: `run_open_elsewhere`, `nothing_waiting`, `run_ended`, `not_in_run`, `unknown_matter`, `matter_dismissed`, `unknown_person`, `too_long`, `not_held`, and the reads `sort_status`, `sort_receipt` and `held_list`.

## Calls slice V1: completed transcripts

When a call's first transcript arrives after `no_action`, the completion gives it no current outcome and records `released` by `diligent` in its history. A completed revision removes a stale waiting offer from the open run, so the sorter fetches the new revision before recording. A released held call also needs a fresh offer. Completed transcripts leave linked and held outcomes in force. Ended run receipts keep the outcomes they counted. An open run's floor and change count move when a transcript changes its pending work, without counting it as the sorter using the run.

## Still to come in piece one (draft)

Draft. Real mail is here: the reader of [sources](../sources/CONTEXT.md) reads each message from Gmail through [connections](../connections/CONTEXT.md), and `sort_status` gives each account's last mail check. A scheduled clean-out of old runs and unlinked messages is [store](../store/CONTEXT.md)'s. The [target map](../../map/target.md#rules-that-belong-to-one-part) is the plan.

### Open

- No operation shows a message's earlier outcomes once it is no longer held. They are kept.
- A run that found more than 50 accounts unreadable could not ask sources for the rest, and `sort_next` would answer `unavailable`. No test reaches that.
- A run times out when a sorting operation next looks, because nothing runs on a schedule yet. Until then a quiet run still reads as open in the database, though no operation treats it so.
- A record made on its second pass keeps the time its call began, as the [door](../operations/CONTEXT.md) gives the time once per call.
- Counted as characters divided by four, this contract with its references and working files is about 35,000 tokens, far above the 8,000-token guide for one read, because it reads five other contracts whole. Without the working files it is about 22,800. Its own text is about 9,900.
