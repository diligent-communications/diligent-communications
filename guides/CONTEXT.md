---
status: draft
consumes: ["../modules/operations/CONTEXT.md", "../modules/sorting/CONTEXT.md"]
produces: ["The sorting guide"]
---
# guides — Recipes and the sorting guide

One job: words a person or an agent can follow.

## What it owns

The set-up recipes and the sorting guide.

## What it never does

It holds no sign-in and no decision. It adds no rule: a guide says how to use operations that a part's contract defines.

## The sorting guide (complete for slice 3)

### Inputs

- Working: `sorting.md`
- Reference: [sorting](../modules/sorting/CONTEXT.md)
- Reference: [operations](../modules/operations/CONTEXT.md)

### Process

1. [The sorting guide](sorting.md) is written for an agent that has never seen this project: what sorting is, what a sign-in at the level prepare may do, the loop of calls, how to read a message at each handover level, how to choose an outcome, what each answer of `sort_record` means and what to do next, and how to read a receipt.
2. It is written from the [sorting](../modules/sorting/CONTEXT.md) contract and adds no rule of its own. Where the two differ, the contract holds and the guide is corrected.
3. It states no limit and no list of choices. Each tool input states its own, in the operations list, which is what an agent's connection shows it.
4. It names operations, inputs, results and values only as the operations list has them, and tells an agent to call only what the level prepare may call.
5. It holds no real mailbox, token or customer data.

### Outputs

- The sorting guide

### Check

`npm test` passes, and each rule below has a test in [sorting](../modules/sorting/CONTEXT.md)'s `test/guide.test.ts` that fails when it is broken. Whether an agent can sort from the guide and the tool list alone is checked by handing both to a reader who has seen nothing else; that reading is reported with each change to the guide, and is not a test.

| Rule | Test |
| --- | --- |
| The guide names only operations, inputs, results and values that exist | "the sorting guide names only operations" |
| It tells an agent to use only what the level prepare may call, and names no operation that is the person's | "the sorting guide tells an agent to use only" |
| It explains every answer a sort can give, says `owner_field` was recorded and not to record again, and says what to do after `matter_dismissed` | "the sorting guide explains every answer" |
| It repeats no limit | the same test |

## Still to come in piece one (draft)

Draft. The set-up walk in words and a recipe for each agent come with the slice that builds the first run. The [target map](../map/target.md#rules-that-belong-to-one-part) is the plan.

### Open

- Counted as characters divided by four, this contract with its references and the guide is about 10,300 tokens, above the 8,000-token guide for one read, because it reads the sorting contract whole. The guide by itself is about 2,200.
