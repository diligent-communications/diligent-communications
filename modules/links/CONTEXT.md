---
build_step: 1
status: draft
consumes: ["../store/CONTEXT.md", "../../contracts/CONTEXT.md#history-line", "../../contracts/CONTEXT.md#link", "../../contracts/CONTEXT.md#operation", "../../contracts/CONTEXT.md#who-did-it", "../../contracts/CONTEXT.md#work"]
produces: ["Every link, and its undo", "A person accepted on a matter, or taken off it", "The matter of a linked message"]
---
# links — What belongs to what

One job: record what belongs to what.

## What it owns

Every link, who made it, who accepted it, who removed it, and the undo.

## What it never does

It never reads mail, and it never sends. It never deletes a link. It reads no other part: a part that needs links reads them here.

## Slices 2 and 3: links, and the links a sort makes (complete)

### Inputs

- Working: `src/links.ts`
- Reference: [store](../store/CONTEXT.md)
- Reference: [Link](../../contracts/CONTEXT.md#link)
- Reference: [History line](../../contracts/CONTEXT.md#history-line)
- Reference: [Operation](../../contracts/CONTEXT.md#operation)
- Reference: [Who did it](../../contracts/CONTEXT.md#who-did-it)
- Reference: [Work](../../contracts/CONTEXT.md#work)

### Process

Operations, from the [operations table](../../map/target.md#operations). `link_move_message` is listed under [brief](../brief/CONTEXT.md), which does its work with `moveWrites` below.

| Operation | Input | Level | Named results |
| --- | --- | --- | --- |
| `link_accept_person` | `request_id`, `link` | You | `accepted` with `link`; `already_so`; `unknown_link` |
| `link_remove_person` | `request_id`, `link` | You | `removed` with `link`; `already_so`; `unknown_link` |

1. **Rows.** Every link is one row of one table, in the [Link](../../contracts/CONTEXT.md#link) shape. The table refuses a quote or a sender's name over its [limit](../../contracts/CONTEXT.md#link), whoever writes it, and a row whose ends do not match its kind. The step holds those limits written out, so it never changes when a proposed limit does. A message is in force on at most one matter, and a person at most once on a matter: two indexes refuse a second row in force.
2. **Writes other parts use.** `linkWrite` makes the write for a new link and refuses anything that is not exactly a link within its limits. `moveWrites` makes the writes that move a message link: the old link is marked removed by the caller, and a new link in force, made by the caller, carries the same message, quote, sender and time to the other matter. Both land only while the old link is as it was read. `stillPersonLinks` makes a landing clash unless a matter still has exactly the number of person links given, removed ones included, and exactly the number given of them in force. No link is ever deleted, so the first number changes exactly when a person is added. A removed link never comes back, so with the first as it was, the second changes exactly when a person is taken off. [sorting](../sorting/CONTEXT.md)'s `sort_record` calls `linkWrite` for the message link it makes, in force at once, and for the person link, proposed when an agent made it; it calls `stillPersonLinks` when what it decides rests on the matter's people. [brief](../brief/CONTEXT.md)'s `link_move_message` calls `moveWrites`, and the tests' made-up Brief calls `linkWrite`.
3. **Reads other parts use.** `linksOfMatter` gives every link of one matter, removed ones included, oldest first. `personLinksOfMatter` gives a matter's person links the same way, at most the number asked for, in one query whatever else the matter holds. `linksInForceOf` gives the links in force of any number of matters, of both kinds, oldest first, in one query with the matters' IDs as one value; [brief](../brief/CONTEXT.md)'s `brief_list` reads each matter's newest message and its people from them. `linkById` gives one link. `linkHistory` turns links into dated [history lines](../../contracts/CONTEXT.md#history-line) from what each row records: one when it was made, one when it was accepted, and one when it was removed. A person link the person made reads "was added". One anyone else made, an agent, a capture device or the install itself, reads "was proposed": only the name `you` is read as the person.
4. **Accepting a person.** `link_accept_person` takes a person link that is proposed and marks it accepted by the caller. One already accepted answers `already_so`. One already removed answers `changed_since`. A link that is not a person link answers `unknown_link`.
5. **Removing a person.** `link_remove_person` marks a proposed or accepted person link removed by the caller. The row stays. One already removed answers `already_so`.
6. **Two changes at once.** Each change's writes begin with [store](../store/CONTEXT.md)'s `stillTrue` on the link's matter and state as they were read, so a change that landed first is never written over. The [door](../operations/CONTEXT.md) then runs the work once more and answers how the link is now. A message moved twice at once is moved once, and the index on messages in force refuses a second.
7. **Who.** The [door](../operations/CONTEXT.md) records the changes and refused changes, as its contract says. When this part's work found the person link, every answer it gives is recorded on `matter:<id>` of the link's matter, `already_so` and `changed_since` included. Its `unknown_link` names no matter, and nor does a refusal the door makes before the work runs, such as `not_allowed`. Both operations are the person's: an agent is answered `not_allowed`, so a proposed person stays unconfirmed until the person accepts it.

### Outputs

- Every link, and its undo
- A person accepted on a matter, or taken off it

### Check

`npm test` passes, and each hard rule below has a test that fails when the rule is broken. The tests are in `test/links.test.ts` unless another file is named.

| Hard rule | Test |
| --- | --- |
| Moving a message works, leaves a history line on both matters, and deletes nothing | "moving a message to another matter works" |
| A bad move is refused and changes nothing | "a move to where the message already is" |
| One message moved twice at once is moved once, and is in force on one matter only | "the same message moved twice at once" |
| The table itself refuses a second link in force for one message, whatever the code checks | `test/indexes.test.ts`: "the table itself refuses a second link in force for one message" |
| The table itself refuses a second link in force for one person on one matter | `test/indexes.test.ts`: "the table itself refuses a second link in force for one person on one matter" |
| A write that rests on how many people a matter has, and how many of them are in force, lands only while both are as given, and the people are read in one query whatever else the matter holds | `test/indexes.test.ts`: "a write that rests on how many people a matter has" |
| A message link a sort makes is in force at once, a person an agent proposes is unconfirmed, and one already on the matter or taken off it by the person is not proposed again | [sorting](../sorting/CONTEXT.md)'s `test/sorting.test.ts`: "a full sort leaves every message", and "a person the person took off a matter" |
| A proposed person shows as unconfirmed until accepted, and accepting adds a history line | "a person an agent proposed shows as unconfirmed" |
| A matter's history reads only the name `you` as the person: a person link an agent, a capture device or the install made was proposed | "a matter's history reads only the name `you` as the person" |
| Removing a person adds a history line and deletes nothing; a removed person cannot be accepted from a stale page | "removing a person works" |
| A removal read before another removal landed answers `already_so`, and who removed the person and when stay as the first removal left them | [brief](../brief/CONTEXT.md)'s `test/overlap.test.ts`: "a removal read before another removal landed" |
| Each change is recorded on its link's matter, and an unknown link names none | [brief](../brief/CONTEXT.md)'s `test/brief.test.ts`: "each of the five changes by the person" and "a refused change names the matter only when the work found it" |
| An accept read before the person was removed answers `changed_since`, and the person stays removed | [brief](../brief/CONTEXT.md)'s `test/overlap.test.ts`: "an accept read before the person was removed" |
| A move read before the same message was moved answers `changed_since`, and the message is in force once | [brief](../brief/CONTEXT.md)'s `test/overlap.test.ts`: "a move read before the same message was moved elsewhere". The check on the link and the index on messages in force each stop it alone; that test fails only when both are gone |
| An accept and a removal sent at once never write over each other | "accepting and removing one person at once" |
| An agent is refused every link change, and each refusal is recorded | [brief](../brief/CONTEXT.md)'s `test/brief.test.ts`: "every change by an agent" |
| A quote over 300 characters is refused, by `linkWrite` and by the table | [brief](../brief/CONTEXT.md)'s `test/limits.test.ts`: the first two tests |
| The links in force of many matters, a moved message no longer among them on the matter it left, and an accepted or removed person as they now are | [brief](../brief/CONTEXT.md)'s `test/lines.test.ts`: "each matter's line says where it came from" and "each matter's line says who it is with" |

## Piece two, slice 1: the matter of a linked message (in review)

`mattersOfMessages(store, messages)` gives the matter each of these messages is linked to, by a link of kind `message` that is not removed, in one query however many there are. [brief](../brief/CONTEXT.md)'s `matter_by_thread` uses it. It writes nothing. Its test is brief's: [sources](../sources/CONTEXT.md)' `test/mail-read.test.ts`, "the matter each conversation belongs to".

### Outputs

- The matter of a linked message

## Still to come in piece one (draft)

Draft. `matter_merge` and `matter_split`, and project links, are later. The [target map](../../map/target.md#rules-that-belong-to-one-part) is the plan.

### Open

- A message link holds the sender's name as the message gave it. A name in a message is not a verified contact.
