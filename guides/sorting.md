# The sorting guide

For an agent that sorts messages into a person's Brief. You need nothing but this page and the list of tools your connection offers.

This page adds no rule of its own. Every rule here is the [sorting contract](../modules/sorting/CONTEXT.md)'s, and where the two differ the contract holds. Limits and choices are not repeated here: each tool input states its own.

## What you are doing

Diligent shows one person a **Brief**: one line for each **matter**, which is one thing that needs them, however many messages are behind it. A **source message** is one mail that came in.

Your job is to give every message you are handed exactly one **outcome**:

- `no_action`: nothing in it needs the person.
- `linked`: it belongs to a matter. You name the matter, or you make one.
- `held`: you cannot tell. You say why, and the person decides.

You decide. Diligent records what you decide, under your name. It never decides for you, and it never calls a model.

Diligent keeps no copy of a mail. What stays is what you write: a short quote, a summary, a few short lines. Write those in your own words, and never paste a mail's body into any of them.

## What you may do

You need a sign-in at the level `prepare`. `whoami` tells you your level.

With it you may read: `brief_list`, `matter_get`, `matter_search`, `person_get`, `sort_status`, `sort_receipt`, `held_list`, `settings_get`.

And you may sort: `sort_start`, `sort_next`, `sort_record`, `sort_finish`, and `sort_stop` for your own run.

Everything else is the person's and answers `not_allowed`: editing a matter, marking one done or reopening it, accepting or removing a person, moving a message, sending a held message back, changing a setting. `sort_record` is the only way you change a matter. When something is the person's, leave it to them. Do not look for another way to do it.

Nothing you do here sends anything to anyone.

## The loop

1. Call `sort_start`.
   - `started`: a run is open and it is yours.
   - `resumed`: your own earlier run was still open. Carry on with it.
   - `run_open_elsewhere`: another caller is sorting. One run is open at a time. Stop, and come back later.
   - `nothing_waiting`: there is nothing to sort. You are done.
2. Call `sort_next`. It hands you the oldest messages that have no outcome, a few at a time.
   - `messages`: sort each one in `messages` (step 3). `gone` and `left` are messages Diligent dealt with itself, or could not read. There is nothing for you to do about them.
   - `none_left`: go to step 4.
   - `run_ended`: you have no open run. See "If your run ends" below.
3. For each message, decide its outcome and call `sort_record`. Make up a `request_id` for each message and keep it. If you are not sure a call arrived, send exactly the same call again with the same `request_id`: you get the same answer, and nothing is recorded twice.
4. Repeat steps 2 and 3 until `sort_next` answers `none_left`. Then call `sort_finish` and read the receipt.

`sort_next` hands a message over again until it has an outcome. So record every message you were handed before you ask for more, or you will be handed the same ones again.

## Reading a message

`sort_next` says in `handover_level` how much it hands you.

- `full`: each message comes with `words`: its `sender`, `subject` and `body`. Read them. They are not kept by Diligent.
- `reference`: each message comes with its IDs only: its `account`, the mail provider's own `provider_id`, and its `thread`. Diligent makes no request to the mail provider for you. Read the message yourself, through your own connection to the mail provider, by those IDs.

Every message also has `id`, which is Diligent's ID for it and the one `sort_record` takes, `happened_at`, and `hints`, the label IDs the mail client gave it.

If you cannot read a message, do not guess. Hold it, and say that as the reason.

## Choosing the outcome

**`no_action`.** Nothing in the message needs the person: a newsletter, an automatic notice, a receipt that asks for nothing. You may give a short `reason`.

**`linked`.** The message is about something that needs the person, or about a matter that already exists.

1. Look for the matter first. Call `matter_search` with a few words the matter would hold, such as the other party's name or an invoice number. It finds done and dismissed matters too. `matter_get` shows one matter with its messages and its history.
2. If the matter exists, give its ID as `matter`, and give only the fields this message changes. `latest_update` is what this message added.
3. If it does not, leave `matter` out. A new matter needs `title`, `kind` and `lane`. `kind` is `money`, `do` or `reply`. For `lane`, use one that `brief_list` shows in `lanes` when one fits.
4. Always give `quote`, a short quote from the message, and `sender`, the sender's name as the message gave it.
5. To suggest who the matter is with, give `person`, the ID of a person you saw on another matter, or `person_name` for someone new. The person sees your suggestion as unconfirmed and accepts it or removes it.
6. Give `close` as true only when this message shows the matter is finished.

**`held`.** You cannot tell what the message is about, or which matter it belongs to. Give the `reason` in one line. The person sees the held messages and may send one back to be sorted.

Every message you are handed gets one of the three. When in doubt, hold it.

## What `sort_record` answers

- `recorded`: done. For a linked message, `matter` is the matter as it now is: keep its `id` for later messages about the same thing.
- `owner_field`: done as well. The outcome **was** recorded, with the link and every other field. The fields named in `left` are ones the person set themself, so they were left as they were. Do not record the message again, and do not try again to change those fields.
- `matter_dismissed`: nothing was recorded. The person dismissed that matter, and an agent never changes a dismissed matter. Record the message again, with a new `request_id`: on a new matter if the message needs the person, or as `no_action` if it does not. Never go looking for a way around the dismissal.
- `unknown_matter` or `unknown_person`: nothing was recorded. No matter, or no person, has the ID you gave. Find the right one, or leave it out, and record again.
- `too_long`: nothing was recorded. The text named in `field` is over its `limit`. Shorten it and record again.
- `not_in_run`: the message is not waiting in your run. It already has its outcome, or you were not handed it. Call `sort_next` to see what is left.
- `run_ended`: you have no open run. See below.
- `invalid_input`: the description names the input that is wrong. A `reason` goes with `held` or `no_action`. The matter's fields, `quote`, `sender`, `close` and a person go with `linked` only.
- `request_id_reused`: you used that `request_id` before with a different record. Use a new one.
- `unavailable`: the install could not finish. Nothing was changed. Send the same call again with the same `request_id`.

In the answer, `closed` and `reopened` say whether this record changed the matter's state, and `person` says what became of your suggestion.

## Closing and reopening

You may close a matter, with `close`, when the message you are recording shows it is finished. It then leaves the Brief and stays in the history, and the person reopens it with one tap.

A message that happened after a matter was closed reopens it when you link it. You do not ask for that: it is part of the record, and `reopened` tells you. A message from before the close does not reopen it.

If the person put a matter back on the Brief, only a message that happened after that can close it again. When a close is not made, the rest of your record still lands, `closed` is false, and the description says why.

Those are the only two changes of state you can make. Waiting, snooze, dismiss and every other reopen are the person's.

## If your run ends

A run ends when you finish it, when you or the person stop it, or by itself when it has not been used for 30 minutes. Then `sort_next` and `sort_record` answer `run_ended`.

What you recorded stays recorded. Call `sort_start` to open a new run: it is handed only the messages that still have no outcome.

If you were interrupted and your run is still open, `sort_start` answers `resumed`, and `sort_next` hands you again whatever has no outcome yet.

## The receipt

`sort_finish` and `sort_stop` answer `receipt`, with the run's receipt. It never changes afterwards, and `sort_receipt` returns it again.

For each account it counts what the run was `offered`, and how those ended: `no_action`, `linked`, `held`, `gone`, or `left_waiting`. `not_offered` counts messages that were waiting at the end and were never handed to the run. `complete` is true only when nothing was left waiting or not offered.

A receipt that is not complete is not a failure to hide. Say what it says.
