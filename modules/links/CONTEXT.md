---
build_step: 1
status: draft
consumes: ["../store/CONTEXT.md", "../../contracts/CONTEXT.md#history-line", "../../contracts/CONTEXT.md#link", "../../contracts/CONTEXT.md#operation", "../../contracts/CONTEXT.md#who-did-it", "../../contracts/CONTEXT.md#work"]
produces: ["Every link, and its undo", "A person accepted on a matter, or taken off it", "The matter of a linked message", "The linked history of a person", "A matter on a project, read from either end"]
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

## Linked history of a person

### Inputs

- Working: `src/links.ts`
- Reference: [Link](../../contracts/CONTEXT.md#link)
- Reference: [store](../store/CONTEXT.md)

### Process

`linkedHistoryOfPerson(store, person, { size, before })` reads one page. Size defaults to 30 and accepts whole numbers from 1 to 100. Pass the returned `next` as `before` for the same person. The query reads current links in one statement and fetches one extra row to find the end of the page. It scans the existing unique index of in-force person assignments for the selected person and uses the existing by-matter index for active messages. This read uses Links' first four schema steps.

Each row carries `matter`, `message`, `at` and `shared`. A matter qualifies when the selected person's assignment is active and was made or accepted by the owner. The page includes every qualifying matter regardless of its Brief state. A qualifying matter contributes one row per active message link, with the time recorded for that message. When it has no active message links, it contributes one matter row with `message: null` and the assignment's acceptance time or, for an assignment made directly, its creation time. `shared` is true when another person has a confirmed active assignment on the same matter. It describes the matter's assignments.

Rows are newest first, using UTC time and then the source message ID or matter ID with its kind. A moved message keeps the same source ID and timestamp and follows its current matter. If a message or person link is removed, subsequent reads exclude that link. The cursor holds the last time and qualified ID, and `next` is `null` at the end. Pages reflect current links, so reload from the first page to see changes that fall before the cursor.

### Outputs

- The linked history of a person

Brief can use the returned IDs to add current matter state and source information in batches. Links reads only the link table and returns dates and IDs without message content. A missing Sources record or absent original is for the caller to label from its own evidence.

### Check

`test/history.test.ts` checks the page on local D1, including explicit assignments and refusals by link state, shared and resolved matters, page boundaries, moved and removed links, and reuse of the existing schema and indexes.

## Piece 5, slice 1: a matter on a project (in review)

Draft. The operations are in the [operations list](../operations/CONTEXT.md) and the table among the program's parts, wired with [plans](../plans/CONTEXT.md). The screen reaches them from a matter's Details and from a project's linked matters.

### Inputs

- Working: `src/projects.ts`
- Reference: [store](../store/CONTEXT.md)
- Reference: [History line](../../contracts/CONTEXT.md#history-line)
- Reference: [Operation](../../contracts/CONTEXT.md#operation)
- Reference: [Who did it](../../contracts/CONTEXT.md#who-did-it)
- Reference: [Work](../../contracts/CONTEXT.md#work)

### Process

| Operation | Input | Level | Named results |
| --- | --- | --- | --- |
| `link_set_project` | `request_id`, `matter`, `project`, optional `from` | You | `project_set` with `link`, `project` and `replaced`; `already_so`; `changed_since` with `link` and `project` in force now, or none; `unknown_matter`; `unknown_project`; `project_closed` |
| `link_remove_project` | `request_id`, `link` | You | `removed` with `link`; `already_so`; `unknown_link` |
| `link_matter_project` | `matter` | Read | `project` with `matter`, `link` and `project`; `no_project`; `unknown_matter` |
| `link_project_matters` | `project` | Read | `matters` with `project` and `matters`, each `id`, `title` and `link`; `unknown_project` |

1. **Rows.** A matter's link to a project is one row of its own table, `links_projects`, made by its own steps under the part name `links_projects`. The `links` table, its steps, its kinds and its rows are unchanged. A link is `active` or `removed`, and says who made it and when, and who removed it and when. Nothing is deleted. An index refuses a second link in force for one matter, so a matter is on one project at most; a project has any number of matters.
2. **Ends.** Links reads no other part, so the program hands `projectLinkWork` the two ends. [brief](../brief/CONTEXT.md) gives the matter end: one matter's ID and title, any number of them in one query, and a write that clashes unless the matter is still there. [plans](../plans/CONTEXT.md)' `projectEnds` gives the project end: one project as it now is, any number in one query, and a write that clashes unless it is still open. A goal is never a project end.
3. **Putting a matter on a project.** `link_set_project` is the person's. An unknown matter answers `unknown_matter`, and an unknown project, or a goal's ID, `unknown_project`. A matter already on that project answers `already_so`, closed or not. A closed project takes no new matter and answers `project_closed`. A matter on another project is moved: that link is marked removed by the person and kept, and the answer carries it as `replaced`. The writes land only while the matter is there, the project is open and the replaced link is still in force.
   - **On what was read.** `from` names the link the caller read the matter on, or `none` when it was on no project. When the matter's link in force is another, or there is one and `from` is `none`, nothing changes: the answer is `changed_since` with the link and project in force now, or none, and no removed link is put back. The landing holds the same reading, the check on the replaced link and the index on links in force, so a link changed after the read refuses it and the door reads again, answering `changed_since`. Without `from`, the matter goes on the project whatever it is on now, as before.
4. **Taking it off.** `link_remove_project` marks a link removed and keeps it. One already removed answers `already_so`.
5. **Reading both ways.** `link_matter_project` gives a matter's project as the project now is. `link_project_matters` gives the matters on a project, open or closed, oldest link first, each with its title, to open again with `matter_get` and its Source. A rename or a close of the project leaves each link and its ID as they are, and a matter marked done stays on its project.
6. **History and who.** `projectLinkHistory` turns a matter's project links into dated [history lines](../../contracts/CONTEXT.md#history-line), each naming the project by the name it is given now. Each change is recorded on `matter:<id>`. Agents may read both ways and change nothing.
7. **For other parts.** `projectOfMatter`, `projectsOfMatters` (any number of matters in one query, for the Brief's rows), `mattersOfProject`, `projectLinksOfMatter` and `projectLinkById` read the rows. `projectLinkWrite` refuses anything that is not exactly a project link.

### Outputs

- A matter on a project, read from either end

### Check

`npm test` passes, and each rule below has a test in `test/projects.test.ts` that fails when it is broken.

| Hard rule | Test |
| --- | --- |
| A matter is put on a project, read from both ends, and opened again with its Source from the project, done or not | "a matter is put on a project from its row" |
| The link keeps its ID through a rename and a close, and a closed, missing or goal project takes no new matter; no step changes | "the link keeps its ID through a rename and a close" |
| The person replaces or takes off a project, every removed link is kept, and agents only read | "the person replaces or takes off a matter's project" |
| A repeat answers as the first did; two changes at once leave one project in force; a link read before its project closed, or before the replaced link was taken off, does not land | "a repeat answers as the first did" |
| A change given `from` that is not the link in force now, or `none` while one is, moves nothing and answers `changed_since` with the link in force now; without `from`, callers are answered as before | "a change made on an old reading moves nothing" |
| A link changed between the read and the landing refuses a change given `from`, through the door too; a repeat answers as the first did; no old link comes back | "a link changed between the read and the landing" |
| The `links` table, its rows and the message and person operations are as they were | "the message and person links stay as they were" |
| The table refuses what is not a project link, and a second link in force for one matter | "the project links table refuses" |

## Still to come in piece one (draft)

Draft. `matter_merge` and `matter_split` are later. The [target map](../../map/target.md#rules-that-belong-to-one-part) is the plan.

### Open

- A message link holds the sender's name as the message gave it. A name in a message is not a verified contact.
