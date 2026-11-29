---
build_step: 1
status: draft
consumes: ["../links/CONTEXT.md", "../people/CONTEXT.md", "../sources/CONTEXT.md", "../store/CONTEXT.md", "../../contracts/CONTEXT.md#brief-line", "../../contracts/CONTEXT.md#history-line", "../../contracts/CONTEXT.md#matter", "../../contracts/CONTEXT.md#operation", "../../contracts/CONTEXT.md#who-did-it", "../../contracts/CONTEXT.md#work"]
produces: ["The Brief, a matter and a search", "A matter's changes: edit in place and its state", "A message moved to another matter", "What a sort writes on a matter"]
---
# brief — The matters

One job: the matters on the Brief.

## What it owns

Each matter's fields, state and dated history, and how the Brief is grouped and filtered.

## What it never does

It never reads mail, and it never sends. It reads no other part's tables: what a matter's links hold comes from [links](../links/CONTEXT.md), a person's name from [people](../people/CONTEXT.md), and whether each message can still be found at its source, and where it came from, from [sources](../sources/CONTEXT.md).

## Slices 2 and 3: the Brief, and what a sort writes on it (complete)

### Inputs

- Working: `src/brief.ts`, `src/operations.ts`
- Reference: [links](../links/CONTEXT.md)
- Reference: [people](../people/CONTEXT.md)
- Reference: [sources](../sources/CONTEXT.md)
- Reference: [store](../store/CONTEXT.md)
- Reference: [Brief line](../../contracts/CONTEXT.md#brief-line)
- Reference: [Matter](../../contracts/CONTEXT.md#matter)
- Reference: [History line](../../contracts/CONTEXT.md#history-line)
- Reference: [Operation](../../contracts/CONTEXT.md#operation)
- Reference: [Who did it](../../contracts/CONTEXT.md#who-did-it)
- Reference: [Work](../../contracts/CONTEXT.md#work)

### Process

Operations, from the [operations table](../../map/target.md#operations):

| Operation | Input | Level | Named results |
| --- | --- | --- | --- |
| `brief_list` | `show` (`brief` or `waiting`, `brief` unless given), `lane` | Read | `brief` with `groups`, `lines`, `lanes` and `counts` |
| `matter_get` | `matter` | Read | `matter` with `matter`, `messages`, `people` and `history`; `unknown_matter` |
| `matter_search` | `words`, 1 to 200 characters | Read | `found` with `matters` |
| `matter_edit` | `request_id`, `matter`, `version`, and any of `title`, `notes` (many-lined), `due`, `kind`, `lane` | You | `changed` with `matter`; `already_so`; `unknown_matter` |
| `matter_set_state` | `request_id`, `matter`, `to` (`open`, `waiting`, `snoozed`, `done` or `dismissed`), `until` | You | `changed` with `matter`; `already_so`; `unknown_matter` |
| `link_move_message` | `request_id`, `link`, `to` | You | `moved` with `link`, `from` and `to`; `same_matter`; `unknown_link`; `unknown_matter` |

1. **Rows.** The matters are one table and their history another. A matter's row is never deleted: no operation removes one. Its ID is 16 random hexadecimal digits and is the row's key, so it never changes and is never used twice. The table refuses a field over its [limit](../../contracts/CONTEXT.md#matter), whoever writes it, and a snoozed matter without its time or another state with one. Each table step holds its limits written out, not read from contracts, so a step that has shipped never changes when a proposed limit does.
2. **A new matter.** `newMatterWrites` makes the writes for a new matter and its first history line, "This matter was made.", under the name given. It refuses anything that is not exactly a matter within its limits. `sortedMatter` calls it for a matter a sort makes, and so does the tests' made-up Brief.
3. **The Brief.** `brief_list` shows the open matters, and the snoozed ones whose time has come, which stay snoozed until the person changes them. With `show` set to `waiting` it shows the matters marked waiting instead. A `lane` narrows either to that lane. The matters come in three groups, money, do and reply in that order, each with its count, even when it is empty. Within a group the matter that has waited longest is first, counted from when it came back onto the Brief. Both are the owner's decisions, in the owner's words "Longest waiting on top" and "From when it came back", and this is the one place the order is stated. A matter that has never left the Brief counts from when it was made. One the person put back, by a reopen or from Waiting, counts from that moment. One reopened by a sort counts from the message that reopened it. One back from a snooze counts from the snooze's own time. A later message on a matter that is already on the Brief does not move it. The matters marked waiting are ordered the same way, from when each was marked. `lines` gives, beside the groups, a [Brief line](../../contracts/CONTEXT.md#brief-line) for each matter shown, by its ID. Its `since` is the very time the matter is ordered by, read from the one expression the order uses, so its place and how long it has waited cannot disagree. Its `from` is the kind and account of its newest message in force, by when the message happened, of those [sources](../sources/CONTEXT.md) knows, read with sources' `originOf`; it carries no word of the message, so a message gone from its source still says where it came from. Its `person` is its first person link in force, an accepted one before a proposed one, oldest first, with the name from [people](../people/CONTEXT.md)' `peopleByIds` and how many more are in force; it is never a sender's name. They take at most three reads however many matters, messages and people there are: the links from [links](../links/CONTEXT.md)' `linksInForceOf`, where the messages came from, and the people, each with the IDs as one value. A read with nothing to ask is skipped: an empty Brief reads nothing for its lines, and a Brief whose matters have no person in force reads no people. No line is kept: each is worked out from what the matters, links, people and sources already hold, and a read of them writes nothing. `lanes` lists the lanes of the matters on the Brief or marked waiting, whatever the filter, and `counts` gives how many are on the Brief and how many are waiting, in the lane given. Done and dismissed matters are not on it.
4. **A matter.** `matter_get` returns the matter; `messages`, its message links in force, newest first, each with its link ID, message, quote, sender and time, and `reachable`: `gone` when its source said it no longer has the message, and `yes` otherwise, read from sources in one query. A message that is gone changes nothing else: the matter keeps its summary, its quote and its history; `people`, its person links that are proposed or accepted, each with its link ID, the person's ID and the link's state; and `history`, newest first. The person's name comes from [people](../people/CONTEXT.md)'s `person_get`, which the caller asks.
5. **History.** This part's changes add dated lines to its own table, under who made them: one for each field an edit changes, and one for each change of state. A link change is not written here: [links](../links/CONTEXT.md) keeps who made, accepted and removed each link and when, and `matter_get` shows those as dated lines on the matter each link belongs to. So a moved message shows on both matters.
6. **Search.** `matter_search` finds matters in any state whose title, next action, who owes it, summary, latest update, timing or notes hold the words, at most 50, newest made first. When it finds 50, its description says there may be more. The words are bound as a value, never written into the query, and looked for as they are, with no pattern, so no character in them is special. Matching ignores the case of the letters A to Z only: any other letter matches only as it is written.
7. **Edit in place.** `matter_edit` takes the `version` the caller was shown. A different current version answers `changed_since` with the matter as it is now. A field given its current value is not a change; when no field given differs, the answer is `already_so` and nothing is written. Each field that differs is changed, added to `set_by_you`, and given its own history line, and the version goes up by one. `notes` and `due` given empty clear them. `notes` is the one input here that may hold line breaks; how they are checked and kept is in [Operation](../../contracts/CONTEXT.md#operation). A `due` that is not a real `YYYY-MM-DD` date, or a `lane` that is not a lane, answers `invalid_input`. What the person set stays theirs ([rule 12](../../map/target.md#rules-every-part-keeps)): each field the person edits is recorded in `set_by_you`, and a sort leaves it, as "What a sort writes on a matter" says below.
8. **State.** `matter_set_state` moves a matter to the state given; `open` is a reopen. `snoozed` needs `until`, a UTC time still to come, and no other state takes one. Asking for the state a matter already has, with the same time for a snooze, answers `already_so` and writes nothing. Otherwise the version goes up by one and one history line says what happened: "Marked done.", "Marked waiting.", "Snoozed until … UTC.", "Dismissed.", "Reopened." from done or dismissed, or "Back on the Brief." from waiting or snoozed. The matter's row also keeps the time its state is as of, which the person's change sets to the moment of the change. That time is this part's own and is not in the [Matter](../../contracts/CONTEXT.md#matter) shape. The Brief's order and the two state changes of a sort read it. The time was added after matters existed. The table step that follows it carries over, for each matter already there, the time of the newest line of its history that says its state changed, so a matter whose state changed before the upgrade is ordered, reopened and closed as one changed today is. A matter whose state never changed has none, and counts from when it was made.
9. **Moving a message.** `link_move_message`'s work is here, because only brief knows whether the matter a message goes to exists, and links reads no other part. A link that is not a message link answers `unknown_link`; one already moved or removed answers `changed_since`; a matter that does not exist answers `unknown_matter`; the matter the message is already on answers `same_matter`. Otherwise links' `moveWrites` marks the old link removed and adds the new one, and nothing is deleted.
10. **Two changes at once.** Each change rests on what its work read: the matter at a version, or a link in a state. Its writes begin with [store](../store/CONTEXT.md)'s `stillTrue` on exactly that, so if another change landed first the whole landing clashes and nothing is written. The [door](../operations/CONTEXT.md) then runs the work once more, and the answer is about how things are now: `changed_since` for an edit on the old version, `already_so` for a state already set, `changed_since` for a link already moved. A move also rests on the matter it goes to still being there.
11. **Who.** The [door](../operations/CONTEXT.md) records the changes and refused changes, as its contract says. What a line names depends on what this part's work found. When `matter_edit` or `matter_set_state` found the matter, every answer it gives is recorded on `matter:<id>`, `invalid_input` and `changed_since` included; their `unknown_matter` names no matter. When `link_move_message` found the message link, every answer it gives is recorded on the matter the message was on, `unknown_matter` for a target that does not exist included; its `unknown_link` names no matter. A refusal the door makes before the work runs, such as `not_allowed` or `invalid_input` for an input the operation does not take, names no matter. The history line names the caller as [who did it](../../contracts/CONTEXT.md#who-did-it). An agent is answered `not_allowed` on the three changes here, which are the person's. What a sort writes is recorded by [sorting](../sorting/CONTEXT.md)'s `sort_record`, and its history lines name the caller of that record.

### What a sort writes on a matter

`sortedMatter` makes the writes for one message that [sorting](../sorting/CONTEXT.md) records as linked. Only sorting calls it, and it is the only way an agent changes a matter.

1. **A new matter**, when no matter is named. It needs a title, a kind and a lane, and is made open, with every field not given left empty and no main action. If the record also asks for a close, the new matter is then marked done.
2. **An existing matter's sorted fields:** title, next action, who owes it, summary, latest update, timing, kind, lane and main action. A field given the value it has is not a change. Notes and the due date are the person's only, and a sort cannot give them.
3. **What the person set stays theirs.** A field in `set_by_you` is never written: it is named back as left, and the rest still lands. Of the sorted fields, the person can set the title, the kind and the lane.
4. **The two state changes a sort may make, and no others.** A close, to done, from open, waiting or snoozed, when the record asks for it. And a reopen, from done to open, when the linked message happened after the time the matter's state is as of. A record that asks for a close never reopens. The state a sort sets is as of the message's own time, not the moment of the record.
5. **A close after a return to the Brief.** A matter that is open, and whose state has changed before, was put back on the Brief. It is closed only by a message that happened after the time its state is as of. Otherwise the close is not made, the rest still lands, and the reason is given back. A matter that is already done is not closed again.
6. **A dismissed matter is never changed.** Nothing is written, and only the person reopens it.
7. **History.** One line names the sorted fields that changed, "A sort changed the summary, latest update.", and a close or a reopen adds "Marked done." or "Reopened.", each under the caller of the record. The version goes up by one when a field or the state changed, and not for a link alone.
8. **Two changes at once.** The writes land only while the matter is at the version read, a link alone included. A matter with no state change yet has a state as of when it was made, for the reopen rule.

### Outputs

- The Brief, a matter and a search
- A matter's changes: edit in place and its state
- A message moved to another matter
- What a sort writes on a matter

### Check

`npm test` passes, and each hard rule below has a test that fails when the rule is broken. The tests are in `test/brief.test.ts` unless another file is named. Each test loads the made-up Brief, which `test/helpers/made-up.ts` writes straight into a test install's own database. No operation, route or door loads it.

| Hard rule | Test |
| --- | --- |
| The Brief is grouped money, do, reply, each with its count, the longest waiting first, with no waiting, snoozed, done or dismissed matter | "the Brief is grouped by kind" |
| A matter that comes back onto the Brief has waited since it came back: put back by the person, from Waiting or from done, from that moment; reopened by a sort, from the message that reopened it; from a snooze, by the snooze's own time. A later message does not move a matter already there | `test/order.test.ts` |
| An upgrade from the earlier tables keeps the time of each matter's last change of state: mail from before a matter was marked done does not reopen it, a matter put back is closed only by later mail, and the Brief orders by when each came back | `test/upgrade.test.ts`: "the upgrade from the earlier tables" |
| The step that carries those times over names every line that a change of state writes, in the words the code still writes | `test/upgrade.test.ts`: "a database made new" |
| The lane is a filter, and the Waiting filter shows the matters marked waiting | "the lane is a filter" |
| Each matter's line says it has waited since the time its place in the order comes from, and within a group those times go up in the Brief's order | `test/order.test.ts`, at every step |
| Each matter's line says where it came from: the kind and account of its newest message in force, by when it happened, and no word of any message; the same from every way in | `test/lines.test.ts`: "each matter's line says where it came from" |
| Each matter's line says who it is with: its person record, accepted before proposed, oldest first, with how many more; never a sender's name | `test/lines.test.ts`: "each matter's line says who it is with" |
| Waiting has a line for each matter marked waiting, and a read of the lines writes nothing | `test/lines.test.ts`: "Waiting has a line for each matter" |
| The lines take at most three reads, past 50 people on one matter; none for an empty Brief; no read of people when no person is in force | `test/lines.test.ts`: "the Brief's lines take at most three reads" |
| A read gives the same answer from the screen, the command line and an agent at either level, and leaves no record ([rule 3](../../map/target.md#rules-every-part-keeps)) | "each read gives the same answer" |
| A matter's page holds its summary, latest update, people, messages and dated history | "a matter's page has" |
| A message its source no longer has says `gone`, and its matter keeps its summary, quote and history | [sources](../sources/CONTEXT.md)' `test/read.test.ts`: "source_open: the address" |
| Search finds matters in any state, and treats pattern characters as plain text | "search finds matters in any state" |
| Search finds words of any length up to 200, past the 50 bytes a pattern may hold, in any characters, and matches the case of A to Z only | "search finds words of any length" |
| Notes may hold line breaks, kept as plain ones, and other control characters are still refused | "notes may hold line breaks" |
| A snoozed matter leaves the Brief until its time and returns | "a snoozed matter leaves the Brief" |
| A snooze needs a time still to come, and only a snooze takes one | "a snooze needs a time still to come" |
| Done, waiting, snooze, dismiss and reopen each add a history line; the state a matter has answers `already_so` and adds none; the ID never changes | "done, waiting, snooze, dismiss and reopen" |
| A done or dismissed matter leaves the Brief, is found by search, and one call reopens it | "a done or a dismissed matter leaves the Brief" |
| Each field edited in place changes, adds a history line and is recorded as set by the person | "each field edited in place" |
| A field given its own value changes nothing, and a bad value is refused | "several fields change in one edit" |
| A change on a stale copy answers `changed_since` | "a change made on a stale copy" |
| A change read before another landed is made on the matter as it is now: a state change is never lost, and an edit on the old version answers `changed_since` | `test/overlap.test.ts`: the first two tests, which hold one change just before it lands while another lands. "two changes to one matter sent at once" sends them together |
| Every change by an agent answers `not_allowed` and is recorded under the agent ([rule 4](../../map/target.md#rules-every-part-keeps)) | "every change by an agent" |
| Each of the five changes by the person leaves one record under the person, on its matter | "each of the five changes by the person" |
| What a refused change is recorded on is as step 11 of the process says, for each of the three changes | "a refused change names the matter only when the work found it". For a move, [links](../links/CONTEXT.md)' `test/links.test.ts`: "a move to where the message already is" |
| Moving a message works, adds a line on both matters, deletes nothing, and refuses a bad move; one message moved twice at once is moved once | [links](../links/CONTEXT.md)' `test/links.test.ts`: the three tests about moving |
| A summary over 1,200 characters is refused, by `newMatterWrites` and by the table | `test/limits.test.ts`: the first two tests |
| The made-up Brief cannot reach a real install: no program code imports from a test folder | `test/limits.test.ts`: "no program code imports from a test folder" |
| The table steps hold their limits written out, equal to the limits in contracts | `test/limits.test.ts`: "the table steps hold their limits written out" |
| A sort makes a matter or updates one's sorted fields, and leaves a field the person set while the rest lands | [sorting](../sorting/CONTEXT.md)'s `test/sorting.test.ts`: "a full sort leaves every message", "what the person set stays theirs" |
| A sort closes and reopens under its two rules and no others, and never changes a dismissed matter | [sorting](../sorting/CONTEXT.md)'s `test/sorting.test.ts`: "an agent may close a matter" |
| A sort's writes land only on the matter as it was read | [sorting](../sorting/CONTEXT.md)'s `test/overlap.test.ts`: "a record racing the person's edit of the same matter", and for a close and a reopen at once, "a close racing a reopen" |

## Still to come in piece one (draft)

Draft. The Brief's saved views and the person's own fields come next. The [target map](../../map/target.md#rules-that-belong-to-one-part) is the plan.

### Open

- A change is dated when its call began, as the [door](../operations/CONTEXT.md) gives the time once per call. A change that waited behind another and was made on its second pass can carry an earlier time than the change that landed first, so the history can list the two in the other order.
- The step that carries earlier times over reads the history by its wording. A line of an earlier matter in other words would not be read; the code has written no other.
- Counted as characters divided by four, this contract with its references and working files is about 28,700 tokens, above the 8,000-token guide for one read. Without the working files it is about 20,700, most of it the contracts it reads.
