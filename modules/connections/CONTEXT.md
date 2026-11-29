---
build_step: 1
status: draft
consumes: ["../store/CONTEXT.md", "../../contracts/CONTEXT.md#account", "../../contracts/CONTEXT.md#operation", "../../contracts/CONTEXT.md#work"]
produces: ["The accounts and their states", "A usable Google sign-in for an account, for connections' own requests"]
---
# connections — Sign-ins to outside accounts

One job: sign-ins to outside accounts, Google first.

## What it owns

The accounts, their Google sign-ins and Google set-ups, and every request made to Google with them.

## What it never does

It never calls a model, and it never hands a sign-in or a set-up to another part. No result, activity line, kept answer or log the program writes holds one. What the runtime's own tooling keeps of a request's address is in the [host](../host/CONTEXT.md) contract, under Open.

## Slice 4a: connecting a mailbox (complete)

This slice signs a mailbox in and out. It reads no mail: that, `mail_check` and `source_open` come with the next slice, behind the seam in step 7.

### Inputs

- Working: `src/connections.ts`, `src/operations.ts`, `src/seal.ts`, `src/google.ts`
- Reference: [store](../store/CONTEXT.md)
- Reference: [Account](../../contracts/CONTEXT.md#account)
- Reference: [Operation](../../contracts/CONTEXT.md#operation)
- Reference: [Work](../../contracts/CONTEXT.md#work)

### Process

1. **The person's own Google set-up.** The person makes a Google set-up in their own Google account and copies its two values, a client ID and a client secret, into Diligent. Diligent keeps the set-up with the mailbox it is for. It is kept as carefully as a sign-in and is never returned, with one exception: the client ID is inside the address `account_connect_start` returns, because Google's page needs it.
2. **Rows.** Each account is one row: this install's ID for it, Google's lasting ID for the account (`sub` in Google's ID token), the label, the mailbox's address, the state and when it changed, the set-up, the lasting sign-in Google gave, and a version number that goes up with every write of the sign-in. The set-up and the sign-in are sealed (step 3). The table checks that a value in those columns looks sealed: it begins `v1.` and has two more parts after dots. It cannot tell a sealed value from text that only looks like one. The sign-in is there exactly while the account is `connected`: the table refuses anything else. A started connection is one row until it connects, or until it has run out and a later start removes it: a SHA-256 fingerprint of its one-time value, when it was made, the account it signs in again (or none), the label, the return address, a SHA-256 fingerprint of its nonce, and the PKCE verifier and set-up, sealed.
3. **The key.** A sealed value is AES-256-GCM, from the runtime's own Web Crypto, under the install's secret `SIGN_IN_KEY`: 32 random bytes written as base64url. Each value has a fresh 12-byte IV, and the table, row and column it is kept in are sealed in with it, so a value moved to another row or column does not open there. It is stored as `v1.<iv>.<sealed>`. The key is in no table, and nothing made from it is stored. Without the key the program can read no sign-in and no set-up: `account_connect_start` answers `no_key`, a return is `refused` and keeps nothing, and the seam answers `unreadable`. A value sealed with another key does not open: the seam answers `unreadable`, and a start for that account answers `no_google_setup`, so the person gives the set-up again and signs in again. `account_list` and `account_disconnect` need no key. Neither of them changes when the key is missing or wrong.
4. **Operations**, from the [operations table](../../map/target.md#operations). Secret inputs are marked (s). The three lasting states are `connected`, `needs-sign-in` and `disconnected`.

   | Operation | Input | Level | Named results |
   | --- | --- | --- | --- |
   | `account_connect_start` | `label` for a new mailbox; or `account`, to sign one in again; `client_id` and `client_secret` (s), both or neither | You | `open_this` with `address`; `no_google_setup`; `no_key` |
   | `account_connect_finish` | `state` (s) and `code` (s), as Google returns them | — | `connected` with `account`; `refused` |
   | `account_list` | none | Read | `listed` with `accounts` |
   | `account_disconnect` | `request_id`, `account` | You | `disconnected` with `account`, in the first answer only; `unknown_account` |

   Neither start nor finish takes a request ID. Start's answer carries the one-time value and its input a secret, and a kept answer would hold them: a repeat makes another value, and an unused one runs out. Finish is Google's return, which cannot carry one, and a repeat is refused (step 6). A disconnect's kept answer, and so its repeat, leaves out the account, so that no kept answer holds a mailbox's address.
5. **Start.** Given both set-up values, it uses them; given only `account`, the set-up kept for it; given neither, or a kept set-up that does not open, or an account it does not have, it answers `no_google_setup`. It makes a one-time value, 32 random bytes, which works for 10 minutes (a proposal), a PKCE verifier, and a nonce, 32 random bytes, of which only the fingerprint is kept. It asks Google for `openid`, `email` and `https://www.googleapis.com/auth/gmail.readonly` and nothing else: which account this is and its address, and to read its mail. Google's OpenID Connect page says a request that begins with `openid` also asks for `profile`, `email` or both. It asks for a lasting sign-in (`access_type=offline`, `prompt=consent`). In the same landing as the new one, it removes every started connection that has run out. Nothing else limits how many there are. A label given with `account` renames that mailbox when it connects. The address goes to Google's own page, and the return address in it is the install's own address, as the request reached it, followed by `/connect/google`.
6. **Google's return** is a browser sent back by Google's site, so [host](../host/CONTEXT.md) lets it past the other-site refusal on that one path, by GET, and calls finish as a caller with no sign-in. It carries no session. What ties it to the person is the one-time value alone: only a start at the person's level can make one. So a return that connects is recorded as `you`, as `sign_in` is. A refused one by a caller with no sign-in leaves no line. Finish finds the started connection by the value's fingerprint, unless it has run out. Only when that is found, its sealed value opens and the return carries a code, it sends one request to Google, to exchange the code with the PKCE verifier. A landing that clashes runs again, and sends the code again only while its started connection is still there to use (see Open). The value's age is checked when the return arrives, before anything is sent to Google: a return that arrived in time may finish connecting after the ten minutes have passed, by as long as the exchange takes, which is at most the wait on a request to Google (step 8), and the time to land. It checks Google's answer: the permission to read mail was granted; a lasting sign-in came; the ID token's issuer is exactly one of Google's two issuer strings, its audience is exactly this set-up's client ID and nothing more, and its expiry is a number of seconds still to come when the token is read, after the exchange; it carries the nonce whose fingerprint the started connection kept, which is the one place the nonce is checked; and it gives the mailbox's address. It reads `sub` from the ID token without checking the token's signature, because the token came straight from Google's token address over HTTPS. The address is shown, and never identifies an account: Google's lasting ID alone does, and a sign-in again takes the address the new ID token gives. The address goes in no activity line and no kept answer. A start for an account that comes back as another Google account is refused. A start for a new mailbox that comes back as a Google account the install already has signs that account in again: it keeps its ID, and takes the label and the set-up just given. A sign-in again of a mailbox that is already connected leaves its state's time as it was, because its state does not change. Anything else wrong is `refused`, and nothing is kept. A refused return uses nothing up. Only a return that connects uses the value up, so "works once" means it connects once. Google's own words go nowhere.
7. **The seam for the next slice.** `signIn(account)` gives connections' own code a usable short-lived sign-in for one account. It renews one from the lasting sign-in each time it is asked, and hands it to its caller for the length of that call, in memory only. No other part ever sees it. A renewal that works writes nothing. A renewal is handed over only while the row is still connected at the version it read, so a disconnect or a new sign-in that landed meanwhile wins. A disconnect is final for the sign-in it erased: nothing puts that sign-in back. A return from Google that lands after it is a new sign-in the person made on Google's page, and connects the account again. With Google's own one-use code, a return whose exchange was already made when the disconnect landed is refused on its second try, and the person starts again (see Open). A state's time is never written earlier than the one already on the row, so a call made again after a clash does not move it backwards. Its only write is `needs-sign-in` after Google rejects the sign-in itself, in one statement that erases the dead sign-in, keeps the set-up, and lands only while the row is still `connected` at the version read. It lands at once, by itself, apart from any operation, so a rejection stands even when the call that found it fails. It is Diligent's own bookkeeping, with no activity line. When Google refuses the person's Google set-up instead, the sign-in may be fine: nothing is erased, no state changes, and the seam answers `setup_refused`. A renewal answer is usable only whole: a token, of the Bearer kind, with a lifetime in seconds still to run; anything else is not reachable and changes nothing. Its answers are `ready`, with the short-lived sign-in; `needs_sign_in`; `setup_refused`; `not_reachable`; `refused_address`; `unreadable`; `disconnected`; and `unknown_account`. A renewal that could not be handed over because the row changed meanwhile answers by the row's state then, and `not_reachable` when that is a newer sign-in.

   Which of Google's answers is which, in `src/google.ts`. A rejection of the sign-in: an answer of 400 or 401 whose error is `invalid_grant`. A refused set-up: an answer of 400 or 401 whose error is `invalid_client` or `unauthorized_client`. A redirect is `refused_address`. Everything else is not reachable and changes nothing: no answer within the wait, an answer that cannot be read or is over 16 KB, any other error, and a failure on Google's side. At a return, a rejection and a refused set-up are both `refused`.
8. **Google is reached only through the `Google` the entry file hands the program.** The real one, `googleSignIn`, sends only to `https://oauth2.googleapis.com/token` and builds addresses only on `https://accounts.google.com/o/oauth2/v2/auth`, both fixed in code. It checks each address before anything is sent, refuses a redirect, and reads an answer up to 16 KB and no further. Each request, its answer included, may take 10 seconds (a proposal). Once that has passed, the answer is not reachable, whatever of it was read, and none of it is parsed. A redirect, and an answer over the limit, are let go without waiting for the answer to say it has been, so neither can hold a call past its wait. It takes its way of sending as an argument with no default, and only the real entry file, `modules/host/src/worker.ts`, hands it the runtime's own fetch. Every other entry has no Google unless it names one.
9. **The pretend Google** is test code, in `test/helpers/`. `pretend-google.ts` is a plain function that never sends a request and never listens. Each value it gives out carries a marker of its kind. A test can have it reject, not answer, or hold an answer. `pretend-entry.ts` is a test-only entry file with the pretend Google and the pretend mailbox, and it serves the pretend Google page on the install itself. That page sends the browser back only to the install's own return address. `connect.ts` does what the person does, against a test install.

Every write, the read it rests on, and the guard that keeps it whole when two arrive together:

| Write | What it writes | Read it rests on | Guard |
| --- | --- | --- | --- |
| Start | The started connection, and removing those that ran out | The account, for a sign-in again | The fingerprint is the row's key. The account's set-up is only read |
| Finish, new mailbox | The account row, and removing the started connection | The started connection, and no row for this Google account | Lands only while the started connection is still there. Google's lasting ID is unique, so two new rows for one Google account never both land: the later one runs again and finds the row |
| Finish, an account it has | The sign-in, set-up and label, state `connected`, version up, and removing the started connection | The started connection, and the row at its version | Lands only while the started connection is there and the row is at the version read. So of two returns with one value, one lands. The other runs again, finds no started connection, and is `refused` |
| Disconnect | State `disconnected`, the sign-in erased, version up | The row at its version | Lands only while the row is at the version read, the already-disconnected answer included, which writes nothing. If a sign-in again lands first, the disconnect is made again on the new row and disconnects it. It leaves the account's started connections in place |
| Rejection, in the seam | State `needs-sign-in`, the sign-in erased, version up | The row at its version, connected | One statement that lands only while the row is still connected at the version read. So a rejection held while a disconnect or a new sign-in lands changes nothing |
| Renewal, in the seam | Nothing | The row at its version, connected | The short-lived sign-in is handed over only while the row is still connected at that version |

### Outputs

- The accounts and their states
- A usable Google sign-in for an account, for connections' own requests

### Check

`npm test` passes, and each hard rule below has a test that fails when the rule is broken. Every test uses the pretend Google, and the real client is tested with a way of sending that never sends.

| Check | Test |
| --- | --- |
| Connect: start returns an address on Google's page that asks for exactly `openid`, `email` and read-only Gmail, and carries the one-time value and a nonce | `test/connect.test.ts`: "a connection starts with an address". `test/google.test.ts`: "the sign-in page is Google's own" |
| A return whose ID token lacks this start's nonce, or the mailbox's address, is refused and keeps nothing; only the nonce's fingerprint is kept | `test/connect.test.ts`: "an ID token that does not carry this start's nonce" |
| The address never identifies an account: the same Google account with a new address keeps its ID and takes the address, and another Google account with the same address is another account | `test/connect.test.ts`: "the address is shown and never identifies an account" |
| Connect: `no_google_setup` with no set-up, `no_key` with no key; the right value connects, a value made 9 minutes 50 seconds ago still connects, and a wrong, used or expired one (10 minutes 1 second) is refused and keeps nothing | `test/connect.test.ts`: "with no set-up there is nothing to connect", "the right one-time value connects" |
| Nothing shows the sign-in: after connecting, renewing, listing and a refused agent call, no marker is in the database, an answer, the activity record, a kept answer, the command line's output or the logs; and no address is in an activity line, a kept answer or the logs | `test/nothing-shows.test.ts` |
| The ID token's issuer, audience and expiry are exactly right, or the return is refused | `test/connect.test.ts`: "an ID token whose issuer, audience or expiry" |
| A return that carries Google's error is refused before any exchange | `test/connect.test.ts`: "a return that carries Google's error" |
| A disconnect answers about the row it changed; a sign-in again that lands first is disconnected; a return that lands after it is a new sign-in, and the erased one never comes back | `test/overlap.test.ts`: "a disconnect answers about the row it changed" |
| A refused set-up changes nothing, and only a whole renewal answer is usable | `test/overlap.test.ts`: "a set-up Google refuses changes nothing" |
| A request to Google, its answer included, stops when its wait runs out, and nothing read is used: a rejection that never ends changes no row | `test/google.test.ts`: "a request to Google, its answer included, stops". `test/overlap.test.ts`: "a rejection whose answer never ends" |
| An ID token that expires while its exchange is on its way is refused | `test/overlap.test.ts`: "an ID token that expires while its exchange" |
| A state's time never goes backwards | `test/overlap.test.ts`: "a disconnect answers about the row it changed" |
| A sign-in again of a connected mailbox keeps its state's time; one that was not connected takes a time no earlier than the row's | `test/connect.test.ts`: "signing in again to a connected mailbox keeps the time" |
| The key is in no table, and a row written with one key, or with none, cannot be read; listing and disconnecting need no key | `test/overlap.test.ts`: "the key is in no table", "a key is 32 bytes". `test/connect.test.ts`: "with no set-up there is nothing to connect" |
| The table refuses a value that does not look sealed, and keeps a sign-in exactly while the account is connected | `test/overlap.test.ts`: "the table keeps only sealed values" |
| Two accounts connect and list apart, and connecting the first again keeps its ID | `test/connect.test.ts`: "two accounts connect and list apart" |
| Disconnect erases the sign-in and keeps the row; an unknown account is `unknown_account` | `test/connect.test.ts`: "a disconnect erases the sign-in" |
| A sign-in Google rejects becomes `needs-sign-in` and stays so until the person signs in again; not reachable changes nothing | `test/overlap.test.ts`: "a sign-in Google rejects" |
| Two returns with one value: one lands. A renewal held while a disconnect lands: the sign-in does not come back. Two renewals at once: both are answered and the row does not change | `test/overlap.test.ts`: "two returns with the same one-time value", "a return whose started connection is removed", "a renewal held while a disconnect lands", "two renewals at once" |
| An agent is refused connect and disconnect on its connection and may list; the person lists and disconnects from the screen and the command line, and starts a connect from both; a switched-off agent is refused | `test/connect.test.ts`: "the person connects, lists and disconnects" |
| Google's return is let past the other-site refusal on its own path and method only, and its address leaves the browser's address bar | `test/connect.test.ts`: "Google's return is let past" |
| Requests stay on Google's addresses: nothing is sent elsewhere, a redirect is refused, and a set-up that is not a Google client ID is refused before anything is sent | `test/google.test.ts`: "a request goes to Google's token address only". `test/connect.test.ts`: "with no set-up there is nothing to connect" |
| Google's answers come to four names, none with Google's words, and an answer over 16 KB is not read on | `test/google.test.ts`: "Google's answers come to one of five names", "an answer longer than the limit" |
| A redirect, and an answer over the limit, whose body never lets go, are answered at once | `test/google.test.ts`: "an answer whose body never lets go" |
| Only the real entry file hands the real Google client a way to send | `test/google.test.ts`: "only the real entry file hands" |
| The pretend Google page sends the browser back to the test install only | `test/connect.test.ts`: "the pretend Google page sends the browser back" |
| The notice is shown before any address on Google's page can be opened, and says the five things | [app](../app/CONTEXT.md)'s `test/screen.test.ts`: "the notice comes before every control" |

## Still to come in piece one (draft)

Draft. Reading mail through the seam in step 7, and what the person is shown about an account whose sign-in will not open come with the next slice. The [target map](../../map/target.md#rules-that-belong-to-one-part) is the plan.

### Open

- Nothing here has been tried against Google itself. The trial must confirm what rests on Google's pages alone: exactly what Google's answer lists as granted for these three permissions; that its token address takes a PKCE verifier from a web set-up that also has a client secret; that its ID token carries the nonce and the address; and that no request's address is in a deployed install's logs.
- A return is refused when Google's answer does not list the read permission as granted. What else it lists as granted is not checked, because Google may name a permission otherwise than it was asked for.
- Nothing blocks outbound requests from the local runtime or from the test process. The tests give them no outside address: the pretend Google is a function, the real client is tested with a way of sending that never sends, and an install started from the real entry has no key, so it cannot start a connection.
- A connect started from the command line shows no notice. The notice is on the screen only.
- An account whose sign-in will not open, with no key or another key, or whose Google set-up Google refuses, still lists as `connected` in this slice. What the person is shown about it comes with `mail_check`.
- A disconnect erases Diligent's sign-in and does not tell Google. Google keeps the permission until the person removes it in their Google account, as the notice says.
- If Google's answer to a renewal carries a new lasting sign-in, it is not kept.
- When a return's landing clashes with another change to the same account, the door runs it again, and that sends the code to Google again. Google takes a code once, so that return is refused, and the person starts again.
- The runtime's own tooling keeps Google's return's address, its code and one-time value included: see the [host](../host/CONTEXT.md) contract, under Open.
- The return address is the address the install was reached on at the start. Google needs it to match, character for character, the one given in the person's Google set-up.
- No operation deletes an account row yet.
- Cloudflare's free plan allows 50 outgoing requests, 50 database queries (a batch counts as one) and 10 ms of processor time per request ([Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [D1 limits](https://developers.cloudflare.com/d1/platform/limits/)). One call here makes at most two requests to Google, the second only when a return's landing clashed, and fewer than 15 queries. Sealing and opening one value took about 0.13 ms of processor time in Node on a PC. It was not measured on Cloudflare.
- Counted as characters divided by four, this contract with its references and working files is about 16,400 tokens, above the 8,000-token guide for one read. Without the working files it is about 8,300.
