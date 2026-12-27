---
build_step: 1
status: draft
consumes: ["../store/CONTEXT.md", "../connections/CONTEXT.md", "../access/CONTEXT.md", "../../contracts/CONTEXT.md#reading", "../../contracts/CONTEXT.md#source-message", "../../contracts/CONTEXT.md#line", "../../contracts/CONTEXT.md#kept-words", "../../contracts/CONTEXT.md#brief-line", "../../contracts/CONTEXT.md#who-did-it", "../../contracts/CONTEXT.md#work"]
produces: ["The list of source messages", "The reader a running install has", "Each account's mail check: its bookmark, its last complete check, its last try and its look back under way", "`mail_check`, and the schedule's mail check", "`source_open`", "Whether each message can still be found at its source", "Where each message came from", "`mail_labels`, `mail_changes`, `mail_list` and `thread_get`", "`attachment_get`", "Exact revocable Mail attachment permissions for named agents", "The mail of one account in a list of conversations", "`mail_change`", "Capture lines, `line_list` and `line_set`", "Kept text words and per-device daily text counts", "`text_add` and guarded text hand-overs", "Scheduled removal of expired inbound SMS and MMS bodies", "`capture_report`, `capture_status` and line freshness", "`text_threads` and `text_thread`", "`call_add`, `call_words_add` and guarded call hand-overs", "`call_list` and `call_get`"]
---
# sources — What exists at each source

One job: say what exists at each source.

## What it owns

The list of source messages, each account's mail check, capture lines, kept text and call words, staged transcript parts and daily text counts.
It also keeps each line's latest capture report and last complete check-in.

## What it never does

It never holds a Google sign-in, and it never decides an outcome. Its source message table has no place for words. Kept words are in their own table with a one-year return deadline.

## Texts and calls slice S3a: a text comes in

### Inputs

- Working: `src/lines.ts`, `src/text-add.ts`
- Reference: [Line](../../contracts/CONTEXT.md#line)
- Reference: [Kept words](../../contracts/CONTEXT.md#kept-words)

### Process

Sources supplies access with the insert, lookup and landing guard for a device's line. Pairing starts with the device name as the label and no reported number. The stored device binding is unique and fixed, even after device removal. Pairing again keeps the line. The public `line_list` (Read) returns only each line's ID, label and number. The public `line_set` (You) changes a line's label, takes a request ID and answers `changed` with the line or `unknown_line`. A device may call neither.

S3b serves `text_add` at the operation address and in the shared CLI and tool catalog. The person or a device with its `texts` door on may call it. A device is limited to its own line.

1. The door checks standing and input. The work checks field form and then checks the line exists and is the device's own, or exists for the person. The age check follows, then the check for a date more than five minutes ahead, the repeat check, and the daily limits. A feeder starts with `texts` off and follows the same rules once the person opens that door.
2. A text's identity is its line, `sms` or `mms`, and the phone's ID, compared bytewise. For a fresh request against that identity, `already_have` means the unexpired stored fields match, thread included. A difference, unavailable words, or a device comparing against another intake origin yields `id_in_use`. Both results leave the existing text and quota alone. A matching request ID is a replay of the receipt, with the device's line and standing held at the landing that gives it. If current access withholds that reply, the kept answer stays and no rows are written. An ordinary fresh refusal still follows the door's activity and last-seen rules.
3. An add lands the waiting source message, kept words, any device count, activity and kept answer together. The source insert is plain so a racing duplicate rolls back. The words row names its message with a unique foreign key. It is the only row with `with`, `sender` and `words`. Its immutable `by` is `device:<id>` for a device add, and `you` for a person's add even on a device's line. Person adds do not use the device's quota. A command-line add is for made-up words because shell history can keep its arguments.
4. The add's one database clock reading is the inserted message's `noticed_at`. It controls the 365-day age check, five-minute allowance, UTC day and expiry, all with UTC times in millisecond form. The original event time is preserved even when it is ahead. A decision read before a landing must still hold. A repeat that compares words holds their expiry in its landing's final statement. A fresh refusal for unknown line, a date ahead, or a daily limit is not kept, so the same request can be retried. A device's refusals, `unknown_line`, `too_old`, `dated_ahead`, `id_in_use` and `limit_reached`, are held to its daily refusal bound in the [door contract](../operations/CONTEXT.md). Past it, a `too_old` or `id_in_use` answer is not kept: it says so with `answer_kept: false`, and the same request ID sent again is evaluated again. `already_have` is not a refusal and is not bounded.
5. The proposed daily limits for each device are 1,000 texts and 3,000,000 stored UTF-8 bytes of `with`, `sender` and normalized `words` per UTC day. An accepted empty text with an attachment counts as one. The count and update use the same day. When both limits would be passed, `texts` is named first. The transport still limits the entire body to 65,536 bytes.

If the host reports `unavailable`, the add may already have landed. Retry with the same request ID and checked input to recover the receipt or run afresh. Live phone capture has the refusal-write and deployed capacity gates in [issue #129](https://github.com/diligent-communications/diligent-communications/issues/129).

### Outputs

- Capture lines, `line_list` and `line_set`
- Kept text words and per-device daily text counts

### Check

`test/text-add.test.ts` covers the test door and running catalog, pairing and upgrade, device and line standing, request scope, comparison, UTC cutoffs and daily limits, transaction rollback, body size and a marker search after each test.

## Texts and calls slice S3b: hand-over and Source

- `waitingMessages` skips texts the run already holds unrecorded when their words are unavailable. The skip happens before the batch limit. `textHandovers` reads one batch in one query with the database clock. It gives sorting `with`, `sender`, `direction`, `words` and `attachments` only. The last statement of the hand-over holds every text it gives as still available, with `remove_after` strictly later than the database clock. A clash retries through the door.
- `source_open` at Read can give `open_this` with `/#/texts/<line>/<message>` from a landing that holds the same final guard. When the text's words have expired or are missing, it answers `gone` and marks it gone once. This changes no offer or outcome. An unknown message still answers `unknown_message`. The Gmail handover setting applies to mail.
- `linkedSources` gives `yes` or `gone` in one query. For a text it checks the words and the database clock, as well as the gone mark. A matter can say its source is gone before anyone presses Source.
- [Sorting's running-install tests](../sorting/test/texts.test.ts) exercise the wire answer, first offer, expiry, the late record and the full request count. The log has no text content.

### Outputs

- `text_add` and guarded text hand-overs

## Texts slice S4 — Remove expired inbound bodies

The [Host schedule](../host/CONTEXT.md) gives `pruneInboundTexts` the daily UTC cutoff. In one statement it clears only `sources_words.words` for up to 100 inbound text rows with `remove_after` at or before the cutoff and the database clock. SMS and MMS use the same words field. The source kind check limits the update to texts.

The partial index orders nonempty inbound bodies with no transcript producer by deadline and source ID. A transcript with words has a producer. Cleared rows leave the index, so the next wake starts at the oldest remaining eligible row across all lines. Existing read guards still apply at the precise expiry. Source IDs, capture metadata, Brief links and quotes, sorting offers, and intake receipts and counts stay available under their existing rules.

### Outputs

- Scheduled removal of expired inbound SMS and MMS bodies

### Check

[Host retention tests](../host/test/text-retention.test.ts) exercise the sweep and its query plan on a seeded previous schema. [Sorting tests](../sorting/test/texts.test.ts) exercise the sweep around a pre-expiry offer and a linked matter on a fresh install. A synthetic body marker appears in `sources_words` alone and disappears from the live database after the sweep. The source phone and [historical Host restores](../../map/target.md#what-is-stored-and-for-how-long) can still hold the original.

## Calls slice V1: a call comes in

### Inputs

- Working: `src/call-add.ts`, `src/sources.ts`
- Reference: [Kept words](../../contracts/CONTEXT.md#kept-words)

This is V1 in [the approved slices](https://github.com/diligent-communications/diligent-communications/issues/105).

### Process

1. `call_add` takes a request ID, line, provider ID, UTC event time and direction. `via` can mark a missed call or voicemail. `with` can name the reported other party. `words` and `words_by` can supply a complete transcript together. A call is identified by its line and provider ID, apart from texts and mail. The [capture door](../operations/CONTEXT.md) accepts the signed-in person or a paired device with Calls on. A device can act on its own line only and cannot update a call the person added. The person's access spans all lines. The intake accepts no audio or attachments.
2. A new call starts waiting with one source ID and its reported metadata in the kept-words row. An inline transcript starts at revision 1. A call without words starts at revision 0. An add against an existing unexpired ID answers `already_have` if the available fields agree, including the current transcript if supplied, or `id_in_use` if they differ or are unavailable. A call at least 365 days old is refused, as is one more than five minutes ahead of the database clock. The expiry is 365 days after the earlier of event time and storage. No transcript update extends it.
3. `call_words_add` takes the same line and provider ID, a request ID, the next revision number, a part number from 1 to 8, `last`, `words` and `words_by`. The first part starts at 1. The caller and `words_by` stay the same within a staged revision. Parts are joined directly, including any whitespace sent at the join, up to 20,000 UTF-16 units after input normalization. Incomplete parts are unavailable to every read. The last part publishes the whole revision, replaces the previous words when there were any, and clears the stage in the same landing. The [sorting contract](../sorting/CONTEXT.md) describes what a completed revision changes on the Brief path.
4. A same-request replay returns the original receipt, subject to current access. Receipts contain IDs and result fields. An identical staged part on a fresh request is `already_have`, as is a revision number that is already current. An earlier or skipped revision, different part under the same staged part number, or gap answers `out_of_order`. The same request can be retried after an order refusal. If a stage expires, restart at part 1 with fresh request IDs from that revision. A retained receipt for a staged part only confirms the original landing.
5. Staged parts expire at the earlier of seven days from part 1 and the call's expiry. Each read of the whole call holds both the revision and unexpired words in the last statement of its landing. The existing schedule removes expired call words and stages in batches of up to 100 each. After expiry the call's source ID, deduplication identity, revision and sorting history stay. The current operation catalog names the inputs and results.

The companion marks a trusted automatic attempt only after its consent, destination, paired-line and watermark checks. Sources can record automatic acceptance only on the first canonical voicemail insert through the [host's marked feeder request](../host/CONTEXT.md#the-running-program-complete-for-slices-1-to-4c). A marked inline transcript completes both at insertion. A later first transcript completes the proof only for an automatically accepted voicemail and when every landed part of that first revision was marked. The source evidence lands with the source, activity and kept request answer. Replays, duplicates, manual or unknown first acceptances, partial transcripts and replacements do not add proof. There is no proof backfill.

### Outputs

- `call_add`, `call_words_add` and guarded call hand-overs

### Check

[Running-install Calls tests](../sorting/test/calls.test.ts) exercise the Calls door, sequential parts, retries, expiry, the sorting agent's hand-over and its linked matter.

## Calls slice V2: read the original

### Inputs

- Working: `src/call-add.ts`, `src/call-read.ts`, `src/operations.ts`
- Reference: [Kept words](../../contracts/CONTEXT.md#kept-words)

### Process

1. A call keeps its reported direction when it has one. `call_add` uses `unknown` when direction is absent. The optional reported number and length are kept for the call view. An owner importing a transcript may omit both line and provider ID. The owner supplies words, an event time and a request ID. The request ID identifies this call on the reserved manual line, and that line has no Capture or Texts entry. The same receipt, expiry, sorting and transcript revision rules apply. A paired device still supplies its own line and a provider ID.
2. `call_list` (Prepare) returns 30 retained calls at a time in descending event-time and source-ID order, with a preview of at most 200 characters. `call_get` (Prepare) reads the requested call by its exact source ID, with the whole current transcript and what produced it. Given a checked revision, a different retained revision answers `revision_changed` without words. Both can show an existing linked Brief matter. The retained revision and expiry must still hold at the end of the read.
3. `source_open` (Read) answers with `/#/calls/<message>?revision=<revision>` only while the exact call and its checked revision remain available. It gives no words. It returns `gone` if the call's kept data have expired and preserves the existing link and Brief summary or quote. `call_get` independently checks access and expiry when that address opens.

### Outputs

- `call_list` and `call_get`

### Check

[Running-install Calls tests](../sorting/test/calls.test.ts) check direction, retention, the Brief link, access, manual transcripts and upgrades from V1.

## Capture health (S5)

### Inputs

- Working: `src/capture-health.ts`
- Reference: [Access](../access/CONTEXT.md)
- Reference: [Line freshness](../../contracts/CONTEXT.md#line)

### Process

| Operation | Input | Level | Named results |
| --- | --- | --- | --- |
| `capture_report` | `app_version`, `queue`, `repaired`; UTC `oldest_unsent_at` for a nonempty queue, optional UTC `newest_text_at` and `newest_call_at`. Optional phone facts are `sms_permission`, `call_log_permission`, `battery` and `standby`. The person gives `device`. A device omits it and a paired phone may give `number`. | You or a device | `noted` with server `now`, `kept_days` for texts and current `doors`; `unknown_device` |
| `capture_status` | none | Read | `status` with `lines`, including the configured Texts and Calls `feeds` for each line |

Only the signed-in person also receives `automatic_direct_voicemail` with the installation-wide counts `accepted` and `transcript_completed`. These counts contain no call or device identifiers, transcript data or provider fields.

1. **Report.** A device can check in with every payload door closed. It reports only for its fixed line. A report by the person names an existing device that is still on and is attributed to `you`. Only a report from the bound phone can set the line's display number. Leaving it out preserves the old number. The number is kept only with the line and is never used as identity.
2. **Landing.** The device, doors, line binding and caller standing must still hold when the report lands. An accepted report uses the database clock to update the last try. An empty queue also updates the last complete check-in. These times track receipt and do not prove coverage or sender order. `capture_report` takes no request ID, keeps no answer and has no activity line. A refusal makes no report or number change. Access last seen follows its own rules. Report data, message content and credentials stay out of logs.
3. **Status.** Each line is present even without a report or after a device is removed. It carries line freshness, latest report metadata and reported newest text and call times, and the separate newest stored text and call times. Removed or switched-off devices are `off`. A device awaiting pairing is `never_paired`. A paired device with both Texts and Calls closed is `off`. For other devices, no report or at least three hours since receipt is `silent`, followed in order by `no_permission`, `held_back`, `behind` and `fresh`. Permission and battery checks apply only to phones. Permission checks apply to enabled doors. The three-hour cutoff is provisional. Both health reads cover the existing unpaged set of lines.

### Outputs

- `capture_report`, `capture_status` and line freshness

### Check

- `test/capture-health.test.ts` checks state, timing, refusals, standing and migration. [Sorting's running-install tests](../sorting/test/texts.test.ts) check the served tools and whole mixed MCP answers.
- Real-phone intake still needs [issue #129](https://github.com/diligent-communications/diligent-communications/issues/129) and the separate deployed-capacity check.

## Reading texts back (S6)

### Inputs

- Working: `src/text-read.ts`, `src/sources.ts`
- Reference: [Kept words](../../contracts/CONTEXT.md#kept-words)
- Reference: [Line](../../contracts/CONTEXT.md#line)

### Process

| Operation | Input | Level | Named results |
| --- | --- | --- | --- |
| `text_threads` | Optional `line`, `search` (1 to 200 characters), `page` as `next` gave, and `size` (1 to 50, 25 unless given) | Prepare | `listed` with `conversations` and `next` |
| `text_thread` | `line`, exactly one of `thread` and `message`, optional `page` as `next` gave, and `size` (1 to 50, 50 unless given) | Prepare | `thread` with `line`, `thread`, `texts` and `next`; `unknown_thread` |

1. **What a conversation is.** A line's texts that share the phone's thread ID. A text the phone gave no thread is a conversation of its own. `text_thread` finds a conversation by its thread, or by `message`, the ID of a kept text in it on that line. A line, thread or text this caller cannot see kept answers `unknown_thread`.
2. **The list.** Each conversation is shown by its newest kept text: `line`, `thread`, `message`, `happened_at`, `direction`, `with`, `sender`, the first 200 characters of its `words`, `words_cut`, and `attachments`. Conversations come newest first by that text's time, then its ID. With `search`, only texts whose words, party or sender hold the search count, and each conversation is shown by its newest such text. The search matches the characters as written, `%`, `_` and `\` included, and letters A to Z in either case, as SQLite's `LIKE` does. It reads every kept text in scope: there is no word index.
3. **One conversation.** Its texts whole, with `message`, `happened_at`, `direction`, `with`, `sender`, `words` and `attachments`. The newest page comes first, and each page lists its texts oldest first. A page holds at most `size` texts and stops before the stored UTF-8 bytes of party, sender and words of the texts before it reach 200,000, so it always holds at least one. A page with no older texts left has `next` empty.
4. **Pages.** `next` is the time and ID of the last row given, and holds no words. A later page takes the rows older than it. A text that arrives meanwhile moves its conversation to the top of the first page, which a caller reads again.
5. **The year.** Every query selects only texts that are not marked gone and whose `remove_after` is still after the database clock, the hand-over's own predicate. Every answer that shows a text ends its landing with `stillReturnableTexts` for each text it shows, the same final guard as the hand-over and `source_open`. A clash runs the read again on the texts as they then are, so a text that reaches its cutoff between the read and the landing is left out. An answer with nothing to show writes no guard.
6. **Levels and callers.** Both are reads at Prepare, as `sort_next` is, since they carry a text's words. The handover level is about mail and does not apply. An agent at Read answers `not_allowed`, and so does a capture device, which reads nothing. Neither takes a request ID, keeps an answer or leaves an activity line. Neither writes anything but the guard.
7. **Bounds of one call.** One query for a list or a search. Two for a conversation named by `message`, one otherwise. The index `sources_text_threads` on a text's line, thread, time and ID lets a conversation page read its own rows in order. A list or a search reads every kept text in its scope.

### Outputs

- `text_threads` and `text_thread`

### Check

- `test/text-read.test.ts` runs a test install with made-up texts through the screen, the command line, an agent at Prepare and at Read, a paired phone and no sign-in. It checks the grouping and order, the preview's cut at a whole character, pages, search with its marks, a conversation by thread and by text, the byte budget, unknown and invalid input, and that a text past its year or marked gone is in no list, search or conversation. It also checks that a read leaves no line or kept answer and logs no words.
- [Sorting's running-install tests](../sorting/test/texts.test.ts) check the final guard at a millisecond before the cutoff, at the cutoff, and read before and landed at it. They also serve the two reads in one MCP request beside `thread_get`, `sort_next`, `source_open` and `capture_status`, and in the newer form one by one. They measure the largest pages.
- Measured locally on made-up texts of the largest size: 50 conversations made one 405,095-byte MCP answer from 4 D1 queries, reading 383 rows of 56 kept texts. A search of the same 56 texts was about the same size. A conversation page of four such texts made a 506,471-byte answer and read 48 rows. A typical small read was about 1,100 bytes and 4 queries. These are local measurements, not deployed capacity.

### Open

- A list or a search reads every kept text in its scope, so its rows read grow with the texts kept, up to a year of them. How that fits a deployed install's daily rows is not measured here.
- Search does not fold case beyond A to Z, does not match a number written another way, and has no word index. The number normaliser comes with people's numbers (S8).
- The Texts tab (S7) shows these reads, and marks a text that is on the Brief from links. Neither read says which matter a text is on.

## Slice 3: what sorting reads (complete)

This slice writes the smallest part of this folder that [sorting](../sorting/CONTEXT.md) needs: the list of source messages, and the place a reader fills. Slice 4b below builds noticing new mail behind this seam, without changing what sorting calls.

### Inputs

- Working: `src/sources.ts`
- Reference: [store](../store/CONTEXT.md)
- Reference: [Source message](../../contracts/CONTEXT.md#source-message)
- Reference: [Reading](../../contracts/CONTEXT.md#reading)
- Reference: [Who did it](../../contracts/CONTEXT.md#who-did-it)
- Reference: [Work](../../contracts/CONTEXT.md#work)

### Process

1. **Rows.** Every source message is one row of one table, in the [Source message](../../contracts/CONTEXT.md#source-message) shape, with a column for each of its fields and no other. So the table has nowhere to put a subject, a sender or a body. It refuses a space in a provider's ID, a thread's ID or the label IDs, and anything over their limits, so none of them can hold a sentence. It refuses a reason over its limit, and an outcome that does not say who, when and in which run. The step holds those limits written out. A message is in the table once: its kind, its account and the provider's ID together are unique.
2. **Noticing.** `noticeWrite` makes the write for one message that waits to be sorted. It refuses anything that is not exactly a source message, and one that already names an outcome. A message the table already has is not added again. Both times are written the one way a time sorts as text. The tests' pretend mailbox calls it, and so does the mail check below.
3. **Reads sorting uses.** `waitingMessages` gives the messages with no outcome, oldest first, at most the number asked for, leaving out the accounts named, at most 50 of them. `countsByAccount` gives, for each account that has a message, how many wait and how many are held. Given a time, it looks only at the messages noticed by then: so an account whose first message was noticed later is not in its answer. `heldMessages` gives the held ones, the longest held first. `messageById` gives one. Each is one query.
4. **Writes sorting uses.** This part never decides an outcome: only [sorting](../sorting/CONTEXT.md) calls these, and it writes the line of its own history in the same landing.
   - `outcomeWrites` gives one waiting message its outcome: what, the reason, who, when and in which run. It lands only while the message still waits, so two outcomes for one message never both land.
   - `goneWrites` gives waiting messages found gone the outcome named, and marks gone those not marked already, in three statements however many there are, at most 50. So a message `source_open` marked gone first is given its outcome and its line of history once, and its mark is not written again. It lands only while every one of them still waits.
   - `releaseWrites` sends a held message back to wait, only while it is still held. Which hold was read is for [sorting](../sorting/CONTEXT.md#check) to guard: its table of every landing names the guard.
   - `stillWaiting` makes a landing clash unless exactly that many messages still wait or, given a time, that many of the ones noticed by then.
   - `stillWaitingThese` makes a landing clash unless every one of the messages named still waits, at most 50 of them. `goneWrites` rests on it.

   The first two refuse, before anything is written, an outcome whose reason does not fit it or that does not say who and in which run.
5. **The reader.** A [reader](../../contracts/CONTEXT.md#reading) reads one mail's words at its source. Sorting reads texts through the S3b seam above. This part offers `noReaderYet`, which answers `not_reachable` for every message, for parts opened with no way to reach a mailbox, as some tests open them: nothing can be read, which is never the same as gone. The reader a running install has is slice 4c's, and the [host](../host/CONTEXT.md) names it.
6. **The pretend mailbox** is test code, in `test/helpers/`. `pretend-mails.ts` holds made-up mail and a pretend mail provider, a reader that has those mails: a message it does not have is gone, and one account cannot be reached. Every pretend mail carries one marker sentence deep in its body. `pretend-mailbox.ts` notices pretend mail in a test install by writing rows straight into its database with `noticeWrite`. `pretend-entry.ts` is the test-only entry file the host contract speaks of, with the pretend provider as its reader. None of them adds an operation, a route or a door, and no program code imports them.

### Outputs

- The list of source messages
- The reader a running install has

### Check

`npm test` passes, and each hard rule below has a test in `test/sources.test.ts` that fails when the rule is broken.

| Hard rule | Test |
| --- | --- |
| A source message's row has a column for each of its fields and no other, and what is written holds none of a mail's words | "a source message is kept as IDs" |
| A message is noticed once | the same test |
| A noticed message is refused unless it is exactly a source message with no outcome | "a noticed message is refused" |
| The table itself refuses a sentence where an ID belongs, an over-long ID, label list or reason, and an outcome that does not say who, when and in which run | the same test |
| Waiting messages come oldest first, and the accounts named are left out | "waiting messages come oldest first" |
| An outcome is given only to a message that still waits; gone lands only while every message it read still waits, and a release only while the message is held; a count is kept true, and a count as of a time holds only the messages, and so only the accounts, noticed by then; a write that rests on the messages named clashes when one of them has its outcome | the same test |
| The real entry's reader is the Gmail reader, fixed in code, and no setting, variable or header can choose another: one place in `worker.ts` chooses it and hands it to `partsWork`, which hands it to sorting unchanged; what `worker.ts` reads of a request and of its settings is a fixed list, and `parts.ts` reads neither; no program code names the pretend mailbox or imports from a test folder | "the real entry's reader is the Gmail reader" |
| On a real install with no mailbox connected a message cannot be read, which is never the same as gone, and it stays waiting | the same test |

## Slice 4b: noticing new mail (complete)

This slice notices new mail in each connected mailbox, by the person's `mail_check` and on the schedule, against a pretend Gmail. It reads no message's words: slice 4c does.

### Inputs

- Working: `src/mail-check.ts`, `src/operations.ts`, `src/sources.ts`
- Reference: [connections](../connections/CONTEXT.md)
- Reference: [Source message](../../contracts/CONTEXT.md#source-message)
- Reference: [Who did it](../../contracts/CONTEXT.md#who-did-it)

### Process

1. **Each account's mail check** is one row of `sources_mail_checks`: the bookmark, which is Gmail's history ID up to which everything is noticed, and when it was known good; the later pass under way, with the history ID it will end at and when that was read, the page token of its page under way, the IDs it set aside on that page, and its page size; the look back under way, if one is, with its reach, the page token of its listing's page under way, the IDs set aside on that page, whether this listing has noticed anything, its page size, how far back it has got, the IDs it has set aside, the bookmark its listing is watched from, whether a shift was seen, and which of four states it is in (step 7); the last complete check, when and by whom; the last try, when, by whom, its result and whether it completed; when the account last took a turn; and the claim. This part never sees a sign-in: every request to Gmail goes through [connections](../connections/CONTEXT.md)' `openMailbox`.
2. **`mail_check`** is the person's (level You), so an agent is refused it on its connection. Input: `account`, the ID of one mailbox, or none for every mailbox that is not disconnected. It takes no request ID and keeps no answer: each account's check lands by itself, apart from the door, so a kept answer could disagree with the work, and a check is safe to repeat by itself, since a message is noticed once and one check of an account runs at a time. Each call gets its own answer and its own activity line. It answers `checked` with `entries`, one for each account it looked at, each with `account`, `result`, `noticed` (how many messages it noticed), `complete` and `wait_seconds`. `complete` says whether the later pass reached its end; a look back still under way does not keep it from completing. A named account that does not exist answers `unknown_account`. An entry's result is one of: `checked`; `needs_sign_in`; `setup_refused`; `unreadable`; `not_reachable`; `refused_address`; `rate_limited`, with the wait Gmail asked for, or none; `domain_policy`; `already_checking`; `later`, a mailbox not checked this time; and `disconnected`. Each description says what was found and nothing more: advice is the screen's.
3. **Turns.** A mailbox that needs sign-in, or a named one that is disconnected, is answered from what is known, with no request and no turn. Only the mailboxes that will be asked of Gmail take turns: the one that least recently took a turn first, then by account ID, as many as each can be given at least four requests and eight queries, which is four in one call. The others answer `later`. The claim records when the account took its turn, so every one that had a turn goes behind the ones answered `later`, a mailbox whose opening threw and which recorded no try included. A mailbox that has never taken a turn goes first. That time only orders turns: it is no result, so it needs no connection version.
4. **The claim.** Before any request, one statement takes the account: only when it has no claim, or its claim has run out. The same statement records when the account took its turn. It returns the row as it was claimed, which is the read the check rests on. A claim is a new random ID each time, good for five minutes from when it was taken. When it runs out is written, and judged, by the database's own time alone, never by a time the Worker read: so whether it has run out never rests on two clocks agreeing, nor on how long a statement took to reach the database. A second check of the account while the claim holds, by the person or the schedule, answers `already_checking` and sends nothing. A check sends no request once four minutes have passed since its claim. Its last landing gives the claim up. A check that died is let go when its claim runs out.
5. **New mail first.** A first check takes the mailbox's history ID from its profile: that is the bookmark from then on, and a look back starts. Every turn then does the later pass first, what arrived since the bookmark, and spends what is left of its share on the look back. "Mail last checked" moves when the later pass completes, whether or not a look back is under way.
6. **The later pass** asks for the history since the bookmark, 15 records a page, with each record's ID: the messages added, the messages deleted, and the labels added to and removed from messages. Gmail's [history page](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.history/list) names the four types, `messageAdded`, `messageDeleted`, `labelAdded` and `labelRemoved`, and says of a deleted message: "Messages deleted (not Trashed) from the mailbox in this history record". Added messages are noticed, and so is a message freed of `SPAM` or `TRASH`: Gmail's history gives `labelsRemoved`, "Labels removed from messages in this history record", each with its message and "Label IDs removed from the message". A record that removes `SPAM` or `TRASH` names an entry the pass treats as one added, always, whether or not a look back is under way, and whatever the message's date, since the person put it back: the same end, requests and progress rules apply, so a restore past one pass's end is read by the next pass from the bookmark. No page promises how soon the history shows a change. The deletions and the `SPAM` and `TRASH` labels added watch the look back's listing (step 7). It fixes the history ID it will end at when its first page is read, and the time read just before asking for that page, and keeps between calls its page token and the IDs it set aside on that page. A page read again is walked whole, and what is done is known by each message's ID, never by its place: Gmail promises the records' order, but not the order of the messages inside one. Each message an entry names that is not yet noticed, not set aside on that page and not met earlier in the same call is asked for; one not noticed, because it carries a left-out label (step 8) or is gone, is set aside on the page. Gmail gives the records "in chronological order (increasing historyId)", so the first record whose ID is above the end the pass fixed ends the pass, whatever that record names, an ordinary label change included: the rest of that page, and its next page, are left for the next pass, which starts after the end, and so are the changes in those records. IDs are compared by size only, as numbers, because Gmail says they "are not contiguous with random gaps in between valid IDs". A record whose ID is missing or not digits counts as inside the end. When the last page is done, or a record past the end is met, the bookmark moves to the end it fixed, the time read before that first page becomes the time the bookmark was known good and "mail last checked", and the pass completes: no later time is claimed for either. A first check's profile gives a bookmark the same way, with the time read just before asking for the profile. A page token Gmail refuses starts the pass again from its first page, with the same end. A pass left under way by the code before the watched listing, which asked for fewer types of history and kept no time for its end, starts again from its bookmark: nothing promises its page token works for another request. When Gmail says it keeps no history from the bookmark (its 404), the profile gives a new bookmark, and a look back starts again as a full sync (below).
   - **A page too large to read.** A good history page over 64 KB is asked for again from the first page, with the same end, at half the size: 15, then 7, 3 and 1 records. The size is kept between calls and goes back to 15 when the pass completes. One record can name any number of messages, as Gmail says "Each history change may affect multiple messages", so even one record can be too large. Then the pass does what Gmail says to do on its 404, "perform a full sync": the profile gives a new bookmark, and a look back starts as a full sync, which lists those messages again.
   - **A full sync's reach** must not drop the mail of the gap, which no history names any more. It starts at the earliest of the usual start, `mail_look_back_days` before now; the start of a look back that was under way, which it takes over; and the time the old bookmark was known good, less an hour. Gmail says `internalDate` "For normal SMTP-received email, this represents the time the message was originally accepted by Google" ([Message](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages)), so mail delivered after the bookmark was known good is inside that reach; the hour is for the two clocks. The start is never earlier than 90 days before now, the longest look back a person can choose, kept as one named constant. A bookmark with no time for when it was known good, as on a row from before that was kept, starts the reach at that limit, 90 days back: when it was fixed is not known. Its end is an hour after now, as always.
7. **The look back** is its own progress, kept between calls. Its reach runs from `mail_look_back_days` (14 unless changed) before it started to an hour after it started, both fixed when it starts, so a setting changed meanwhile does not move it. It is one listing of the whole reach, walked page by page to its end and then listed again, until a whole listing notices nothing.
   - **The listing** asks for `after:<the reach's start, in whole seconds, rounded down> before:<its end, in whole seconds, rounded up>`, with `includeSpamTrash=false`, 500 IDs a page unless halved, IDs and threads only. The query is written the same way from the stored times on every call, so a page token is always sent with the query it came from.
   - **A step.** The page under way is asked for, and its IDs looked up in one query. The page is walked whole, and each entry that is not yet noticed, not set aside, and not met earlier in the same call is asked for: it is either noticed, or set aside, because it carries a left-out label (step 8) or is gone. What was set aside on the page under way is kept with it while the page still lists it: an ID the page's latest answer does not list is forgotten, so what is kept is never more than a part of one answer. A page read again, in whatever order, misses nothing on it. Nothing rests on an entry's place: Gmail promises no order among messages of one time. A first page read again, as after a call that ended part way down it, begins the listing again, with a new watch. The next page token moves the listing to its next page.
   - **The watch.** When a listing's first page is asked for, the bookmark then is what it is watched from, and no shift has been seen. While a look back is under way, every history page the later pass reads looks for a **shift**: a record whose ID is above the watch that deletes, or adds `SPAM` or `TRASH` to, a message this install has noticed for the account or the look back has set aside; or does that to any message while the set-aside list is full. Such a change can move the listing's pages under it: a message gone from a page already walked moves every later entry up a place, so one is passed over. A message come back from Spam or Trash moves later entries down a place, so none is passed over, and the later pass notices it itself. A shift is remembered. Whether a message is known is answered by the query each history page already makes, its IDs joined by the changes': no query is added. A record whose ID is missing or not digits counts as above the watch.
   - **When a listing ends.** With no next page, one whole listing has ended. It is in one of four states, kept between calls:
     - **walking**: if it noticed something, or a shift was seen, or it has no watch, another listing starts from the first page. A listing that noticed nothing but began before the reach's end cannot confirm the look back, however late it ends: when it ends before the reach's end, the look back waits; when that end has passed since it began, a fresh listing starts at once;
     - **waiting for the reach's end**: no listing is asked for until the reach's end has passed, an hour after the look back started; then another listing starts. So every message that needs the listing was added before the look back began, and has had that hour to be shown by Gmail's search, which no page promises a time for;
     - **waiting for a new pass**: a listing begun after the reach's end noticed nothing, and no shift was seen. The look back waits for a later pass that begins after this listing's last page was answered. The check starts that pass in the same call if the budget allows; otherwise the next call's own later pass is it. A pass already part way when the listing ended does not count, however it finishes: only one whose first page is asked for in this state moves it on;
     - **that pass under way**: when that pass completes with no shift seen, the look back ends. When a shift was seen, by that pass or any before it since the watch, a new listing starts from the first page with a new watch. That pass may be left part way across calls; it still counts when it completes.
     A full sync, from any state, starts a new look back walking. A landing refused, as after a disconnect or a sign-in again, keeps nothing of its call, so the state is as the last landing left it.
   - **Why it misses nothing Gmail's history can show.** It ends only after a whole listing begun after the reach's end found nothing new, and a later pass that began after that listing's last page saw no change that could have moved the listing. Every way a change moves a walked page so that an entry is passed over is a deletion or a `SPAM` or `TRASH` label added, which the history names; an added message, or one freed of Spam or Trash, the later pass notices itself. What no history shows is under Open. Its end is not promised: a mailbox where known mail is removed inside every watched window never ends its look back. Nothing is lost meanwhile, new mail is still noticed, and the look back shows as under way. No cap on attempts is set.
   - **A page token Gmail refuses** starts the listing again from its first page, counted as one that noticed something, so another whole listing follows it. Nothing noticed is lost: noticed messages are kept rows.
   - **A page too large to read.** A good listing page over 64 KB is asked for again from the first page at half the size, down to 1, counted as a listing that noticed something. The size is kept between calls and goes back to 500 when the look back ends.
   - **The IDs set aside** are kept for the whole look back, as many as fit in 100,000 characters and at most 2,000. One beyond that is asked for again in a later listing, and set aside again. The list is the listing's own record of what it has asked for and not noticed, and a listing does not ask for an ID on it again. A message the history shows losing `SPAM` or `TRASH` stays on it: the later pass asks for that message and notices it (step 6), so a message listed, then put in Spam before it was read and so set aside, then taken out of Spam, is noticed. A look back left under way by the code before the watched listing kept no watch over what it set aside, so its list starts empty.
   - **How far back it has got** is the earliest time of any message this look back has asked for, inside its reach. It starts at the reach's end. A listing comes newest first, as Google's guide says, so it moves steadily back as the look back runs.
8. **Each message.** A message is asked for in the `metadata` format, with `metadataHeaders=Date`, and `fields` naming its ID, thread, labels, internal date and headers, so no words are asked for. Only its ID and labels are required. Whether it is left out is read from every label Gmail returned: one labelled `SPAM`, `TRASH`, `DRAFT` or `CHAT` is not noticed. Sent mail is noticed. Only then are the labels cut down to the 50 kept as hints. Its thread is the answer's, or else the one the list or history entry that named it gave, or else its own ID. When it happened is Gmail's internal date, which Google calls "more reliable than the Date header", when the answer has one; else its `Date` header, when that reads as a time that is not in the future; else the time it was noticed. One gone by then is not noticed and does not hold the pass back. A listed entry whose message ID is not of its form is passed over, and the rest of the page is used.
9. **Limits.** One call makes at most 45 requests to Google, renewals included, of the 50 the hosting plan's free plan allows, and the check at most 40 database queries, connections' included, counted as it goes. The database allows 50 queries an invocation, counted from its first ("Queries per Worker invocation ... 50 (Free)", [D1 limits](https://developers.cloudflare.com/d1/platform/limits/)): what the invocation has already sent, the table upgrade's batches and the host's and the door's included, comes out of what the check may take, and one is kept for the door's activity line after it. The mailboxes that take turns share both evenly. A check stops before either runs out, keeping back the queries its landing needs, with its progress kept, and the next check carries on. The IDs a listing names are looked up in one query, however many there are.
10. **The landing.** Each account's check lands by itself when it stops, apart from the operation, in one landing: the messages it noticed, its progress, its try, and the claim given up. Every time in it is read when it is written, except "mail last checked", which is the time read before the first page of the later pass that completed (step 6); the try is recorded at least a millisecond after the landing's own time and after that. A noticed message's `noticed_at` is the landing's time. Every result a check records, a failure included, lands only while the check still holds its claim, and that claim has not run out by the database's own time when the landing's first statement runs there, and the mailbox is still at a version connections gave: the one the renewal read, or the one its own write of a rejection left. No result is ever written without a version to guard it: when opening the mailbox throws before a version is read, nothing is recorded for the try, its claim is let go, and the entry says `later`. When it does not land, nothing it found is kept, its try included, and its claim is given up if it still holds it. The entry then says the account's state as it then is: `needs_sign_in`, `disconnected`, or `later` when it is still connected, because it was not checked this time. A check in flight when a disconnect or a sign-in again lands may still send its remaining requests for that call; its landing is refused, so nothing is noticed. The operation's own landing is its activity line.
11. **What cannot be checked.** A failure stops that account's check and lands what was found before it, with the try. A failure moves nothing itself: what completed before it in the same call stands, and the try that failed is recorded after it. So a later pass that completed before a look-back request failed moves the bookmark and "mail last checked", and the try, `complete` and `not_reachable`, is later than that check, which is how the Brief and `sort_status` show that the look back failed. A profile read on a first check, or after a 404, also stands: its bookmark and its new look back land with the failed try. No failure changes an account's state or removes anything. Only Google's rejection of the sign-in, which connections writes, makes an account need sign-in; the try that found it is recorded under the version that write left, so the Brief and `sort_status` show the rejection as the last try. A failure for one account, a thrown one included, does not stop the others.
12. **What sorting shows.** `mailCheckStates` gives each account's last complete check, last try, and, while a look back is under way, how far it has got (step 7) and the edge of its reach, in one query, for [sorting](../sorting/CONTEXT.md)'s `sort_status`. Its shape is unchanged.
13. **The schedule's check.** `scheduledMailCheck` reads `mail_check_minutes` (15 unless changed). When the minute the run was scheduled for, counted from 1970, is a multiple of it, it checks every account that is not disconnected. On every other wake of the schedule, which wakes every five minutes, it checks only the connected mailboxes whose look back is under way, and answers none when there are none. That condition is part of the claim's own statement, so a mailbox whose look back ended after it was chosen, as when the person's check finished it, takes no claim and no turn and sends nothing, so a look back moves on every five minutes while new mail keeps the person's interval. Either way it does the same work as `mail_check`, as Diligent's own work: it is recorded on its own rows as `diligent`, with no activity line and no kept answer, because no caller asked. Only [host](../host/CONTEXT.md)'s scheduled handler calls it.

Every write, the read it rests on, and the guard that keeps it whole when two arrive together:

| Write | What it writes | Read it rests on | Guard |
| --- | --- | --- | --- |
| The claim | The claim's ID and when it runs out, and when the account took its turn, adding the account's row if it has none | The row, returned by the same statement | One statement that takes the account only with no claim or one that has run out. So of two checks at once, one claims it and the other answers `already_checking`, and moves no turn |
| A check's landing | The messages noticed, the bookmark and when it was known good, the later pass's page, the IDs set aside on it, its size and when its end was read, the look back's page, the IDs set aside on it, its size, whether its listing noticed anything, how far back it has got, what it set aside, its watch, whether a shift was seen and its state, the last complete check when it completed, the try, and the claim given up | The row as claimed, the messages already noticed, and the mailbox's version as connections gave it: as the renewal read it, or as its write of a rejection left it | Lands only while the claim is still this check's own ID and has not run out by the database's own time when the landing's first statement runs, which D1 runs with the rest of the landing as one transaction, statement after statement, and while the mailbox is still at that version: connected, for a check that asked Gmail, and needing sign-in at the version after the rejection, for the try that found it. With no version read, as when opening the mailbox threw, it is not made, and only the claim is let go. A message is added only once by its kind, account and the provider's ID. The two times are never moved earlier than the row's |
| Letting a claim go | The claim, cleared | None | Only while the claim is still this check's own ID |

### Outputs

- The list of source messages
- Each account's mail check: its bookmark, its last complete check, its last try and its look back under way
- `mail_check`, and the schedule's mail check

### Check

`npm test` passes, and each hard rule below has a test that fails when the rule is broken. Every test uses the pretend Gmail, a function that never sends and never listens, behind the real Gmail client, which runs in full against it.

| Hard rule | Test |
| --- | --- |
| A first check notices the last 14 days, sent mail included, and not Spam, Trash, drafts or chats, and asks Gmail exactly what is written in the test: the profile, the later pass, then one listing of the reach in whole seconds with `includeSpamTrash=false` and no other search words, 500 a page, IDs only, and each new message in the `metadata` format with its `Date` header | `test/mail-check.test.ts`: "a first check notices the last 14 days" |
| A message's time is Gmail's internal date, else its `Date` header when that is not in the future, else when it was noticed; one answered with only its ID, labels and headers is noticed, its thread from the list or history | the same file: "a message's time" |
| A look back lists its reach once, page by page to its end, with every message in one second over several pages and a page edge moved by a deletion mid-walk, notices every one once, and ends only after a whole clean listing in a later call | the same file: "a look back lists its reach once and confirms it" |
| The reach's edges are the same whole seconds on every call, however its start falls inside a second | the same file: "a look back's reach is the same whole seconds on every call" |
| A confirming listing waits for the reach's end: an empty mailbox's look back asks for no listing until then, and ends after it | the same file: "a confirming listing waits for the reach's end" |
| A listing begun before the reach's end and finished on a later check after it does not confirm the look back: a fresh one follows | the same file: "a listing begun before the reach's end and finished on a later check" |
| A message listed, then put in Spam before it is read and so set aside, then taken out of Spam while no listing is watched, is noticed | the same file: "a message listed, then put in Spam before it is read" |
| A look back ends only after a later pass begun after its clean listing completes with no shift, and that pass may span two calls | the same file: "a look back ends only after a later pass begun after its clean listing" |
| A later pass already part way when the clean listing ended does not end the look back, however it finishes | the same file: "a later pass already part way when the clean listing ended does not end the look back" |
| A change that can move the listing restarts it: a known message deleted, Trash added to a known message, a set-aside draft deleted, an unknown message deleted while the set-aside list is full, a message the same call noticed deleted, and a change in a record with no ID; an unknown message deleted for good otherwise does not, nor does Spam removed from an unknown one, which the later pass notices | the same file: "a change that can move the listing restarts it", "a change in a history record with no ID of digits" |
| A shift found by a later pass left part way across calls starts a new listing when that pass completes | the same file: "a shift found by a later pass left part way" |
| A full sync while the look back waits for a new pass starts it walking again over a reach that covers the gap | the same file: "a full sync while the look back waits" |
| A disconnect or a sign-in again while the look back waits: the refused landing keeps nothing, and the state is as the last landing left it | `test/mail-overlap.test.ts`: "a disconnect or a sign-in again while the look back waits" |
| A full sync's reach covers the gap: a 20-day gap under a 14-day setting, a look back under way taken over, a bookmark with no time the whole 90 days, whatever the last complete check, and never more than 90 days back | `test/mail-check.test.ts`: "a full sync's reach covers the gap" |
| A history record read across two checks, its messages in another order the second time, has every message noticed once | the same file: "a history record read across two checks is walked by its IDs" |
| A confirming listing's page read across two checks, messages of one time in another order the second time, misses none | the same file: "a confirming listing's page read across two checks is walked by its IDs" |
| A message restored from Spam or Trash while a confirming first page is part way walked is noticed before the look back ends, also with the look back's set-aside list full | the same file: "a message restored from Spam while a confirming first page is part way walked", "a message restored from Trash", "with the look back's set-aside list full" |
| A history page read again across checks, the same answer each time, with 43 messages that left Spam and went back ahead of one to notice, moves on: none of the 43 is asked for again, and that one is noticed in the second check, within 45 requests each | the same file: "a history page read again and again" |
| A message restored from Spam during a confirming pass split across calls, its restore on the resumed page past the pass's end, is noticed by the next pass after the look back ends | the same file: "a message restored from Spam during a confirming pass split across calls" |
| A message restored from Spam with no look back under way, of mail 200 days old outside any reach, is noticed at its own date, and no look back starts | the same file: "a message restored from Spam with no look back under way" |
| A record restoring seventy messages, read across two checks in another order the second time, has every one noticed once | the same file: "a record restoring seventy messages from Spam" |
| A listing page's saved set-aside IDs, with the look back's list full, keep to what the page still lists across checks whose answers change | the same file: "a listing page's saved set-aside IDs" |
| The bookmark is known good from the time before the first page of the pass that fixed it, even when that pass spans calls | the same file: "the bookmark is known good from before the first page" |
| A page token Gmail refuses starts the look back's listing again from its first page, and nothing is noticed twice | the same file: "a page token Gmail refuses starts the look back's listing again" |
| A look back cut off between calls while the list changes, a message it noticed deleted, misses nothing | the same file: "a look back cut off between calls while the list changes" |
| A listing in which something new was found is walked again before the look back ends, so a message the list left out while it was read is found | the same file: "a listing in which something new was found is walked again" |
| A history page too large to read is asked for again from its first page at half the size until it can be read, and the size goes back to 15 when the pass completes; a listing page too large is halved the same way | the same file: "a history page too large to read is asked for smaller", "a listing page too large to read is asked for smaller" |
| A single history record too large to read starts a full sync: a new bookmark and a look back that notices its messages | the same file: "a single history record too large to read starts a look back" |
| A history pass stops at the end it fixed, and the records past it are noticed by the next pass, from a page token and after a refused token | the same file: "a history pass stops at the end it fixed" |
| A history pass stops at the first record past its end however little it names: records of ordinary label changes past it are not followed | the same file: "a history pass stops at the first record past its end, however little that record names" |
| A check that half-works shows its failure: the try is later than "mail last checked" and says what failed, after a completed later pass, after a profile, and after a 404 and a new profile | the same file: "a check that half-works shows its failure" |
| Four mailboxes that cannot be opened do not keep a fifth from its turn, and record no try | the same file: "four mailboxes that cannot be opened do not keep a fifth from its turn" |
| One listed entry whose ID is not of its form does not hold the pass back | the same file: "one entry Gmail lists with an ID that is not of its form" |
| Being left out is read from every label, before the hints are cut to fifty | the same file: "whether a message is left out is read from every label" |
| The setting changes the reach | the same file: "changing the setting changes how far back" |
| A later check notices what arrived since, once; history's drafts, chats, spam and trash are not noticed; a check with nothing new still counts | the same file: "a later check notices what arrived since" |
| A bookmark Gmail keeps no history from: a look back, nothing missed in its reach, nothing twice | the same file: "a bookmark Gmail keeps no history from" |
| New mail first: four mailboxes share a call, one with 1,600 messages in a day; every call notices some of them, mail arriving during the look back is noticed by the next check, and "mail last checked" moves | the same file: "four mailboxes share a call" |
| A 404 on the later pass while a look back is under way starts the look back again over a reach that takes over the one under way | the same file: "a 404 on the later pass while a look back is under way" |
| A history page's progress is the IDs dealt with on it: a page naming over 500 messages left out or gone, with good mail behind, is got through | the same file: "a history page naming over 500 messages" |
| Cut off at the renewal, the profile, the list, part way down a page, a history page or part way down one: the next checks finish it, nothing is missed or noticed twice, and "last checked" moves only when one completes | the same file: "a check cut off at each point" |
| A landing that is refused keeps nothing and says `later`; a check that died lets the account go when its claim runs out; the last landing gives the claim up | the same file: "a check whose landing is refused" |
| A page token Gmail refuses starts the history pass again from its first page, with the same end | the same file: "a page token Gmail refuses" |
| A message gone before it is fetched is not noticed and does not hold the page back | the same file: "a message gone by the time it is fetched" |
| The upgrade adds the new columns to the rows there are, with their defaults, and changes nothing else; a look back under way in slices carries on as a listing, its reach kept and what it set aside asked for again, an inbox message on that list included; a listing on a row from before the watch is read again from its first page, watched, before it ends the look back | `test/mail-upgrade.test.ts` |
| A row from before the upgrade whose history ID Gmail refuses before any new pass reaches 90 days back, and its mail of 60 days ago is noticed | the same file: "a row from before the upgrade whose history ID Gmail refuses before any new pass" |
| A later pass left under way before the upgrade starts again from its bookmark; when it completes, the bookmark is known good, and "mail last checked" is, from before its first page; a refused history ID after it reaches back from then | `test/mail-upgrade.test.ts`: "a later pass under way on a row from before the upgrade starts again from its bookmark" |
| What a look back from before the upgrade set aside is asked for again | the same file: "what a look back from before the upgrade set aside is not trusted" |
| A busy first check after the upgrade, through the door and on the schedule, stays inside the invocation's 50 queries, the upgrade's batches counted | the same file: "a busy first check after the upgrade stays inside the invocation's 50 queries" |
| A mailbox checked alone spends the whole 45 requests of a call, 41 of them on messages; no call makes over 45 requests to Google or 50 database queries, the door's included, counted, and repeated checks reach the end; mailboxes share both, and the ones not reached answer `later` and go first next time | the same file: "a busy mailbox", "six busy mailboxes checked at once", "history records that each name over a hundred messages" |
| A check stops before its query budget runs out, with its progress kept | the same file: "a check stops before its query budget runs out" |
| A mailbox that needs sign-in takes no turn: over a few calls every connected one is checked, and each that needs sign-in says so every time | the same file: "a mailbox that needs sign-in takes no turn" |
| A mailbox that cannot be checked says why: not reachable (no answer, 5xx, 401, other 403), `refused_address`, `rate_limited` with the wait, `domain_policy`, `setup_refused`, `unreadable`, `needs_sign_in`; only the last changes lasting state, and the try is kept | the same file: "a mailbox that cannot be checked says why", "a sign-in the install key cannot open", "Gmail that does not answer" |
| Two accounts apart: their own bookmark, last check and waiting count; a mail in both is a message in each; one failing does not stop the other | the same file: "two accounts are checked apart" |
| Two checks at once: one runs, the other, the schedule's included, answers `already_checking` and sends nothing | `test/mail-overlap.test.ts`: "two checks of one account at once" |
| A check that outlives its claim lands nothing, even when no other check has claimed the account, and so does one whose landing reaches the database only after its claim ran out | the same file: "a check that outlives its claim lands nothing", "a check whose landing reaches the database after its claim ran out" |
| `mail_check` refuses a request ID; two calls at once each get a true answer and a line of their own, and nothing is kept | the same file: "mail_check takes no request ID" |
| A result found before a sign-in again is dropped, and the entry says `later`, whose description says only that it was not checked this time | the same file: "a result found before a sign-in again" |
| The try that finds a sign-in rejected is recorded under the version the rejection left; a throw while opening, across a sign-in again, records nothing and says `later` | `test/mail-check.test.ts`: "the try that finds the sign-in rejected is recorded" |
| A check racing a disconnect notices nothing, and no sign-in comes back | the same file: "a check racing a disconnect" |
| A check racing a sort: a message is offered only once it is whole, and the check changes nothing of the run | the same file: "a check racing a sort" |
| The schedule checks every account as `diligent`, with no activity line, on the interval, by the time it was scheduled for, and on every other wake only the mailboxes whose look back is under way; a failure, a thrown one included, does not stop the others | the same file: "the schedule checks every connected account", "the schedule checks a mailbox whose look back is under way on every wake", "off the interval, a mailbox is claimed only while its look back is still under way". `test/mail-ways.test.ts`: "the schedule checks every connected mailbox" |
| Only the host's scheduled handler calls the schedule's check | `test/mail-overlap.test.ts`: "only the host's scheduled handler calls" |
| At reference nothing an agent starts makes a request to Google, and an agent is refused `mail_check` | the same file: "at reference, nothing an agent starts" |
| The person checks from the screen and the command line; an agent is refused on its connection; a Read agent sees the last check | `test/mail-ways.test.ts`: "the person checks mail from the screen and the command line" |
| No word of a pretend mail, its snippet, subject, sender, body or the mailbox's address, is in the database, an answer, the activity record or the logs, with Gmail answering each message whole and the words shown to have reached the client first | `test/mail-check.test.ts`: "a message whose words reach the program". `test/mail-ways.test.ts`: "after checks of every kind, no word of a pretend mail". `test/mail-check.test.ts`, after the checks that were cut off or refused: "after every kind of check in this file" |

## Slice 4c: reading a message through, and opening the original (complete)

This slice gives a running install the reader that reads each message from Gmail, and `source_open`, against a pretend Gmail. It changes nothing of the mail check.

### Inputs

- Working: `src/reader.ts`, `src/operations.ts`, `src/sources.ts`, `src/origin.ts`
- Reference: [connections](../connections/CONTEXT.md)
- Reference: [Reading](../../contracts/CONTEXT.md#reading)
- Reference: [Source message](../../contracts/CONTEXT.md#source-message)
- Reference: [Brief line](../../contracts/CONTEXT.md#brief-line)

### Process

1. **The reader.** `gmailReader(connections)` is the [reader](../../contracts/CONTEXT.md#reading) of a running install, and [host](../host/CONTEXT.md) makes one for each request from that request's connections. This part never sees a sign-in. For a message of kind `mail`, it opens the message's mailbox through connections' `openMailbox` and asks for the message in the `full` format ([connections](../connections/CONTEXT.md), step 10). It is the reader of one call: [host](../host/CONTEXT.md)'s parts give each run of sorting's work a pass of its own, `pass()`, so the door's second pass after a clash and each of the tool calls one request carries at once read through their own. A pass opens each mailbox once and remembers it in memory for its own reads only, so ten messages of one mailbox cost one opening. Another pass opens its mailbox again, so a disconnect or a sign-in again that landed in between is found, and no new request goes to Gmail with the sign-in opened before it, even while another tool call's read is still on its way. A read already on its way when it lands still finishes. Openings, of every pass, are made one at a time, and the queue that orders them keeps no mailbox. A read comes to: the words, `read`; Gmail's answer that it does not have the message, `gone`; `rate_limited`, with the wait Gmail asked for; an answer that asked to be sent elsewhere, `refused_address`; a mailbox whose sign-in Google rejected, `needs_sign_in`; and everything else, `not_reachable`: no answer, a failure on Google's side, a refused Google set-up, a sign-in the key cannot open, a disconnected or unknown mailbox, an organisation's policy. Not reachable is never gone. A message too large to read whole is asked for once more, for its two headers and its snippet, and that answer is read like any other: if it fails, the message reads as that failure, never as an empty mail. Before that second request, connections' `isStillConnected` reads, in one query, whether the mailbox is still connected at the version it was opened with. Only then is the request sent. Otherwise the message reads `not_reachable`, never gone, and stays waiting, so no request goes to Gmail with a sign-in opened before a disconnect or a sign-in again that landed while the first answer was read.
2. **Limits.** The reader of one call makes at most 20 requests to Gmail, and its openings of mailboxes and its checks before a second request take at most 16 database queries together. An opening reserves the four it may take before it starts and gives back what it did not use when it ends, so reads running at once never pass the 16. A check before a second request takes one; when none is left, the message reads `not_reachable` with no second request. Both are counted across the whole call, every pass and every tool call of the request together, so a pass made again spends what the first left. A message too large to read whole takes two of the 20, and when none is left for its second read it reads `not_reachable`. A message whose mailbox cannot be opened inside what is left, or whose request would pass the 20, reads `not_reachable` this time and stays waiting. An opening makes at most one request, to Google's token address, and takes at least one query, so a call makes at most 13 openings, and with the 20 to Gmail stays under the 50 outside requests the hosting plan allows a call. At the `reference` level [sorting](../sorting/CONTEXT.md) does not call the reader, so nothing an agent starts makes a request to Gmail.
3. **`source_open`** is at Read. It is a read: it takes no request ID, keeps no answer and leaves no activity line, and the operations list marks it as a read that may write bookkeeping. Its input is `message`, Diligent's ID for a message. An ID no message has answers `unknown_message`. A message already marked gone answers `gone`, and nothing is asked of Gmail. The [handover rule](../../map/target.md#one-outside-rule) applies before opening the mailbox. The request to Gmail uses the `minimal` format and asks only for the message's ID, thread, labels and date. Gmail's answer that it has it answers `open_this` with `address`, connections' address for opening it (step 12 there). Gmail's answer that it does not have it answers `gone`, and marks it gone. Anything else, a mailbox that cannot be opened included, answers `not_reachable` and marks nothing.
4. **Gone.** `goneMarkWrite` marks one message gone, in one statement, only while it is not marked yet, so it is written once. `goneWrites` marks it the same way, so the mark is written once whichever of `source_open` and a sort finds it first. It touches no outcome, link or matter: a linked message's link, its quote and its matter's history stay. Nothing writes the mark back, and no failure writes it. A waiting message that a sort finds gone is recorded by [sorting](../sorting/CONTEXT.md) as it was before this slice. In this slice a linked message is checked only by `source_open`, because a sort reads only messages with no outcome.
5. **What the Brief shows.** `linkedSources` gives reachability for any number of messages in one query with the IDs sent as one value. For texts it checks the words and the clock as S3b describes. [brief](../brief/CONTEXT.md)'s `matter_get` puts it on each of a matter's messages.
6. **Where a message came from.** `originOf`, in `src/origin.ts`, gives the kind and account of any number of messages, by Diligent's own ID, in one query with the IDs sent as one value. Linked history can ask for `via: voicemail` on calls captured that way, and so can the Brief's lines. The label comes from the call subtype already stored. The read leaves out provider IDs, times, hint arrays and words. A message the list does not have is left out, and the read writes nothing. [brief](../brief/CONTEXT.md)'s `brief_list` puts the kind and account on each matter's [line](../../contracts/CONTEXT.md#brief-line), as where its newest message came from. A message gone from its source still says where it came from.

Every write, the read it rests on, and the guard that keeps it whole when two arrive together:

| Write | What it writes | Read it rests on | Guard |
| --- | --- | --- | --- |
| A message marked gone, by `source_open` | The message's `reachable`, `gone` | The message, as read; Gmail's answer; the mailbox's version, as the renewal handed it over at | One statement, only while the message is not marked gone, so of two that find it gone one writes and the other changes nothing. With it, in the same landing, connections' `stillConnected`, so a disconnect or a sign-in again that landed first makes it clash. The door then makes the call again, and it finds the mailbox as it is then |
| A waiting message found gone by a sort | As [sorting](../sorting/CONTEXT.md)'s table of every landing says, through `goneWrites`: the outcome, and the mark only on a message not marked yet | The messages read as waiting | `stillWaitingThese`. The outcome is written only while it is still none, and the mark only while the message is not marked gone, so one `source_open` marked first is given its outcome and not marked again |

The reader itself writes nothing. Opening a mailbox can write connections' mark of a rejected sign-in, as its contract says.

### Outputs

- The reader a running install has
- `source_open`
- Whether each message can still be found at its source
- Where each message came from

### Check

`npm test` passes, and each hard rule below has a test that fails when the rule is broken. `test/read.test.ts` opens the parts in the test's own process over a test install's database, with the real reader and the real Gmail client, against the pretend Google and the pretend Gmail, so that one request can be held while another call lands. `test/read-ways.test.ts` uses the running program, with the real reader inside the runtime, through the three ways in.

| Hard rule | Test |
| --- | --- |
| A full sort at `full` hands the agent each message's sender, subject and body, by the body's rule, with the expected words written in the test; a mail too large is read from its headers and snippet, or from its headers alone when Gmail gives no snippet, and stops nothing else; every message ends with one outcome; every marker, the attachment's name and the HTML's included, first reached the client | `test/read.test.ts`: "read through". `test/read-ways.test.ts`: "a full sort of connected pretend mailboxes at full", "the body's rule holds inside the runtime" |
| A waiting message deleted in Gmail is recorded gone and the run goes on; no answer, a failure, a rate limit, each also with a body over the limit, a refused set-up and a rejected sign-in each read as their own name, none is read again from its headers, and none marks anything gone; only the rejection changes a mailbox's state | `test/read.test.ts`: "a waiting message deleted in Gmail is recorded gone" |
| A message too large whose second read fails, or is rate limited, reads as that failure, with error words Gmail marked that are in no field of the answer, and stays waiting | `test/read.test.ts`: "a message too large to read whole whose second read fails" |
| A message too large to read whole across a disconnect, or a disconnect and a sign-in again, that landed while its first answer was read: no second request is sent, it reads `not_reachable`, no words are handed over, and the connection is unchanged | `test/read.test.ts`: "a message too large to read whole, across a disconnect and a sign-in again" |
| `source_open`: the address for a message that is there, built from the mailbox's address and Gmail's ID only; `gone` for one deleted, marked gone, with the matter's summary, quote and history as they were and its message saying gone; gone again with no request; `not_reachable` when Gmail fails, marking nothing; `unknown_message`; an agent can read at `full` and is answered `reference_level` at `reference` with zero Google requests; no request ID, and no activity line | `test/read.test.ts`: "source_open: the address", and [CLI](../cli/CONTEXT.md)'s `test/bridge.test.ts` for `reference` |
| `source_open` gives the same address from the screen, the command line and the agent connection at Read or Prepare; `matter_get` gives each message's `reachable` | `test/read-ways.test.ts`: "source_open from the screen" |
| Where each message came from is its kind and account, read in one query, and nothing else of it; a message the list does not have is left out | `test/origin.test.ts` |
| At `reference`, a full sort makes no request to Gmail from anything an agent started | `test/read.test.ts`: "at reference" |
| A `source_open` racing a disconnect changes nothing of the connection and stores nothing | `test/read.test.ts`: "a source_open racing a disconnect" |
| A read racing a sign-in again changes nothing of the connection and stores nothing against it | `test/read.test.ts`: "a read racing a sign-in again" |
| A hand-over made again after a clash opens its mailbox afresh: after a disconnect that landed while the first pass read, the second pass sends Gmail no request | `test/read.test.ts`: "a hand-over made again after a clash" |
| Two hand-overs in one request at once, as one batch of tool calls carries them: the one made again after a clash and a disconnect sends Gmail no request while the other's read is still on its way | `test/read.test.ts`: "two hand-overs in one request at once" |
| A message found gone by `source_open` and by a sort, either first, has its mark written once, counted by a trigger on every statement that writes it, and its outcome and line of history once | `test/read.test.ts`: "a message found gone by source_open and by a sort" |
| A `source_open` racing a mail check changes nothing of the check's | `test/read.test.ts`: "a source_open racing a mail check" |
| One batch of 10 at `full`, counted as the host makes it: at most 20 requests to Gmail and under 50 database queries | `test/read.test.ts`: "one batch of 10 at full, counted" |
| The reader of one call makes at most 20 requests to Gmail and spends at most 16 queries opening mailboxes and checking them before a second read, its passes together, and the rest read `not_reachable`; a message too large takes two of the 20, and when the 20 run out before its second read it reads `not_reachable` with no second request; ten messages too large stay inside the 16 | `test/read.test.ts`: "the reader keeps to its limits in one call" |
| An opening reserves the four queries it may take before it starts, so a check before a second read made while another mailbox opens cannot pass the 16 | `test/read.test.ts`: "an opening reserves the four queries it may take before it starts" |
| Requests stay on Gmail's address, by GET, with no redirect followed, and no attachment is asked for | `test/read.test.ts`: "requests stay on Gmail's address" |
| No word of a pretend mail, in its sender, subject, body, snippet, HTML or an attachment's name, nor Gmail's marked words of a failed second read, is in the database, a kept answer, the activity record or the logs, after reads, opens and every failure; the logs are searched whole, every field of a logged object or error included | `test/read.test.ts`: "after every read, open and failure in this file". `test/read-ways.test.ts`: "after the reads and the opens" |

## Piece two, slice 1: reading mail for the Mail tab (in review)

This slice gives the Mail tab its server side ([issue 67](https://github.com/diligent-communications/diligent-communications/issues/67)): four reads of a mailbox, live from Gmail, that keep nothing. The screen that calls them, its cache on the device and the locked frame for formatted mail come in the screen's own slice, after the compact look. Until then the four are reached from the command line and the agent connection, and the app's check names them as coming with the Mail tab.

### Inputs

- Working: `src/mail-read.ts`, `src/operations.ts`, `src/sources.ts`
- Reference: [connections](../connections/CONTEXT.md)
- Reference: [store](../store/CONTEXT.md)

### Process

1. **Four reads**, each a read as [rule 5](../../map/target.md#rules-every-part-keeps) means one: no request ID, no kept answer, no activity line. Their work hands the door no write, so nothing of a mail reaches a table, a kept answer, an activity line or a log. Opening a mailbox can write connections' mark of a sign-in Google rejected, as its contract says, apart from the door.
2. **`mail_labels`** (Read), for `account`, and `page`, where the counts carry on from.
   - It lists the folders Inbox, Starred, Important, Sent, Drafts, Spam and Trash in that order, then the person's own labels by name.
   - It counts up to 40 shown labels a page, and gives `next` when more are shown.
   - The three tabs get Gmail's estimate of their unread conversations, `unread_about`, on the first page only. The tab's search words with `is:unread`, since no label counts a tab.
   - A label the person hid from Gmail's label list is named and not counted.
   - The counts and the estimates go to Gmail in one bundle.
3. **`mail_changes`** (Read), for `account`, `since` and `page`.
   - With no `since`, it answers `start` with the mailbox's change number now, from the profile.
   - With `since`, it follows up to three pages of the history and answers `changes`: the conversations changed, the labels added or removed, `unplaced` when a change named no conversation, the change number now, and `next` when the history goes on.
   - A change number Gmail no longer keeps is `too_old`, and the caller reads every place again.
4. **`mail_list`** (Prepare), for `account` and exactly one of `place`, `label` and `search`, with `page`, `size` (1 to 50, 25 unless given) and `known`.
   - **Places.** `place` is one of `primary`, `updates`, `promotions`, `inbox`, `starred`, `important`, `sent`, `drafts`, `all`, `spam` and `trash`. A tab is the Inbox with Gmail's own search words: `category:primary`, `category:promotions`, and `{category:updates category:social category:forums}` for Updates, which takes in Social and Forums, so the three tabs hold the whole inbox between them. [Gmail's search help](https://support.google.com/mail/answer/7190) lists `category:primary` and the rest, and says of "OR or { }": "Find emails that match one or more of your search criteria". Spam and Trash are in only for themselves and their own label; a search leaves them out, as Gmail's own box does.
   - **Reading only what moved.** It asks for one page, then reads by their headers, in bundles of up to 50, only the conversations that are not in `known` at the same change number. `known` is up to 50 pairs of a conversation's ID and change number. A conversation whose number Gmail did not give is read again. One read alone goes alone.
   - **Drafts.** A nonempty page makes one additional request to [Gmail's draft list](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts/list). A listed draft has its own [immutable ID](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts) and its embedded message “only contains an `id` and a `threadId`”. The reader rereads the conversations even when `known` matches, and puts `draft` on a row only when both IDs match its newest message labelled `DRAFT`. A missing match or unavailable lookup leaves the row readable without a draft ID. This adds only the draft ID to the row and uses the same Prepare level on all three ways in.
   - **The answer, `listed`.**
     - `order`: the page's conversations.
     - `rows`: a row for each one read: the first three senders by name, the subject, the snippet, when its newest message came, how many messages it has, its labels, and whether it is unread.
     - `same`: the ones held at the same change number.
     - `not_read`: the ones Gmail did not answer this time, with `wait_seconds` when it asked for a wait.
     - `next`, and Gmail's `estimate`.
   - **Gone.** A conversation gone between the page and its reading is left off the page.
   - **A bundle too long to read.** Its conversations are asked for one at a time, at most 10, and the rest are not read.
5. **`thread_get`** (Prepare), for `account`, `thread`, `open` and `formatted`.
   - **Messages.** It gives every message of the conversation by its headers, oldest first, with `reply_to` as text when the message has a Reply-To header value. `read` says whether the message was read whole: `read`, `not_asked`, `too_large`, `gone` or `not_read`.
   - **What is read whole.** The messages named in `open`, up to 10, those of this conversation only; else the newest and the unread, newest first, up to 5.
   - **What a message read whole carries.** Its text, `text_cut`, and its attachments by name, type, size and `part`, the part `attachment_get` takes; never a file's data. With `formatted`, also its HTML as Gmail sent it, base64url, with its character set, for the screen to decode and show in its locked frame.
   - **Agents.** An agent is never given HTML, whatever it asks for.
   - **Gone.** A conversation Gmail no longer has is `gone`.
5a. **`attachment_get`** (You), for `account`, `message` and `part`, as `thread_get` names them. It opens the mailbox named and calls connections' `readAttachment`, so the provider's attachment ID is found inside that mailbox and never taken from a caller; a message another mailbox holds is `gone`. Its answer, `file`, gives the `name`, `type` and `size` the message gives, and `save_as`, a name safe to save under on any common system: no folder, no control character or `<>:"/\|?*`, no dot or space at either end, no Windows device name, at most 200 characters, and `attachment` when nothing is left. The file's letters travel beside the answer as the [contract](../../contracts/CONTEXT.md#operation) says, never in it. It is marked `file`, takes no request ID, and is answered `gone`, `too_large` (over 25 MB, not asked for), `invalid_input`, or what a read could not do (step 8). It is never answered `reference_level`: no agent reaches it. Nothing of a file is stored, counted or logged.
6. **The handover level.** The [handover rule](../../map/target.md#one-outside-rule) applies before any of these four reads or `source_open` opens a mailbox. `matter_by_thread` asks Google nothing, so it is the same at both levels.
7. **Levels.** `mail_list` and `thread_get` carry a mail's words, so they are at Prepare, as `sort_next` is: an agent at Read is answered `not_allowed`. The counts and the changes carry IDs, names of labels and numbers, and are at Read. `attachment_get` is the person's alone, at You.
8. **What a read could not do** is one of the results `mail_check` names: `unknown_account`, `disconnected`, `needs_sign_in`, `setup_refused`, `unreadable`, `not_reachable`, `refused_address`, `rate_limited` with `wait_seconds`, or `domain_policy`. A refused page is `page_refused`. Each description names the mailbox.
9. **Bounds of one call.**

   | Read | Requests to Google, the renewal included | Database queries |
   | --- | --- | --- |
   | `mail_list` | At most 13: the renewal, the page, one bundle, and 10 alone. Drafts makes at most 14. | Under 10 |
   | `thread_get` | At most 13 | Under 10 |
   | `mail_labels` | At most 13: the renewal, the labels, one bundle, and 10 alone | Under 10 |
   | `mail_changes` | At most 4 | Under 10 |

   Each stays far inside the 50 the free plan allows. `mailOfThreads` gives [brief](../brief/CONTEXT.md) the mail of one account in a list of conversations, by Diligent's ID and the conversation's, in one query.

### Outputs

- `mail_labels`, `mail_changes`, `mail_list` and `thread_get`
- `attachment_get`
- The mail of one account in a list of conversations

### Check

`npm test` passes, and each hard rule below has a test that fails when the rule is broken. `test/mail-read.test.ts` opens the parts in the test's own process over a test install's database, with the real Gmail client against the pretend Google and the pretend Gmail. `test/mail-read-ways.test.ts` uses the running program, through the three ways in.

| Hard rule | Test |
| --- | --- |
| Each place lists its conversations, newest first, with a row each; Updates takes in Social; Spam is only in Spam; a search; pages carry on; one read alone goes alone; several go in one bundle | `test/mail-read.test.ts`: "a page of each place" |
| A conversation held at the same change number is named, not read again, and no bundle is sent; one whose number moved is read again | `test/mail-read.test.ts`: "a page names each conversation already held" |
| What changed names the conversations and labels; a number Gmail no longer keeps is `too_old`; a change with no thread is unplaced | `test/mail-read.test.ts`: "what changed since a change number", "a change whose thread Gmail leaves out" |
| The labels in their order with their counts, a hidden one not counted, and the tabs' estimates | `test/mail-read.test.ts`: "the labels" |
| One conversation: its messages by their headers, the newest and the unread read whole, the HTML for the person only, never for an agent | `test/mail-read.test.ts`: "one conversation"; `test/mail-read-ways.test.ts`: "the screen, the command line and an agent at full" |
| `mail_list` and `thread_get` refused to an agent at Read; the counts and changes not | `test/mail-read.test.ts`: "the two reads that carry a mail's words"; `test/mail-read-ways.test.ts`: "the screen, the command line and an agent at full" |
| `attachment_get` hands the person the file's bytes beside the answer, never in it, with a name safe to save; a part that is not a file, a message not there and an ID not of its form are refused; an agent at any level is answered `not_allowed` and Google is not asked; the safe name drops folders, devices and refused marks | `test/mail-read.test.ts`: "a file of a message is the person's alone", "a name to save a file under"; [host](../host/CONTEXT.md)'s `test/routes.test.ts`: "the owner downloads a file of a message as a whole frame" |
| At `reference`, an agent is answered `reference_level` and no request goes to Google; the person is answered as before | `test/mail-read.test.ts`: "at reference"; `test/mail-read-ways.test.ts`: "at reference" |
| Answers in a bundle matched by Content-ID whatever their order | `test/mail-read.test.ts`: "answers inside a bundle are matched" |
| A conversation Gmail could not answer is named not read, with its wait; a bundle refused whole; the page refused is `rate_limited` | `test/mail-read.test.ts`: "a conversation Gmail could not answer" |
| A bundle too long to read: 10 asked alone, the rest not read | `test/mail-read.test.ts`: "a bundle whose answer is too long to read" |
| `mail_labels` sends at most 13 requests, its bundle too long to read included; a label's long name is cut, never dropped | `test/mail-read.test.ts`: "mail_labels sends Google at most 13 requests" |
| A rate limit with no wait asked for gives `wait_seconds` null | `test/mail-read.test.ts`: "a conversation Gmail could not answer" |
| A row's time is the internal date, else the newest message's Date header, else none | `test/mail-read.test.ts`: "a page of each place", "a conversation whose messages carry neither" |
| A page Gmail would not take is `page_refused`, for a place and for the changes | `test/mail-read.test.ts`: "a page Gmail would not take" |
| No word of a mail is in the database, the activity record, a kept answer or the logs, and the reads leave no line | `test/mail-read.test.ts`: "nothing of a mail is kept"; `test/mail-read-ways.test.ts`: "after the reads" |
| Every operation is reached from the command line and the agent connection | `test/mail-read-ways.test.ts`; [operations](../operations/CONTEXT.md)' `test/three-ways.test.ts` |

### Open

- **Drafts.** The one lookup uses `maxResults=500`. [Gmail's draft list](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts/list) says the “maximum allowed value for this field is 500”. It can return fewer. Rows beyond that page may lack an ID, as can drafts that change between the reads or whose lookup exceeds the 64 KiB answer limit. The lookup costs five additional [Gmail quota units](https://developers.google.com/workspace/gmail/api/guides/quotas) per nonempty Drafts page.
- **The screen.** The four reads are reached from the screen by [app](../app/CONTEXT.md)'s Mail tab, item 16, which also says what the device keeps of them, for how long, and the locked frame a mail's HTML is shown in.
- **What no page promises, and how the code copes**, each from the page as read on 2026-11-30:
  - **Primary.** No page says `CATEGORY_PERSONAL` is Primary, or that every Primary conversation carries it ([labels](https://developers.google.com/workspace/gmail/api/guides/labels) says only that it "Corresponds to messages that are displayed in the Personal tab"). So Primary is found by Gmail's own search words, and shows what Gmail's box shows for them.
  - **`includeSpamTrash`.** Its default is not stated ([threads.list](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.threads/list)), so it is always sent.
  - **A change's thread.** History "typically" carries a change's thread: a change without one is `unplaced`, and the screen reads what it shows again.
  - **Which lists a new message joins.** Nothing promises it: `messagesAdded` names the message and its thread only. The screen reads any place it shows again when anything changed since it last listed it, which costs one page (10 units); conversations whose number did not move are not read again.
  - **A message's time in a conversation.** `threads.get` is asked for the `metadata` format, which Google's [page on formats](https://developers.google.com/workspace/gmail/api/reference/rest/v1/Format) says "Returns only email message ID, labels, and email headers": the internal date is not promised. So a message's time is its internal date when Gmail gives one, else its Date header when that reads as a time not in the future, as the mail check reads it, else none. A row's time is its newest message's, and a row with none has no time. The pretend Gmail leaves the internal date out of these answers.
  - **Order.** The order of a conversation's messages is not promised, so they are put in order by their time, those with none first. The order of a bundle's answers is not trusted (step 15 in connections).
  - **Tab counts.** No label counts a tab; Gmail calls the estimate an estimate, and so does the answer (`unread_about`).
- **The bundle's address.** The bundle goes to the discovery document's `batch`; the guide's default would be `/batch/gmail/v1`. Neither has been tried against Gmail itself. The trial must confirm it, with the `fields` paths and `format=metadata` on `threads.get`.
- **Processing time** on the free plan, which allows 10 ms a request. Measured on this PC inside the local runtime, workerd, by `test/time-mail-read.ts`, over 200 runs in blocks of 10, against answers made up at Gmail's sizes. The runtime's clock moves in whole milliseconds, so each figure is the mean of a block.

  | Read | Mean | Slowest block |
  | --- | --- | --- |
  | A page of 25 read cold | about 0.8 ms | 1.0 ms |
  | A page of 25 with 22 known | about 0.3 ms | — |
  | A page of 50 read cold | about 1.4 ms | 1.5 ms |
  | A page of 25 conversations of 20 messages | about 2.7 ms | 3.2 ms |
  | One message with 100 KB of HTML | about 0.8 ms | — |
  | One message with 700 KB of HTML | about 4.5 ms | 5.6 ms |
  | 500 records of changes | about 0.5 ms | — |

  Single runs in the same loop reached 17 to 22 ms now and then, also for small answers, which looks like the runtime collecting memory after hundreds of runs in one isolate. Decoding a large page's HTML was most of the processing of reading it (about 2.6 ms of 6.5 for 700 KB before the change), so the HTML is handed to the screen undecoded and the screen decodes it. These are local figures: the read-only measurement on the trial install, after merge, settles it.
- **Quota.** A page read cold costs 10 units for the page and 40 a conversation; a page held as known costs 10. Changes cost 2 a page. A message read whole costs 60, and its conversation's headers 40 ([Quotas](https://developers.google.com/workspace/gmail/api/guides/quotas)). A mailbox may use 6,000 a minute, shared with the mail check. The screen paces itself in its slice.
- **Opening a mailbox renews its sign-in for each read**, one request to Google's token address each time, as the reader does. Nothing promises how often Google lets a sign-in be renewed. If asking every 30 seconds proves too often, keeping the short-lived sign-in sealed in connections' own row for its lifetime would be a change to connections, for its own review.

## Piece two, slice 2: organising mail (in review)

This slice lets the person organise mail in Gmail ([issue 71](https://github.com/diligent-communications/diligent-communications/issues/71)): one operation, `mail_change`, that archives, labels, marks read or unread, stars, moves to Trash or back and marks as spam or not, on whole conversations, at most 50 at once. Nothing it does can delete mail for good. The screen offers it on picked rows and on an open conversation, with Gmail's keys, as [app](../app/CONTEXT.md)'s item 16 says; the command line reaches it too. One install serves one person, and only that person may change mail.

### Inputs

- Working: `src/mail-change.ts`, `src/operations.ts`
- Reference: [connections](../connections/CONTEXT.md)

### Process

1. **`mail_change`** (You), for `account`, `threads`, the conversations' IDs separated by commas, at most 50, `change`, and `label` for `label_add` and `label_remove` only. It is a change as [rule 5](../../map/target.md#rules-every-part-keeps) means one: it takes a request ID, and the door keeps the ID, a fingerprint of the input and the answer for 30 days, so the same request ID is answered with the kept answer and Gmail is not asked again. An agent is answered `not_allowed` at every level and on every way in.
2. **The changes**, each on one whole conversation, as connections' step 17 sends them. Each adds or removes Gmail's own labels, which the [page on labels](https://developers.google.com/workspace/gmail/api/guides/labels) says "Can be manually applied": INBOX, SPAM, TRASH, UNREAD and STARRED.

   | Change | Request | Labels |
   | --- | --- | --- |
   | `archive` | modify | INBOX off. Nothing is marked read |
   | `inbox` | modify | INBOX on |
   | `read`, `unread` | modify | UNREAD off, on |
   | `star`, `unstar` | modify | STARRED on, off, on every message of the conversation |
   | `label_add`, `label_remove` | modify | One of the person's own labels on, off |
   | `spam` | modify | SPAM on, INBOX off |
   | `not_spam` | modify | SPAM off, INBOX on |
   | `trash` | trash | Gmail moves it to Trash |
   | `untrash` | untrash | Gmail takes it out of Trash |

   Every change sets a state rather than turning one round, so making it again changes nothing more.
3. **What is refused before anything is asked of Google**, as `invalid_input`, in fixed words that repeat nothing given: an account that is not of the form of this install's own ID for a mailbox, 16 lowercase hexadecimal characters; more than 50 conversation IDs, or one not of its form, letters, digits, `-` and `_`; a change not named above; a label with any other change, `label_add` or `label_remove` without one, a label not of a label ID's form, and a label that is one of Gmail's own, whose IDs are capitals such as INBOX or CATEGORY_SOCIAL. An account of the right form that the install does not have is `unknown_account`, in fixed words: "No mailbox has the ID given." So an address or a line of mail typed where an ID goes reaches no answer, kept answer or activity line.
4. **A mailbox signed in only to read** answers `needs_wider_permission`, after one query and before any request to Google, saying to sign it in again from Mailboxes. Connections' step 17 says which mailboxes those are. A mailbox that is not connected answers what opening it says, such as `disconnected`.
5. **Asking.** One conversation is one request alone. Two to 50 are one bundle. Nothing of Gmail's answer but whether each was changed is used.
6. **What came of each conversation**, by its ID, in the order given:
   - `done`: Gmail answered with that conversation.
   - `gone`: Gmail answered 404, "The requested resource couldn't be found" ([errors](https://developers.google.com/workspace/gmail/api/guides/handle-errors)).
   - `not_done`, with one of the app's own reasons, never Gmail's words: `refused` (Gmail answered 400, as it may for a label deleted since it was listed), `unclear` (its answer inside the bundle was not clear, as connections' step 15 says, so whether Gmail made it is not known), `rate_limited`, `domain_policy`, `refused_address` or `not_reachable`.

   When every conversation was `not_done` for the same reason other than `refused` and `unclear`, the answer is that reason, as a read's is, with the longest wait asked for when `rate_limited`. Otherwise it is `changed`, with the change, each conversation's outcome and the wait when one was asked for.
7. **Nothing of a mail is kept.** The answer, and so the kept answer, names the change, the conversations by their IDs and what came of each. It holds no subject, sender, snippet or label name. The activity line is the door's: who, `mail_change`, `account:<id>` and the result.
8. **Within the free plan.** A change of 50 conversations sends two requests, the sign-in's renewal and one bundle, and at most 12 queries, counted. Its processing inside the local runtime took 0.42 ms on average over 200 runs, the slowest single run 6 ms, the runtime's clock moving in whole milliseconds (`test/time-mail-read.ts`, run on a PC, 2026-11-30). Gmail's [quota page](https://developers.google.com/workspace/gmail/api/reference/quota) counts `threads.modify` and `threads.untrash` at 10 units and `threads.trash` at 20, and allows a mailbox 6,000 a minute, so 50 changes are 500 or 1,000.

### Outputs

- `mail_change`

### Check

`npm test` passes, and each hard rule below has a test that fails when the rule is broken. `test/mail-change.test.ts` opens the parts in the test's own process with the real Gmail client against the pretend Google and Gmail. `test/mail-change-ways.test.ts` uses the running program.

| Hard rule | Test |
| --- | --- |
| Each change moves its labels on every message of the conversation, asks Gmail exactly that, by POST, one alone; archive marks nothing read | `test/mail-change.test.ts`: "each change moves its labels" |
| A change is seen in the mailbox's history as label changes, and keeps every message | `test/mail-change.test.ts`: "a change is seen by the next mail check" |
| 50 go in one bundle; 51 are refused before anything is sent | `test/mail-change.test.ts`: "50 conversations are changed in one bundle" |
| Each conversation says done, gone or not done with the app's own reason; Gmail's words are never handed on | `test/mail-change.test.ts`: "each conversation says what came of it", "a label deleted in Gmail" |
| An answer inside a bundle that is not clear is never done, and a clear one beside it keeps its own | `test/mail-change.test.ts`: "an answer inside a bundle that is not clear is never done" |
| All failing for one reason, alone, in a bundle, or the bundle refused whole, is that reason, with its wait | `test/mail-change.test.ts`: "when every conversation failed for one reason" |
| Never twice: the same request ID gets the kept answer and Gmail is not asked again, even after the mailbox changed | `test/mail-change.test.ts`: "a change is never made twice" |
| A mailbox signed in only to read answers `needs_wider_permission` and nothing is sent; signed in again with the wider permission it changes; narrowed again, it reads only | `test/mail-change.test.ts`: "a mailbox signed in only to read" |
| A disconnected mailbox, one signed in only to read included, and an unknown one are said so before anything is sent | `test/mail-change.test.ts`: "a disconnected mailbox says so" |
| A system label, a label with another change, no label, a change not named, a bad ID: refused before anything is sent | `test/mail-change.test.ts`: "what is not a change is refused" |
| An address or a line of mail typed where the account, a conversation or the label goes is refused in fixed words; an unknown account is fixed words; neither is in an answer, the request ledger, the database or the activity record | `test/mail-change.test.ts`: "what is typed where an ID goes" |
| Only the person: an agent at any level is `not_allowed`, in the process and on its connection | `test/mail-change.test.ts`: "only the person may change mail"; `test/mail-change-ways.test.ts`: "the person changes mail from the screen and the command line" |
| 50 conversations take two requests and at most 12 queries | `test/mail-change.test.ts`: "a change of 50 conversations stays within the free plan" |
| No word of a mail is in the database or the activity record; each line names its mailbox only | `test/mail-change.test.ts`: "after the changes" |
| From the screen and the command line, on a running install | `test/mail-change-ways.test.ts`: "the person changes mail from the screen and the command line" |
| A database made before this slice, with a mailbox connected, reads as before and answers `needs_wider_permission` until the mailbox is signed in again | `test/mail-change-ways.test.ts`: "a database made before mail could be changed" |
| Organising mail cannot permanently delete it. Only the owner's Discard of one unsent draft can do that | [connections](../connections/CONTEXT.md)' `test/never-delete.test.ts` |

### Open

- **Not tried against Gmail.** The trial must confirm that `threads.modify`, `trash` and `untrash` answer as their pages say, inside a bundle by POST with a JSON body as written, and that `fields=id,historyId` cuts the answer.
- **A 404 is not promised.** Gmail's pages do not say what a change to a conversation that no longer exists answers. A 404 is read as `gone`; any other answer is `not_done` with its reason.
- **Which 400s.** Gmail's pages do not say which changes it refuses with 400. A label deleted since it was listed is the one the pretend Gmail refuses; any 400 is `refused`.
- **Where `untrash` puts a conversation** is Gmail's choice. Its [page](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.threads/untrash) says only that it "Removes the specified thread from the trash".
- **Gmail's own Trash rules apply.** This slice never empties Trash, and says nothing of how long Gmail keeps mail there.
- **Star covers the whole conversation.** `threads.modify` "applies to all messages in the thread", so a star marks every message, where Gmail's own screen stars one.
- **Changes made at once.** Two changes to one conversation at the same time, from two devices or by the person in Gmail, are each made as Gmail takes them; the last one Gmail makes stands. Nothing here orders them.
- **A change after a lost answer.** The door keeps the answer only once Gmail has answered. A request whose answer was lost before then, sent again with the same request ID, is asked of Gmail again; every change sets a state, so it changes nothing more.
- **No agent changes mail yet.** Whether an agent may organise mail, and at what level, is for a later slice.
- **A word typed where a conversation ID goes.** Gmail's pages do not say what form its conversation IDs take, so any of letters, digits, `-` and `_` is taken, and named in the answer by what came of it. A single such word typed in place of an ID is kept in that answer as given.
- **The pretend Gmail** answers a change to a conversation with no message left with 404, and a label it does not have with 400, as the trial must confirm Gmail does.

## Still to come in piece one (draft)

The [target map](../../map/target.md#rules-that-belong-to-one-part) is the plan.

### Open

- S4 removes expired words and old kept request answers. No removal runs here. The S6 reads hold the same final release guard when they return text words, and the S7 Texts tab must show only what they return.
- `noticeWrite` writes the `reachable` the message carries, `goneWrites` writes `gone` when a read for a sort finds a message gone, and `goneMarkWrite` when `source_open` does. No program code writes `not_reachable`: a source that cannot be reached changes nothing lasting.
- A linked message deleted in Gmail shows as gone only once `source_open` has found it gone, because only `source_open` checks a linked message.
- A message in Gmail's Trash still exists, so `source_open` answers `open_this` for it.
- A batch that touches more mailboxes than one call's reader can open reads the rest later: their messages read `not_reachable`, so [sorting](../sorting/CONTEXT.md) offers that run no more of their accounts, and a later run reads them.
- A reading already on its way when a disconnect or a sign-in again lands may still be handed to the agent that asked. The mail's words are never stored: what lands is the hand-over's usual offer, by IDs only, and the connection is not changed by it.
- The reader's counts last one call, so when the door makes a call again after a clash, or one request carries several tool calls, each pass spends what the others left, and may read fewer. Its openings last one pass, so every pass opens its mailboxes again, inside the same 16 queries.
- Nothing of slice 4c has been tried against Gmail itself: what [connections](../connections/CONTEXT.md) says under Open applies here.
- Nothing removes a source message for age yet. What decides which unlinked messages may go is settled with [store](../store/CONTEXT.md)'s clean-out.
- `countsByAccount` reads every source message. It is one query, and its cost grows with the list.
- Nothing here has been tried against Gmail itself. The trial must confirm the search words `after:` and `before:` in seconds, that `fields` leaves out the snippet, what `metadata` with `metadataHeaders=Date` really returns, `internalDate` included, the `CHAT` label, what Gmail answers when its interface is not switched on in the person's Google set-up (until then that reads as not reachable), and how page tokens behave: whether the history's keeps working between checks. A page is walked whole by its IDs, so the order inside it does not matter; what rests on Gmail is that a page token asked for again names the same page: for the history the same records, which come in order, and for a listing the same messages, apart from what the watch sees move. The trial must confirm both.
- What the design copes with because Gmail's pages do not promise it, each from the page as read on 2026-11-29:
  - How long a page token lasts, or that a page holds the same entries between calls ([users.messages.list](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/list)). A refused token starts the listing or the pass again; a page that moved is caught by the next whole listing.
  - `resultSizeEstimate` is "Estimated total number of results". It is never read.
  - Whether `after:` and `before:` include their own second, and which time of a message they compare ([Search and filter messages](https://developers.google.com/workspace/gmail/api/guides/filtering)). The reach is rounded outwards once, so this moves its edges by at most a second.
  - `-in:spam`, `-in:trash`, `-in:drafts` and `-in:chats` are not on [Gmail's list of search words](https://support.google.com/mail/answer/7190), so none is sent. Spam and Trash are left out by `includeSpamTrash=false`, whose default the page does not state, so it is sent; drafts and chats by their labels, at the cost of one request for each draft in the reach.
  - Neither `minimal` nor `metadata` is promised to return `internalDate` or a snippet ([Format](https://developers.google.com/workspace/gmail/api/reference/rest/v1/Format)): the time falls back to the `Date` header, which `metadata` promises, then to the time it was noticed.
  - Nothing limits how many messages one history record names ([History](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.history)): one too large to read is met with a full sync (step 6).
  - `CHAT` is not on Google's [page on labels](https://developers.google.com/workspace/gmail/api/guides/labels), which says "other reserved label names exist". It is left out by name, as before.
- A history page read again applies its shifts again, costing at most one more listing. This lasts only while that page is under way, and each check moves the pass on; no test counts that cost.
- The IDs set aside on a page under way are kept to what the page's latest answer lists, so they are a part of one answer, at most 64 KB, inside their column's 120,000 characters. A test changes the answers over sixteen checks with the look back's list full and finds no more kept than that check's answer of the page lists; no test fills the column. The later pass keeps its page's list to what its latest answer lists the same way, but no test changes a history answer for one page token.
- What the watched listing cannot see, because no history record shows it:
  - Gmail's pages promise nothing about how soon search shows a message. A message added before the look back began that search shows only once a listing has walked past the place it would be in is missed by that listing, even before the listing ends; one shown only after the look back's last listing is missed by the look back. The hour's wait before a confirming listing narrows this and does not close it.
  - The [list guide](https://developers.google.com/workspace/gmail/api/guides/list-messages) promises only "reverse chronological order (newest first)", and nothing of messages with the same internal date. Two with one internal date, to the millisecond, that swap across a page edge between two requests can make the walk pass over one of them. Two such messages, one either side of a page edge, are enough.
  - No page promises how soon the history shows a change. A change the history shows only after the confirming pass has passed its end is not seen.
- The confirming listing for 1,000 messages is two pages of 500. It is walked inside one call when the call has the requests for both pages, but it can take several calls, and so ten minutes or more on the five-minute schedule, when the later pass spends a call's requests first, other mailboxes share the call, or the page size has been halved. The longer it takes, the longer the window a shift can fall in.
- A newly connected mailbox shows its look back under way for at least an hour, the reach's end, however little mail it has.
- What a full sync cannot recover:
  - Mail imported into Gmail during the gap with an old date. Gmail's import lets the importer choose its internal date: `dateHeader` is "Internal message time based on 'Date' header in email, when valid" ([InternalDateSource](https://developers.google.com/workspace/gmail/api/reference/rest/v1/InternalDateSource)). No reach short of the whole mailbox lists such mail, and the history that named it is gone. A bulk import is also the likeliest cause of a single history record too large to read.
  - Mail older than 90 days after a gap longer than that: the limit keeps a long outage from handing a person's whole mailbox to the sorting agent.
  - A clock wrong by more than the hour's margin: nothing promises how Google's acceptance time compares with the Worker's clock.
- A very long gap is slow: 60 days of 100 messages a day is about 6,000 messages, about 12 hours of five-minute checks for a mailbox alone and about 42 hours each for three. The screen shows "mail last checked" at once and the look back moving back day by day.
- Mail imported into Gmail can carry any date, as Gmail says "for API-migrated mail, it can be configured by client to be based on the Date header". Such mail dated inside the reach is noticed once, as a message of that date.
- A listing page of one ID that is still over 64 KB is not reachable, and the look back stops there until it is not. No real answer is expected to be that long.
- A look back that was under way in slices on an install made before the watched listing carries on as a listing: its reach is kept, what it had set aside is asked for again, and its listing starts at the first page.
- How fast a look back goes. Each call's later pass and listing page take about three of the 45 requests, so a mailbox checked alone asks for about 42 messages a check, three mailboxes sharing a call about 12 each, and four about 8 each. While its look back is under way, a mailbox is checked every five minutes, whatever `mail_check_minutes` says. A look back of 1,000 messages takes about 25 checks, about two hours, for a mailbox alone, and about seven hours for each of three mailboxes looking back at once. A bigger reach takes longer in proportion. These counts are worked from the limits, not measured on Gmail.
- Whether D1's queries count against the same 50 as the requests to Google is not settled by Cloudflare's pages. The [Workers limits page](https://developers.cloudflare.com/workers/platform/limits/#subrequests) says "A subrequest is any request a Worker makes using the Fetch API or to Cloudflare services like R2, KV, or D1", and lists, for Workers Free, "Subrequests per invocation 50" and "Subrequests to internal services 1,000". The [D1 limits page](https://developers.cloudflare.com/d1/platform/limits/) lists "Queries per Worker invocation (read subrequest limits) 1000 (Workers Paid) / 50 (Free)" and says "a `db.batch()` call counts as a single query against it". Neither says whether a D1 query is one of the 50 subrequests or one of the 1,000 to internal services. This slice reads them as two counts, 50 requests and 50 queries, as the slices before it did: a call makes at most 45 requests to Google and fewer than 50 queries. Read as one count of 50, a busy call would pass it, and so would the earlier slices' 20 requests and 40 queries. The trial on a deployed install must settle which.
- Each request for one message costs 20 of Gmail's quota units, the listing 5 and a history page 2 ([Quotas](https://developers.google.com/workspace/gmail/api/guides/quotas)). A check of one mailbox uses about 850 of the 6,000 a mailbox may use a minute.
- A claim's expiry rests on the database's clock. D1's [page on SQL statements](https://developers.cloudflare.com/d1/sql-api/sql-statements/) says "D1 is compatible with most SQLite's SQL convention since it leverages SQLite's query engine", and its [page on the database API](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch) says of a batch: "Our implementation guarantees that each statement in the list will execute and commit, sequentially, non-concurrently" and "Batched statements are SQL transactions". SQLite's [page on date functions](https://www.sqlite.org/lang_datefunc.html) says "the string 'now', is converted into the current date and time as obtained from the xCurrentTime method of the sqlite3_vfs object in use". No page of D1's says which clock that is, or how it compares with the Worker's. So the claim's expiry is both written and judged by that one clock, and the guard is the landing's first statement: no other statement can change the row before the landing's last one runs.
- The processor time and rows read of a mail check on the hosting plan's free plan, which allows 10 ms of processor time a run, have not been measured. That needs a deployed install, which is its own decision.
- A message whose thread neither its answer nor the entry that named it gives is kept with its own ID as its thread. One whose time neither its internal date nor a `Date` header gives is kept as having happened when it was noticed, so a late-arriving old message counts as new: that errs towards showing the person something.
- A listed entry whose message ID is not of its form is never noticed.
- A message freed of Spam or Trash is missed only when no history the pass reads shows the change: when Gmail never shows it, or when the history is lost and a full sync reaches only as far as its reach (step 6). The code before this change already asked the history for its four types, but noticed only added messages through it: a removal of `SPAM` or `TRASH` only took the message off the look back's set-aside list and counted as a shift, so the message was noticed only if a look back's listing then found it. A message freed before an install's last bookmark under that code, and not found so, is not noticed now; the code before the watched listing asked the history for added messages only. Label IDs arrive as hints, not label names. A look back that outlasts Gmail's history starts again.
- A noticed message records no who: the shape has no place for it. The check row that noticed it says who checked.
- The look back's reach is days before the look back began, not before the mailbox was connected.
- Counted as characters divided by four, this contract with its references and working files is above the 8,000-token guide for one read.


### Exact Mail attachment permissions

The owner can allow one named agent to read an attachment from a selected mailbox, message and part with an explicit UTC expiry. The source checks the original through the normal attachment reader and binds its exact SHA-256 revision before recording the permission. The permission record holds identity, revision, expiry and revocation metadata. It does not hold file contents, file names or credentials. The ordinary owner-only file download remains available separately.

An agent sees only its active permissions and requests a read by permission ID through the ordinary CLI or MCP operation. The door checks current agent standing, and Sources rechecks the original revision, connected mailbox, full handover setting and permission at the final landing. A rejected, missing, stale, expired or revoked permission returns no bytes. Successful reads return complete base64url bytes through the named operation. The owner can inspect or revoke the permission from the attachment or from the command line.

### Outputs

- Exact revocable Mail attachment permissions for named agents
