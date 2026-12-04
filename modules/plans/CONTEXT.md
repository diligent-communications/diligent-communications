---
build_step: 5
status: draft
consumes: ["../store/CONTEXT.md", "../../contracts/CONTEXT.md#operation", "../../contracts/CONTEXT.md#who-did-it", "../../contracts/CONTEXT.md#work"]
produces: ["Projects and goals, each with dated steps", "A project's name and state by its ID, for a link"]
---
# plans — Projects and goals

One job: projects and goals.

## What it owns

Projects, goals and steps, and a step an agent suggested until the person accepts or declines it.

## What it never does

It never keeps an estimate, a cost or a bill: those stay in the person's other apps. It never keeps a link: a Brief matter on a project is a [links](../links/CONTEXT.md) row. It reads no other part.

## Piece 5, slice 1: projects, goals and dated steps (in review)

Draft. The part's own code and tests are written. The operations are not yet in the [operations list](../operations/CONTEXT.md), so no screen, command or agent reaches them until a later slice adds them there and the tables to the program's parts.

### Inputs

- Working: `src/plans.ts`, `src/operations.ts`
- Reference: [store](../store/CONTEXT.md)
- Reference: [Operation](../../contracts/CONTEXT.md#operation)
- Reference: [Who did it](../../contracts/CONTEXT.md#who-did-it)
- Reference: [Work](../../contracts/CONTEXT.md#work)

### Process

Operations, from the [operations table](../../map/target.md#operations). Each `project_*` operation has a `goal_*` twin that takes `goal` where it takes `project` and answers `goal`, `goals` and `unknown_goal`. A version, where an operation takes one, is optional.

| Operation | Input | Level | Named results |
| --- | --- | --- | --- |
| `project_create` | `request_id`, `name` | You | `created` with `project` |
| `project_list` | `closed_too` | Read | `listed` with `projects` |
| `project_get` | `project` | Read | `project` with `project` and `steps`; `unknown_project` |
| `project_edit` | `request_id`, `project`, `name`, `version` | You | `changed` with `project`; `already_so`; `unknown_project` |
| `project_close` | `request_id`, `project`, `version` | You | `closed` with `project`; `already_so`; `unknown_project` |
| `step_add` | `request_id`, `plan`, `title`, `due` | You | `added` with `step`; `unknown_plan`; `plan_closed` |
| `step_edit` | `request_id`, `step`, `title`, `due`, `version` | You | `changed` with `step`; `already_so`; `unknown_step` |
| `step_complete` | `request_id`, `step` | You | `done` with `step`; `already_so`; `not_accepted`; `unknown_step` |
| `step_suggest` | `request_id`, `plan`, `title`, `due` | Prepare | `suggested` with `step`; `already_so`; `unknown_plan`; `plan_closed` |
| `step_accept` | `request_id`, `step`, `version` | You | `accepted` with `step`; `already_so`; `plan_closed`; `unknown_step` |
| `step_decline` | `request_id`, `step`, `version` | You | `declined` with `step`; `already_so`; `unknown_step` |

1. **Rows.** A project and a goal are each one row of the `plans` table, told apart by `kind`, each with its own ID. A plan is `open` or `closed`. A rename or a close keeps the ID. Nothing is deleted. A step is one row of `plans_steps` on one plan, with a title and a date written `YYYY-MM-DD`, and a time of day never. The tables refuse a name or title over 200 characters, a date that is not a real day, a step on a plan that does not exist, and a row whose state does not match who closed, completed, accepted or declined it. Both rows count their changes in `version`, from 1.
2. **Steps.** A step the person adds is `open` at once. `step_complete` marks an open step `done`. `step_edit` changes the title, the date or both. A closed plan takes no new step and no suggestion, and answers `plan_closed`. Steps are read by date, then oldest first.
3. **Suggestions.** `step_suggest` is the one change open to an agent, at Prepare. It keeps a step marked `suggested`, beside the plan's steps and outside them: it creates, edits and closes nothing, and the plan's version does not change. The person accepts it, when it becomes an open step and records who accepted it, or declines it, when it is kept as `declined` and left out of the steps. Only the person may accept or decline. A suggestion cannot be completed until it is accepted. The row keeps the agent's own title and date unchanged, so a suggestion that repeats a step the plan has, a declined one, or one the person reworded, answers `already_so` and adds nothing.
4. **A page the person saw.** An edit, a close, an acceptance or a decline may send the `version` the caller was shown. When the row has changed since, the answer is `changed_since` with the row as it now is, and nothing is written. Accepting a suggestion the person then reworded on another device is refused this way. An acceptance of a declined suggestion, a decline of an accepted one, and an edit or completion of a declined one answer `changed_since` too.
5. **Two changes at once.** Each change's writes begin with [store](../store/CONTEXT.md)'s `stillTrue` on the row's version as it was read, and a new step on the plan still being open. A suggestion lands only while no step of the same title and date landed since. The [door](../operations/CONTEXT.md) runs the work once more after a clash and answers how the row now is, so an acceptance and a decline sent at once change the step once.
6. **Repeats and who.** Every change takes a request ID. The door keeps the answer, so a repeat gives the first answer and changes nothing. Each change is recorded on `project:<id>` or `goal:<id>`, a step's change on its plan's, and an unknown ID names none.
7. **For other parts.** `plansByIds` gives the plans with the IDs asked for, of either kind and in either state, in one query however many there are. `stillOpenPlan` makes a landing clash unless a plan is still open and of the kind named. `planWrite` and `stepWrite` refuse anything that is not exactly a plan or a step. `projectEnds` is the project end of a matter's link to a project, which [links](../links/CONTEXT.md) keeps: a project read by its ID as it now is, open or closed, any number in one query, and a write that clashes unless it is still open. A goal's ID is no project.

### Outputs

- Projects and goals, each with dated steps
- A project's name and state by its ID, for a link

### Check

`npm test` passes, and each hard rule below has a test in `test/plans.test.ts` that fails when it is broken.

| Hard rule | Test |
| --- | --- |
| Reads are open at Read, a suggestion at Prepare, and every other change only to the person | "every plans operation is a well-formed operation" and "an agent's suggested step waits for the person" |
| A project and a goal keep their own IDs through a rename and a close, and what landed is read again from the database | "a project and a goal are each made, listed, read, renamed and closed" |
| Dated steps are added, edited and completed on either kind, by date, and a date that is no day, or a closed plan, changes nothing | "dated steps are added, edited and completed" |
| A suggestion is not a step until the person accepts it, a declined or reworded one is not suggested again, and an agent can accept nothing | "an agent's suggested step waits for the person" |
| A repeated request ID answers as the first did and makes no second change | "a repeat with the same request ID" |
| A change or acceptance from a page showing an older version writes nothing | "a change from a page showing an older version" |
| An acceptance and a decline at once change a step once, and the same suggestion twice at once is made once | "two changes at once never write over each other" |
| The tables refuse a row that is not a plan or a step, and plans are read by ID in one query | "the tables refuse what is not a plan or a step" |

### Open

- The Project, Goal and Step shapes live in `src/plans.ts` until [contracts](../../contracts/CONTEXT.md) takes them.
- A suggestion is kept as a row until the person accepts or declines it. The [target map](../../map/target.md#the-parts) says it "writes nothing until the person accepts"; the map is corrected when this slice is wired.
