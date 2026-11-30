---
build_step: 1
status: draft
consumes: ["../../contracts/CONTEXT.md#activity-line", "../../contracts/CONTEXT.md#handover-level", "../../contracts/CONTEXT.md#operation", "../../contracts/CONTEXT.md#work"]
produces: ["A store a part reads its own rows from and lands its writes through", "The activity record and `activity_list`", "The settings, and the four settings so far"]
---
# store — The database

One job: the database. Only store talks to it.

## What it owns

The tables, their upgrades, the activity record and the settings.

## What it never does

It never calls a model. What the program stores of a mail, and what it does not, is [rule 2](../../map/target.md#rules-every-part-keeps).

## Slices 1 and 3: the door, and the first setting (complete)

### Inputs

- Working: `src/store.ts`, `src/activity.ts`, `src/settings.ts`, `src/operations.ts`
- Reference: [Activity line](../../contracts/CONTEXT.md#activity-line)
- Reference: [Handover level](../../contracts/CONTEXT.md#handover-level)
- Reference: [Operation](../../contracts/CONTEXT.md#operation)
- Reference: [Work](../../contracts/CONTEXT.md#work)

### Process

1. A part keeps its table definitions in its own folder as numbered steps, one SQL statement each. `openStore` applies every step that is not yet applied, in order, in one batch with a record of each, so they land together or none does: one query reads which steps are applied, and one more applies all that are missing, however many, so a blank database takes two. When that batch fails because another opening applied the same steps first, the steps are read again, a third query, and the open carries on when every one is there. Otherwise the open fails and nothing of its batch is kept, so the next opening applies the steps: no install is left part set up. A request whose open fails is answered `unavailable` by the [host](../host/CONTEXT.md), and the schedule's run does nothing. A shipped step is never edited. A change is a new step.
2. A part reads its own rows with `rows` and hands its writes to the door, which lands them with `land`.
3. `land` lands every write of one call together or none of them. `clash` means a rule of the tables refused one, so nothing was written. Any other failure is an error.
4. `stillTrue` makes a write that changes nothing and makes the whole landing clash unless a query still finds a row. A part adds one when its writes rest on something it read earlier, so a change made in between is never written over.
5. `landOne` lands one write by itself, at once, and returns the rows it names. A store `openStore` opens counts every query it sends from its first, its upgrade's batches included, a batch as one, as D1 counts them, so a part can keep inside the invocation's own limit. The database runs one statement whole, so a write that counts and decides in the same statement cannot be split by another request.
6. `activityWrite` makes the write for one activity line and refuses anything that is not exactly an [activity line](../../contracts/CONTEXT.md#activity-line). `activityWrites` does the same for many lines at once, at most 20 to a statement.
7. **Settings.** Four settings exist so far: `handover_level`, the [handover level](../../contracts/CONTEXT.md#handover-level), `full` unless changed; `mail_look_back_days`, how far back a newly connected mailbox is looked at, 1 to 90, 14 unless changed; `mail_check_minutes`, how often the schedule checks mail, one of 5, 10, 15, 20, 30 or 60, 15 unless changed; and `lanes`, the lanes the person picked, none unless changed. The lanes are suggestions: a lane outside them is still a lane, and nothing refuses one. They are given to `settings_set` as one text with a comma between lanes; each is taken without its spaces at either end, in lowercase, with a dash for each run of spaces inside it, once, in the order given, and nothing between two commas is no lane, so an empty text picks none. A lane may hold lowercase letters, digits and dashes, and starts with a letter or a digit, as a matter's lane does; one that holds anything else answers `invalid_input`. The text as a whole may not start or end with a space, as any text input may not: the screen takes those off before it sends it. At most 12 lanes, each of at most 30 characters, in a text of at most 400 (proposals); more, or a longer one, answers `invalid_input`. They are stored as a list in one row, and `settings_get` returns them as a list; a row that is not a list the setting can take is read as none. A setting the person has changed is one row; one with no row holds its default, and so does a row that holds a value its setting cannot take. `settingsOf` gives the settings as they are, in one query, for a part that needs one: [sorting](../sorting/CONTEXT.md) reads the handover level this way, and [sources](../sources/CONTEXT.md) the other two. `settings_get` returns them. `settings_set` changes one setting in each call. A value the setting already has answers `already_so` and writes nothing. It takes no setting but those, so any other input, more than one, none, or a value out of bounds answers `invalid_input`. It is the person's, and the [door](../operations/CONTEXT.md) records it like any change. Its answer lists every setting, so it lands only while all of them are as they were read, compared as stored, a setting with no row included; `already_so` rests on the same read, so it lands that guard and nothing else. When another change lands first, of the same setting or another, the landing clashes, the door runs the call again on the settings as they then are, and the answer it gives is true when it lands.

Operations, from the [operations table](../../map/target.md#operations):

| Operation | Input | Level | Named results |
| --- | --- | --- | --- |
| `activity_list` | `limit`, 1 to 200, 50 unless given | You | `listed`, with `entries`, newest first |
| `settings_get` | none | Read | `settings`, with `settings` |
| `settings_set` | `request_id`, and one of `handover_level`, `mail_look_back_days`, `mail_check_minutes` or `lanes` | You | `changed` and `already_so`, each with `settings` |

### Outputs

- A store a part reads its own rows from and lands its writes through
- The activity record and `activity_list`
- The settings, and the four settings so far

### Check

`npm test` passes, and each hard rule below has a test that fails when the rule is broken.

| Hard rule | Test |
| --- | --- |
| One operation's changes land together or not at all ([rule 11](../../map/target.md#rules-every-part-keeps)) | `test/store.test.ts`: "one operation's writes land together or not at all" |
| Writes that rest on an earlier read land only while it is still true | `test/store.test.ts`: "writes that rest on something read earlier land only while it is still true" |
| One write landed by itself counts whole when many arrive together | `test/store.test.ts`: "one write landed by itself returns the rows it names" |
| A table step is applied once; a step that fails stops the open, and nothing of the steps sent with it is applied or recorded | `test/store.test.ts`: "each table step is applied once", "a step that cannot be applied stops the open" |
| Two first openings of a blank database at once, the second reading the steps before the first opens and sending its own after: the first takes 2 queries, the second 3 and carries on, and every step is applied once | `test/store.test.ts`: "two first openings of a blank database at once" |
| An opening that finds another applied only some of its steps stops with nothing of its own kept, and the next opening applies the rest in 2 queries | `test/store.test.ts`: "an opening that finds another applied only some of its steps first stops" |
| The activity record holds time, who, which operation, on what and the result's name, and has nowhere to put anything else | `test/store.test.ts`: "an activity line is written only when it is exactly an activity line" |
| Many lines are written in few statements | `test/store.test.ts`: "many activity lines are written in few statements" |
| No sign-in is in any row | `test/nothing-secret.test.ts`, and [host](../host/CONTEXT.md)'s local-file test for the file on a PC |
| Reading the record adds no line to it | `test/store.test.ts`: "activity_list returns the newest lines first" |
| A setting holds its default until the person changes it, its bounds are kept, one changes in each call, and these four are all there are | `test/settings.test.ts`: "a setting holds its default" |
| The picked lanes are kept in lowercase, once each, in the order given; more than 12, or one of more than 30 characters, is refused and changes nothing; the same lanes however written are already so; an empty text picks none; a stored row that is not a list the setting can take is read as none | `test/settings.test.ts`: "the picked lanes are one setting" |
| Two changes of one setting at once: one changes it and the other finds it already so | `test/settings.test.ts`: "two changes of one setting sent at once" |
| Two changes of different settings at once, the lanes and the handover level: each answers the settings as they landed, and both are kept | `test/settings.test.ts`: "two changes of different settings at once" |
| `settings_set` is the person's, is recorded whatever the answer, and refuses a setting it does not know; the settings are the same from every way in | [sorting](../sorting/CONTEXT.md)'s `test/sorting.test.ts`: "the handover level is the person's setting" |

## Still to come in piece one (draft)

Draft. The other settings (how long each kind is kept), the export file, the clean-out of rows whose kept period has ended, and their operations are not written. The [target map](../../map/target.md#what-is-stored-and-for-how-long) is the plan for them. Until the clean-out exists, no row is removed for age: the activity record and kept answers only grow.

### Open

- `activity_list` returns the newest lines only. Reading further back needs a second input, to be added with the screen that shows the record.
- The table steps are checked on every request, which costs one database query each time. Checking once per start is a hardening item.
- Cloudflare's [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) name no number of statements in one batch. A blank database's upgrade sends every step and its record in one, two statements for each step there is; the local runtime runs it, and a deployed install has not been tried.
