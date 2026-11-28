# The sorting guide

For an agent that sorts messages into a person's Brief. You need nothing but this page and the list of tools your connection offers.

This page adds no rule of the install's. Every rule here is the [sorting contract](../modules/sorting/CONTEXT.md)'s, which you do not need to read; where the two differ the contract holds. What this page adds is advice on using the tools, such as holding a message when in doubt: the install does not check advice. A link on this page leads to where a rule is stated in full. You can sort without following it.

The limit of each text is in that tool input's description. The larger maximum in an input's schema is not the limit.

## What you are doing

Diligent shows one person a **Brief**: one line for each **matter**, which is one thing that needs them, however many messages are behind it. A **source message** is one mail that came in.

Your job is to give every message you are handed exactly one **outcome**:

- `no_action`: nothing in it needs the person.
- `linked`: it belongs to a matter. You name the matter, or you make one.
- `held`: you cannot tell. You say why, and the person decides.

You decide. Diligent records what you decide, under your name. It never decides for you, and it never calls a model.

Diligent stores what you write in a record, so write no more of a mail than the record needs. The quote is one line lifted from the message, not the message. When a mail is itself only a line or two, quote a few words of it. The summary and the other short lines are in your own words. Never paste a mail's body into any of them, even when a short mail would fit. What Diligent itself guarantees about a mail's body, and what it leaves to you, is [rule 2 of the target map](../map/target.md#rules-every-part-keeps).

## What you may do

You need a sign-in at the level `prepare`. `whoami` tells you your level.

With it you may read: `brief_list`, `matter_get`, `matter_search`, `person_get`, `sort_status`, `sort_receipt`, `held_list`, `settings_get`.

And you may sort: `sort_start`, `sort_next`, `sort_record`, `sort_finish`, and `sort_stop` for your own run.

Everything else is the person's and answers `not_allowed`: editing a matter, marking one done or reopening it, accepting or removing a person, moving a message, sending a held message back, changing a setting. `sort_record` is the only way you change a matter. When something is the person's, leave it to them. Do not look for another way to do it.

Nothing you do here sends anything to anyone.

## Request IDs

Each tool you call that changes something takes a `request_id` that you make up. It belongs to one exact call. A tool that only reads takes none, and answers `invalid_input` when given one: `sort_next` is one of those.

- To send a change again, because you are not sure it arrived or because it answered `unavailable`, use the same `request_id`. That is always safe: [rule 5 of the target map](../map/target.md#rules-every-part-keeps) is the promise.
- For any call that differs, use a new one: a record you changed after it was refused, a record made again in a new run, a second `sort_start`. The same ID with a different input answers `request_id_reused`.
- When a tool that only reads answers `unavailable`, call it again.

Read the answer you then get, whatever it is. A run that had gone quiet may have been closed meanwhile, even by the call that failed, and then the answer is `run_ended`: see "If your run ends" below.

## The loop

1. Call `sort_start`.
   - `started`: a run is open and it is yours. Keep the `id` of the `run` in the answer. Every later call of this run names it, as `run`, and acts on that run and no other.
   - `resumed`: your own earlier run was still open, and `run` is that run. Carry on with it.
   - `run_open_elsewhere`: another caller is sorting. One run is open at a time. Stop, and come back later.
   - `nothing_waiting`: there is nothing to sort. You are done.
2. Call `sort_next` with `run`. It hands you the oldest messages that have no outcome, a few at a time.
   - `messages`: sort each one in `messages` (step 3), then call `sort_next` again. `gone` and `left` name messages Diligent dealt with itself, or could not read. You cannot record those, and there is nothing for you to do about them.
   - `none_left`: nothing more will be handed to this run. Go to step 4.
   - `run_ended`: see "If your run ends" below.
3. For each message, decide its outcome and call `sort_record` with `run`.
4. Call `sort_finish` with `run` and read the receipt.

`sort_next` hands a message over again until it has an outcome. So record every message you were handed before you ask for more, or you will be handed the same ones again.

To give up a run without sorting the rest, call `sort_stop` with `run`. What you recorded stays, and the rest waits for the next run.

## Reading a message

`sort_next` says in `handover_level` how much it hands you. At either level each message has `id`, which is Diligent's ID for it and the one `sort_record` takes, its `account`, the mail provider's own `provider_id` and `thread`, `happened_at`, and `hints`, the label IDs the mail client gave it.

- `full`: each message also comes with `words`: its `sender`, `subject` and `body`. Read them.
- `reference`: the IDs are all you get. Diligent makes no request to the mail provider for you. Read the message yourself, through your own connection to the mail provider, by its `provider_id` in that `account`.

If you cannot read a message, do not guess. Hold it, and say that as the reason.

## Choosing the outcome

**`no_action`.** Nothing in the message needs the person: a newsletter, an automatic notice, a receipt that asks for nothing. You may give a short `reason`.

**`linked`.** The message is about something that needs the person, or about a matter that already exists.

1. Look for the matter first. Call `matter_search` with a few words the matter would hold, such as the other party's name or an invoice number. It returns matters in any state, done and dismissed ones included, each with its `id` and `state`. `matter_get` shows one matter with its messages, the people on it and its history.
2. If the matter exists, give its `id` as `matter`, and give only the fields this message changes. `latest_update` is what this message added.
3. If it does not, leave `matter` out. A new matter needs `title`, `kind` and `lane`. `kind` is `money`, `do` or `reply`. For `lane`, use one that `brief_list` shows in `lanes` when one fits, and otherwise a short tag of your own.
4. Always give `quote`, one line lifted from the message and never the whole of it, and `sender`, the sender's name as the message gave it.
5. To suggest who the matter is with, give `person_name`, or `person` when you know the ID of that person's record: `matter_get` shows the ID of each person on a matter. The person sees your suggestion as unconfirmed and accepts it or removes it.
6. Give `close` as true only when this message shows the matter is finished.

**`held`.** You cannot tell what the message is about, or which matter it belongs to. Give the `reason` in one line. The person sees the held messages and may send one back to be sorted.

Every message you are handed gets one of the three. When in doubt, hold it.

## What `sort_record` answers

- `recorded`: done. For a linked message, `matter` is the matter as your record left it: keep its `id` for later messages about the same thing.
- `owner_field`: done as well. The outcome **was** recorded, with the link and every other field. The fields named in `left` are ones the person set themself, so they were left as they were. Do not record the message again, and do not try again to change those fields.
- `matter_dismissed`: nothing was recorded. The person dismissed that matter, and an agent never changes a dismissed matter. The message still waits. Record it again: on a new matter if it needs the person, as `no_action` if it does not, or `held` if you cannot tell. Never go looking for a way around the dismissal.
- `unknown_matter` or `unknown_person`: nothing was recorded. No matter, or no person, has the ID you gave. Find the right one, or leave it out, and record again.
- `too_long`: nothing was recorded. The text named in `field` is over its `limit`. Shorten it and record again.
- `not_in_run`: nothing was recorded. The message is not waiting in the run you named. It already has its outcome, or the run was not handed it. Call `sort_next` to see what is left.
- `run_ended`: nothing was recorded. See "If your run ends" below.
- `invalid_input`: nothing was recorded. The description names the input that is wrong. A `reason` goes with `held` or `no_action`. The matter's fields, `quote`, `sender`, `close` and a person go with `linked` only.

Any tool can also answer `invalid_input`, `request_id_reused`, `not_allowed` or `unavailable`. "Request IDs" above says what follows `unavailable`.

In the answer of a linked record, `closed` and `reopened` say whether this record changed the matter's state. `person` says what became of your suggestion: `proposed`; `already_on`, when that person was on the matter already; `removed_earlier`, when the person took them off that matter, so they were not suggested again; `matter_full`, when the matter already has as many people as one takes, so yours was not added and the rest of your record still landed; or `none`.

## Closing and reopening

You may close a matter, with `close`, when the message you are recording shows it is finished. It then leaves the Brief and stays in the history, and the person reopens it with one tap.

A linked message reopens a done matter when it happened after the matter was closed: after the moment the person closed it, or after the message whose record closed it. You do not ask for that: it is part of the record, and `reopened` tells you. An earlier message does not reopen it, and a record that asks for a close never reopens.

If a matter came back onto the Brief, by the person or by a reopen, only a message that happened after that can close it again. When a close is not made, the rest of your record still lands, `closed` is false, and the description says why.

Those are the only two changes of state you can make. Waiting, snooze, dismiss and every other reopen are the person's.

## If your run ends

A run ends when you finish it, when you or the person stop it, or by itself when it has not been used for 30 minutes. What uses a run is `sort_start`, `sort_next`, and a `sort_record` that records.

After that, a new `sort_next`, `sort_record`, `sort_finish` or `sort_stop` that names the run answers `run_ended`, and does nothing to a run that opened later. You get the same answer for a run that is not yours. Two calls still work on a run that has ended: `sort_receipt` returns its receipt, and a change sent again with the `request_id` it had gets the answer it got then. The [sorting contract](../modules/sorting/CONTEXT.md) holds the rule.

What you recorded stays recorded. Call `sort_start`, with a new `request_id`, to open a new run, and name the new run from then on: it is handed only the messages that still have no outcome. Record those with new request IDs.

If you were interrupted and your run is still open, `sort_start` answers `resumed` with that run, and `sort_next` hands you again whatever has no outcome yet. `sort_status` also shows the open run, in `run`.

## The receipt

`sort_finish` and `sort_stop` answer `receipt`, with the run's receipt. It never changes afterwards. `sort_receipt` returns it again when given the run's ID, which is the `id` of the `run` that `sort_start` answered.

For each account it counts what the run was `offered`, and how those ended: `no_action`, `linked`, `held`, `gone`, or `left_waiting`. `not_offered` counts messages that were waiting at the end and were never offered to the run. Mail that arrived after the run ended is not in its receipt. `complete` is true only when nothing was left waiting or not offered.

A receipt that is not complete is not a failure to hide. Say what it says.
