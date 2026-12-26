---
build_step: 1
status: draft
consumes: ["../store/CONTEXT.md", "../sources/CONTEXT.md", "../../contracts/CONTEXT.md#agent", "../../contracts/CONTEXT.md#caller", "../../contracts/CONTEXT.md#capture-device", "../../contracts/CONTEXT.md#doors", "../../contracts/CONTEXT.md#level", "../../contracts/CONTEXT.md#operation", "../../contracts/CONTEXT.md#standing", "../../contracts/CONTEXT.md#work"]
produces: ["The caller of a request", "The person's sign-in and the agent sign-ins", "The capture devices and their sign-ins"]
---
# access — Who is calling

One job: say who is calling, and at what level.

## What it owns

Sign-ins to this install, the list of agents, and the list of capture devices.

## What it never does

It never holds a Google sign-in.

## Slice 1: the door (complete)

### Inputs

- Working: `src/access.ts`, `src/secrets.ts`, `src/limits.ts`, `src/operations.ts`
- Reference: [store](../store/CONTEXT.md)
- Reference: [Agent](../../contracts/CONTEXT.md#agent)
- Reference: [Caller](../../contracts/CONTEXT.md#caller)
- Reference: [Level](../../contracts/CONTEXT.md#level)
- Reference: [Operation](../../contracts/CONTEXT.md#operation)
- Reference: [Work](../../contracts/CONTEXT.md#work)

### Process

The Host uses Access's live owner-session predicate when checking a queued SMS. Revoking a session closes that session's pre-claim rows through the Host's additive Effects trigger.

1. `identify` takes what a request presents, a session or a token, and returns the [caller](../../contracts/CONTEXT.md#caller). A request that presents a token is the agent or the capture device whose token it is, or nobody. It never falls back to a session. What counts as presenting a token is in step 5 of the [host](../host/CONTEXT.md) contract, and a capture device's token is in the [capture devices slice](#texts-and-calls-slice-2-capture-devices-in-review) below.
2. The door runs the work of the operations below. Each answer is one of the named results.

Operations, from the [operations table](../../map/target.md#operations). Secret inputs are marked (s).

| Operation | Input | Level | Named results |
| --- | --- | --- | --- |
| `password_set` | `password` (s), and `code` (s) or `current` (s) | — | `set`, `wrong_code`, `not_allowed`, `wrong_password`, `locked_out` |
| `sign_in` | `password` (s) | — | `signed_in`, `wrong_password`, `locked_out` with `until` |
| `sign_out` | none | You | `signed_out` |
| `whoami` | none | Read | `you` with `level` and `signin`, the ID of this device's sign-in as activity lines name it (never the secret), `agent` with the agent's `id`, `name` and `level`. It answers the person and an agent, and nobody else as either: a capture device is refused it by the [door](../operations/CONTEXT.md), since it is not marked for a device, and its work refuses any caller that is neither |
| `agent_create` | `request_id`, `name`, `level` (Read or Prepare) | You | `created` with `agent` and, the first time only, `token`; `name_taken` |
| `agent_list` | none | Read | `listed` with `agents`. The person sees each agent's name. An agent sees IDs, levels, switches and timestamps |
| `agent_set` | `request_id`, `agent`, and `level` (Read, Prepare or Act) or `on` or both | You | `act_granted` with `agent` and, the first time only, a new `token`; `act_removed` or `changed` with `agent`; `unknown_agent` |

The numbers below marked "proposal" were chosen while building. They are not decisions by the owner. Each is one constant in `src/limits.ts`.

**The set-up code.** The person who controls the install's hosting account makes it: a random value of at least 32 characters, kept as the install's secret `SETUP_CODE`. On Cloudflare only someone who controls that account can set a secret. On a PC it is a line in Cloudflare's local secrets file, `.dev.vars`, which git ignores, and the hosting account is whoever can write that file. The install never makes, shows or returns the code, and it is in no table. `password_set` with a code sets the password without a session, ends every other session, signs the calling device in as `sign_in` would, and uses the code up: the install keeps a SHA-256 fingerprint of it and refuses that code from then on. A new code in the secret is the way back from a forgotten password, and because it signs the device in, it gets the person in whatever the password lock says. In the same landing, every Act agent falls to Prepare, including those switched off. Tokens and switches stay as they are. The reset keeps its usual `set` activity line and records an `act_removed` line by `you` for each lowered agent under `password_set`. Those lines follow the same visibility as other password activity. No code set, or one shorter than 32 characters, means every code is answered `wrong_code`.

A wrong set-up code is not locked. A lock here would let a stranger who keeps trying block the one way back. A random code of that length cannot be guessed, so its length is the limit, and it is compared in constant time.

**Changing the password while signed in** needs the session and `current`, the current password, so a borrowed session cannot change it. It ends every other session. `password_set` with neither a code nor a session answers `not_allowed`.

**Wrong passwords.** 5 wrong tries in a row start a lock of 15 minutes (both proposals). It covers `sign_in` and the current password in `password_set`.

A try is counted before it is checked. The count is one statement that the database runs whole, and it lands apart from the rest of the call, so it stands even if the call does not finish. That statement lets a try through only while fewer than 5 are counted and no lock is running, and the try that takes the fifth place starts the lock in the same statement. So tries sent at once cannot all be checked, each raises the count by exactly one, and one lock has one try that started it. That try answers `locked_out` with the time the lock ends, unless it is right.

A try the statement does not let through is refused without being checked, right or wrong, and changes nothing, so it cannot lengthen the lock. A wrong answer writes nothing more. A right password clears the count, and clears a lock only when that same try started it: a late answer never clears or shortens a lock another try started. The lock ends by itself.

The lock stops new sign-ins only: a device that is already signed in keeps working. So a stranger can delay a new sign-in while they keep trying, and can never lock the person out for good, because the set-up code is never locked and signs the person in.

**Writes that rest on an earlier read.** A write is landed only while what it was decided on is still true, with [store](../store/CONTEXT.md)'s `stillTrue`. Otherwise the work runs again and answers about how things are now.

- `sign_in` starts a session only if the password it checked is still the password. One that was checking the old password while a change or a reset landed starts none.
- `password_set` with the current password writes only if that is still the password and the caller's session still stands. If the session was ended meanwhile it answers `not_signed_in`.
- `agent_set` lands while the person's session still stands and the agent's level, switch and token fingerprint are as read. It writes only the given fields and the new fingerprint on a grant. The answer says how the agent was left.

**Act.** Settings calls this level “Act for you.” The person's signed-in session gives or takes it through `agent_set`. Signing in is enough. Raising an agent to Act replaces its token in the same landing as the level and the `act_granted` activity line. The old token fails on its next request. A repeat of the grant returns the kept answer without the token. Lowering an agent keeps its token at the lower level and records `act_removed`. A call that requires Act also checks the agent, token, switch and level in the same landing as the work or exact replay. Act has no time or inactivity limit. An ordinary signed-in password change preserves agent levels.

**Sessions.** The password is typed once per device. A session ends at `sign_out` on that device, at a password change or reset as above, or by itself after 90 days without use (a proposal). Using it starts the 90 days again.

**Callers with no session.** A caller with no sign-in may call four operations and no other. Three are this part's: `sign_in`, `password_set`, and `capture_pair_finish`, which gives a capture device its token for a pairing code the person's own `capture_pair_start` made, as the capture devices slice below says. The fourth is [connections](../connections/CONTEXT.md)' `account_connect_finish`, which is Google's return and works only with the one-time value its start made. For such a caller `password_set` sets a password only with an unused set-up code. With any other code, or with none, it is answered as the paragraphs above say, never `not_signed_in`. To all four an agent sign-in is answered `not_allowed`. Beside them, [host](../host/CONTEXT.md) serves the screen's own files to anyone. Every other operation answers `not_signed_in`.

**How each sign-in is kept.** A capture device's token and its pairing code are in step 8 of the capture devices slice below. The password is kept as a slow hash: scrypt from the runtime's built-in `node:crypto`, with N=32768, r=8, p=3, a 16-byte random salt and a 32-byte result. That is one of the settings OWASP lists for scrypt, and it needs about 32 MB of memory. The settings are stored with the hash, so the cost can change later. A password is 16 to 1,024 characters (16 is a proposal). A session and an agent token are each 32 random bytes from the runtime's own generator, kept as a SHA-256 fingerprint, which is enough for a value that long.

### Outputs

- The caller of a request
- The person's sign-in and the agent sign-ins

### Check

`npm test` passes, and each hard rule below has a test that fails when the rule is broken. The tests are in `test/sign-in.test.ts` and `test/levels.test.ts` unless another file is named.

| Hard rule | Test |
| --- | --- |
| Every sign-in is kept only as a hash or a fingerprint, and none is in a result or a record, except the one answer that first shows a token | [store](../store/CONTEXT.md)'s `test/nothing-secret.test.ts` |
| The password is kept as a salted slow hash that carries its settings, and a session and a token are 32 random bytes | `test/secrets.test.ts` |
| The first password needs the set-up code, and a used code is refused | "the first password needs the set-up code" |
| A wrong set-up code is refused however often it is tried, and never locks | the same test |
| No set-up code, or a short one, refuses every code | "an install with no set-up code" |
| A new set-up code resets the password, ends every other session and lowers every Act agent to Prepare | "a new set-up code is the way back" and "a setup-code reset lowers every Act agent" |
| A reset by set-up code signs the calling device in, even while the password is locked | "with the password locked, a reset by set-up code still gets the person in" |
| Without a code, `password_set` needs the session and the current password | "once a password exists" and "changing the password while signed in" |
| Wrong tries lock the password, the lock ends by itself, and a signed-in device keeps working | "a wrong password is refused" and "a wrong current password counts toward the lock" |
| Tries sent at once cannot get past the lock, each raises the count by one, and one lock leaves one line | "wrong tries sent all at once cannot get past the lock", "each wrong try raises the count by one", "wrong current passwords sent all at once", and `test/overlap.test.ts`: "of many tries sent at once, the password is read and checked for only as many as are allowed" |
| A late answer never clears or shortens a lock another try started | `test/overlap.test.ts`: "a right password that lands late signs in, and does not clear a lock" |
| A sign-in that was checking the old password while it was changed or reset starts no session | `test/overlap.test.ts`: the two tests that begin "a sign-in that was checking the old password" |
| A password change whose session ended, or whose password was replaced, while it was in flight writes nothing | `test/overlap.test.ts`: the three tests about a password change |
| `agent_set` writes only the fields given, and a level change never switches an agent back on | `test/overlap.test.ts`: "a level change that overlaps a switch-off", "agent_set writes only the fields it was given" |
| `whoami` gives the person the ID of this device's sign-in, as activity lines name it: one for each sign-in, never the secret, a new one after signing in again | "whoami gives the person the ID of this device's sign-in" |
| `sign_out` ends that device's session and no other | "sign_out ends the session on that device" |
| A session ends by itself when unused | "a session ends by itself" |
| A caller with no sign-in may call `sign_in`, `password_set`, `account_connect_finish` and `capture_pair_finish` only | "a caller with no sign-in" |
| Each agent level reaches the same catalog entries on every way in. Agent management requires the owner's session | [cli](../cli/CONTEXT.md)'s `test/bridge.test.ts`, "Read, Prepare and Act meet the same operation floors on each way in" |
| A switched-off agent is refused on its very next call, on every operation and on the agent connection, and switching it off erases nothing | "a switched-off agent is refused everything" |
| The Act grant rotates the token once. A repeat never shows it, and a demotion keeps it at the lower level | "only an explicit grant rotates the token" and [store](../store/CONTEXT.md)'s secret check |

## Texts and calls slice 2: capture devices (in review)

A capture device is anything that brings texts or calls in with a sign-in of its own: the phone app, or a feeder, a small program such as one for a call service the person already has. This slice pairs one, lists them, switches one off and removes one. The [operations door](../operations/CONTEXT.md) lists the operations a device can use. Device reads remain closed.

### Inputs

- Working: `src/capture.ts`, `src/access.ts`, `src/secrets.ts`, `src/limits.ts`, `src/operations.ts`
- Reference: [store](../store/CONTEXT.md)
- Reference: [sources' capture line seam](../sources/CONTEXT.md)
- Reference: [Caller](../../contracts/CONTEXT.md#caller)
- Reference: [Capture device](../../contracts/CONTEXT.md#capture-device)
- Reference: [Doors](../../contracts/CONTEXT.md#doors)
- Reference: [Operation](../../contracts/CONTEXT.md#operation)
- Reference: [Standing](../../contracts/CONTEXT.md#standing)
- Reference: [Work](../../contracts/CONTEXT.md#work)

### Process

Operations. Secret inputs are marked (s).

| Operation | Input | Level | Named results |
| --- | --- | --- | --- |
| `capture_pair_start` | `request_id`, and `name` (1 to 60 characters) with `kind`, `phone` or `feeder`, for a new device, or `device` alone for one there already is | You | `pair_this` with `device`, `line`, `expires_at` and, the first time only, `code`; `name_taken`; `unknown_device`; `device_off` |
| `capture_pair_finish` | `code` (s) | — | `paired` with `device`, the device's ID, `line`, the line's ID, and `token`; `refused` |
| `capture_list` | none | You | `listed` with `devices` |
| `capture_set` | `request_id`, `device`, and any of `on`, `name`, `texts`, `calls`, `contacts_in` | You | `changed` with `device`, `unknown_device`, `name_taken` |
| `capture_remove` | `request_id`, `device` | You | `removed`, `unknown_device` |

The four at the level You are the person's. The person reaches them from the screen's request path and from the command line, each with the person's session. The agent connection takes agents only, and an agent is refused these four there as it is on an operation's address: `not_allowed`. `capture_pair_finish` needs no session, and takes no request ID.

1. **Starting.** Given `name` and `kind`, `capture_pair_start` makes a [capture device](../../contracts/CONTEXT.md#capture-device), switched on, one pairing code for it and its own line, all in one landing. Sources supplies the line write, lookup and guard. A phone is made with the doors `texts`, `calls` and `contacts_in` on, a feeder with `calls` only. A name is one device's. Two names are the same when they differ only in the case of the unaccented Latin letters A to Z: the case of any other letter is not ignored, so `Élan` and `élan` are two names. Given `device` instead, it makes no device: it makes a new code for the device that has that ID, and keeps that device's line. A device made before S3a gets its line in this landing if it has none. A device has at most one code waiting, so a start for a device that has one replaces it. A device that is switched off is not paired, and answers `device_off`. Given both ways, or neither, it answers `invalid_input`. The code is good for ten minutes, the owner's number, and `expires_at` is when they end. The code is in the first answer only: the kept answer and a repeat leave it out.
2. **Finishing.** `capture_pair_finish` gives the caller that presents a good code the device's token, in that answer and in no other. A code is good while it is one this install made, its ten minutes have not ended, it has not been used, and its device is switched on and its line exists. The answer gives the line ID with the token. A pending code from before S3a whose device has no line is refused like a wrong code. The person starts pairing again for that device. A code is used once: the one landing that gives the device its token removes the code, and stops the token the device had before, if it had one. Every one of those conditions is a condition of that landing, and the ten minutes are judged there by the landing's own clock, the database's as the landing lands, whenever the finish arrived. So a second finish of the same code finds no code, two finishes of one code at once make one token, a finish that was reading a good code while its device was switched off or removed makes none, and a finish that was in flight when the ten minutes ended gives no token and is refused in the same words as a wrong code. Anything that is not a good code answers `refused`, in one description, so an answer never says whether a code was once good. A wrong code is not locked, as a wrong set-up code is not: its length is its limit on guessing.
3. **A lost token.** A token is shown once and its code is used once, so a token whose answer never arrived is not asked for again with the code. The person starts pairing again for that device, with `capture_pair_start` and its `device`: when that new code is finished the device gets a new token and the old one stops in the same landing, and until then the old one goes on working.
4. **The token.** It does not run out by itself. It ends when the person switches the device off, until it is switched on again, when the person removes the device, or when a later pairing gives the device a new one. `identify` knows it by its mark and returns a `device` [caller](../../contracts/CONTEXT.md#caller) with the device's ID, whether it is on, and its doors as they are then. Beside the caller it hands the door the device's [standing](../../contracts/CONTEXT.md#standing): a check that the device is still there and on and that this token is still its token, and a way to read the device again. What a device may call is the [door](../operations/CONTEXT.md)'s rule, step 3 of its contract: only an operation marked for a device. The operations door's catalog holds the served marks. The door hands a device a protected result only after that check, at that moment: step 7 of its contract says what that covers, and what is recorded without it.
5. **Managing.** `capture_list` lists the devices, oldest first. `capture_set` switches one off or on, renames it, or switches its doors, and writes only the fields it was given, and only if the device is as it was read. With none of them it answers `invalid_input`. It takes no input for the fourth door, `people_out`, which is [reserved](../../contracts/CONTEXT.md#doors), and the device's row has no column for it. Switching a device off ends a code that is waiting for it, and switching it on again does not bring that code back. `capture_remove` removes the device and a code that is waiting for it. Its line and texts stay. A device that is switched off is answered `switched_off` on its next call, on every operation. A removed device's token is no sign-in at all: the caller is nobody. So an operation that needs a sign-in answers `not_signed_in`, and the four that need none answer it as they answer any caller with no sign-in, by their own rules. The removed device's name is free again.
6. **Doors.** A device's doors travel with the caller. An operation that is open to a device says in its own entry which door a device's call comes through, or that it comes through none. The door of operations answers `door_off`, in that operation's words, for a device whose door is off, before the work and again in the landing. The slice that builds a marked operation names its door and writes those words.
7. **What is recorded.** Three of the four at the level You change something and leave their line as any change does: `capture_pair_start`, `capture_set` and `capture_remove`. The fourth, `capture_list`, is a read and leaves none. A finish with a good code by a caller with no sign-in is recorded as that device, `device:<id>`, since the code proved it. The person's own finish, from a session, is the person's. A stranger's refused code leaves no line, so a stranger cannot fill the record.
8. **How each is kept.** A pairing code and a device's token are each 32 random bytes from the runtime's own generator, kept as a SHA-256 fingerprint, each in one column and nowhere else: the code's in the started pairings, the token's on the device's row. Neither is in a kept answer, an activity line or a log line, and `capture_pair_finish` keeps no answer at all. A started pairing is removed when it is used, when its device is switched off or removed, and when another is started for its device. One that ran out is removed by the next `capture_pair_start` that makes a code: one whose work runs and whose landing lands. A start that is refused, or a repeat that is answered from its kept answer, removes none, so a row that ran out can stay until such a start. It cannot pair while it stays: a finish refuses a code that has run out, whether or not its row is still there.

Sources can read the pairing boolean, device kind, switch and doors for capture health. For a report it gets a landing guard tied to the target's current token generation and doors. A report by the person also holds the session. This seam does not put health fields in `capture_list` or give a health answer access to fingerprints.

### Outputs

- The capture devices and their sign-ins

### Check

`npm test` passes, and each hard rule below has a test in `test/capture.test.ts` that fails when the rule is broken, unless another file is named. After each of its tests, every pairing code and token made so far is searched for in every cell of every table, every answer, the activity record and the install's log.

| Hard rule | Test |
| --- | --- |
| The person pairs, lists, changes and removes a device from the screen and the command line with the same answers, a repeat is safe, and each change leaves one line | "the person pairs, lists, changes and removes" |
| An agent at Read and at Prepare, and a caller with no sign-in, are refused the four that are the person's, and an agent is `not_allowed` on `capture_pair_finish` | "an agent at Read and at Prepare" |
| A good code pairs its device, the token is in that answer only, and no answer of the finish is kept | "a good code pairs its device once" |
| The token does not run out by itself | the same test, and "with the clock moved" |
| A wrong code is refused however often it is tried, never locks, and leaves no line | "a wrong code is refused" |
| A code is good until its ten minutes end and not at the moment they do | "with the clock moved", and "a code that has run out is refused" for a stored time moved on a running install |
| A code that ran out is removed by the next start that makes a code, and cannot pair while its row is still there | "a code that has run out is refused" |
| A finish that was in flight when its code ran out gives no token and is refused in the words of a wrong code, whenever it arrived: the ten minutes are a condition of the landing that gives the token, by its own clock | "a finish that was in flight when its code ran out gives no token" |
| A code is used once: a second finish of it is refused as a wrong code is, at once and later, whoever asks, and the token it made is not replaced | "a code is used once" |
| The person starts pairing again for a device there is: a new code and no new device; the old token works until that code is finished, and then the device has a new token and the old one has stopped; a second start replaces the code that was waiting; a device whose first code ran out is paired the same way | "the person starts pairing again for a device there is" |
| Two finishes of one code at once make one token, and a finish that was reading a good code while its device was switched off or removed makes none | "two finishes of one code at the same moment" |
| Each code pairs its own device, and one device changes nothing of another | "two devices" |
| A removed device's token is no sign-in at all: an operation that needs a sign-in answers `not_signed_in`, and each of the four that need none answers it word for word as it answers a request with no token. A code that was waiting for it is refused | "a removed device's token is no sign-in at all" |
| A switched-off device's token is refused on its next call, and works again when switched on. Switching it off ends a code that was waiting, no code is made for a device that is off, and the finish refuses an off device by itself | "a switched-off device's token" |
| On the operation address a device's token is refused every unmarked operation, with the person's cookie beside it too | "a device can call only marked operations" |
| On the agent connection a device's token is no sign-in | "on the agent connection a device's token is no sign-in" |
| A device may call an operation marked for it, through the door the operation names, and a door that is off answers `door_off` in the operation's words, with no work run and no answer kept; one that comes through no door is asked none | "a device may call the operations that are marked for it", with test-only operations that only that file's own door serves: one writes a real row, two write nothing, and one of those comes through no door |
| A marked write that was let in lands nothing once its device is removed, switched off, paired again or has its door closed before the landing, and the answer is the one a new call gets | "a marked write that was let in lands nothing", and [operations](../operations/CONTEXT.md)' `test/door.test.ts`: "a device's landing that clashes on its standing" |
| A repeat of a request ID held until its device is removed, switched off, paired again or has its door closed is answered as a new call, never with the kept answer; and the same on the door's second pass | "a kept answer is not given again to a device whose standing has gone", and "on the door's second pass too" |
| A marked operation that writes nothing, held the same four ways, is answered as a new call, and its result reaches a device only while its standing holds | "a marked operation that writes nothing gives a device its result only after the same check" |
| A marked operation that does not say which door it comes through cannot be served | "a device may call the operations that are marked for it", and the rows on it in the [operations](../operations/CONTEXT.md) contract |
| The Google return answers a request that carries a device's token exactly as one without it | "the Google return answers a request that carries a device's token" |
| `whoami` tells nobody but the person that it is the person | the same test |
| No pairing code or token, and no fingerprint of either outside its own column, is in any table, kept answer, activity line or log line | the search after each test, and [store](../store/CONTEXT.md)'s `test/nothing-secret.test.ts` |
| A device has exactly its seven fields, none for a secret, and the fourth door is never on | [contracts](../../contracts/CONTEXT.md)' `test/capture-device.test.ts` and `test/who.test.ts` |

### Open

- No limit is set on how many capture devices there may be, as none is set on agents. Only the person can make one. The [sources contract](../sources/CONTEXT.md#texts-and-calls-slice-s3a-a-text-comes-in) gives the daily text limits. Call limits wait for that slice.
- A device whose pairing was never finished stays, listed with no last-seen time, until the person starts pairing again for it or removes it. Its name is taken until then.
- There is no screen for these operations yet: the Capture page under Settings comes with the Texts tab.
- When a device was last seen is written again at most once a minute for a device that keeps calling, as an agent's is. Refused calls by an agent or capture device are also bounded per UTC day by the [door](../operations/CONTEXT.md)'s refusal write budget. If a capture device's token may be in the wrong hands, remove the device, or pair it again and finish pairing, so the old token becomes no sign-in at all; switching it off still recognizes and refuses its token. After a token's 60 refused-call last-seen notes in a UTC day, or once its refusal bound is passed, its last-seen time stops moving for refused calls, so a stale last-seen time does not prove a token is unused. When the refusal bound itself is reached, the activity record's `refusal_limit` line says so; refused reads and unknown operation names leave no line.

## Still to come in piece one (draft)

Draft. `device_list` and `device_remove`, and the first-run walk around these operations, are not written. The [target map](../../map/target.md#rules-that-belong-to-one-part) is the plan for them. They are about the person's own signed-in browsers and PCs, not about capture devices.

### Open

- What only a real install can show: Cloudflare's free plan allows 10 ms of processor time for a request, and the password hash costs more than that. It runs only in `sign_in` and `password_set`, and it is made before anything is written, so a request cut off there fails whole. Whether the free plan lets it finish, and what to do if it does not, is the owner's decision at the trial.
- A passkey can be added later. It is not how the person signs in now.
- Counted as characters divided by four, this contract with its references and working files is about 12,000 tokens, above the 8,000-token guide for one read. Without the working files it is about 5,300.
- Rows of sessions that have ended by themselves stay until the clean-out is written.
