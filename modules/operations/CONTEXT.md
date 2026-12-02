---
build_step: 1
status: draft
consumes: ["../access/CONTEXT.md", "../brief/CONTEXT.md", "../connections/CONTEXT.md", "../effects/CONTEXT.md", "../links/CONTEXT.md", "../people/CONTEXT.md", "../sorting/CONTEXT.md", "../store/CONTEXT.md", "../../contracts/CONTEXT.md#activity-line", "../../contracts/CONTEXT.md#answer", "../../contracts/CONTEXT.md#caller", "../../contracts/CONTEXT.md#level", "../../contracts/CONTEXT.md#operation", "../../contracts/CONTEXT.md#standing", "../../contracts/CONTEXT.md#who-did-it", "../../contracts/CONTEXT.md#work"]
produces: ["The operations list", "The door: one answer for one call"]
---
# operations — The one door

One job: every change and every read enters here.

## What it owns

The operations list, the level check, the request ID, and the record of who did what.

## What it never does

It never contains the work itself. The work of an operation belongs to the part that owns it.

## The door (complete for slices 1 to 4a)

### Inputs

- Working: `src/door.ts`, `src/list.ts`
- Reference: [access](../access/CONTEXT.md)
- Reference: [brief](../brief/CONTEXT.md)
- Reference: [connections](../connections/CONTEXT.md)
- Reference: [effects](../effects/CONTEXT.md)
- Reference: [links](../links/CONTEXT.md)
- Reference: [people](../people/CONTEXT.md)
- Reference: [sorting](../sorting/CONTEXT.md)
- Reference: [store](../store/CONTEXT.md)
- Reference: [Activity line](../../contracts/CONTEXT.md#activity-line)
- Reference: [Answer](../../contracts/CONTEXT.md#answer)
- Reference: [Caller](../../contracts/CONTEXT.md#caller)
- Reference: [Level](../../contracts/CONTEXT.md#level)
- Reference: [Operation](../../contracts/CONTEXT.md#operation)
- Reference: [Standing](../../contracts/CONTEXT.md#standing)
- Reference: [Who did it](../../contracts/CONTEXT.md#who-did-it)
- Reference: [Work](../../contracts/CONTEXT.md#work)

### Process

The operations list is `src/list.ts`. Each part describes its own operations, and the list joins them, including [effects](../effects/CONTEXT.md)'s six: the three draft operations, the send, the read of what came of it, and the withdrawal. The screen's request code, the commands and the agent tools share the list.

`run` takes the caller, an operation's name and an input, and returns one answer. In order:

1. An unknown name answers `invalid_input`.
2. An agent or a capture device that is switched off answers `switched_off`, on every operation. On the agent connection the host has the door refuse every call of one switched-off agent's request in one landing, with `refuseSwitchedOff`. What that records is in the [host](../host/CONTEXT.md) contract. A device's token is no sign-in there at all.
3. Who may call. A capture `device` [caller](../../contracts/CONTEXT.md#caller) holds no level. It may call an [operation](../../contracts/CONTEXT.md#operation) that carries the device mark, and no other: any other answers `not_allowed`, whatever its level, one at `none` included, so a device can never reach `sign_in` or the finish of a pairing. Nothing of that operation runs. A marked operation says in its own entry which door a device's call comes through, or that it comes through none. A device whose door for it is off is answered `door_off` here, with the operation's own words for that result, and its work does not run. For every other caller it is the level check. An operation at the level `none` runs for a caller with no sign-in and for the person, and answers `not_allowed` to an agent. Any other operation answers `not_signed_in` to a caller with no sign-in, and `not_allowed` to a caller whose level does not reach it. A marked operation is at the person's level, and the door does not open unless every marked one is, names its door or says it has none, and lists `door_off` exactly when it has one: so on it the door accepts a device or the person, an agent at any agent level is answered `not_allowed`, and a marked operation that forgot its door is found when the list is made into a door and never by a call. The person is asked no door. What a caller may do depends on its sign-in, never on the way in. Only `text_add` carries the mark, through `texts`. Calls wait for their intake slice. How a device gets its sign-in is in the [access](../access/CONTEXT.md) contract.
4. The input is checked against what the operation takes. Anything else answers `invalid_input`, which names a recognized field and never repeats the value or the name of an unknown field. A request ID given to an operation that takes none is refused here, as [rule 5](../../map/target.md#rules-every-part-keeps) says of a read.
5. This step and step 7 are how the door keeps [rule 5](../../map/target.md#rules-every-part-keeps). For an operation that takes a request ID: a request ID already kept with the same operation, caller and input returns the kept answer. The operation's change is not made again, and no activity line is written for the repeat. On a permitted replay, what [access](../access/CONTEXT.md) notes of a caller being seen is still written. The same ID with a different operation, caller or input answers `request_id_reused`. Capture devices each have their own request IDs, shared across operations for that device and retained across re-pairing. The person's and agents' IDs are still shared between them. The fingerprint uses the checked input, including normalized Windows line endings and the original spelling of timestamps and optional fields.
6. The owning part's work runs and hands back its [work](../../contracts/CONTEXT.md#work). An answer that is not one of the operation's named results, or one any operation can return, is an error and is never returned. So is a work's answer of `door_off`: that result is this door's alone, given in step 3, with its line and no kept answer. It is refused here, by what the work handed back, before anything of it is returned, recorded or kept, so no answer of that name is ever kept under a request ID.
7. The work's writes, the activity line, and the kept answer land together through store, or none of them do. The kept answer leaves out the fields the operation shows once. A part may add a write that makes the landing clash unless what it read is still true. After a clash the work runs once more, so its answer is about how things are now. The door names each run of an operation and gives the work that name. Its second pass after a clash is given the same name, and no other call ever is: a repeat of the same request ID is another run with another name. If the writes clash twice, the answer is `unavailable` and nothing the work handed over lands. An ordinary change by a caller with a sign-in still leaves its one line. A withheld device replay writes no rows. A read that clashes twice leaves none. No answer is kept for that `unavailable`, so the same call sent again, with the same request ID, runs afresh. The same is done for a result an operation names as not kept: the call leaves its one line, no answer is kept, and the same request ID sent again runs afresh. Sources' `text_add` keeps no answer for `unknown_line`, `dated_ahead` and `limit_reached`. [Effects](../effects/CONTEXT.md)' `draft_save`, `draft_discard` and `mail_send` name any: `draft_busy` and the six pre-hold account-state results (`needs_wider_permission`, `unknown_account`, `disconnected`, `needs_sign_in`, `setup_refused`, `unreadable`) on all three, plus `not_reachable` and `refused_address` on `mail_send`. Each says no write to Gmail was made in that run and no hold is kept, so it is not that request's answer. Those are all the unkept results named by operations. The door also keeps no answer after two clashes. The [host](../host/CONTEXT.md) and the [agent connection](../mcp/CONTEXT.md) also answer `unavailable`, when the program fails: each says so in its own contract, and this step promises nothing of those.

   **A capture device is handed a protected result only after its standing is checked at that moment.** What was read of a device when its request was identified may be old by the time a result is ready. So [access](../access/CONTEXT.md) hands `run`, beside a device caller, that device's [standing](../../contracts/CONTEXT.md#standing), and the door hands a device the result of a marked operation only out of a landing that begins with its check. That landing clashes unless, as it lands, the device is still there, is on, and the token the request came with is still its token, and unless the door the operation says it comes through, if it comes through one, is still on. This holds for all three ways a result is reached:

   - **Accepted work.** The check is the first write of the landing that holds the work's rows, the line of the accepted call and its kept answer. None of them lands without it.
   - **A result with nothing to write.** A marked operation whose work hands back no row, no line and no kept answer still goes through a landing, which is then the check alone, before its result is given.
   - **A kept answer.** A device replay is given the kept answer only after the standing check and any guard the part supplies land, on either pass. When current standing or the part's check withholds a matching answer, nothing is written, including refusal activity and any pending last-seen note. This also holds when the device is refused before its first landing. The kept answer stays. The door it is checked against is the operation's own, which the request is bound to: the fingerprint a request ID is kept under holds the operation's name, so nothing more is kept with the answer.

   After a clash the door has access read the device again and never uses the first reading again. The answer is then what a new call with the same token would get, and never the result that was held back: `not_signed_in` when the token is no longer a sign-in, because the device was removed or paired again, `switched_off` when the device is off, and `door_off` when the door the operation comes through is off. When a new call would be let in, the pass is made again, as after any clash. The check is the door's, so every operation marked for a device gets it without writing it. A device caller handed to `run` with no standing is an error: nothing runs. The person calling a marked operation has no standing and is asked no door.

   **What is recorded without that check, on purpose.** Except for a withheld replay, two things land for a device outside it. One is the line of a refusal: `not_allowed`, `switched_off`, `door_off`, `invalid_input`, `request_id_reused` and `unavailable` each leave their one line under the device, as a refused change by any caller with a sign-in does. The other is access's note of when the device was last seen. Neither hands the device anything, and neither is accepted work. A refusal's line says only that this device, named by a token that was its sign-in when the request arrived, was refused that operation, which is what happened, so it is true whatever became of the device a moment later; it holds no word of what was asked. The last-seen note writes one time and nothing else, and it is written only while the token is still that device's own, so it updates no row for a device that was removed or paired again. Checking either would also lose the record of an attempt at the moment it matters most, when a device has just been switched off or removed.

   A work's optional final check lands last, after any activity, kept answer and last-seen note. If it clashes those writes roll back with the work.

   Five things land by themselves, apart from the rest of a call, and each stands when the call then fails. [access](../access/CONTEXT.md) counts a password try before it checks the password, as its contract says under "Wrong passwords". [sorting](../sorting/CONTEXT.md) closes a sort run that has gone quiet before the work of the call that found it, as step 9 of its contract says. [connections](../connections/CONTEXT.md) marks an account `needs-sign-in` when Google rejects its sign-in, as step 7 of its contract says. [sources](../sources/CONTEXT.md) claims an account before a mail check asks Gmail anything, and lands each account's check by itself when it stops, as steps 4 and 10 of its slice 4b say; the operation's own landing is then its activity line, and `mail_check` keeps no answer. [effects](../effects/CONTEXT.md) takes a draft's row as held by itself before a save, a discard or a send asks Gmail anything of that draft, turns a send's hold into its claim by itself before Gmail is asked to send, marks that a withdrawal has started by itself immediately before the delete, and writes what came of the send by itself at once, as a check and a withdrawal write what they found, as steps 10 to 14 of its contract say; the operation's own landing is then its activity line and its kept answer. So when the door runs a send's work again after a clash, the second run finds its own hold and carries on from it, or finds the claim and does not send. [Rule 11](../../map/target.md#rules-every-part-keeps) names all five.

What [access](../access/CONTEXT.md) notes of the caller being seen, handed to `run`, lands with the call's first landing, or by itself after the call when it made none, including an unknown operation, an ordinary refusal or a failure. A device request with a request ID reserves its pending note before checking for a matching kept answer. A completed lookup with no match returns the note to ordinary bookkeeping. A matching reply carries the note only in a landing that authorizes the reply. After a clash, the note stays out of the fallback during standing refresh and any new lookup. A failed lookup or interrupted replay leaves the note unwritten. `calls` takes the caller and that note, and gives the calls of one request: each is a `run`, and the note lands once, with the request's first landing that lands, or by itself after the first call that made none, whether the calls run one after another or at the same time.

What is recorded, one [activity line](../../contracts/CONTEXT.md#activity-line) each:

- Every call to an operation that changes something, by a caller with a sign-in, except when a matching kept device answer is withheld because access has changed.
- A call that proved the person by itself: a successful `sign_in`, or `password_set` with a set-up code, as `you`.
- A set-up code reset also records each agent it lowers from Act, as the [access contract](../access/CONTEXT.md) describes.
- A call that proved a capture device by itself: a `capture_pair_finish` with a good code from a caller with no sign-in, as that device, `device:<id>`. A stranger's refused code leaves no line.
- A stranger's wrong try that starts a password lock, as `diligent`: one line for one lock. A stranger's other wrong tries leave no line, so a stranger cannot fill the record. A lock started by a signed-in caller's wrong try, the current password in `password_set` included, has no `diligent` line. It is that caller's refused change, recorded under that caller by the first rule here, as `locked_out`.
- A read leaves no line. Nor does a matching device repeat whose kept answer is withheld or a repeat that returns a kept answer.

A read is an operation whose caller asks for no change: the door keeps no answer of it, as [rule 5](../../map/target.md#rules-every-part-keeps) says, and writes no line for it. That is not the same as nothing being written. The door lands whatever writes a read's work hands it, and the operations list flags reads with `bookkeeping` as stated in their part's contract. The seven that say so are [sorting](../sorting/CONTEXT.md)'s four reads, whose step 9 says what is written and why, [sources](../sources/CONTEXT.md)' `source_open`, which may mark a message gone, and [effects](../effects/CONTEXT.md)' `draft_get`, which can find a rejected Google sign-in, and `send_status`, which writes what Gmail shows came of a send. A mailbox sign-in renewal can independently write the `needs-sign-in` mark as described in step 7 of the [connections contract](../connections/CONTEXT.md).

Gmail draft writes and their database records have separate outcomes. A serial repeat with a kept answer asks Gmail nothing. Gmail can change a draft before a kept answer lands. The [effects contract](../effects/CONTEXT.md#open) describes when overlaps and lost answers can leave different outcomes. A send and its record have separate outcomes too. What makes a repeat of a send safe is effects' row for the draft, which no request sends twice, not the kept answer alone: the [effects contract](../effects/CONTEXT.md#mail-slice-3-send-once-in-review) says how.

### Outputs

- The operations list
- The door: one answer for one call

### Check

`npm test` passes, and each hard rule below has a test that fails when the rule is broken.

| Hard rule | Test |
| --- | --- |
| One door, three ways in: the same call gives the same answer whichever way it comes ([rule 3](../../map/target.md#rules-every-part-keeps)) | `test/three-ways.test.ts` |
| Every change, and every refused change by a known caller, leaves exactly one line under the right name, and a read leaves none ([rule 4](../../map/target.md#rules-every-part-keeps)) | `test/three-ways.test.ts`. For who a lock is recorded under, [access](../access/CONTEXT.md)'s `test/sign-in.test.ts`: "a wrong password is refused" for a stranger's, and "a lock started by a signed-in caller's wrong try" |
| A repeat is safe ([rule 5](../../map/target.md#rules-every-part-keeps)) | `test/repeat.test.ts` |
| A change by a known caller whose writes clash twice answers `unavailable`, lands nothing of the change, and leaves its one line; no answer is kept, and the same call with the same request ID then runs afresh; a read that clashes twice leaves no line | `test/door.test.ts`: "a change whose writes clash twice" |
| A result an operation names as not kept leaves its line and no kept answer, and the same request ID then runs afresh; named by `text_add`, `draft_save`, `draft_discard` and `mail_send` | `test/door.test.ts`: "a result an operation names as not kept" |
| Each run has a name of its own, and the door's second pass after a clash carries the same one | `test/door.test.ts`: "the door names each run" |
| A read takes no request ID and refuses one | `test/repeat.test.ts`: "a change without a request ID is refused, and a read refuses one", and [sorting](../sorting/CONTEXT.md)'s `test/sorting.test.ts`: "a Stop for a run that has ended" |
| Outside the door, five things land by themselves: access's count of a password try, sorting's close of a quiet run, connections' mark of a sign-in Google rejected, a mail check's claim on an account and each account's check, and effects' hold on a draft, a send's claim and what came of it | `test/door.test.ts`: "outside the door, a landing is made in five places" |
| The reads that say `bookkeeping` are sorting's four, `source_open`, `draft_get` and `send_status` | `test/door.test.ts`: "the levels, request IDs and named results", and "the door's contract names every read that may write bookkeeping", which fails when this contract's count or names leave the list's |
| `sign_in`, `sign_out`, `password_set`, `account_connect_start`, `account_connect_finish`, `capture_pair_finish` and `mail_check` take no request ID, so no answer of theirs is kept | `test/door.test.ts`: "the levels, request IDs and named results" |
| Every answer is a named result with a description that says what was found, never what to do ([rule 9](../../map/target.md#rules-every-part-keeps)) | `test/door.test.ts`: "an answer that is not one of the named results", "a refusal says what was found" |
| The change and its record land together ([rule 11](../../map/target.md#rules-every-part-keeps)) | `test/door.test.ts`: "the door writes the record in the same landing as the change" |
| Several refused calls land together, one line for each that would change something | `test/door.test.ts`: "a switched-off agent is refused several calls in one landing" |
| One request's calls note the caller seen once, whatever its first call is: a read, a name that is no operation, a refused change, a switched-off agent's call or a call that fails, one after another or at the same time; one call on its own notes it with a name that is no operation | `test/door.test.ts`: "one request's calls note that the caller was seen once" |
| Every listed operation has its work, and no work is unlisted | `test/door.test.ts`: "the door opens only when" |
| A `device` caller may call only an operation that carries the device mark: every unmarked operation in the list answers it `not_allowed`, whatever its level, nothing of it runs, and a refused change leaves its one line under the device | `test/door.test.ts`: "a device may call only an operation that carries the device mark". On a running install, with a real device's token, on the operation address: [access](../access/CONTEXT.md)'s `test/capture.test.ts`, "a device can call only marked operations" |
| A marked operation runs for a device and for the person, and for nobody else: an agent at any agent level is `not_allowed` and a caller with no sign-in `not_signed_in`. A device whose door for it is off is answered `door_off` in the operation's words, its work does not run, and no answer of it is kept | `test/door.test.ts`: "an operation that carries the device mark runs for a device and for the person", with test-only operations that only the test's own door serves. With the real access and a real device's token: [access](../access/CONTEXT.md)'s `test/capture.test.ts`, "a device may call the operations that are marked for it" |
| A switched-off device is answered `switched_off` on every operation, a marked one included | `test/door.test.ts`: "a device that is switched off is refused every operation" |
| The door opens only when every marked operation is at the person's level | `test/door.test.ts`: "the door opens only when an operation that carries the device mark" |
| A marked operation says which door it comes through, or that it comes through none, and lists `door_off` exactly when it comes through one. One that leaves the door out is not an operation, does not compile as one, and the door does not open with it in its list. Every operation in the list is held to it | `test/door.test.ts`: "an operation marked for a device says which door it comes through", and "the operations list is well formed". [contracts](../../contracts/CONTEXT.md)' `test/operation.test.ts`: "an operation marked for a device says which door it comes through" |
| `door_off` is the door's answer alone: a work that hands it back is an error, and nothing of it is returned, recorded or kept | `test/door.test.ts`: "door_off is the door's answer alone" |
| Accepted work of a device lands only in a landing that begins with the check of its standing, for the door the operation comes through, before the work's rows, the line and the kept answer. When it clashes nothing of the work lands, the device is read again, and the answer is a new call's: `not_signed_in`, `switched_off` or `door_off`. A device with no standing runs nothing | `test/door.test.ts`: "a device's landing that clashes on its standing", and "an operation that carries the device mark runs for a device and for the person". With the real access and the real database, a real row, and the landing held while the person removes the device, switches it off, pairs it again or closes its door: [access](../access/CONTEXT.md)'s `test/capture.test.ts`, "a marked write that was let in lands nothing" |
| A kept answer is given again to a device only after the same check, on the first pass and on the second, and a device whose standing has gone gets the same refusal as a new call, without activity or last-seen writes | `test/door.test.ts`: "a kept answer is given again to a device only out of a landing that checks its standing". Held on a real install: [access](../access/CONTEXT.md)'s `test/capture.test.ts`, "a kept answer is not given again to a device whose standing has gone", and "on the door's second pass too" |
| A marked operation that writes nothing gives a device its result only after the same check, for the door it comes through or for none | `test/door.test.ts`: "a marked operation whose work hands back nothing to write". Held on a real install: [access](../access/CONTEXT.md)'s `test/capture.test.ts`, "a marked operation that writes nothing gives a device its result only after the same check" |
| An ordinary refusal's line and the last-seen note land without the check | `test/door.test.ts`: "a device may call only an operation that carries the device mark" and "a device that is switched off is refused every operation", whose landings hold the line alone |
| The levels and named results are the ones the operations table gives | `test/door.test.ts`: "the levels, request IDs and named results" |

## Still to come in piece one (draft)

Draft. The operations of the parts that are not built yet join the list with their parts. The [target map](../../map/target.md#operations) is the plan. The next operations that carry the device mark come with their own slices.

### Open

- Counted as characters divided by four, this contract with its references and working files is about 31,700 tokens, above the 8,000-token guide for one read, because it reads the contracts of the seven parts whose operations it lists whole.
- A kept answer is kept for 30 days in the plan. Nothing removes one yet: see [store](../store/CONTEXT.md).
