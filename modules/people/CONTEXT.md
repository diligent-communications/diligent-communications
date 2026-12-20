---
build_step: 1
status: draft
consumes: ["../access/CONTEXT.md", "../connections/CONTEXT.md", "../store/CONTEXT.md", "../../contracts/CONTEXT.md#operation", "../../contracts/CONTEXT.md#person", "../../contracts/CONTEXT.md#way-to-reach", "../../contracts/CONTEXT.md#work"]
produces: ["A person's name, for a matter", "Who holds a number or address", "An owner-only searchable directory of saved people", "Owner preparation of saved names for the directory", "Owner preview and pending Google Contacts suggestions"]
---
# people — A page per person

One job: a page per person.

## What it owns

Person records, each person's phone numbers and mail addresses, and the review state of Google Contacts revisions.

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
| `person_add` | `name` | Act | `added` with `person`, confirmed |
| `person_reach_list` | `person` | You | `listed` with `reach`, the person's ways to reach them, oldest first; `unknown_person` |
| `person_reach_add` | `person`, `value` as typed | Act | `added` with the new `reach`; `already_have` with the one the person holds; `number_taken` with the `person` who holds it; `unknown_person` |
| `person_reach_remove` | `person`, `reach`, the way's ID | You | `removed` with the way's ID; `unknown_reach` |

1. Step 2 of the tables adds `people_reach`: each way to reach a person, with its `id`, the `person`, its `kind`, `shown` as typed, its `key`, who made it and when. It adds and neither rewrites nor drops anything. A database at step 1 gains it, empty, at its next open, and every person and person link reads as before.
2. One person holds an identity once. A phone identity, which is any key but a mail address's, belongs to one person at most: a unique rule of the table holds it, so two claims landing at once cannot both land. The second clashes, the door runs it again, and it answers `number_taken` naming the holder. Nothing of either person changes. This is the owner's decision (Orca item 370, e13256: "One person per number"). A mail address may be held by several people, as a shared mailbox is.
3. `person_find` normalises each line with `reachKey` and reads every match in one query, the keys sent as one value. It is a plain read: no request ID, no kept answer, no activity line. A line that is no identity, or one no person holds, has no people, and the other lines are still answered. Over 100 lines is `invalid_input`. It never chooses: when a mail address has several people, all are returned.
4. `person_get` is unchanged. It answers the name and `confirmed` and nothing of a person's numbers or addresses. Listing those is `person_reach_list`, at You, as `capture_list` is.
5. `person_reach_add` takes no request ID, so the number is in no kept answer and in no fingerprint of one. Sent again, it answers `already_have`. Its line names `person:<id>`, and its descriptions never repeat the value. `person_reach_remove` deletes the row; its kept answer holds the row's ID, and its line names the person. So a number removed is in none of people's tables, no kept answer and no activity line. A text or a call keeps its party as it was reported: that is sources' and is untouched.
6. Nothing here links a source record to a person. A text, a call or a mail already kept is never relinked, and an accepted person is never overwritten: the [sorting guide](../../guides/sorting.md) has the sorting agent ask `person_find` for a new record's party and give `person` only when exactly one person holds it.
7. The owner or an Act agent can use `person_add` to make a confirmed person and `person_reach_add` to add a number or address. The activity line names the caller. A reach row records the same caller in `made_by`. A person a sort made stays as it was.

### Outputs

- Who holds a number or address

### Check

`npm test` passes, and each rule below has a test that fails when it is broken.

| Hard rule | Test |
| --- | --- |
| Each row of the normaliser's table, and no match by last digits | `../../contracts/test/reach.test.ts` |
| A number the person adds is found, written another way, from the screen, the command line and an agent at Read and at Prepare, and `person_get` says nothing of it | `test/reach.test.ts`: "a number the person adds is found" |
| Devices, Read and Prepare agents, and callers with no sign-in are refused listings and changes; a find leaves no line | `test/reach.test.ts`: "only the person lists or changes numbers" |
| One named Act agent creates a confirmed person, repeats the kept creation, adds a phone once and cannot write after its grant is lowered | [CLI](../cli/CONTEXT.md)'s `test/bridge.test.ts`: "a named Act agent adds a confirmed person and phone" |
| A short code, a lettered sender or a local number matches only itself | `test/reach.test.ts`: "a number never matches by its last digits" |
| A second person is refused a held phone number, named, and both are left as they were, also when both claims come at once; a mail address may be shared | `test/reach.test.ts`: "a phone number belongs to one person"; `test/people.test.ts`: "two claims of one phone number read at once" |
| 100 values in one query; one more line is refused | `test/reach.test.ts`: "up to a hundred values" |
| A text from the command line, a text from a paired phone in another thread, and a call reach the same person through an agent, and the Brief names that person | `test/reach.test.ts`: "a text from the command line" |
| A removed number is in no table, kept answer or activity line | `test/reach.test.ts`: "once a number is removed" |
| A database at step 1 opens with step 2 and every person, person link, `person_get` and Brief line reads as before | `test/upgrade.test.ts` |
| The sorting guide has the agent use `person_find` and never pick one of several | `../sorting/test/guide.test.ts` |

## Piece three, slice S9: contact suggestions (draft)

An agent or a capture device suggests a contact, and the owner accepts or dismisses it. Agents may suggest as well as the phone, by the owner's decision (Orca item 370, e13256: "Allow agent suggestions"). The core is the functions below; the operations open them through the door, and Settings > People is the review screen the owner approved (Orca item 481, e13923: "Build as shown"). A paired phone suggests through its `contacts_in` door with `contact_suggest_in` (P6, its server side). Undoing an accept and merging people are later pieces.

### Inputs

- Working: `src/contact-suggestions.ts`, `src/people.ts`
- Reference: [Way to reach](../../contracts/CONTEXT.md#way-to-reach)
- Reference: [Person](../../contracts/CONTEXT.md#person)
- Reference: [store](../store/CONTEXT.md)

### Process

1. Step 3 of the tables adds `people_suggestions`, one row per suggestion: who made it, the name, its numbers and addresses while it waits, its state (`pending`, `accepted` or `dismissed`), the person it went to and whether accepting made that person. It also adds `people_suggestion_reach`, which ways to reach a person each accept added, so that an accept can later be undone after review. The step adds and neither rewrites nor drops anything.
2. `suggestContact` runs each value through `reachKey`, the one normaliser, and refuses a suggestion with no name, no values, more than 20, or a value with no identity. It writes the suggestion and nothing else: no person, no way to reach anyone, no link. The same suggester suggesting the same name with the same identities while one waits gets the waiting one back, `already_suggested`, also when both arrive at once.
3. `suggestionMatches` shows, for each value of a waiting suggestion, the people who already hold it, by `person_find`'s own query. Nothing new decides a match.
4. `acceptSuggestion` takes a suggestion to a new person, made `confirmed: 'yes'` with the suggested name, or onto a person on record, whose name and `confirmed` it leaves as they are. It writes through `personWrite` and `reachWrite`, the writes `person_add` and `person_reach_add` use, with `made_by` `you`, and adds only the ways the person lacks. A mail address someone else holds is shared, as with `person_reach_add`. A phone number someone else holds stops the whole accept: `number_taken` names the holder, nothing changes, and the suggestion waits until the owner takes the number off them or dismisses it. The number is never moved and never given to a second person.
5. A decision lands once. Each decision's writes are guarded on the suggestion still waiting, and the table's own rule allows one holder of a phone number. When two decisions or two claims land at once, the second clashes, is read again once, and is answered as things then stand: `already_decided` with the suggestion's state, or `number_taken`. A repeated accept or dismiss answers `already_decided` and changes nothing. An unknown suggestion is `unknown_suggestion`, and an unknown person is `unknown_person`, which leaves the suggestion waiting.
6. `dismissSuggestion` closes a waiting suggestion and changes nothing else. A decided suggestion keeps no numbers or addresses, so a number later taken off a person is in none of people's tables. A dismissed suggestion may be made again as a new one.
7. `reachAddedBy` lists the ways to reach a person that one accept added and that are still there, for a later, reviewed undo.

Operations, from the [operations table](../../map/target.md#operations):

| Operation | Input | Level | Named results |
| --- | --- | --- | --- |
| `contact_suggest` | `name`, `reach`: 1 to 20 numbers or addresses, one to a line | Prepare | `suggested` or `already_suggested`, with the suggestion's ID, maker, name and state |
| `contact_suggest_in` | the same as `contact_suggest` | You, or a capture device through its `contacts_in` door | the same as `contact_suggest`; `door_off` while that device's contacts door is off |
| `contact_suggestion_list` | none | You | `listed` with `suggestions`, oldest first: each one's ID, maker, name, when, and each value as suggested with the people who hold it |
| `contact_suggestion_accept` | `suggestion`, `to`: `new_person` or `person`, and `person` with `person` | You | `accepted` with the `person` and the IDs `added`; `number_taken` with the `holders`; `already_decided`; `unknown_suggestion`; `unknown_person` |
| `contact_suggestion_dismiss` | `suggestion` | You | `dismissed`; `already_decided`; `unknown_suggestion` |

8. The work hands the door its writes, so a decision and its activity line land together, and a clash is run again by the door, as for `person_reach_add`. `contact_suggest` takes no request ID, so the values are in no kept answer; accept and dismiss take one, and `number_taken` keeps none, so the same request runs afresh once the number is freed. No answer of a change, no kept answer and no line holds a suggestion's values: an answer names the suggestion without them, and a line names `suggestion:<id>`. Only the owner's list shows them, while the suggestion waits.
9. `contact_suggest_in` is `contact_suggest` opened to a paired phone. The device mark is only ever on an operation at the owner's level, so that no agent reaches it, and `contact_suggest` stays at Prepare for agents: the phone's is an operation of its own, with the same input and the same work. The [door](../operations/CONTEXT.md) answers `door_off` for a device whose `contacts_in` door is off, and the work does not run. A suggestion is its caller's: `made_by` is `device:<id>` for the phone, and the same caller's same name and values while one waits answer `already_suggested` with that suggestion, while another caller's same suggestion is a suggestion of its own. A device reaches no other People operation: it cannot list suggestions, read people, accept or dismiss, on the operation address or the agent connection.
10. `to` is said, never guessed: `person` without a person, or a person with `new_person`, is `invalid_input`.
11. Settings > People shows the waiting suggestions first: the source (the agent by its name), the proposed name and values, and where Accept goes. New person is chosen when no number in it is held. A number someone holds shows that holder as the current holder and chooses nothing, so Accept is off until the owner picks the holder. Accepting to the holder keeps their name and numbers and adds only what they lack. Dismiss changes nothing in People. The answer's result and words are shown, and the list is read again. On a phone, one suggestion is open at a time.

### Check

| Hard rule | Test |
| --- | --- |
| A suggestion from an agent or a phone changes no person, number or link, and is normalised; bad input writes nothing | `test/contact-suggestions.test.ts`: "a suggestion from an agent or a phone" |
| The same suggestion while one waits, also two at once, is the waiting one | `test/contact-suggestions.test.ts`: "the same suggestion while it waits" |
| Accepting as a new person adds a confirmed person and the numbers, records what it added, keeps no values, and touches no link | `test/contact-suggestions.test.ts`: "accepting as a new person" |
| Accepting onto a person on record adds only what they lack, leaves their row and links, shares a mail address | `test/contact-suggestions.test.ts`: "accepting onto a person on record" |
| A held phone number is never given to a second person, and the accept changes nothing until the owner frees it | `test/contact-suggestions.test.ts`: "a phone number someone holds" |
| Two accepts at once never make two holders of one number | `test/contact-suggestions.test.ts`: "two accepts at once" |
| A decision is made once; repeated, stale and conflicting decisions keep the state and say what it was | `test/contact-suggestions.test.ts`: "a decision is made once" |
| Dismissing changes nothing and keeps no value | `test/contact-suggestions.test.ts`: "dismissing changes no person" |
| An agent at Prepare suggests and changes nothing; an agent at Read, a device and a caller with no sign-in are refused; only the person lists, accepts and dismisses, from the screen and the command line; no line or kept answer holds a value | `test/suggestion-review.test.ts`: "an agent at Prepare suggests a contact" |
| A held number is never moved: accept as a new person is refused naming the holder, and accepting to the holder keeps them as they are | `test/suggestion-review.test.ts`: "a number someone holds is never moved" |
| The target is said, never guessed; dismissing over the door changes nothing | `test/suggestion-review.test.ts`: "dismissing changes no person" |
| The four operations, their levels and results, a tool each, and the screen's callers | `../operations/test/door.test.ts`, `../operations/test/levels.test.ts`, `../operations/test/three-ways.test.ts`, `../app/test/screen.test.ts` |

## People directory

The directory lists saved person records with the confirmation each record holds. Only You can browse, search, page, or learn whether the directory needs preparation. Saved display names can contain a phone number or email address and are returned as saved. The existing exact lookups `person_get` and `person_find` still accept a known ID or method at their existing level.

### Inputs

- Working: `src/people.ts`
- Reference: [Person](../../contracts/CONTEXT.md#person)
- Reference: [Operation](../../contracts/CONTEXT.md#operation)

### Process

| Operation | Input | Level | Named results |
| --- | --- | --- | --- |
| `person_list` | Optional `search` (up to 100 characters), `page` (the previous answer's `next`) and `size` (1 to 100, default 30) | You | `listed` with `people` (each `id`, `name` and `confirmed`) and `next` (text or `null`), or `preparation_needed` |
| `person_directory_prepare` | `request_id` | You | `more` or `ready`, each with `prepared`, the count of names prepared by that call |

1. Search, ordering and the page boundary use the same comparison key. Each name or search text is normalized to Unicode NFC, lowercased with the runtime's default Unicode rules, with both lowercase Greek sigmas treated alike, then normalized to NFC again. Literal substring search compares those keys with accents and punctuation preserved. The keys sort in UTF-16 code-unit order, with ID breaking ties. Empty or omitted `search` lists all names. An empty directory or a search with no matches returns `people: []` and `next: null`.
2. Step 6 creates a separate table for derived keys and indexes it when the directory is absent. One seek on the existing ID index records the last legacy ID. The step preserves any directory and preparation progress created by the candidate that recorded the directory as step 4. Saved records stay as written. `personWrite` adds a person and the person's key in the same landing. A name change invalidates any key the person already has. The encoded key uses a separator and four hex digits per UTF-16 code unit so SQLite can order and seek by it and use literal substring matching. One statement checks readiness and returns at most `size + 1` people, or `preparation_needed` while legacy IDs or invalidated keys remain. Browsing seeks by the order index. A literal search may inspect remaining keys inside SQLite before finding the page.
3. The directory returns each row's stored `confirmed` value. Finding a name never confirms it or changes a link, even if only one record matches. `person_find` remains the exact normalized lookup for a number or address already known. `person_reach_list` remains at You. The directory reads no ways to reach a person and leaves no activity line or kept answer for a successful read.
4. Send `next` back as `page` with the same `search`. A malformed cursor, a cursor for a different search or a size outside its bounds returns `invalid_input`. The boundary uses the last name and ID as previously returned, even if that row's name has changed. Restart at the first page to see the updated order after edits.
5. When preparation is needed, the owner runs `person_directory_prepare` through the operation door. Each call checks at most 500 records plus a lookahead. It takes pending keys from their index first, then walks legacy records by ID in later calls. The batch checks that its inputs still match and lands with its cursor, count, outcome and request ID. Concurrent renames or preparations cause a retry when they change the batch or whether work remains. Repeat with a fresh request ID after `more`. After `ready`, `person_list` returning `listed` confirms current readiness. A replay returns its recorded batch result. Interrupted work resumes from the last committed boundary and pending keys. The answer and activity carry no names or methods.

### Outputs

- An owner-only searchable directory of saved people
- Owner preparation of saved names for the directory

Both operations are exported in `peopleOperations`, and their handlers in `peopleWork(store)`. The [operation catalog](../operations/CONTEXT.md) already spreads `peopleOperations` and the [host](../host/CONTEXT.md) already spreads `peopleWork(store)`.

### Check

`test/directory.test.ts` checks Unicode case and canonical equivalents, literal searches, confirmation, indexed pages, edits, empty results, refusals and exact method lookup on local D1. `test/directory-prepare.test.ts` opens 25,000 saved people with links from the prior steps, traces the first refused request, and checks explicit CLI preparation, replay, interruption, races, preserved records and host query counts. `test/upgrade.test.ts` checks directory privacy with legacy phone and email display names before and after preparation over HTTP, CLI, and both MCP forms.

## Google Contacts review

### Inputs

- Working: `src/google-contacts.ts`, `src/contact-suggestions.ts`
- Reference: [Access](../access/CONTEXT.md)
- Reference: [Connections](../connections/CONTEXT.md)

### Process

1. The owner calls `contacts_preview` for one bounded page. The page shows exact reach matches and which revisions are pending, accepted, dismissed or available. Multiple holders remain separate. Preview can remove a revoked grant.
2. The owner calls `contacts_stage` with the preview ticket. The owner session and grant must still stand at landing. The page and its eligible revisions must still agree with the preview. Staging appends pending suggestions and revision references together. Each suggestion needs a separate decision.
3. Accept and Dismiss clear the Google name and reach on the pending suggestion before closing it in the same landing. A person and reach that the owner accepts are kept on that Person. Decision receipts carry the suggestion ID and a redacted answer for exact replay.
4. People step 4 owns the revision table and step 5 protects pending Google values from old decision code. Step 6 also creates the revision table when the candidate already applied step 4 for its directory. The ledger retains its earlier rows. The [operation door](../operations/CONTEXT.md) keeps the existing reply guard during rollback.

### Outputs

- Owner preview and pending Google Contacts suggestions

### Check

`test/google-contacts.test.ts` covers the owner boundary, paging, staging and redacted replay. `test/google-contacts-landing.test.ts` checks competing writes at landing. `test/google-contacts-rollback.test.ts` opens the historical and directory histories, exercises an interrupted upgrade and reopens each runtime over the same fictional data.

## Still to come (draft)

Draft. The person's page and `person_edit` are later pieces. So are the rest of S9: undoing an accept and merging people. Reading the phone's own contacts is the phone app's (P6). Names on the Texts and Calls rows are a later pull request. The [target map](../../map/target.md#the-parts) is the plan.
