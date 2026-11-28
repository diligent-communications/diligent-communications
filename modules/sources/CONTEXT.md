---
build_step: 1
status: draft
consumes: ["../store/CONTEXT.md", "../../contracts/CONTEXT.md#reading", "../../contracts/CONTEXT.md#source-message", "../../contracts/CONTEXT.md#who-did-it", "../../contracts/CONTEXT.md#work"]
produces: ["The list of source messages", "The reader a running install has"]
---
# sources — What exists at each source

One job: say what exists at each source.

## What it owns

The list of source messages.

## What it never does

It never holds a Google sign-in, and it never decides an outcome. Its table has no place for a message's words: step 1 of the process says how.

## Slice 3: what sorting reads (complete)

This slice writes the smallest part of this folder that [sorting](../sorting/CONTEXT.md) needs: the list of source messages, and the place a reader fills. It has no operation yet. The next slice builds noticing new mail and reading a real message behind this seam, without changing what sorting calls.

### Inputs

- Working: `src/sources.ts`
- Reference: [store](../store/CONTEXT.md)
- Reference: [Source message](../../contracts/CONTEXT.md#source-message)
- Reference: [Reading](../../contracts/CONTEXT.md#reading)
- Reference: [Who did it](../../contracts/CONTEXT.md#who-did-it)
- Reference: [Work](../../contracts/CONTEXT.md#work)

### Process

1. **Rows.** Every source message is one row of one table, in the [Source message](../../contracts/CONTEXT.md#source-message) shape, with a column for each of its fields and no other. So the table has nowhere to put a subject, a sender or a body. It refuses a space in a provider's ID, a thread's ID or the label IDs, and anything over their limits, so none of them can hold a sentence. It refuses a reason over its limit, and an outcome that does not say who, when and in which run. The step holds those limits written out. A message is in the table once: its kind, its account and the provider's ID together are unique.
2. **Noticing.** `noticeWrite` makes the write for one message that waits to be sorted. It refuses anything that is not exactly a source message, and one that already names an outcome. A message the table already has is not added again. Both times are written the one way a time sorts as text. In this slice only the tests' pretend mailbox calls it; the next slice's mail check will.
3. **Reads sorting uses.** `waitingMessages` gives the messages with no outcome, oldest first, at most the number asked for, leaving out the accounts named, at most 50 of them. `countsByAccount` gives, for each account that has a message, how many wait and how many are held. Given a time, it looks only at the messages noticed by then: so an account whose first message was noticed later is not in its answer. `heldMessages` gives the held ones, the longest held first. `messageById` gives one. Each is one query.
4. **Writes sorting uses.** This part never decides an outcome: only [sorting](../sorting/CONTEXT.md) calls these, and it writes the line of its own history in the same landing.
   - `outcomeWrites` gives one waiting message its outcome: what, the reason, who, when and in which run. It lands only while the message still waits, so two outcomes for one message never both land.
   - `goneWrites` marks waiting messages the provider no longer has as gone and gives them the outcome named, in two statements however many there are, at most 50. It lands only while every one of them still waits.
   - `releaseWrites` sends a held message back to wait, only while it is still held, with the same time of holding as was read. That time is all that tells one hold of a message from another: the limit is under Open.
   - `stillWaiting` makes a landing clash unless exactly that many messages still wait or, given a time, that many of the ones noticed by then.
   - `stillWaitingThese` makes a landing clash unless every one of the messages named still waits, at most 50 of them. `goneWrites` rests on it.

   The first two refuse, before anything is written, an outcome whose reason does not fit it or that does not say who and in which run.
5. **The reader.** A [reader](../../contracts/CONTEXT.md#reading) reads one message's words at its source. This part offers `noReaderYet`, which answers `not_reachable` for every message: nothing can be read, which is never the same as gone. Which reader a running install has is the [host](../host/CONTEXT.md)'s to say.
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
| An outcome is given only to a message that still waits; gone lands only while every message it read still waits, and a release only while the message is held with the time of holding it read; a count is kept true, and a count as of a time holds only the messages, and so only the accounts, noticed by then; a write that rests on the messages named clashes when one of them has its outcome | the same test |
| The real entry's reader can read nothing and is fixed in code; no program code names the pretend mailbox or imports from a test folder | "the real entry has a reader that can read nothing" |
| On a real install a message cannot be read, which is never the same as gone, and it stays waiting | the same test |

## Still to come in piece one (draft)

Draft. Noticing new mail (`mail_check`), reading a real message through connections, `source_open`, and how far back a newly connected mailbox is sorted come with the next slice. Texts and calls are later pieces. The [target map](../../map/target.md#rules-that-belong-to-one-part) is the plan.

### Open

- `noticeWrite` writes the `reachable` the message carries, and `goneWrites` writes `gone` when a read for a sort finds a message gone. No program code writes `not_reachable` yet: that comes with the live check of a source.
- Nothing removes a source message for age yet. What decides which unlinked messages may go is settled with [store](../store/CONTEXT.md)'s clean-out.
- `countsByAccount` reads every source message. It is one query, and its cost grows with the list.
- One hold of a message is told from another only by the time it was recorded, to the millisecond. If a held message were sent back, and held again at that same recorded time, a release that had read the first hold would land on the second. No test reaches that, and nothing guards it.
