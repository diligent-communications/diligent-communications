---
build_step: 1
status: draft
consumes: ["../links/CONTEXT.md", "../people/CONTEXT.md", "../sources/CONTEXT.md", "../store/CONTEXT.md", "../../contracts/CONTEXT.md#brief-line", "../../contracts/CONTEXT.md#field", "../../contracts/CONTEXT.md#history-line", "../../contracts/CONTEXT.md#matter", "../../contracts/CONTEXT.md#operation", "../../contracts/CONTEXT.md#view", "../../contracts/CONTEXT.md#who-did-it", "../../contracts/CONTEXT.md#work", "../connections/CONTEXT.md"]
produces: ["The Brief, a matter and a search", "A matter's changes: edit in place and its state", "Done and Undo for Act", "A message moved to another matter", "What a sort writes on a matter", "Saved views", "The person's own fields and their values", "The matter of a mail conversation", "Linked history for a saved person", "Brief actions for one named agent"]
---
# brief — The matters

One job: the matters on the Brief.

## What it owns

Each matter's fields, state and dated history, how the Brief is grouped and filtered, the person's saved views of it, the person's own fields on matters with their values, and the owner's authority for one named agent to use ordinary Brief actions.

## What it never does

It never reads mail, and it never sends. It reads no other part's tables: what a matter's links hold comes from [links](../links/CONTEXT.md), a person's name from [people](../people/CONTEXT.md), and whether each message can still be found at its source, and where it came from, from [sources](../sources/CONTEXT.md).

## Slices 2 and 3: the Brief, and what a sort writes on it (complete)

### Inputs

- Working: `src/brief.ts`, `src/operations.ts`, `src/views.ts`
- Reference: [links](../links/CONTEXT.md)
- Reference: [people](../people/CONTEXT.md)
- Reference: [sources](../sources/CONTEXT.md)
- Reference: [store](../store/CONTEXT.md)
- Reference: [Brief line](../../contracts/CONTEXT.md#brief-line)
- Reference: [Field](../../contracts/CONTEXT.md#field)
- Reference: [View](../../contracts/CONTEXT.md#view)
- Reference: [Matter](../../contracts/CONTEXT.md#matter)
- Reference: [History line](../../contracts/CONTEXT.md#history-line)
- Reference: [Operation](../../contracts/CONTEXT.md#operation)
- Reference: [Who did it](../../contracts/CONTEXT.md#who-did-it)
- Reference: [Work](../../contracts/CONTEXT.md#work)

### Process

Operations, from the [operations table](../../map/target.md#operations):

| Operation | Input | Level | Named results |
| --- | --- | --- | --- |
| `brief_list` | `show` (`brief`, `waiting` or `history`, `brief` unless given), `lane` | Read | `brief` with `groups`, `lines`, `fields`, `values`, `lanes` and `counts` |
| `matter_get` | `matter` | Read | `matter` with `matter`, `messages`, `people`, `history`, `fields` and `values`; `unknown_matter` |
| `matter_search` | `words`, 1 to 200 characters | Read | `found` with `matters` |
| `matter_edit` | `request_id`, `matter`, `version`, and any of `title`, `notes` (many-lined), `due`, `kind`, `lane` | Act | `changed` with `matter`; `already_so`; `unknown_matter` |
| `matter_set_state` | `request_id`, `matter`, `to` (`open`, `waiting`, `snoozed`, `done` or `dismissed`), optional `version` from the matter shown, `until` | Act | `changed`, `already_so` or `changed_since` with `matter`; `unknown_matter` |
| `matter_done` | `request_id`, `matter`, `version` from `matter_get` | Act | `changed` with `matter` and `done_version`; `already_so` with `matter`; `changed_since` with `matter`; `unknown_matter` |
| `matter_undo_done` | `request_id`, `matter`, `done_version` from the caller's `matter_done` answer | Act | `changed` with `matter`; `changed_since` with `matter`; `not_own_done`; `unknown_matter` |
| `link_move_message` | `request_id`, `link`, `to` | You | `moved` with `link`, `from` and `to`; `same_matter`; `unknown_link`; `unknown_matter` |

1. **Rows.** The matters are one table and their history another. A matter's row is never deleted: no operation removes one. Its ID is 16 random hexadecimal digits and is the row's key, so it never changes and is never used twice. The table refuses a field over its [limit](../../contracts/CONTEXT.md#matter), whoever writes it, and a snoozed matter without its time or another state with one. Each table step holds its limits written out, not read from contracts, so a step that has shipped never changes when a proposed limit does.
2. **A new matter.** `newMatterWrites` makes the writes for a new matter and its first history line, "This matter was made.", under the name given. It refuses anything that is not exactly a matter within its limits. `sortedMatter` calls it for a matter a sort makes, and so does the tests' made-up Brief.
3. **The Brief.** `brief_list` shows the open matters, and the snoozed ones whose time has come, which stay snoozed until the person changes them. With `show` set to `waiting` it shows the matters marked waiting instead. A `lane` narrows either to that lane. The matters come in three groups, money, do and reply in that order, each with its count, even when it is empty. Within a group the matter that has waited longest is first, counted from when it came back onto the Brief. Both are the owner's decisions, in the owner's words "Longest waiting on top" and "From when it came back", and this is the one place the order is stated. A matter that has never left the Brief counts from when it was made. One the person put back, by a reopen or from Waiting, counts from that moment. One reopened by a sort counts from the message that reopened it. One back from a snooze counts from the snooze's own time. A later message on a matter that is already on the Brief does not move it. The matters marked waiting are ordered the same way, from when each was marked. `lines` gives, beside the groups, a [Brief line](../../contracts/CONTEXT.md#brief-line) for each matter shown, by its ID. Its `since` is the very time the matter is ordered by, read from the one expression the order uses, so its place and how long it has waited cannot disagree. Its `from` is the kind and account of its newest message in force, by when the message happened, of those [sources](../sources/CONTEXT.md) knows, read with sources' `originOf`. A call marked as voicemail at intake adds that marker; it carries no word of the message, so a message gone from its source still says where it came from. Its `person` is its first person link in force, an accepted one before a proposed one, oldest first, with the name from [people](../people/CONTEXT.md)' `peopleByIds` and how many more are in force; it is never a sender's name. They take at most three reads however many matters, messages and people there are: the links from [links](../links/CONTEXT.md)' `linksInForceOf`, where the messages came from, and the people, each with the IDs as one value. A read with nothing to ask is skipped: an empty Brief reads nothing for its lines, and a Brief whose matters have no person in force reads no people. No line is kept: each is worked out from what the matters, links, people and sources already hold, and a read of them writes nothing. `lanes` lists the lanes of the matters on the Brief or marked waiting, whatever the filter, and `counts` gives how many are on the Brief and how many are waiting, in the lane given. Done and dismissed matters are not on it.

   **History list.** `show: history` lists matters currently done or dismissed. Within each kind, the newest state time is first, using the creation time when a matter has no recorded state time and descending matter ID to break ties. `lines[id].since` gives that same time. A lane narrows the list, and `lanes` offers all lanes with done or dismissed matters. The group counts describe this selection, and `counts.brief` and `counts.waiting` still count their own views in the requested lane. The list uses the same matter, line, field and value shapes and read level as the Brief. Open a matter with `matter_get` to read its dated changes. The owner restores a row with `matter_set_state` to `open`, using that row's ID and version.

4. **A matter.** `matter_get` returns the matter; `messages`, its message links in force, newest first, each with its link ID, message, quote, sender and time, and `reachable`: `gone` when its source said it no longer has the message, and `yes` otherwise, read from sources in one query. A message that is gone changes nothing else: the matter keeps its summary, its quote and its history; `people`, its person links that are proposed or accepted, each with its link ID, the person's ID and the link's state; and `history`, newest first. The person's name comes from [people](../people/CONTEXT.md)'s `person_get`, which the caller asks.
   At Prepare or above, a linked call also carries the current `call` data from [sources](../sources/CONTEXT.md#calls-slice-v1-a-call-comes-in) while available. At Read, a linked call carries the ordinary message link fields. The landing checks the transcript revision and expiry before giving the call data. Later words update this source data on the same link. After expiry, the link still carries its saved quote and has `reachable: gone`.
5. **History.** This part's changes add dated lines to its own table, under who made them: one for each field an edit changes, and one for each change of state. A link change is not written here: [links](../links/CONTEXT.md) keeps who made, accepted and removed each link and when, and `matter_get` shows those as dated lines on the matter each link belongs to. So a moved message shows on both matters.
6. **Search.** `matter_search` finds matters in any state whose title, next action, who owes it, summary, latest update, timing or notes hold the words, at most 50, newest made first. When it finds 50, its description says there may be more. The words are bound as a value, never written into the query, and looked for as they are, with no pattern, so no character in them is special. Matching ignores the case of the letters A to Z only: any other letter matches only as it is written.
7. **Edit in place.** `matter_edit` takes the `version` the caller was shown. A different current version answers `changed_since` with the matter as it is now. A field given its current value is not a change; when no field given differs, the answer is `already_so` and nothing is written. Each field that differs is changed, added to `set_by_you`, and given its own history line, and the version goes up by one. `notes` and `due` given empty clear them. `notes` is the one input here that may hold line breaks; how they are checked and kept is in [Operation](../../contracts/CONTEXT.md#operation). A `due` that is not a real `YYYY-MM-DD` date, or a `lane` that is not a lane, answers `invalid_input`. What the person set stays theirs ([rule 12](../../map/target.md#rules-every-part-keeps)): each field the person edits is recorded in `set_by_you`, and a sort leaves it, as "What a sort writes on a matter" says below. A named Act agent with the owner's Brief authority makes the same edit, as the section below says.
8. **State.** `matter_set_state` moves a matter to the state given; `open` is a reopen. `snoozed` needs `until`, a UTC time still to come, and no other state takes one. Asking for the state a matter already has, with the same time for a snooze, answers `already_so` and writes nothing. Otherwise the version goes up by one and one history line says what happened: "Marked done.", "Marked waiting.", "Snoozed until … UTC.", "Dismissed.", "Reopened." from done or dismissed, or "Back on the Brief." from waiting or snoozed. The matter's row also keeps the time its state is as of, which the person's change sets to the moment of the change. That time is this part's own and is not in the [Matter](../../contracts/CONTEXT.md#matter) shape. The Brief's order and the two state changes of a sort read it. The time was added after matters existed. The table step that follows it carries over, for each matter already there, the time of the newest line of its history that says its state changed, so a matter whose state changed before the upgrade is ordered, reopened and closed as one changed today is. A matter whose state never changed has none, and counts from when it was made.
   Pass the version shown when reopening a matter from Search or restoring it from History. A different current version answers `changed_since` with the current matter and leaves its state and history alone, even if another change landed during the request. A call without a version applies to the current matter. An agent needs the owner's Brief authority, must give the version shown, and may ask only for `open`, to restore or reopen, or `dismissed`. Any other state is answered `not_allowed` for it.

   **Done and Undo for Act.** Done requires the version shown, and a change records the caller, the resulting version and the prior state and snooze time. The previous version is `done_version - 1`. An `already_so` answer creates no Done change and carries no `done_version`. Undo requires that the same caller made that exact Done change and the matter is still Done at that version. A different matter version answers `changed_since`. At the matching version, `not_own_done` covers another caller's Done and any Done without an exact change from `matter_done`. Undo restores Open, Waiting, Dismissed or the original snooze time if it is still in the future when Undo is called. A snooze due at or before that time returns to Open. Undo advances the version and prefixes its history line with "Undid Done." Both operations use the ordinary state write, history, activity and kept answer in one landing. A repeat with the same caller, operation, input and request ID returns that answer, including after a later change or the snooze deadline.
9. **Moving a message.** `link_move_message`'s work is here, because only brief knows whether the matter a message goes to exists, and links reads no other part. A link that is not a message link answers `unknown_link`; one already moved or removed answers `changed_since`; a matter that does not exist answers `unknown_matter`; the matter the message is already on answers `same_matter`. Otherwise links' `moveWrites` marks the old link removed and adds the new one, and nothing is deleted.
10. **Two changes at once.** Each change rests on what its work read: the matter at a version, or a link in a state. Its writes begin with [store](../store/CONTEXT.md)'s `stillTrue` on exactly that, so if another change landed first the whole landing clashes and nothing is written. The [door](../operations/CONTEXT.md) then runs the work once more, and the answer is about how things are now: `changed_since` for an edit on the old version, `already_so` for a state already set, `changed_since` for a link already moved. A move also rests on the matter it goes to still being there.
11. **Who.** The [door](../operations/CONTEXT.md) records changes and refused changes. When `matter_edit`, `matter_set_state`, `matter_done` or `matter_undo_done` finds the matter, its answers are recorded on `matter:<id>`, including a stale version or an Undo refusal from Brief. `unknown_matter` names no matter. When `link_move_message` finds the message link, its answers name the matter the message was on, including `unknown_matter` for a missing target. `unknown_link` names no matter. A door refusal before the work runs names no matter. The history line names the caller as [who did it](../../contracts/CONTEXT.md#who-did-it). An agent without the owner's Brief authority is refused `matter_edit` and `matter_set_state`; `link_move_message` is refused to every agent. An agent that makes one of the two changes is recorded as its own caller, `agent:<id>`, in the history and the activity line, as the section below says. What a sort writes is recorded by [sorting](../sorting/CONTEXT.md)'s `sort_record`, and its history lines name the caller of that record.

### Saved views and the person's own fields

Operations, from the [operations table](../../map/target.md#operations). Every change here is the person's: an agent at either level is answered `not_allowed`, and the [door](../operations/CONTEXT.md) records it.

| Operation | Input | Level | Named results |
| --- | --- | --- | --- |
| `view_list` | none | Read | `listed` with `views` |
| `view_save` | `request_id`, `name`, `layout` (JSON text), and `view` with `version` to change one | You | `saved` with `view`; `already_so` with `view`; `name_taken`; `too_many`; `unknown_view` |
| `view_remove` | `request_id`, `view`, `version` | You | `removed`; `unknown_view` |
| `field_list` | none | Read | `listed` with `fields`, removed ones included |
| `field_add` | `request_id`, `name`, `type`, and `choices`, one to a line, for a choice | You | `added` with `field`; `name_taken`; `too_many` |
| `field_change` | `request_id`, `field`, `version`, and any of `name`, `choices`, `archived` | You | `changed` with `field`; `already_so` with `field`; `name_taken`; `too_many`; `unknown_field` |
| `matter_field_set` | `request_id`, `matter`, `version` (the matter's), `field`, `field_version`, `value` (empty clears it) | You | `changed` with `matter` and `values`; `already_so` with `matter` and `values`; `unknown_matter`; `unknown_field` |

1. **A saved view** is a [View](../../contracts/CONTEXT.md#view): a name and a layout of the Brief's grid, and nothing else. `view_list` lists the views not removed, oldest first. A name is used once among the views not removed, the case of A to Z aside, as the table's own index keeps it. There are at most 20 views not removed and 100 made in all, removed ones counted.
2. **What a layout may hold.** `view_save` takes the layout as JSON text and refuses it with `invalid_input` unless it is exactly a layout, with no key given twice in one object, and every key in it is one a view may name, written out in `src/views.ts`. A column is one of the grid's ten (`matter`, `person`, `from`, `wait`, `lane`, `timing`, `owes`, `next`, `done`, `source`) or a field of the person's that exists when the view is saved, in use or removed. A sort is by `matter`, `person`, `from`, `wait`, `lane` or `owes`, or by such a field. A grouping is by `lane`, `owes`, `person` or `from`, or by such a field of choices. Nothing is dropped to make a layout fit, and the refusal does not repeat it. A layout that is not one a view may hold is refused first, before the view is looked for or its version compared. It is kept as the JSON the check writes, with its members in one order whatever order they were sent in, within 4,000 characters, so two layouts that mean the same are the same. A view keeps the keys it was saved with: one naming a field still names it after the field is removed.
3. **Changing and removing a view.** `view_save` with `view` and the `version` shown changes that view's name and layout, and its version goes up by one. A different current version answers `changed_since` with the view as it is now, and the name and layout it already has answer `already_so`. `view_remove` on the version shown marks the view removed, with the time, and raises its version: its row is kept, it is no longer listed, and its name is free again. A removed view, or an ID no view has, is `unknown_view` to both.
4. **A field** is a [Field](../../contracts/CONTEXT.md#field): `text`, `number`, `date` or `choice`. A name is used once among the fields in use, the case of A to Z aside. There are at most 20 fields in use and 50 made in all. `field_list` lists every field, oldest first. `field_change` on the version shown renames a field, renames its choices or adds to them, removes it (`archived` true) or brings it back (false), and its version goes up by one. Every choice stays in its place: line n of `choices` renames choice n, lines after the last add new ones, and fewer lines than there are choices answer `invalid_input`, so no value can name a choice that is gone. A field comes back only under a name no field in use has, and only while fewer than 20 are in use. A field is never deleted.
5. **A value** is what one matter holds in one field, as `isFieldValue` checks it; a choice is given by its ID. `matter_field_set` on the matter's version and the field's version shown sets it, or clears it when given empty, raises the matter's version by one and writes one history line, `The field "Budget" was set to 1200.`, naming a choice by its name, or `The field "Budget" was cleared.` A different current version of the matter answers `changed_since` with the matter and its values as they are now; one of the field answers the same with the field as it is now too, so a choice renamed since it was shown is never saved under a name the person did not see. The value the field already holds answers `already_so`. The matter and its values are read together, and an answer that gives them back, `already_so` and `changed_since` among them, lands only while the matter is still at that version, so a value set by someone else first makes it the matter as it is now. A removed field takes no value (`invalid_input`). The values of a removed field are kept and not shown, and bringing it back shows them again. A value is the person's alone: no sort writes one. The [Matter](../../contracts/CONTEXT.md#matter) shape and its `set_by_you` do not change.
6. **Reading them.** `brief_list` gives, beside the groups, `fields`, the fields in use, oldest first, and `values`, the values in them of the matters shown, by matter and then by field; a matter with none has no entry. `matter_get` gives the same two for its matter. Neither takes a read of its own for them: `brief_list` reads the fields with its counts and each matter's values with that matter's row, and `matter_get` both with the matter, so `brief_list` takes six reads, three for an empty Brief, and `matter_get` four, whether or not there are fields. No cell of those reads holds more than one matter's values, so however many matters hold values, no cell of values is larger than one matter's: 20 values of at most 200 characters.
7. **Two changes at once.** Each change lands only while what its work read is still so, through [store](../store/CONTEXT.md)'s `stillTrue`, so a change that landed first is never written over: the door runs the work again, and its answer is about how things are then. A new view or field lands only while there is still room for it, and a field brought back only while fewer than 20 are in use. A change to a view or a field lands only on the version read. A view naming fields lands only while each is still there. A name another view or field in use took first clashes with the table's index. A value lands only while the matter is at the version read, which every value set raises, so the value read is covered too, and only while the field is at the version read, so a field removed in between takes nothing.
8. **Who.** The door records each change and refused change. A change to a view is recorded on `view:<id>` once its work found or made the view, a change to a field on `field:<id>`, and a value on `matter:<id>`.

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
- Done and Undo for Act
- A message moved to another matter
- What a sort writes on a matter
- Saved views
- The person's own fields and their values

### Check

`npm test` passes, and each hard rule below has a test that fails when the rule is broken. The tests are in `test/brief.test.ts` unless another file is named. Each test loads the made-up Brief, which `test/helpers/made-up.ts` writes straight into a test install's own database. No operation, route or door loads it.

| Hard rule | Test |
| --- | --- |
| The Brief is grouped money, do, reply, each with its count, the longest waiting first, with no waiting, snoozed, done or dismissed matter | "the Brief is grouped by kind" |
| A matter that comes back onto the Brief has waited since it came back: put back by the person, from Waiting or from done, from that moment; reopened by a sort, from the message that reopened it; from a snooze, by the snooze's own time. A later message does not move a matter already there | `test/order.test.ts` |
| An upgrade from the earlier tables keeps the time of each matter's last change of state: mail from before a matter was marked done does not reopen it, a matter put back is closed only by later mail, and the Brief orders by when each came back | `test/upgrade.test.ts`: "the upgrade from the earlier tables" |
| The step that carries those times over names every line that a change of state writes, in the words the code still writes | `test/upgrade.test.ts`: "a database made new" |
| The lane is a filter, and the Waiting filter shows the matters marked waiting | "the lane is a filter" |
| History lists Done and Dismissed using the existing read level and row shapes. Restore uses the selected version and preserves newer decisions across a fresh read and replay | `test/history.test.ts` |
| Each matter's line says it has waited since the time its place in the order comes from, and within a group those times go up in the Brief's order | `test/order.test.ts`, at every step |
| Each matter's line says where it came from: the kind and account of its newest message in force, by when it happened, and no word of any message; the same from every way in | `test/lines.test.ts`: "each matter's line says where it came from" |
| Each matter's line says who it is with: its person record, accepted before proposed, oldest first, with how many more; never a sender's name | `test/lines.test.ts`: "each matter's line says who it is with" |
| Waiting has a line for each matter marked waiting, and a read of the lines writes nothing | `test/lines.test.ts`: "Waiting has a line for each matter" |
| The lines take at most three reads, past 50 people on one matter; none for an empty Brief; no read of people when no person is in force | `test/lines.test.ts`: "the Brief's lines take at most three reads" |
| A view is saved, listed, and changed only on the version shown; one given what it holds, in any order of its members, is already so | `test/views.test.ts`: "a view is saved, listed" |
| A removed view is marked so and kept, is listed and changed no more, and its name is free again | `test/views.test.ts`: "a removed view is marked so" |
| A layout holding anything a view may not hold, a key given twice among it, is refused, not dropped, before anything stale is answered, and no mark of it is in any table or in what the install logged; a layout is kept as the JSON the check writes | `test/views.test.ts`: "a layout holding anything" |
| View names are one each among the views not removed, the case of A to Z aside; at most 20 views and 100 made in all | `test/views.test.ts`: "view names are one each" |
| A view may name a field, and keeps naming it once the field is removed; only a field of choices groups | `test/views.test.ts`: "a view may name a field" |
| The views are read the same from every way in; an agent changes none, and every change and refusal is recorded on the view | `test/views.test.ts`: "the views are read the same" |
| A field is added with its type and listed; it is renamed and given choices only on the version shown, and a choice is never taken away | `test/fields.test.ts`: "a field is added" |
| A value is set and cleared on the matter's version and the field's version shown, raises the matter's and adds a history line within its limit; on a field changed since, it answers as changed and writes nothing; a value its field cannot hold is refused | `test/fields.test.ts`: "a value is set and cleared" |
| A removed field keeps its values, shows none, takes none and frees its name; it comes back with them, only under a free name | `test/fields.test.ts`: "removing a field archives it" |
| Field names are one each among the fields in use, the case of A to Z aside; at most 20 in use and 50 made in all, and a field comes back only with room | `test/fields.test.ts`: "field names are one each" |
| `brief_list` and `matter_get` carry the fields and values beside the shapes they returned; `brief_list` reads six times, three for an empty Brief, and `matter_get` four | `test/fields.test.ts`: "brief_list and matter_get carry the fields" |
| An agent's batch of seven reads of a full Brief, or of one matter, sent as one request on the agent connection to the program itself and counted from its first query, stays inside its 50 queries for an agent never seen and one seen long ago: 45 for the Brief and 31 for a matter, the same with fields that hold values as with none | `test/budget.test.ts`: "a batch of seven reads" |
| No cell of a read of the Brief holds more than one matter's values, with one matter or every matter holding the longest value in each of 20 fields | `test/budget.test.ts`: "no cell of a read of the Brief" |
| A matter whose due date is in the year 0, which a matter could always hold, is still sorted, closed by a sort and edited, and reads back as it was | `test/fields.test.ts`: "a due date of year 0" |
| A value already so, landing after another value, answers with the matter and its values as they are now | `test/overlap.test.ts`: "a value already so is already so only while" |
| An agent reads the fields and values as the person does and changes none, each refusal recorded; a sort writes no value | `test/fields.test.ts`: "an agent reads the fields" |
| A new view or field lands only while there is room and its name is free; a field comes back only while there is room; a change to a view or field lands only on its version; a view naming a field lands only while the field is there; a value lands only on the matter's version and the field's, landing again or not | `test/overlap.test.ts`: the five tests after "Saved views and the person's fields" |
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
| An owner state change is made on the matter as it is now, and an edit on the old version answers `changed_since` | `test/overlap.test.ts`: "a state change read before another change landed" and "an edit read before another edit landed" |
| Reopen on the version shown in Search preserves a newer Waiting decision, and reopening the current matter survives a fresh signed-in read | `test/overlap.test.ts`: "Reopen from Search" |
| Act Done and Undo round trip under the exact caller with one history and activity line per change, including after replay. Read and Prepare are refused, and a no-op Done creates no change to undo | [CLI](../cli/CONTEXT.md)'s `test/bridge.test.ts`, "a named Act agent can mark Done and undo across the CLI bridge and MCP" |
| Undo restores the previous disposition, treats a snooze due at or before the deadline as Open, replays the committed result and preserves newer decisions | `test/overlap.test.ts`, "Done remembers the exact prior disposition" and "a later owner or peer decision survives" |
| A change at a level the agent does not hold answers `not_allowed` and is recorded under the agent ([rule 4](../../map/target.md#rules-every-part-keeps)) | "every change by an agent" |
| Each of the five changes by the person leaves one record under the person, on its matter | "each of the five changes by the person" |
| What a refused change is recorded on is as step 11 of the process says, for each of the three changes | "a refused change names the matter only when the work found it". For a move, [links](../links/CONTEXT.md)' `test/links.test.ts`: "a move to where the message already is" |
| Moving a message works, adds a line on both matters, deletes nothing, and refuses a bad move; one message moved twice at once is moved once | [links](../links/CONTEXT.md)' `test/links.test.ts`: the three tests about moving |
| A summary over 1,200 characters is refused, by `newMatterWrites` and by the table | `test/limits.test.ts`: the first two tests |
| The made-up Brief cannot reach a real install: no program code imports from a test folder | `test/limits.test.ts`: "no program code imports from a test folder" |
| The table steps hold their limits written out, equal to the limits in contracts, a view's and a field's among them | `test/limits.test.ts`: "the table steps hold their limits written out" |
| A sort makes a matter or updates one's sorted fields, and leaves a field the person set while the rest lands | [sorting](../sorting/CONTEXT.md)'s `test/sorting.test.ts`: "a full sort leaves every message", "what the person set stays theirs" |
| A sort closes and reopens under its two rules and no others, and never changes a dismissed matter | [sorting](../sorting/CONTEXT.md)'s `test/sorting.test.ts`: "an agent may close a matter" |
| A sort's writes land only on the matter as it was read | [sorting](../sorting/CONTEXT.md)'s `test/overlap.test.ts`: "a record racing the person's edit of the same matter", and for a close and a reopen at once, "a close racing a reopen" |

## Brief actions for one named agent

The owner may let one existing named Act agent use ordinary Brief actions on this install: dismiss, restore or reopen a matter, and edit it. The authority is the owner's, given to one agent, revocable, and off until given. It is not a new level: the agent's own sign-in, switch and current level are checked as for any Act operation, and no other agent gets anything from it.

| Operation | Input | Level | Named results |
| --- | --- | --- | --- |
| `brief_authority_list` | none | Read | `listed` with `authorities` |
| `brief_authority_set` | `request_id`, `agent`, `allowed`, `revision` | You | `saved` with `authority`; `already_so` with `authority`; `changed_since` with `authority`; `unknown_agent` |

1. **The authority.** One row for an agent in `brief_agent_authority`: whether it is allowed, and a revision. No row is no authority, which is what an existing install has. Every saved change raises the revision by one, a revocation too, so a revision is never used twice and a change made on an old read is refused `changed_since`. Giving what is already so answers `already_so` and writes nothing. `agent` must be an agent ID as `agent_list` shows it and name a registered agent record: a malformed ID answers `invalid_input`, an absent one answers `unknown_agent`, and neither records a row or changes one already kept. Rows already in the table, including historical rows for an absent or old-form target, remain listed exactly as stored; setting authority for such a target is refused without changing them.
2. **What it allows.** `matter_edit`, for `title`, `notes`, `due` (empty clears it), `kind` and `lane`, with the owner's own checks; and `matter_set_state` for `dismissed` and `open` only. Waiting, snooze and Done through `matter_set_state` are refused, and Done and its Undo stay the Act operations they are. Custom fields, saved views, message moves and every other owner-only operation are outside it.
3. **The delegated change.** An agent must give the matter's version for either. Its history line and activity line name the agent, `agent:<id>`, and a field it edits is recorded in `set_by_you` as the owner's is. The change lands only while the authority is still given at the revision it read: a revocation stops a change in flight, and the second pass answers `not_allowed`. The same guard applies to a stale `changed_since` answer from `matter_edit` or `matter_set_state`, which gives the matter as it is now only while the authority still holds; a revocation in flight answers `not_allowed` instead.
4. **A saved answer.** The door gives an agent its kept answer only after a check that the authority still holds. After a revocation the same request answers `not_allowed`; the kept answer stays for a later call made under a new authority.
5. **Default off.** No agent has the authority until the owner gives it. The table step is additive: an existing install keeps its matters and gets no row.

### Outputs

- Brief actions for one named agent

### Check

`npm test` passes, and each hard rule below has a test that fails when the rule is broken.

| Hard rule | Test |
| --- | --- |
| The owner gives one agent the authority on the revision shown, a stale revision changes nothing, a revocation is another revision, and a repeat is the kept answer | `test/authority.test.ts`: "the owner gives and takes away one agent's Brief authority on the revision shown" |
| A granted Act agent dismisses, restores, reopens and edits a matter, its history and activity name it, and the owner's own calls stay as they were | `test/authority.test.ts`: "a granted Act agent dismisses, restores, reopens and edits a matter, and its history names it" |
| A granted agent may not wait, snooze or mark Done through `matter_set_state`, and a delegated change without the version is refused | `test/authority.test.ts`: "a granted agent may not wait, snooze or mark Done through matter_set_state, and needs the version" |
| The authority is one agent's: another Act agent, or a Read or Prepare one, changes nothing even when it has a row | `test/authority.test.ts`: "an Act agent without the owner's authority, or a lower-level one, changes nothing" |
| A revocation stops a change in flight | `test/authority.test.ts`: "authority taken away while a change is in flight stops it" |
| A saved answer is not given again once the authority is taken away | `test/authority.test.ts`: "a saved answer is not given again once the authority is taken away" |
| A granted agent's stale edit or state change answers `changed_since` with the current matter, repeats the kept answer, and a revocation in flight answers `not_allowed` instead | `test/authority.test.ts`: "a granted agent's stale edit and state change answer changed_since with the current matter, and a kept replay repeats it" and "authority taken away while a stale edit or state change is in flight stops it" |
| `brief_authority_set` accepts only a registered agent ID: malformed and absent targets are refused without a row, historical rows stay readable and unchanged, and valid grants keep revisions, repeats and revocation | `test/authority.test.ts`: "brief_authority_set accepts only a registered agent and leaves historical rows as recorded" |
| The named command line and the bridge make the same dismiss, restore, reopen and edit, with Done and exact Undo retained, and the authority per agent and revocable | [cli](../cli/CONTEXT.md)'s `test/named-cli.test.ts`: "a named Act agent with Brief authority dismisses, restores, reopens and edits through the named command line and the bridge" |
| Each authority change and each delegated change leaves one activity line under its actual caller | the same tests |

## Piece two, slice 1: the matter of a mail conversation (in review)

The Mail tab shows, beside each conversation, the matter on the Brief it belongs to ([issue 67](https://github.com/diligent-communications/diligent-communications/issues/67)).

1. **`matter_by_thread`** (Read), for `account` and `threads`, up to 100 conversation IDs separated by commas. It answers `found`: each conversation with a message linked to a matter, with the matter's ID, title and state; a conversation linked to two matters is named with each. It asks Gmail nothing and reads no mail.
2. **Three reads, each one query.** [sources](../sources/CONTEXT.md)' `mailOfThreads` gives that account's messages in those conversations. [links](../links/CONTEXT.md)' `mattersOfMessages` gives the matter each is linked to, by a link not removed. The matters' titles and states are read here. A message of another mailbox, a removed link and a conversation with no linked message give nothing.
3. It is a read: no request ID, no kept answer, no activity line, and no write.

### Outputs

- The matter of a mail conversation

### Check

| Hard rule | Test |
| --- | --- |
| The matter of each conversation through its linked messages, of that mailbox only, never through a removed link | [sources](../sources/CONTEXT.md)' `test/mail-read.test.ts`: "the matter each conversation belongs to" |
| Reached from the command line and the agent connection, leaving no line | [sources](../sources/CONTEXT.md)' `test/mail-read-ways.test.ts`; [operations](../operations/CONTEXT.md)' `test/three-ways.test.ts` |

## Reply to a linked email

`reply_context` is an owner read. It checks the displayed matter version, the active message link and the selected source ID. It returns the saved mailbox, conversation and original for Mail to verify. The Host supplies `reply_sent` and the exact `reply_receipt` when Effects has settled a send tied to that original in the selected mailbox and conversation. The operation reads the retained source and send records without contacting Gmail. Mail checks the original live and verifies the selection again before requesting any kept reply edits for that receipt.

## Linked history for a saved person

### Inputs

- Working: `src/brief.ts`, `src/operations.ts`
- Reference: [links](../links/CONTEXT.md)
- Reference: [people](../people/CONTEXT.md)
- Reference: [sources](../sources/CONTEXT.md)
- Reference: [connections](../connections/CONTEXT.md)

### Process

| Operation | Input | Level | Named results |
| --- | --- | --- | --- |
| `person_history` | `person`, optional `page` and `size` (1 to 100, default 30) | Read | `listed` with `coverage: linked_history`, `person`, `history` and `next`; `unknown_person` |

1. The operation confirms that the selected person is saved and returns that person's ID and stored `confirmed` value. A saved person with no linked history gets an empty page. Only the Links read decides which current assignments and active message links belong on it. An unconfirmed saved person can have an owner-confirmed assignment. It reads current links for each call, so a fresh read after a move or removal reflects the new assignment.
2. The page keeps Links' order and cursor. Pass `next` back as `page` with the same person and size. Malformed cursors or cursors for a different person or size are `invalid_input`. Missing details do not change the order or the cursor. `next: null` ends the list.
3. Each row has `at`, `shared`, `message` (the exact internal source ID, or `null`) and `matter` with `id`, `title` and `state`. The matter summary gives the saved title verbatim and includes done and dismissed states. A missing matter summary keeps its ID with `title` and `state` set to `null`. Open an existing matter by its ID with `matter_get`. Matter-only rows have `source: null`.
4. Each message row's `source` gives the known `kind` and internal `account` ID, each `null` when missing. A call captured as a voicemail also gives `via: voicemail`, from Sources. `status` is `missing` when no source record was found, `partial` when one of the batched source reads has no result, `gone` when Sources records mail gone or has no returnable text or call detail, `reference_level` when the caller's mail action is restricted, `not_reachable` when the stored source status says it cannot be reached, or `check_on_demand` when the action can check the exact source. When `source.open` is `source_open`, use it on demand with the row's `message`. That operation checks access and availability at the time of the request. Every other row has `source.open: null`.
5. Brief reads its own matter summaries once and batches source metadata for the page. Its reply excludes separate contact methods and source content such as message words and quotes. It also excludes provider IDs, direction claims and proposed identities. The history makes no provider request and leaves no activity line or kept answer.

### Outputs

- Linked history for a saved person

`person_history` is listed in `briefOperations` and handled by `briefWork(store)`. The host and catalog already use those exports.

### Check

`test/person-history.test.ts` uses a disposable local install to check bounded history, stable cursors, resolved and shared matters, live moves and removals, the source restrictions, and parity and refusals through the existing door.

## Still to come in piece one (draft)

Draft. A contact field waits for the person's page, in piece six. The [target map](../../map/target.md#rules-that-belong-to-one-part) is the plan.

### Open

- A change is dated when its call began, as the [door](../operations/CONTEXT.md) gives the time once per call. A change that waited behind another and was made on its second pass can carry an earlier time than the change that landed first, so the history can list the two in the other order.
- The step that carries earlier times over reads the history by its wording. A line of an earlier matter in other words would not be read; the code has written no other.
- A layout is checked against its 4,000 characters again once the check has written it, which is longer than what was sent when a width is written with an exponent. No test reaches that length.
- Clearing a value deletes its row. The history line says it was cleared, and the line that set it says what it held.
- A removed field is brought back with `field_change`, from the command line or its form in Settings. The Brief's own controls only remove one.
- Counted as characters divided by four, this contract with its references and working files is about 28,700 tokens, above the 8,000-token guide for one read. Without the working files it is about 20,700, most of it the contracts it reads.
