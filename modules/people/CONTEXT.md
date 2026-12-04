---
build_step: 1
status: draft
consumes: ["../store/CONTEXT.md", "../../contracts/CONTEXT.md#operation", "../../contracts/CONTEXT.md#person", "../../contracts/CONTEXT.md#way-to-reach", "../../contracts/CONTEXT.md#work"]
produces: ["A person's name, for a matter", "Who holds a number or address"]
---
# people — A page per person

One job: a page per person.

## What it owns

Person records, and each person's phone numbers and mail addresses.

## What it never does

It reads no other part. Below the person's level it never lists a person's numbers or addresses: an agent or a screen at Read can ask only who holds a number or address it already has. It never picks one person for an identity several hold, and never matches a number by its last digits.

## Slices 2 and 3: a name for a matter (complete)

So far people holds only what a matter needs to show a name.

### Inputs

- Working: `src/people.ts`
- Reference: [store](../store/CONTEXT.md)
- Reference: [Person](../../contracts/CONTEXT.md#person)
- Reference: [Operation](../../contracts/CONTEXT.md#operation)
- Reference: [Work](../../contracts/CONTEXT.md#work)

### Process

Operation, from the [operations table](../../map/target.md#operations):

| Operation | Input | Level | Named results |
| --- | --- | --- | --- |
| `person_get` | `person` | Read | `person` with `person`: its `id`, `name` and `confirmed`; `unknown_person` |

1. Each person is one row in the [Person](../../contracts/CONTEXT.md#person) shape. The table refuses a name over its limit there, written out in the step. No operation in this slice changes or removes one.
2. `personWrite` makes the write for a new person and refuses anything that is not exactly a person. [sorting](../sorting/CONTEXT.md)'s `sort_record` calls it for a person named in a record who is not yet on record: that person is unconfirmed. The tests' made-up Brief calls it too. `peopleByIds` gives the people with the IDs asked for in one query, however many there are, with the IDs sent as one value. [brief](../brief/CONTEXT.md)'s `brief_list` calls it for the person on each matter's line, and sorting's `sort_record` for the people of one matter.
3. `person_get` returns one person. A matter's page asks it for the name of each person on the matter.

### Outputs

- A person's name, for a matter

### Check

`npm test` passes, and each rule below has a test that fails when it is broken.

| Hard rule | Test |
| --- | --- |
| `person_get` gives the same person from the screen, the command line and an agent at either level, and an unknown ID answers `unknown_person` | [links](../links/CONTEXT.md)' `test/links.test.ts`: "a person on a matter is shown by name" |
| A person a sort names is made once, unconfirmed, and shown by `person_get` | [sorting](../sorting/CONTEXT.md)'s `test/sorting.test.ts`: "a full sort leaves every message" |
| `peopleByIds` reads any number of people in one query, past 50 distinct IDs, and leaves out an ID no person has | `test/people.test.ts` |

## Piece three, slice S8: ways to reach a person (complete)

A person can hold phone numbers and mail addresses, and anyone at Read can ask who holds a number or address it has. This is what lets a text, a call and a Brief line carry the same person.

### Inputs

- Working: `src/people.ts`
- Reference: [Way to reach](../../contracts/CONTEXT.md#way-to-reach)
- Reference: [Person](../../contracts/CONTEXT.md#person)
- Reference: [store](../store/CONTEXT.md)

### Process

Operations, from the [operations table](../../map/target.md#operations):

| Operation | Input | Level | Named results |
| --- | --- | --- | --- |
| `person_find` | `reach`: up to 100 numbers or addresses, one to a line | Read | `found` with `matches`: for each line in order, the `kind` and `key` the normaliser gave it, and `people`, each with `id`, `name` and `confirmed`, oldest first. A line with no identity has an empty key, no kind and no people |
| `person_add` | `name` | You | `added` with `person`, confirmed |
| `person_reach_list` | `person` | You | `listed` with `reach`, the person's ways to reach them, oldest first; `unknown_person` |
| `person_reach_add` | `person`, `value` as typed | You | `added` with the new `reach`; `already_have` with the one the person holds; `number_taken` with the `person` who holds it; `unknown_person` |
| `person_reach_remove` | `person`, `reach`, the way's ID | You | `removed` with the way's ID; `unknown_reach` |

1. Step 2 of the tables adds `people_reach`: each way to reach a person, with its `id`, the `person`, its `kind`, `shown` as typed, its `key`, who made it and when. It adds and neither rewrites nor drops anything. A database at step 1 gains it, empty, at its next open, and every person and person link reads as before.
2. One person holds an identity once. A phone identity, which is any key but a mail address's, belongs to one person at most: a unique rule of the table holds it, so two claims landing at once cannot both land. The second clashes, the door runs it again, and it answers `number_taken` naming the holder. Nothing of either person changes. This is the owner's decision (Orca item 370, e13256: "One person per number"). A mail address may be held by several people, as a shared mailbox is.
3. `person_find` normalises each line with `reachKey` and reads every match in one query, the keys sent as one value. It is a plain read: no request ID, no kept answer, no activity line. A line that is no identity, or one no person holds, has no people, and the other lines are still answered. Over 100 lines is `invalid_input`. It never chooses: when a mail address has several people, all are returned.
4. `person_get` is unchanged. It answers the name and `confirmed` and nothing of a person's numbers or addresses. Listing those is `person_reach_list`, at You, as `capture_list` is.
5. `person_reach_add` takes no request ID, so the number is in no kept answer and in no fingerprint of one. Sent again, it answers `already_have`. Its line names `person:<id>`, and its descriptions never repeat the value. `person_reach_remove` deletes the row; its kept answer holds the row's ID, and its line names the person. So a number removed is in none of people's tables, no kept answer and no activity line. A text or a call keeps its party as it was reported: that is sources' and is untouched.
6. Nothing here links a source record to a person. A text, a call or a mail already kept is never relinked, and an accepted person is never overwritten: the [sorting guide](../../guides/sorting.md) has the sorting agent ask `person_find` for a new record's party and give `person` only when exactly one person holds it.
7. `person_add` makes a person `confirmed: 'yes'`, since the person made it. A person a sort made stays as it was.

### Outputs

- Who holds a number or address

### Check

`npm test` passes, and each rule below has a test that fails when it is broken.

| Hard rule | Test |
| --- | --- |
| Each row of the normaliser's table, and no match by last digits | `../../contracts/test/reach.test.ts` |
| A number the person adds is found, written another way, from the screen, the command line and an agent at Read and at Prepare, and `person_get` says nothing of it | `test/reach.test.ts`: "a number the person adds is found" |
| A device, an agent and a caller with no sign-in are refused every listing and change; a find leaves no line | `test/reach.test.ts`: "only the person lists or changes numbers" |
| A short code, a lettered sender or a local number matches only itself | `test/reach.test.ts`: "a number never matches by its last digits" |
| A second person is refused a held phone number, named, and both are left as they were, also when both claims come at once; a mail address may be shared | `test/reach.test.ts`: "a phone number belongs to one person"; `test/people.test.ts`: "two claims of one phone number read at once" |
| 100 values in one query; one more line is refused | `test/reach.test.ts`: "up to a hundred values" |
| A text from the command line, a text from a paired phone in another thread, and a call reach the same person through an agent, and the Brief names that person | `test/reach.test.ts`: "a text from the command line" |
| A removed number is in no table, kept answer or activity line | `test/reach.test.ts`: "once a number is removed" |
| A database at step 1 opens with step 2 and every person, person link, `person_get` and Brief line reads as before | `test/upgrade.test.ts` |
| The sorting guide has the agent use `person_find` and never pick one of several | `../sorting/test/guide.test.ts` |

## Still to come (draft)

Draft. The person's page, `person_list` and `person_edit`, and contact suggestions and their review (slice S9) are later pieces. Names on the Texts and Calls rows are a later pull request. The [target map](../../map/target.md#the-parts) is the plan.
