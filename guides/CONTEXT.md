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

It holds no sign-in and no decision. It adds no rule of the install's: a guide says how to use operations that a part's contract defines, and may add advice, which the install does not check.

## The sorting guide (complete for slice 3)

### Inputs

- Working: `sorting.md`
- Reference: [sorting](../modules/sorting/CONTEXT.md)
- Reference: [operations](../modules/operations/CONTEXT.md)

### Process

1. [The sorting guide](sorting.md) is written for an agent that has never seen this project: what sorting is, what a sign-in at the level prepare may do, when a request ID is used again and what to do after `unavailable`, the loop of calls and the run each one names, how to read a message at each handover level, how to choose an outcome, what each answer of `sort_record` means and what to do next, and how to read a receipt.
2. It is written from the [sorting](../modules/sorting/CONTEXT.md) contract and adds no rule of the install's. Where the two differ, the contract holds and the guide is corrected.
3. Its advice is its own, and is advice only: hold a message when in doubt or when it cannot be read, write in your own words, quote a line and not the message, never paste a mail's body. The install checks none of that; the limits on each text are what it checks, as [rule 2](../map/target.md#rules-every-part-keeps) says.
4. It states no limit of a text: each tool input states its own, in the operations list, which is what an agent's connection shows it. The number it does state is the 30 minutes after which a quiet run ends, and the choices it states are the three outcomes, the three kinds and the two handover levels.
5. It names operations, inputs, results and values only as the operations list has them, and tells an agent to call only what the level prepare may call.
6. It says what to do. It does not say what a call that has not been made will answer: a named result appears only as an answer in hand, at the head of a list entry that says what to do on it, or after "On". Where a rule decides the answer, it links to the contract that states the rule.
7. It holds no real mailbox, token or customer data.

### Outputs

- The sorting guide

### Check

`npm test` passes, and each rule below has a test in [sorting](../modules/sorting/CONTEXT.md)'s `test/guide.test.ts` that fails when it is broken. Whether an agent can sort from the guide and the tool list alone is checked by handing both to a reader who has seen nothing else; that reading is reported with each change to the guide, and is not a test.

| Rule | Test |
| --- | --- |
| The guide names only operations, inputs, results and values that exist | "the sorting guide names only operations" |
| It tells an agent to use only what the level prepare may call, and names no operation that is the person's | "the sorting guide tells an agent to use only" |
| It explains every answer a sort can give, says `owner_field` was recorded and not to record again, says what to do after `matter_dismissed`, and says when a request ID is used again | "the sorting guide explains every answer" |
| What it says of request IDs is what the operations list has: no read takes one. On `unavailable` it says what to do, for a change and for a read, links to rule 5 for the promise and makes none of its own, and says to act on the answer that comes back | the same test |
| It says what to do and predicts no answer: a named result stands only at the head of a list entry that says what to do on it, or after "On" | "the sorting guide says what to do and predicts no answer" |
| It links to rule 2 for what is kept of a mail, and does not say it again | the same test |
| It tells an agent to name the run in each call that acts on one, and to quote a line, not the message | the same test |
| It states no limit of a text, its one number is the code's, and the choices it states are the code's | the same test |

## Still to come in piece one (draft)

Draft. The set-up walk in words and a recipe for each agent come with the slice that builds the first run. The [target map](../map/target.md#rules-that-belong-to-one-part) is the plan.

### Open

- Counted as characters divided by four, this contract with its references and the guide is about 16,500 tokens, above the 8,000-token guide for one read, because it reads the sorting contract whole. The guide by itself is about 3,000.
