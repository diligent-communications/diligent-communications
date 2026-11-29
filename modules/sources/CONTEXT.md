---
build_step: 1
status: draft
consumes: ["../store/CONTEXT.md", "../connections/CONTEXT.md", "../../contracts/CONTEXT.md#reading", "../../contracts/CONTEXT.md#source-message", "../../contracts/CONTEXT.md#who-did-it", "../../contracts/CONTEXT.md#work"]
produces: ["The list of source messages", "The reader a running install has", "Each account's mail check: its bookmark, its last complete check, its last try and its look back under way", "`mail_check`, and the schedule's mail check", "`source_open`", "Whether each message can still be found at its source"]
---
# sources — What exists at each source

One job: say what exists at each source.

## What it owns

The list of source messages, and each account's mail check.

## What it never does

It never holds a Google sign-in, and it never decides an outcome. Its table has no place for a message's words: step 1 of the process says how.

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
   - `goneWrites` gives waiting messages the provider no longer has the outcome named, and marks gone those not marked already, in three statements however many there are, at most 50. So a message `source_open` marked gone first is given its outcome and its line of history once, and its mark is not written again. It lands only while every one of them still waits.
   - `releaseWrites` sends a held message back to wait, only while it is still held. Which hold was read is for [sorting](../sorting/CONTEXT.md#check) to guard: its table of every landing names the guard.
   - `stillWaiting` makes a landing clash unless exactly that many messages still wait or, given a time, that many of the ones noticed by then.
   - `stillWaitingThese` makes a landing clash unless every one of the messages named still waits, at most 50 of them. `goneWrites` rests on it.

   The first two refuse, before anything is written, an outcome whose reason does not fit it or that does not say who and in which run.
5. **The reader.** A [reader](../../contracts/CONTEXT.md#reading) reads one message's words at its source. This part offers `noReaderYet`, which answers `not_reachable` for every message, for parts opened with no way to reach a mailbox, as some tests open them: nothing can be read, which is never the same as gone. The reader a running install has is slice 4c's, and the [host](../host/CONTEXT.md) names it.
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
| The real entry's reader is the Gmail reader, fixed in code, and no setting, variable or header can choose another; no program code names the pretend mailbox or imports from a test folder | "the real entry's reader is the Gmail reader" |
| On a real install with no mailbox connected a message cannot be read, which is never the same as gone, and it stays waiting | the same test |

## Slice 4b: noticing new mail (complete)

This slice notices new mail in each connected mailbox, by the person's `mail_check` and on the schedule, against a pretend Gmail. It reads no message's words: slice 4c does.

### Inputs

- Working: `src/mail-check.ts`, `src/operations.ts`, `src/sources.ts`
- Reference: [connections](../connections/CONTEXT.md)
- Reference: [Source message](../../contracts/CONTEXT.md#source-message)
- Reference: [Who did it](../../contracts/CONTEXT.md#who-did-it)

### Process

1. **Each account's mail check** is one row of `sources_mail_checks`: the bookmark, which is Gmail's history ID up to which everything is noticed; the later pass under way, with the history ID it will end at, the page token of its page under way and how many of that page's entries are done; the look back under way, if one is, with the edge of its reach, the slice under way and the IDs of that slice already looked at and not noticed; the last complete check, when and by whom; the last try, when, by whom, its result and whether it completed; and the claim. This part never sees a sign-in: every request to Gmail goes through [connections](../connections/CONTEXT.md)' `openMailbox`.
2. **`mail_check`** is the person's (level You), so an agent is refused it on its connection. Input: `account`, the ID of one mailbox, or none for every mailbox that is not disconnected. It takes no request ID and keeps no answer: each account's check lands by itself, apart from the door, so a kept answer could disagree with the work, and a check is safe to repeat by itself, since a message is noticed once and one check of an account runs at a time. Each call gets its own answer and its own activity line. It answers `checked` with `entries`, one for each account it looked at, each with `account`, `result`, `noticed` (how many messages it noticed), `complete` and `wait_seconds`. `complete` says whether the later pass reached its end; a look back still under way does not keep it from completing. A named account that does not exist answers `unknown_account`. An entry's result is one of: `checked`; `needs_sign_in`; `setup_refused`; `unreadable`; `not_reachable`; `refused_address`; `rate_limited`, with the wait Gmail asked for, or none; `domain_policy`; `already_checking`; `later`, a mailbox not checked this time; and `disconnected`. Each description says what was found and nothing more: advice is the screen's.
3. **Turns.** A mailbox that needs sign-in, or a named one that is disconnected, is answered from what is known, with no request and no turn. Only the mailboxes that will be asked of Gmail take turns: the least recently tried first, as many as each can be given at least four requests and eight queries, which is four in one call. The others answer `later`. Every one that had a turn has its try time moved when its check lands, so the ones answered `later` go first next time.
4. **The claim.** Before any request, one statement takes the account: only when it has no claim, or its claim has run out. It returns the row as it was claimed, which is the read the check rests on. A claim is a new random ID each time, good for five minutes from when it was taken. A second check of the account while the claim holds, by the person or the schedule, answers `already_checking` and sends nothing. A check sends no request once four minutes have passed since its claim. Its last landing gives the claim up. A check that died is let go when its claim runs out.
5. **New mail first.** A first check takes the mailbox's history ID from its profile: that is the bookmark from then on, and a look back starts. Every turn then does the later pass first, what arrived since the bookmark, and spends what is left of its share on the look back. "Mail last checked" moves when the later pass completes, whether or not a look back is under way.
6. **The later pass** asks for the history of added messages since the bookmark, 15 records a page. It fixes the history ID it will end at when its first page is read, and keeps between calls its page token and how many of that page's entries are done, because the history is a record that only grows: the entries before that position were noticed, gone or left out. Each message an entry names that is not yet noticed is asked for. When the last page is done the bookmark moves to the end it fixed, and the pass completes. A page token Gmail refuses starts the pass again from its first page, with the same end. When Gmail says it keeps no history from the bookmark (its 404), the profile gives a new bookmark, and a look back starts again over the reach as it now is.
7. **The look back** is its own progress, kept between calls as how far it has got. It walks back from an hour after it started to `mail_look_back_days` before it started (14 unless changed), newest first, in slices of at most one day. A slice is asked for by time, `after:` and `before:` in seconds, each one second wider, leaving out Spam, Trash, drafts and chats by Gmail's own search words, 500 IDs a page, IDs only. A slice's listing is always one request. If Gmail's answer says there is another page, the slice is too wide: its newer half is kept and listed again, down to one second. Each message a listing names that is not yet noticed or looked at is asked for. The slice is done only when a listing of it finds nothing new, so a slice in which something was found is listed again. The next older slice is then up to twice as wide, at most a day. The look back ends when its oldest slice is done.
8. **Each message.** A message is asked for in the `minimal` format, with `fields` naming its ID, thread, labels and date, so no words are asked for. Only its ID and labels are required, which is all Google's page promises for `minimal`. Whether it is left out is read from every label Gmail returned: one labelled `SPAM`, `TRASH`, `DRAFT` or `CHAT` is not noticed. Only then are the labels cut down to the 50 kept as hints. Its thread is the answer's, or else the one the list or history entry that named it gave, or else its own ID. When it happened is the answer's date, or else the time it was noticed. One gone by then is not noticed and does not hold the pass back. A listed entry whose message ID is not of its form is passed over, and the rest of the page is used.
9. **Limits.** One call makes at most 20 requests to Google, renewals included, and the check at most 40 database queries, connections' included, counted as it goes; the door and the host make three more. The mailboxes that take turns share both evenly. A check stops before either runs out, keeping back the queries its landing needs, with its progress kept, and the next check carries on. The IDs a listing names are looked up in one query, however many there are.
10. **The landing.** Each account's check lands by itself when it stops, apart from the operation, in one landing: the messages it noticed, its progress, its try, and the claim given up. Every time in it is read when it is written. A noticed message's `noticed_at` is that time. Every result a check records, a failure included, lands only while the check still holds its claim and the mailbox is still at a version connections gave: the one the renewal read, or the one its own write of a rejection left. No result is ever written without a version to guard it: when opening the mailbox throws before a version is read, nothing is recorded for the try, its claim is let go, and the entry says `later`. When it does not land, nothing it found is kept, its try included, and its claim is given up if it still holds it. The entry then says the account's state as it then is: `needs_sign_in`, `disconnected`, or `later` when it is still connected, because it was not checked this time. A check in flight when a disconnect or a sign-in again lands may still send its remaining requests for that call; its landing is refused, so nothing is noticed. The operation's own landing is its activity line.
11. **What cannot be checked.** A failure stops that account's check and lands what was found before it, with the try. No failure moves the bookmark or the last complete check, changes an account's state or removes anything. Only Google's rejection of the sign-in, which connections writes, makes an account need sign-in; the try that found it is recorded under the version that write left, so the Brief and `sort_status` show the rejection as the last try. A failure for one account, a thrown one included, does not stop the others.
12. **What sorting shows.** `mailCheckStates` gives each account's last complete check, last try, and, while a look back is under way, how far it has got and the edge of its reach, in one query, for [sorting](../sorting/CONTEXT.md)'s `sort_status`.
13. **The schedule's check.** `scheduledMailCheck` reads `mail_check_minutes` (15 unless changed) and checks only when the minute the run was scheduled for, counted from 1970, is a multiple of it. It does the same work as `mail_check` for every account that is not disconnected, as Diligent's own work: it is recorded on its own rows as `diligent`, with no activity line and no kept answer, because no caller asked. Only [host](../host/CONTEXT.md)'s scheduled handler calls it.

Every write, the read it rests on, and the guard that keeps it whole when two arrive together:

| Write | What it writes | Read it rests on | Guard |
| --- | --- | --- | --- |
| The claim | The claim's ID and when it runs out, adding the account's row if it has none | The row, returned by the same statement | One statement that takes the account only with no claim or one that has run out. So of two checks at once, one claims it and the other answers `already_checking` |
| A check's landing | The messages noticed, the bookmark, the later pass's page and position, the look back's slice and what it left out, the last complete check when it completed, the try, and the claim given up | The row as claimed, the messages already noticed, and the mailbox's version as connections gave it: as the renewal read it, or as its write of a rejection left it | Lands only while the claim is still this check's own ID, and while the mailbox is still at that version: connected, for a check that asked Gmail, and needing sign-in at the version after the rejection, for the try that found it. With no version read, as when opening the mailbox threw, it is not made, and only the claim is let go. A message is added only once by its kind, account and the provider's ID. The two times are never moved earlier than the row's |
| Letting a claim go | The claim, cleared | None | Only while the claim is still this check's own ID |

### Outputs

- The list of source messages
- Each account's mail check: its bookmark, its last complete check, its last try and its look back under way
- `mail_check`, and the schedule's mail check

### Check

`npm test` passes, and each hard rule below has a test that fails when the rule is broken. Every test uses the pretend Gmail, a function that never sends and never listens, behind the real Gmail client, which runs in full against it.

| Hard rule | Test |
| --- | --- |
| A first check notices the last 14 days, sent mail included, and not Spam, Trash, drafts or chats, and asks Gmail exactly what is written in the test: the profile, the later pass, then slices of at most a day that meet, newest first, 500 a page, IDs only, and each new message in the minimal format | `test/mail-check.test.ts`: "a first check notices the last 14 days" |
| A message answered with only its ID and labels is noticed, its thread from the list or history, and its time the time it was noticed | the same file: "a message Gmail answers with only its ID and labels" |
| A look back cut off between calls while the list changes, a message it noticed deleted, misses nothing | the same file: "a look back cut off between calls while the list changes" |
| A slice in which something new was found is listed again before it is done, so a message the list moved while it was read is found | the same file: "a slice in which something new was found is listed again" |
| One listed entry whose ID is not of its form does not hold the pass back | the same file: "one entry Gmail lists with an ID that is not of its form" |
| Being left out is read from every label, before the hints are cut to fifty | the same file: "whether a message is left out is read from every label" |
| The setting changes the reach | the same file: "changing the setting changes how far back" |
| A later check notices what arrived since, once; history's drafts, chats, spam and trash are not noticed; a check with nothing new still counts | the same file: "a later check notices what arrived since" |
| A bookmark Gmail keeps no history from: a look back, nothing missed in its reach, nothing twice | the same file: "a bookmark Gmail keeps no history from" |
| New mail first: four mailboxes share a call, one with 1,600 messages in a day; every call notices some or finishes a slice, mail arriving during the look back is noticed by the next check, and "mail last checked" moves | the same file: "four mailboxes share a call" |
| A slice whose listing has another page is halved, its newer half kept, until one page holds it | the same file: "a slice whose listing has another page is halved" |
| A 404 on the later pass while a look back is under way starts the look back again over the reach as it now is | the same file: "a 404 on the later pass while a look back is under way" |
| A history page's progress is a position: a page naming over 500 messages left out or gone, with good mail behind, is got through | the same file: "a history page naming over 500 messages" |
| Cut off at the renewal, the profile, the list, part way down a page, a history page or part way down one: the next checks finish it, nothing is missed or noticed twice, and "last checked" moves only when one completes | the same file: "a check cut off at each point" |
| A landing that is refused keeps nothing and says `later`; a check that died lets the account go when its claim runs out; the last landing gives the claim up | the same file: "a check whose landing is refused" |
| A page token Gmail refuses starts the history pass again from its first page, with the same end | the same file: "a page token Gmail refuses" |
| A message gone before it is fetched is not noticed and does not hold the page back | the same file: "a message gone by the time it is fetched" |
| No call makes over 20 requests to Google or 50 database queries, the door's included, counted, and repeated checks reach the end; mailboxes share both, and the ones not reached answer `later` and go first next time | the same file: "a busy mailbox", "six busy mailboxes checked at once", "history records that each name over a hundred messages" |
| A check stops before its query budget runs out, with its progress kept | the same file: "a check stops before its query budget runs out" |
| A mailbox that needs sign-in takes no turn: over a few calls every connected one is checked, and each that needs sign-in says so every time | the same file: "a mailbox that needs sign-in takes no turn" |
| A mailbox that cannot be checked says why: not reachable (no answer, 5xx, 401, other 403), `refused_address`, `rate_limited` with the wait, `domain_policy`, `setup_refused`, `unreadable`, `needs_sign_in`; only the last changes lasting state, and the try is kept | the same file: "a mailbox that cannot be checked says why", "a sign-in the install key cannot open", "Gmail that does not answer" |
| Two accounts apart: their own bookmark, last check and waiting count; a mail in both is a message in each; one failing does not stop the other | the same file: "two accounts are checked apart" |
| Two checks at once: one runs, the other, the schedule's included, answers `already_checking` and sends nothing | `test/mail-overlap.test.ts`: "two checks of one account at once" |
| `mail_check` refuses a request ID; two calls at once each get a true answer and a line of their own, and nothing is kept | the same file: "mail_check takes no request ID" |
| A result found before a sign-in again is dropped, and the entry says `later`, whose description says only that it was not checked this time | the same file: "a result found before a sign-in again" |
| The try that finds a sign-in rejected is recorded under the version the rejection left; a throw while opening, across a sign-in again, records nothing and says `later` | `test/mail-check.test.ts`: "the try that finds the sign-in rejected is recorded" |
| A check racing a disconnect notices nothing, and no sign-in comes back | the same file: "a check racing a disconnect" |
| A check racing a sort: a message is offered only once it is whole, and the check changes nothing of the run | the same file: "a check racing a sort" |
| The schedule checks every account as `diligent`, with no activity line, only on the interval, by the time it was scheduled for; a failure, a thrown one included, does not stop the others | the same file: "the schedule checks every connected account". `test/mail-ways.test.ts`: "the schedule checks every connected mailbox" |
| Only the host's scheduled handler calls the schedule's check | `test/mail-overlap.test.ts`: "only the host's scheduled handler calls" |
| At reference nothing an agent starts makes a request to Google, and an agent is refused `mail_check` | the same file: "at reference, nothing an agent starts" |
| The person checks from the screen and the command line; an agent is refused on its connection; a Read agent sees the last check | `test/mail-ways.test.ts`: "the person checks mail from the screen and the command line" |
| No word of a pretend mail, its snippet, subject, sender, body or the mailbox's address, is in the database, an answer, the activity record or the logs, with Gmail answering each message whole and the words shown to have reached the client first | `test/mail-check.test.ts`: "a message whose words reach the program". `test/mail-ways.test.ts`: "after checks of every kind, no word of a pretend mail". `test/mail-check.test.ts`, after the checks that were cut off or refused: "after every kind of check in this file" |

## Slice 4c: reading a message through, and opening the original (complete)

This slice gives a running install the reader that reads each message from Gmail, and `source_open`, against a pretend Gmail. It changes nothing of the mail check.

### Inputs

- Working: `src/reader.ts`, `src/operations.ts`, `src/sources.ts`
- Reference: [connections](../connections/CONTEXT.md)
- Reference: [Reading](../../contracts/CONTEXT.md#reading)
- Reference: [Source message](../../contracts/CONTEXT.md#source-message)

### Process

1. **The reader.** `gmailReader(connections)` is the [reader](../../contracts/CONTEXT.md#reading) of a running install, and [host](../host/CONTEXT.md) makes one for each request from that request's connections. This part never sees a sign-in. For a message of kind `mail`, it opens the message's mailbox through connections' `openMailbox` and asks for the message in the `full` format ([connections](../connections/CONTEXT.md), step 10). It is the reader of one call: [host](../host/CONTEXT.md)'s parts give each run of sorting's work a pass of its own, `pass()`, so the door's second pass after a clash and each of the tool calls one request carries at once read through their own. A pass opens each mailbox once and remembers it in memory for its own reads only, so ten messages of one mailbox cost one opening. Another pass opens its mailbox again, so a disconnect or a sign-in again that landed in between is found, and no new request goes to Gmail with the sign-in opened before it, even while another tool call's read is still on its way. A read already on its way when it lands still finishes. Openings, of every pass, are made one at a time, and the queue that orders them keeps no mailbox. A read comes to: the words, `read`; Gmail's answer that it does not have the message, `gone`; `rate_limited`, with the wait Gmail asked for; an answer that asked to be sent elsewhere, `refused_address`; a mailbox whose sign-in Google rejected, `needs_sign_in`; and everything else, `not_reachable`: no answer, a failure on Google's side, a refused Google set-up, a sign-in the key cannot open, a disconnected or unknown mailbox, an organisation's policy. Not reachable is never gone. A message too large to read whole is asked for once more, for its two headers and its snippet, and that answer is read like any other: if it fails, the message reads as that failure, never as an empty mail.
2. **Limits.** The reader of one call makes at most 20 requests to Gmail, and its openings of mailboxes take at most 16 database queries, each counted as the four it may take until it has taken them. Both are counted across the whole call, every pass and every tool call of the request together, so a pass made again spends what the first left. A message too large to read whole takes two of the 20, and when none is left for its second read it reads `not_reachable`. A message whose mailbox cannot be opened inside what is left, or whose request would pass the 20, reads `not_reachable` this time and stays waiting. An opening makes at most one request, to Google's token address, and takes at least one query, so a call makes at most 13 openings, and with the 20 to Gmail stays under the 50 outside requests the hosting plan allows a call. At the `reference` level [sorting](../sorting/CONTEXT.md) does not call the reader, so nothing an agent starts makes a request to Gmail.
3. **`source_open`** is the person's (level You), so an agent is refused it on its connection. It is a read: it takes no request ID, keeps no answer and leaves no activity line, and the operations list marks it as a read that may write bookkeeping. Its input is `message`, Diligent's ID for a message. An ID no message has answers `unknown_message`. A message already marked gone answers `gone`, and nothing is asked of Gmail. Otherwise it opens the message's mailbox and asks for the message in the `minimal` format, the request the mail check already makes. Gmail's answer that it has it answers `open_this` with `address`, connections' address for opening it (step 12 there). Gmail's answer that it does not have it answers `gone`, and marks it gone. Anything else, a mailbox that cannot be opened included, answers `not_reachable` and marks nothing.
4. **Gone.** `goneMarkWrite` marks one message gone, in one statement, only while it is not marked yet, so it is written once. `goneWrites` marks it the same way, so the mark is written once whichever of `source_open` and a sort finds it first. It touches no outcome, link or matter: a linked message's link, its quote and its matter's history stay. Nothing writes the mark back, and no failure writes it. A waiting message that a sort finds gone is recorded by [sorting](../sorting/CONTEXT.md) as it was before this slice. In this slice a linked message is checked only by `source_open`, because a sort reads only messages with no outcome.
5. **What the Brief shows.** `reachableOf` gives `yes` or `gone` for any number of messages, in one query, with the IDs sent as one value. [brief](../brief/CONTEXT.md)'s `matter_get` puts it on each of a matter's messages.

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

### Check

`npm test` passes, and each hard rule below has a test that fails when the rule is broken. `test/read.test.ts` opens the parts in the test's own process over a test install's database, with the real reader and the real Gmail client, against the pretend Google and the pretend Gmail, so that one request can be held while another call lands. `test/read-ways.test.ts` uses the running program, with the real reader inside the runtime, through the three ways in.

| Hard rule | Test |
| --- | --- |
| A full sort at `full` hands the agent each message's sender, subject and body, by the body's rule, with the expected words written in the test; a mail too large is read from its headers and snippet, or from its headers alone when Gmail gives no snippet, and stops nothing else; every message ends with one outcome; every marker, the attachment's name and the HTML's included, first reached the client | `test/read.test.ts`: "read through". `test/read-ways.test.ts`: "a full sort of connected pretend mailboxes at full", "the body's rule holds inside the runtime" |
| A waiting message deleted in Gmail is recorded gone and the run goes on; no answer, a failure, a rate limit, each also with a body over the limit, a refused set-up and a rejected sign-in each read as their own name, none is read again from its headers, and none marks anything gone; only the rejection changes a mailbox's state | `test/read.test.ts`: "a waiting message deleted in Gmail is recorded gone" |
| A message too large whose second read fails, or is rate limited, reads as that failure, with error words Gmail marked that are in no field of the answer, and stays waiting | `test/read.test.ts`: "a message too large to read whole whose second read fails" |
| `source_open`: the address for a message that is there, built from the mailbox's address and Gmail's ID only; `gone` for one deleted, marked gone, with the matter's summary, quote and history as they were and its message saying gone; gone again with no request; `not_reachable` when Gmail fails, marking nothing; `unknown_message`; an agent refused; no request ID, and no activity line | `test/read.test.ts`: "source_open: the address" |
| `source_open` from the screen and the command line; refused on the agent connection at either level; `matter_get` gives each message's `reachable` | `test/read-ways.test.ts`: "source_open from the screen and the command line" |
| At `reference`, a full sort makes no request to Gmail from anything an agent started | `test/read.test.ts`: "at reference" |
| A `source_open` racing a disconnect changes nothing of the connection and stores nothing | `test/read.test.ts`: "a source_open racing a disconnect" |
| A read racing a sign-in again changes nothing of the connection and stores nothing against it | `test/read.test.ts`: "a read racing a sign-in again" |
| A hand-over made again after a clash opens its mailbox afresh: after a disconnect that landed while the first pass read, the second pass sends Gmail no request | `test/read.test.ts`: "a hand-over made again after a clash" |
| Two hand-overs in one request at once, as one batch of tool calls carries them: the one made again after a clash and a disconnect sends Gmail no request while the other's read is still on its way | `test/read.test.ts`: "two hand-overs in one request at once" |
| A message found gone by `source_open` and by a sort, either first, has its mark written once, counted by a trigger on every statement that writes it, and its outcome and line of history once | `test/read.test.ts`: "a message found gone by source_open and by a sort" |
| A `source_open` racing a mail check changes nothing of the check's | `test/read.test.ts`: "a source_open racing a mail check" |
| One batch of 10 at `full`, counted as the host makes it: at most 20 requests to Gmail and under 50 database queries | `test/read.test.ts`: "one batch of 10 at full, counted" |
| The reader of one call makes at most 20 requests to Gmail and spends at most 16 queries opening mailboxes, its passes together, and the rest read `not_reachable`; a message too large takes two of the 20, and when the 20 run out before its second read it reads `not_reachable` with no second request | `test/read.test.ts`: "the reader keeps to its limits in one call" |
| Requests stay on Gmail's address, by GET, with no redirect followed, and no attachment is asked for | `test/read.test.ts`: "requests stay on Gmail's address" |
| No word of a pretend mail, in its sender, subject, body, snippet, HTML or an attachment's name, nor Gmail's marked words of a failed second read, is in the database, a kept answer, the activity record or the logs, after reads, opens and every failure; the logs are searched whole, every field of a logged object or error included | `test/read.test.ts`: "after every read, open and failure in this file". `test/read-ways.test.ts`: "after the reads and the opens" |

## Still to come in piece one (draft)

Draft. Texts and calls are later pieces. The [target map](../../map/target.md#rules-that-belong-to-one-part) is the plan.

### Open

- `noticeWrite` writes the `reachable` the message carries, `goneWrites` writes `gone` when a read for a sort finds a message gone, and `goneMarkWrite` when `source_open` does. No program code writes `not_reachable`: a source that cannot be reached changes nothing lasting.
- A linked message deleted in Gmail shows as gone only once `source_open` has found it gone, because only `source_open` checks a linked message.
- A message in Gmail's Trash still exists, so `source_open` answers `open_this` for it.
- A batch that touches more mailboxes than one call's reader can open reads the rest later: their messages read `not_reachable`, so [sorting](../sorting/CONTEXT.md) offers that run no more of their accounts, and a later run reads them.
- A reading already on its way when a disconnect or a sign-in again lands may still be handed to the agent that asked. The mail's words are never stored: what lands is the hand-over's usual offer, by IDs only, and the connection is not changed by it.
- The reader's counts last one call, so when the door makes a call again after a clash, or one request carries several tool calls, each pass spends what the others left, and may read fewer. Its openings last one pass, so every pass opens its mailboxes again, inside the same 16 queries.
- Nothing of slice 4c has been tried against Gmail itself: what [connections](../connections/CONTEXT.md) says under Open applies here.
- Nothing removes a source message for age yet. What decides which unlinked messages may go is settled with [store](../store/CONTEXT.md)'s clean-out.
- `countsByAccount` reads every source message. It is one query, and its cost grows with the list.
- Nothing here has been tried against Gmail itself. The trial must confirm the search words, `before:` included, that `fields` leaves out the snippet, what `minimal` really returns, the `CHAT` label, what Gmail answers when its interface is not switched on in the person's Google set-up (until then that reads as not reachable), and how page tokens behave: whether the history's keeps working between checks. The later pass's position rests on a history page answering the same entries in the same order each time it is asked for with the same token: the trial must confirm that too.
- A single second holding more than one page of mail, over 500 messages, cannot be halved further: only its first page is listed, and what is beyond it is missed.
- A look back notices only as many messages a turn as its share allows. At the default settings, a mailbox checked alone has 20 requests a call: after the later pass and one listing, about 17 messages a check, about 68 an hour on the 15-minute schedule. Four mailboxes sharing a call have five requests each: about 2 messages a check each, about 8 an hour. A month of a busy mailbox can take days.
- A message whose thread neither its answer nor the entry that named it gives is kept with its own ID as its thread. One whose date its answer leaves out is kept as having happened when it was noticed, so a late-arriving old message counts as new: that errs towards showing the person something.
- A listed entry whose message ID is not of its form is never noticed.
- A mail first seen in Spam or Trash and moved out later is not noticed: the history pass asks only for mail added. Label IDs arrive as hints, not label names. A look back that outlasts Gmail's history starts again.
- A noticed message records no who: the shape has no place for it. The check row that noticed it says who checked.
- The look back's reach is days before the look back began, not before the mailbox was connected.
- Counted as characters divided by four, this contract with its references and working files is above the 8,000-token guide for one read.
