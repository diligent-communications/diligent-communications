---
build_step: 1
status: draft
consumes: ["../access/CONTEXT.md", "../store/CONTEXT.md", "../../contracts/CONTEXT.md#account", "../../contracts/CONTEXT.md#operation", "../../contracts/CONTEXT.md#reading", "../../contracts/CONTEXT.md#source-message", "../../contracts/CONTEXT.md#work"]
produces: ["The accounts and their states", "A usable Google sign-in for an account, for connections' own requests", "A mailbox open for one call, for another part's requests to Gmail", "One message's words, read through an open mailbox", "Where to open one message in Gmail's own web mail", "Requests for the Mail tab, through an open mailbox, alone or in a bundle", "The permission to organise mail, and whether each mailbox has it", "Three changes through an open mailbox, alone or in a bundle", "Draft and parent-header requests through an open mailbox", "The send of one draft by its ID, and the Sent search, through an open mailbox", "One attachment of a message, read by its part through an open mailbox", "The owner's calendar grants, for the calendar adapter alone", "One bounded read-only Google Contacts page"]
---
# connections — Sign-ins to outside accounts

One job: sign-ins to outside accounts, Google first.

## What it owns

The accounts, their Google sign-ins and Google set-ups, and every request made to Google with them, Gmail's included.

## What it never does

It never calls a model, and it never hands a sign-in or a set-up to another part. No result, activity line, kept answer or log the program writes holds one. What the runtime's own tooling keeps of a request's address is in the [host](../host/CONTEXT.md) contract, under Open.

## Slice 4a: connecting a mailbox (complete)

This slice signs a mailbox in and out. Slice 4b adds the requests to Gmail another part makes through the seam in step 7, and the Gmail half of the client in step 8. Slice 4c, below, adds reading one message's words and where to open it.

### Inputs

- Working: `src/connections.ts`, `src/operations.ts`, `src/seal.ts`, `src/google.ts`
- Reference: [store](../store/CONTEXT.md)
- Reference: [Account](../../contracts/CONTEXT.md#account)
- Reference: [Operation](../../contracts/CONTEXT.md#operation)
- Reference: [Source message](../../contracts/CONTEXT.md#source-message)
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
   | `account_list` | none | Read | `listed` with `accounts`, each with `can_change`, from step 17 |
   | `account_disconnect` | `request_id`, `account` | You | `disconnected` with `account`, in the first answer only; `unknown_account` |

   Neither start nor finish takes a request ID. Start's answer carries the one-time value and its input a secret, and a kept answer would hold them: a repeat makes another value, and an unused one runs out. Finish is Google's return, which cannot carry one, and a repeat is refused (step 6). A disconnect's kept answer, and so its repeat, leaves out the account, so that no kept answer holds a mailbox's address.
5. **Start.** Given both set-up values, it uses them; given only `account`, the set-up kept for it; given neither, or a kept set-up that does not open, or an account it does not have, it answers `no_google_setup`. It makes a one-time value, 32 random bytes, which works for 10 minutes (a proposal), a PKCE verifier, and a nonce, 32 random bytes, of which only the fingerprint is kept. It asks Google for `openid`, `email` and `https://www.googleapis.com/auth/gmail.modify` and nothing else: which account this is and its address, and to read and organise its mail. Until piece two, slice 2 it asked for `https://www.googleapis.com/auth/gmail.readonly`: step 17 says what became of mailboxes signed in so. Google's OpenID Connect page says a request that begins with `openid` also asks for `profile`, `email` or both. It asks for a lasting sign-in (`access_type=offline`, `prompt=consent`). In the same landing as the new one, it removes every started connection that has run out. Nothing else limits how many there are. A label given with `account` renames that mailbox when it connects. The address goes to Google's own page, and the return address in it is the install's own address, as the request reached it, followed by `/connect/google`.
6. **Google's return** is a browser sent back by Google's site, so [host](../host/CONTEXT.md) lets it past the other-site refusal on that one path, by GET, and calls finish as a caller with no sign-in. It carries no session. What ties it to the person is the one-time value alone: only a start at the person's level can make one. So a return that connects is recorded as `you`, as `sign_in` is. A refused one by a caller with no sign-in leaves no line. Finish finds the started connection by the value's fingerprint, unless it has run out. Only when that is found, its sealed value opens and the return carries a code, it sends one request to Google, to exchange the code with the PKCE verifier. A landing that clashes runs again, and sends the code again only while its started connection is still there to use (see Open). The value's age is checked when the return arrives, before anything is sent to Google: a return that arrived in time may finish connecting after the ten minutes have passed, by as long as the exchange takes, which is at most the wait on a request to Google (step 8), and the time to land. It checks Google's answer: a permission to read mail was granted, `gmail.modify` or `gmail.readonly` (step 17); a lasting sign-in came; the ID token's issuer is exactly one of Google's two issuer strings, its audience is exactly this set-up's client ID and nothing more, and its expiry is a number of seconds still to come when the token is read, after the exchange; it carries the nonce whose fingerprint the started connection kept, which is the one place the nonce is checked; and it gives the mailbox's address. It reads `sub` from the ID token without checking the token's signature, because the token came straight from Google's token address over HTTPS. The address is shown, and never identifies an account: Google's lasting ID alone does, and a sign-in again takes the address the new ID token gives. The address goes in no activity line and no kept answer. A start for an account that comes back as another Google account is refused. A start for a new mailbox that comes back as a Google account the install already has signs that account in again: it keeps its ID, and takes the label and the set-up just given. A sign-in again of a mailbox that is already connected leaves its state's time as it was, because its state does not change. Anything else wrong is `refused`, and nothing is kept. A refused return uses nothing up. Only a return that connects uses the value up, so "works once" means it connects once. Google's own words go nowhere.
7. **The seam for the next slice.** `signIn(account)` gives connections' own code a usable short-lived sign-in for one account. It renews one from the lasting sign-in each time it is asked, and hands it to its caller for the length of that call, in memory only. No other part ever sees it. A renewal that works writes nothing. A renewal is handed over only while the row is still connected at the version it read, so a disconnect or a new sign-in that landed meanwhile wins. A disconnect is final for the sign-in it erased: nothing puts that sign-in back. A return from Google that lands after it is a new sign-in the person made on Google's page, and connects the account again. With Google's own one-use code, a return whose exchange was already made when the disconnect landed is refused on its second try, and the person starts again (see Open). A state's time is never written earlier than the one already on the row, so a call made again after a clash does not move it backwards. Its only write is `needs-sign-in` after Google rejects the sign-in itself, in one statement that erases the dead sign-in, keeps the set-up, and lands only while the row is still `connected` at the version read. It lands at once, by itself, apart from any operation, so a rejection stands even when the call that found it fails. It is Diligent's own bookkeeping, with no activity line. When Google refuses the person's Google set-up instead, the sign-in may be fine: nothing is erased, no state changes, and the seam answers `setup_refused`. A renewal answer is usable only whole: a token, of the Bearer kind, with a lifetime in seconds still to run; anything else is not reachable and changes nothing. The owner's calendar grant has its own renewal, which can erase a grant Google revoked or narrowed in the same way, as the Calendar section's step 5 says. Its answers are `ready`, with the short-lived sign-in; `needs_sign_in`; `setup_refused`; `not_reachable`; `refused_address`; `unreadable`; `disconnected`; and `unknown_account`. A renewal that could not be handed over because the row changed meanwhile answers by the row's state then, and `not_reachable` when that is a newer sign-in.

   For another part's requests to Gmail the seam offers `openMailbox(account)`: one renewal, as above, and, when it is `ready`, a mailbox open for that call. Its `ask` makes one request to Gmail with the short-lived sign-in, which stays inside connections. Its `stillConnected` is a write that changes nothing and makes a landing clash unless the account is still connected at the version the renewal was handed over at, so a disconnect or a sign-in again that lands first wins. Its `isStillConnected()` is the same condition as a read, in one query of connections' own table, for a part that must know before it sends a request rather than when it lands: true only while the account is still connected at that version. When the sign-in cannot be used, the answer instead carries `stillAsRead`, a write that makes a landing clash unless the account is still at the version that renewal read, or, when Google rejected the sign-in, at the version the rejection's own write left, so that the try that found the rejection can be recorded and what was found is never kept against a sign-in made since; it has none when there is no account. Either way the answer says how many database queries the renewal took, counted as it went: at most four. `accountStates()` gives each account's ID and lasting state, in one query.

   Which of Google's answers is which, in `src/google.ts`. A rejection of the sign-in: an answer of 400 or 401 whose error is `invalid_grant`. A refused set-up: an answer of 400 or 401 whose error is `invalid_client` or `unauthorized_client`. A redirect is `refused_address`. Everything else is not reachable and changes nothing: no answer within the wait, an answer that cannot be read or is over 16 KB, any other error, and a failure on Google's side. At a return, a rejection and a refused set-up are both `refused`.
8. **Google is reached only through the `Google` the entry file hands the program.** The real one, `googleSignIn`, sends only to `https://oauth2.googleapis.com/token` and to the person's own mailbox at `https://gmail.googleapis.com/gmail/v1/users/me/`, and builds addresses only on `https://accounts.google.com/o/oauth2/v2/auth`, all fixed in code. Every request goes through one function, `askGoogle`, which holds the wait, the size limit and the refusal of a redirect. It checks each address before anything is sent, refuses a redirect, so nothing is sent to another address and the sign-in is attached to none, and reads an answer up to 16 KB from the token address, and 64 KB from Gmail, whose list of 500 IDs is longer, or 256 KB for one message in the `full` format (step 10), and no further. Each request, its answer included, may take 10 seconds (a proposal). Once that has passed, the answer is not reachable, whatever of it was read, and none of it is parsed. A redirect, and an answer over the limit, are let go without waiting for the answer to say it has been, so neither can hold a call past its wait. It takes its way of sending as an argument with no default, and only the real entry file, `modules/host/src/worker.ts`, hands it the runtime's own fetch. Every other entry has no Google unless it names one.

   **Gmail.** Five requests, each by GET, written in `gmailAddress` and nowhere else, beside the two of step 10:
   - the profile, asking only for `historyId`;
   - the list of messages between two times in whole seconds, with Gmail's search words `after:<seconds> before:<seconds>` and no others, `includeSpamTrash=false`, a page size of 1 to 500 that the caller gives, asking only for each message's ID and thread and the next page;
   - the history since a history ID, of the four types `messageAdded`, `messageDeleted`, `labelAdded` and `labelRemoved`, a page size of 1 to 15 that the caller gives, asking only for each record's ID, the IDs of the messages it added and deleted, the IDs of the messages labels were added to or removed from with those labels, the next page and the mailbox's history ID;
   - one message for the mail check, `format=metadata` with `metadataHeaders=Date`, asking only for its ID, thread, label IDs, internal date and headers, so no snippet and no words are asked for;
   - and one message for `source_open`, `format=minimal`, asking only for its ID, thread, label IDs and internal date.

   A message ID must be letters, digits, dashes and underscores, a history ID digits, and a page size whole and in its bounds, or nothing is sent. Of Gmail's answer only those fields are handed on, each checked for its form; anything else of it goes nowhere. Of one message, only its ID and labels are required, which is all Google's page on formats promises for `minimal`, and `metadata` adds the headers asked for. Its thread is handed on when it is there and of its form. When it happened is its internal date when that is there and of its form; else, for the mail check's request, its first `Date` header when that reads as a time not after the moment it is read; else empty. Every label it returned is handed on. Of the history, each message added is handed on with the ID of the record that added it, or none when that is missing or not digits; and each change that can take a message out of the look back's listing or bring one in, with its record's ID the same way: a message deleted, or one given `SPAM` or `TRASH`, is `removed`, and one that lost `SPAM` or `TRASH` is `returned`. No other label change is handed on. And every record's ID, in order, whatever it names, so the pass can end at the first record past the end it fixed. An entry of a list or of the history whose message ID is not of its form is passed over, and the rest of the page is used; a thread not of its form is left empty. A good answer, status 200, to the list or the history that is over 64 KB is `too_large_page`, and nothing of it is parsed, so the caller can ask for a smaller page. What a refusal means, from Gmail's page on errors: 429, and 403 with `rateLimitExceeded`, `userRateLimitExceeded` or `dailyLimitExceeded`, is `rate_limited`, with the wait `Retry-After` gives, as seconds or as a date, read against the clock then, a date already past being a wait of nothing; 403 with `domainPolicy` is `domain_policy`; 404 for a message is `gone`, and for the history `too_old`; 400 for a request with a page token is `page_refused`. A 401 after a fresh renewal, any other refusal, a failure on Google's side and anything unclear are `not_reachable`, and change nothing.
9. **The pretend Google** is test code, in `test/helpers/`. `pretend-google.ts` is a plain function that never sends a request and never listens. Each value it gives out carries a marker of its kind, and each short-lived sign-in names the pretend account it is for. A test can have it reject, not answer, or hold an answer. Its mail requests go to `pretend-gmail.ts`, the pretend Gmail: a plain function from a request to an answer, which the real Gmail client is handed as its way of sending. It answers the four requests from invented mailboxes, one for each pretend account, as Gmail's pages say Gmail does, and with more than was asked for: each message's snippet, subject, sender and body, and the mailbox's address, each with a marker. A test can have it answer otherwise, not answer, or hold an answer. `pretend-entry.ts` is a test-only entry file with the pretend Google, a pretend Gmail holding a few invented messages, and the pretend mailbox, and it serves the pretend Google page on the install itself. That page sends the browser back only to the install's own return address. `connect.ts` does what the person does, against a test install.

Every write, the read it rests on, and the guard that keeps it whole when two arrive together:

| Write | What it writes | Read it rests on | Guard |
| --- | --- | --- | --- |
| Start | The started connection, and removing those that ran out | The account, for a sign-in again | The fingerprint is the row's key. The account's set-up is only read |
| Finish, new mailbox | The account row, and removing the started connection | The started connection, and no row for this Google account | Lands only while the started connection is still there. Google's lasting ID is unique, so two new rows for one Google account never both land: the later one runs again and finds the row |
| Finish, an account it has | The sign-in, set-up and label, state `connected`, version up, and removing the started connection | The started connection, and the row at its version | Lands only while the started connection is there and the row is at the version read. So of two returns with one value, one lands. The other runs again, finds no started connection, and is `refused` |
| Disconnect | State `disconnected`, the sign-in erased, version up | The row at its version | Lands only while the row is at the version read, the already-disconnected answer included, which writes nothing. If a sign-in again lands first, the disconnect is made again on the new row and disconnects it. It leaves the account's started connections in place |
| Rejection, in the seam | State `needs-sign-in`, the sign-in erased, version up | The row at its version, connected | One statement that lands only while the row is still connected at the version read. So a rejection held while a disconnect or a new sign-in lands changes nothing |
| Renewal, in the seam | Nothing | The row at its version, connected | The short-lived sign-in is handed over only while the row is still connected at that version |
| A request to Gmail, through `openMailbox` | Nothing | The renewal's version, or the version a rejection's write left | `stillConnected`, which the asking part's landing includes, clashes unless the row is still connected at that version; `stillAsRead` clashes unless the row is still at the version given. `isStillConnected` is a read before a request, and writes nothing |

### Outputs

- The accounts and their states
- A usable Google sign-in for an account, for connections' own requests
- A mailbox open for one call, for another part's requests to Gmail

### Check

`npm test` passes, and each hard rule below has a test that fails when the rule is broken. Every test uses the pretend Google, and the real client is tested with a way of sending that never sends.

| Check | Test |
| --- | --- |
| Connect: start returns an address on Google's page that asks for exactly `openid`, `email` and `gmail.modify`, and carries the one-time value and a nonce | `test/connect.test.ts`: "a connection starts with an address". `test/google.test.ts`: "the sign-in page is Google's own" |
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
| A request to Gmail goes to the person's own mailbox address only, exactly as written in the test, with the sign-in, by GET (a change by POST: step 18); a redirect is refused and not followed; an ID or a time that would make another address is refused before anything is sent | `test/google.test.ts`: "a request to Gmail goes to the person's own mailbox address only" |
| Of Gmail's answers only the named fields are handed on, each checked, and an answer not whole or not of its form is not reachable | `test/google.test.ts`: "Gmail's answers come to the named fields only" |
| What Gmail's refusals mean, the wait asked for as seconds or as a date, an answer over 64 KB, a good list or history page over 64 KB being `too_large_page`, and no answer within the wait | `test/google.test.ts`: "what Gmail's refusals mean" |
| The mail check's request for one message asks for the `metadata` format with its `Date` header; its time is the internal date, else a `Date` header not in the future, else none; each history entry carries its record's ID | `test/google.test.ts`: "Gmail's answers come to the named fields only" |
| An open mailbox's `isStillConnected` is true only while the account is connected at the version it was opened with | [sources](../sources/CONTEXT.md)' `test/read.test.ts`: "a message too large to read whole, across a disconnect and a sign-in again" |
| A message answered with only its ID and labels is used; every label is handed on; one bad entry of a list or history page is passed over and the rest used | `test/google.test.ts`: "Gmail's answers come to the named fields only". [sources](../sources/CONTEXT.md)' `test/mail-check.test.ts`: "a message's time", "one entry Gmail lists with an ID that is not of its form" |
| A result found when the sign-in could not be used is not kept once a sign-in again has landed | [sources](../sources/CONTEXT.md)' `test/mail-overlap.test.ts`: "a result found before a sign-in again" |
| A request through an open mailbox is refused at the landing once a disconnect has landed | [sources](../sources/CONTEXT.md)' `test/mail-overlap.test.ts`: "a check racing a disconnect" |
| The pretend Google page sends the browser back to the test install only | `test/connect.test.ts`: "the pretend Google page sends the browser back" |
| The notice is shown before any address on Google's page can be opened, and says the five things | [app](../app/CONTEXT.md)'s `test/screen.test.ts`: "the notice comes before every control" |

## Slice 4c: one message's words, and where to open it (complete)

This slice adds the two requests that read one message's words, the rule that turns Gmail's answer into them, and the address where the person opens the original. [sources](../sources/CONTEXT.md) reads through them, behind the seam in step 7.

### Inputs

- Working: `src/google.ts`, `src/mail-words.ts`, `src/connections.ts`
- Reference: [Reading](../../contracts/CONTEXT.md#reading)
- Reference: [Account](../../contracts/CONTEXT.md#account)

### Process

10. **Two more requests to Gmail**, by GET, written in `gmailAddress` beside the four of step 8 and sent through the same `askGoogle`, with its wait and its refusal of a redirect:
    - one message in the `full` format, asking only for `id` and `payload`. Google's page on formats says `full` "Returns the full email message data with body content parsed in the payload field". Its answer is read up to 256 KB (a proposal); a good answer, status 200, over that is `too_large`, and nothing of it is parsed;
    - one message in the `metadata` format, with `metadataHeaders` `From` and `Subject`, asking only for `id`, `snippet` and `payload/headers`, for a message too large to read whole. Its answer is read up to 64 KB, as step 8's are, and a good answer, status 200, over that is not reachable. The same page says `metadata` "Returns only email message ID, labels, and email headers", so the snippet is used when it is there and never required.

    Of either answer only the ID is required, and it must be the one asked: Google's page on the message calls it "The immutable ID of the message". Another or none is not reachable. A 404 for either is `gone`, as step 8 says of one message, and every other refusal means what step 8 says. For every request of step 8 or this step, a refusal over its limit keeps its status and its `Retry-After`, and nothing of its body is parsed or kept: it is read by its status, so a 404 for one message, in the `minimal`, `full` or `metadata` format, is still `gone`, a 404 for the history is still `too_old`, and a 429 is still `rate_limited` with its wait. A refusal's reasons are in its body, so a 403 over its limit is not reachable. Only a good answer in the `full` format is ever `too_large`, so only that is read again from its headers. No request is made for an attachment, and nothing in an answer makes the program ask for anything more.
11. **The rule for the words**, in `src/mail-words.ts`. It is a fixed rule applied to the parts and the character sets Gmail reports. Nothing of the answer but the three words is handed on.
    - **Sender and subject.** The value of the first header of the top-level part named `From`, in any case, and of the first named `Subject`, each cut at 500 characters (a proposal), and empty when there is none. Google's page on the message says of the top-level part: "For the top-level message part, representing the entire message payload, it will contain the standard RFC 2822 email headers such as To, From, and Subject."
    - **Which part is the body.** The payload and its child parts are walked depth-first, in order, at most 10 deep and at most 100 parts looked at (proposals). Of a part's children, only as many as the walk still has room to look at are taken up, so a part with thousands of children costs no more than the 100. A part with a `filename` that is not empty, which the page says is "Only present if this message part represents an attachment", or whose body has an `attachmentId`, which "can be retrieved in a separate messages.attachments.get request", is passed over with its own parts, whichever of the two marks it. Child parts are read as the page says they come, for "container MIME message parts, for example multipart/*". The first part whose `mimeType` is `text/plain` and whose data decodes is the body. With none, the first `text/html` whose data decodes is the body, turned into text. A part whose data does not decode takes no one's place: a later part of its type can be the body. With neither, the body is empty, and the mail is still read.
    - **Bytes to text.** A part's data is "The body data of a MIME message part as a base64url encoded string"; data that is not base64url is passed over. Base64url is read exactly: its letters, then no padding or exactly the `=` its length calls for. A letter outside the set, a length no bytes can have, or padding too long, too short or in the middle, such as `SGVsbG8==`, is not base64url. Its bytes become text by the `charset` parameter of that part's own `Content-Type` header, through the runtime's own `TextDecoder`, or as UTF-8 when it names none or the runtime does not know the name. A byte that does not fit becomes the replacement character. Windows line endings become plain ones. Nothing else is undone.
    - **HTML to text.** One pass over the page, with no pattern that can go back over what it read, every search moving forward only. A tag ends at the first `>` outside a quoted attribute value: a `"` or `'` that is the first character after `=`, spaces aside, opens a value, and inside it `>` is an ordinary character until the same quote closes it, as the HTML standard's "Attribute value (double-quoted) state" reads. A quote that never closes ends the tag at the end of the page, and the rest is dropped. The contents of `script`, `style` and `head` end at `</` and the tag's name only when the next character is a tab, a line feed, a form feed, a space, `/` or `>`, or the page ends, as the standard's "appropriate end tag" is; any other match is passed over and the search goes on. Comments, and those contents, are dropped; `br`, `p`, `div`, `li`, `tr`, `h1` to `h6`, `hr`, `table` and `blockquote` become a line break; every other tag is removed; `&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;`, `&nbsp;` and numeric entities are decoded, and any other is left as written; runs of spaces become one, each line is trimmed, and at most one blank line is left in a row. It is tags removed and a few made into line breaks, not a rendering of the page, and nothing is promised about how a particular mail reads.
    - **The cut.** The body is cut at 6,000 characters, counted as JavaScript counts a string's length, one fewer when the cut would split a surrogate pair. Nothing is added.
    - **A message too large.** Its sender and subject come from the `metadata` answer, and its body is Gmail's snippet, with the same entities decoded and the same cut, or empty when Gmail gave none.
12. **Where to open the original.** An open mailbox's `original(id)` is `https://mail.google.com/mail/?authuser=<the mailbox's address>#all/<Gmail's ID for the message>`, built in `originalAddress` from the account row's address, as Google last gave it, and the message's ID, only when that ID is of the form step 8 requires; otherwise it is null. Nothing of a mail goes into it. No page of Gmail's gives this form: see Open.

This slice adds no write. The requests write nothing. What another part records from them is guarded as that part's table of writes says: [sources](../sources/CONTEXT.md)' `source_open` guards its gone mark with `stillConnected`, as step 7 says, and a sort's hand-over, which [sorting](../sorting/CONTEXT.md) lands, rests on `stillWaitingThese`, so a message recorded while it was read is never handed over.

### Outputs

- One message's words, read through an open mailbox
- Where to open one message in Gmail's own web mail

### Check

`npm test` passes, and each hard rule below has a test that fails when the rule is broken. The tests in `test/words.test.ts` run the real Gmail client against the pretend Gmail, which answers a message in the `full` format as Google's pages describe: its top-level headers, its parts in a `multipart/mixed`, and an attachment whose file name carries a marker and whose data is not in the answer, with more than was asked for beside it.

| Check | Test |
| --- | --- |
| The body's rule, with the expected text written in the test: plain text only; plain text and HTML; HTML only; neither; ISO-8859-1, named by the part; longer than 6,000; a cut that would split a pair; a sender and a subject over 500; Windows line endings; a `>` inside a quoted attribute value; a quote that never closes; a closing tag of `script`, `style` or `head` that only begins like one | `test/words.test.ts`: "the body's rule" |
| A part with 10,000 children has only the children the walk can look at taken up | `test/words.test.ts`: "a part with ten thousand children" |
| The rule holds in the runtime: the same shapes read by the running program | [sources](../sources/CONTEXT.md)' `test/read-ways.test.ts`: "the body's rule holds inside the runtime" |
| A message too large is not parsed, and is read from its two headers and the snippet; a snippet left out is an empty body; that second answer over 64 KB is not reachable, never an empty mail; an answer of 256 KB is read and one byte more is too large | `test/words.test.ts`: "a message too large to read whole" |
| A refusal over its limit is read by its status and its wait: a 404 is gone, or too old for the history; a 429 is rate limited with its wait; a 400 with a page token is refused; a 401, a 403, a 500 and a 503 are not reachable; only a good answer in the `full` format is too large | `test/google.test.ts`: "what Gmail's refusals mean" |
| The two requests are exactly as written in the test, never one for an attachment; an answer with more than was asked hands on the three words only; an ID that would make another address is refused before anything is sent | `test/words.test.ts`: "a full read asks exactly this of Gmail" |
| Only the ID is required, and another is not reachable; a 404 is gone for both requests; the walk stops at its bounds; an attachment's part, its own parts with it, whether a file name or an attachment ID marks it, and data that is not base64url, padding read exactly, are passed over; data that does not decode leaves the place to a later plain or HTML part | `test/words.test.ts`: "of a full answer only the ID is required" |
| The address to open is built from the mailbox's address and Gmail's ID only | [sources](../sources/CONTEXT.md)' `test/read.test.ts`: "source_open: the address" |

## Piece two, slice 1: requests for the Mail tab, alone or in a bundle (in review)

This slice adds the requests to Gmail that [sources](../sources/CONTEXT.md)' reads for the Mail tab make, and a way to send up to 50 of them as one request. It needs no new permission: piece one's read-only permission covers every one of them, as each method's page lists `gmail.readonly` among its scopes. It changes none of the requests before it.

### Inputs

- Working: `src/google.ts`, `src/mail-words.ts`, `src/connections.ts`

### Process

13. **Seven more requests to Gmail**, by GET, written in `gmailAddress` beside the others and sent through `askGoogle`. Every request asks for only the fields it reads, which Google's [page on performance](https://developers.google.com/workspace/gmail/api/guides/performance) says works "with any request that returns response data". Nothing is built from a value not of its form: a conversation's or message's ID is letters, digits, dashes and underscores; a label's ID the same, at most 100; at most two labels; search words at most 1,000 characters with no control character; a page token printable with no space; a page size from 1 to 50. Each is quoted from its own page, read on 2026-11-30:
    - **One page of conversations**, [`threads.list`](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.threads/list): `labelIds`, which "Only return threads with labels that match all of the specified label IDs"; `q`, which "Supports the same query format as the Gmail search box"; `includeSpamTrash`, always sent, because the page does not state its default; `maxResults`, which "defaults to 100. The maximum allowed value for this field is 500", sent as 1 to 50; and `pageToken`. Each conversation's ID, change number and snippet. The page says "each thread resource does not contain a list of messages", and calls `resultSizeEstimate` the "Estimated total number of results".
    - **Gmail's estimate** of how many conversations match: the same request with `maxResults=1`, asking only for `resultSizeEstimate`.
    - **One conversation's messages by their headers**, [`threads.get`](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.threads/get) with `format=metadata` and `metadataHeaders` From, Reply-To, To, Cc, Subject and Date: "When given and format is METADATA, only include headers specified". [Format](https://developers.google.com/workspace/gmail/api/reference/rest/v1/Format): `metadata` "Returns only email message ID, labels, and email headers". [The thread](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.threads): its `historyId` is "The ID of the last history record that modified this thread".
    - **One message read whole**, [`messages.get`](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/get) with `format=full`: "Returns the full email message data with body content parsed in the payload field". Its answer is read up to 1 MB (a proposal).
    - **The labels**, [`labels.list`](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.labels/list): "each label resource only contains an id, name, messageListVisibility, labelListVisibility, and type. The labels.get method can fetch additional label details."
    - **One label's counts**, [`labels.get`](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.labels/get): [the label](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.labels) has `threadsTotal`, "The total number of threads with the label", and `threadsUnread`, "The number of unread threads with the label". `labelHide` is "Do not show the label in the label list".
    - **What changed since a history ID**, [`history.list`](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.history/list) of its four types with `maxResults=500`, "The maximum allowed value", asking for the thread of each changed message and the labels of each label change, and the mailbox's `historyId`, "The ID of the mailbox's current history record". The page says "Any messages contained in the response will typically only have id and threadId fields populated."
14. **What each answer is handed on as.** Only these fields, each checked for its form, and nothing else of Gmail's answer:
    - A page: each conversation's ID, its change number or none, and its snippet with entities decoded, cut at 300 characters; an entry whose ID is not of its form is passed over.
    - A conversation: each message's ID, labels, its time (the internal date when Gmail gives one, which the `metadata` format does not promise, else the Date header read as step 8 reads it, else none), snippet, and its From, Reply-To, To, Cc, Subject and Date headers, each cut at 1,000 characters, by the [message](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages)'s top-level headers, which "will contain the standard RFC 2822 email headers such as To, From, and Subject".
    - A message read whole, by `readingOf` in `src/mail-words.ts`, with the walk of step 11:
      - Its headers.
      - Its text: the first plain part, else the start of the first HTML part, up to 262,144 letters of its data, turned into text by step 11's rule; `text_cut` says when the HTML was longer.
      - Its first HTML part as Gmail sent it, base64url, with the character set the part names, not decoded, because decoding a large page is most of the processing of reading it (see Open). [MessagePartBody](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages.attachments): `data` is "The body data of a MIME message part as a base64url encoded string".
      - Each attachment by its name, type and size only. The `body` answer the Mail tab reads (`ReadingWithParts`) also gives each one's `part`, the part ID `readAttachment` takes, or null when the walk of step 3 finds none at its place. A part with a `filename`, which the message's page says is "Only present if this message part represents an attachment", is an attachment. A part with an `attachmentId` and no name, such as a picture sent inside the mail, is passed over. Reading a message never asks for an attachment: only `readAttachment` does ([Mail slice 4](#mail-slice-4-reading-one-attachment-local-candidate)).
    - The labels: each label's ID, name, `system` or `user`, and whether it is shown. No page states how long a name may be, so none is dropped for its length; it is cut at 500 characters (a proposal).
    - A label's counts: two whole numbers, or none.
    - The changes: the IDs of the conversations changed, the labels added or removed, and `unplaced` when any change named no thread.
    - A refusal is read as step 8 says. A 404 for a conversation, a message or a label is `gone`. A 404 for the changes is `too_old`, which the [sync guide](https://developers.google.com/workspace/gmail/api/guides/sync) explains: "If the startHistoryId supplied by your client is outside the available range of history records, the Gmail API returns an HTTP 404 error response. In this case, your client must perform a full sync." A 400 with a page token is `page_refused`. A good page over 64 KB, or changes over 256 KB, is `too_large_page`. A message over 1 MB is `too_large`.
15. **A bundle**, `batch(bearer, requests)`, and an open mailbox's `askAll`, as [Gmail's page on bundles](https://developers.google.com/workspace/gmail/api/guides/batch) describes one:
    - **Address.** It is sent by POST to `https://gmail.googleapis.com/batch`, fixed in code. That address is the discovery document's `"batchPath": "batch"` on its `rootUrl`, `https://gmail.googleapis.com/` ([discovery document](https://gmail.googleapis.com/$discovery/rest?version=v1)); the page itself says "The default path is /batch/api_name/api_version".
    - **Size.** At most 50 requests: the page says "We recommend sending batches of no more than 50 requests", and [the page on errors](https://developers.google.com/workspace/gmail/api/guides/handle-errors) "Don't send batches larger than 50 requests". More than 50 are not sent, and each is `refused_address`.
    - **What each part holds.** Each request is a part, by GET, holding the path of its own address only, because "full URLs are not allowed in batch requests", and a `Content-ID` of `<p` and its number `>`. A request whose address would not be on Gmail's is left out and is `refused_address`.
    - **Sign-in.** The one short-lived sign-in goes on the bundle alone: "If you provide an Authorization header for the outer request, then that header applies to all of the individual calls".
    - **Reading the answer.** It is read up to 1 MB. Each part of it is matched to its request by its `Content-ID` alone, which the page says is "the original value preceded by the string response-", and never by its place, though the page says the parts come "in the same order as the requests".
    - **Each part on its own.** Each part is read as that request's answer would be alone, with that request's size limit and its own `Retry-After`. A request no part names is `not_reachable`.
    - **An answer that is not clear is never taken.** Which requests each part names is found first, from the raw part, before anything else of it is read: every `Content-ID` in its head, which is the part up to its first blank line, or the whole part when it has none. A request is clear only when exactly one part names it, that part names no other, and it then reads whole: `Content-Type: application/http`, a blank line after its headers, and a status line. Every other request a part names has no answer that can be told for certain, whatever any part naming it says, and a part that names no request changes nothing for the others. A read is then `not_reachable`, and is read again later, as the reads already were for a part that could not be read: the reads take the same rule. A change is `change_unclear`: it is never taken as done. A request named by one clear part keeps its own answer beside them.
    - **A refusal of the whole bundle.** It means the same for every request it carried: 429, or 403 with a rate reason, is `rate_limited`; 403 with `domainPolicy` is `domain_policy`; anything else, a 404 included, is `not_reachable`, never `gone`.
    - **An answer over its limit.** A good answer over 1 MB is not read, and each request is `ask_alone`.
    - **Cost.** The page says "A set of n requests batched together counts toward your usage limit as n requests, not as one request", so a bundle saves requests from the Worker, not Gmail's quota.
16. **The pretend Gmail** answers the new requests from the same invented mailboxes, as the pages say Gmail does:
    - **Conversations.** A conversation has the labels of any of its messages, as the [page on labels](https://developers.google.com/workspace/gmail/api/guides/labels) says: "you get a list of labels that exist on any message within the thread". Its change number is the newest record that changed any of its messages.
    - **Search words.** `category:` is read by the `CATEGORY_` labels, Primary being `CATEGORY_PERSONAL` or none. `is:unread`, `from:`, a group in braces, any of whose words may match, and plain words are read too. Any other word with a colon is refused.
    - **Labels.** Gmail's own labels and the person's, with their counts.
    - **Bundles.** It answers a bundle part by part. A test can turn the parts round, or leave the thread out of the history's changes.

### Outputs

- Requests for the Mail tab, through an open mailbox, alone or in a bundle

### Check

`npm test` passes, and each hard rule below has a test that fails when the rule is broken.

| Hard rule | Test |
| --- | --- |
| Each new request is exactly as written in the test, always says whether Spam and Trash are in, and nothing is built from a value not of its form | `test/mail-tab.test.ts`: "each of the Mail tab's requests" |
| A bundle goes to its one fixed address by POST with one Authorization, the path of each request only, a Content-ID for each, nothing followed elsewhere; a request not of its form is left out; more than 50 are not sent | `test/mail-tab.test.ts`: "a bundle goes to its one fixed address" |
| The answers inside are matched by Content-ID, each read as its own request's: a conversation, a wait, gone, and one naming no request is not reachable | `test/mail-tab.test.ts`: "the answers inside a bundle are read by their Content-ID"; [sources](../sources/CONTEXT.md)' `test/mail-read.test.ts`: "answers inside a bundle are matched" |
| A bundle refused as a whole means the same for each request, and its 404 is never gone | `test/mail-tab.test.ts`: "a bundle refused as a whole" |
| A bundle's answer over 1 MB is to be asked alone; a part over its own request's limit is read as that request's would be | `test/mail-tab.test.ts`: "a bundle's answer over its limit" |
| Boundaries and parts not of their form are not read; a request named twice, by a part that cannot be read, or by one not `application/http` is unclear, and one clear part beside them is read | `test/mail-tab.test.ts`: "boundaries and parts not of their form"; [sources](../sources/CONTEXT.md)' `test/mail-change.test.ts`: "an answer inside a bundle that is not clear is never done" |
| A message read whole: its headers, its plain text, else the start of its HTML as text with `text_cut`, its HTML as Gmail sent it with its character set, and its attachments by name only | `test/mail-tab.test.ts`: "a message read whole for the Mail tab" |

## Piece two, slice 2: the permission to organise mail, and the three changes (in review)

This slice asks Google for the permission to organise mail, keeps whether each mailbox's sign-in has it, and adds the three requests [sources](../sources/CONTEXT.md)' `mail_change` makes ([issue 71](https://github.com/diligent-communications/diligent-communications/issues/71)). Organising mail cannot permanently delete it.

### Inputs

- Working: `src/connections.ts`, `src/google.ts`, `src/operations.ts`
- Working: `test/never-delete.test.ts`, `test/helpers/pretend-gmail.ts`

### Process

17. **The permission.** Start asks for `openid`, `email` and `https://www.googleapis.com/auth/gmail.modify` in place of `gmail.readonly`, and nothing else. Google's [page on Gmail's permissions](https://developers.google.com/workspace/gmail/api/auth/scopes) says of it: "Read, compose, and send emails from your Gmail account. This scope does not allow immediate, permanent deletion of threads and messages". The notice and start's answer say that Diligent sends a draft only when the owner asks it to, and never permanently deletes sent or received mail. The owner's Discard permanently deletes only an unsent draft. Every earlier read's page lists `gmail.modify` among its scopes beside `gmail.readonly`.
    - **What was granted.** Google's [page on web sign-ins](https://developers.google.com/identity/protocols/oauth2/web-server) says "users may not grant your app access to all of them. Your app must verify which scopes were actually granted", and of the answer's `scope`: "The scopes of access granted by the access_token expressed as a list of space-delimited, case-sensitive strings." Finish connects when that list holds `gmail.modify` or `gmail.readonly`, and is `refused` when it holds neither, as before.
    - **`can_change`.** The account row gains a column, `can_change`, 1 when the list held `gmail.modify` and 0 otherwise, written by every finish that connects, a sign-in again included. So a mailbox signed in again granting less reads only again.
    - **An install made before this slice.** Its database has no such column. As every part's tables are, it gains it in its own start-up steps: the next request to the install opens the store, which applies the new step, `ALTER TABLE connections_accounts ADD COLUMN can_change INTEGER NOT NULL DEFAULT 0`, in one batch with its record, and every row there is, connected or not, takes 0. Such a mailbox reads as before, because `gmail.readonly` covers every read; changing it answers `needs_wider_permission` until the person signs it in again from Mailboxes, and allows the wider permission on Google's page.
    - **What the screen is told.** `account_list` gives each account `can_change`, true when its last sign-in was granted `gmail.modify`, so the screen offers no change for a mailbox signed in only to read and sends nothing for it.
    - **`readOnly(account)`**, in the seam: true when the account is connected and `can_change` is 0; false when it is connected and may change, or is not connected, so that opening it says what it is; null when the install has no such account. One query, and no request to Google.
18. **Three more requests to Gmail**, written in `gmailAddress` beside the others and sent through `askGoogle`, each on one whole conversation by its ID, of the form step 13 requires, each asking only for `fields=id,historyId`. Organising mail uses POST and the existing reads use GET.
    - **[`threads.modify`](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.threads/modify)**: "Modifies the labels applied to the thread. This applies to all messages in the thread." Its body is `{"addLabelIds": [...], "removeLabelIds": [...]}` as JSON. At least one label, each of a label's ID's form, and at most 100 each way: "You can add up to 100 labels with each update", and the same of removing.
    - **[`threads.trash`](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.threads/trash)**: "Moves the specified thread to the trash. Any messages that belong to the thread are also moved to the trash." **[`threads.untrash`](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.threads/untrash)**: "Removes the specified thread from the trash. Any messages that belong to the thread are also removed from the trash." Both: "The request body must be empty."
    - **Their answers.** Each page says "If successful, the response body contains an instance of Thread." It is `changed` only when its `id` is the conversation asked for; its `historyId` is handed on when of its form. A 404 is `gone`, as for the reads. A 400 is `change_refused`. Anything else is read as step 8 says.
    - **In a bundle.** A part of a bundle carries its method, `POST`, and, for `modify`, `Content-Type: application/json` and its body after a blank line, as [Gmail's page on bundles](https://developers.google.com/workspace/gmail/api/guides/batch) shows a part with a body. Everything else of step 15 is as before.
19. **Sent and received mail cannot be permanently deleted.** Gmail's [`threads.delete`](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.threads/delete), [`messages.delete`](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/delete) and [`messages.batchDelete`](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/batchDelete) each require `https://mail.google.com/`. Diligent never asks for it and has no request kind for any of them. The only DELETE is the owner's Discard, sent alone for one unsent draft by draft ID.
20. **The pretend Gmail** makes the three changes on every message of the conversation, each change a record of its history, as the pages say, answers with the conversation's ID and change number, answers 404 for a conversation with no message, and 400 for a label the mailbox does not have. The pretend Google grants all that is asked unless a test says what to grant.

### Outputs

- The permission to organise mail, and whether each mailbox has it
- Three changes through an open mailbox, alone or in a bundle

### Check

`npm test` passes, and each hard rule below has a test that fails when the rule is broken.

| Hard rule | Test |
| --- | --- |
| Start asks for exactly `openid`, `email` and `gmail.modify`, and explains what the owner can discard | `test/connect.test.ts`: "a connection starts with an address" |
| No route or permission can permanently delete sent or received mail. The pretend Gmail refuses every DELETE outside the single-draft endpoint and every bundled DELETE | `test/never-delete.test.ts` |
| `can_change` is 1 only when `gmail.modify` was granted, and every finish rewrites it | [sources](../sources/CONTEXT.md)' `test/mail-change.test.ts`: "a mailbox signed in only to read" |
| A database made before this slice gains the column on its next request, every row at 0: it reads, and a change answers `needs_wider_permission` until a sign-in again | [sources](../sources/CONTEXT.md)' `test/mail-change-ways.test.ts`: "a database made before mail could be changed" |
| Each change asks Gmail exactly this, by POST, with its body; one alone, more in a bundle | [sources](../sources/CONTEXT.md)' `test/mail-change.test.ts`: "each change moves its labels", "50 conversations are changed in one bundle" |
| A change's 404 is gone, its 400 refused, and its rate limits and policy read as before | [sources](../sources/CONTEXT.md)' `test/mail-change.test.ts`: "each conversation says what came of it", "a label deleted in Gmail" |

### Open

- **Not tried against Google.** The trial must confirm that Google's answer lists `gmail.modify` when it is granted, and what its page shows the person, which may differ from the scope page's words.
- **The owner's existing mailboxes** read as before after the upgrade and change nothing until each is signed in again: [the set-up guide](../../guides/set-up.md#3-a-google-set-up-for-each-mailbox-the-walks-second-step) says how.
- **Whether a Personal mode set-up needs the permission added** on its Data Access page is not settled by Google's pages, which the set-up guide quotes. The console was not seen: it needs the owner's sign-in.
- **Sending.** Google's page says `gmail.modify` can also compose and send. Diligent's one request that sends names a draft Gmail holds by its ID: see [mail slice 3](#mail-slice-3-the-send-and-the-sent-search-in-review).
- **A renewal's own `scope`** is not read: `can_change` is what the last finish was granted. A permission the person takes back on Google's page leaves `can_change` as it was; what follows is what renewing the sign-in, or Gmail, then answers.

## Mail slice 3: unsent drafts (complete)

### Inputs

- Working: `src/google.ts`, `src/connections.ts`, `src/mail-words.ts`, `src/draft-view.ts`
- Working: `test/helpers/pretend-gmail.ts`, `test/never-delete.test.ts`

### Process

1. `openMailbox(account, 'change')` refuses a read-only connected row before renewal, from the very row the renewal would use. It returns the mailbox's address and the existing connection-version check. Effects asks only through this open mailbox. The draft calls use `askGoogle`, the existing 10-second request and read budget, manual redirect refusal and one fixed origin. Draft requests go singly. The raw input is bounded at 786,432 base64url characters. Draft metadata and write answers have the existing 65,536-byte cap and a full draft has the existing 1,048,576-byte mail body cap.
2. The client asks only for known IDs and shapes. Create and replace send `message.raw` and, for a reply, `message.threadId`. The draft's returned message ID is its version. A full read extracts the recipient and subject headers and text from the message payload. For an agent, a successful full draft response has a 2,097,152-byte cap before decoding, and the 1,048,576-byte body cap applies to the view after reducing Bcc headers to whether they have a value. Either cap ends the read with `too_large`. A missing entity is `gone`; a timeout, nonmatching ID, unreadable answer or unexplained error is `not_reachable`. The usual rate-limit, redirect and domain-policy results apply. A write's 400 is a refusal without Google's words. Discard accepts an empty JSON success or 204, and asks only by draft ID.

   A full read gives `can_send` from the same bounded Message-ID rule as the send's metadata reader. For editing and replacement, effects provides the body check alongside its builder. Connections passes the parsed payload to that check and hands on its plain text and `can_edit` when the body matches. The same full read gives the version, conversation, `In-Reply-To`, `References` and subject used for a replacement. The [draft get method](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts/get) takes a format with no header name filter. The send reader's four facts stay as defined in step 5 of Send once. The bounded draft list asks for just draft, message and conversation IDs. Its one-page join and limits are in [sources](../sources/CONTEXT.md#piece-two-slice-1-reading-mail-for-the-mail-tab-in-review).

   A full draft read also hands Effects the `X-Diligent-Reply-Attempt` header when present. The recovery check uses it as positive evidence for guarded first saves. Its value stays inside the Mail boundary and is absent from `draft_get` answers. The send and draft list reads do not use it.

Gmail facts checked 2026-12-01:

| What the client uses | Current wording and where it is stated |
| --- | --- |
| How to represent the draft message | “The Gmail API requires MIME email messages compliant with RFC 2822 and encoded as base64URL strings.” [Create and send email messages](https://developers.google.com/workspace/gmail/api/guides/sending). The draft guide says “`messages.raw`” and its request example uses `message.raw`. [Draft guide](https://developers.google.com/workspace/gmail/api/guides/drafts) |
| Create and replace | “`POST https://gmail.googleapis.com/gmail/v1/users/{userId}/drafts`” and “`PUT https://gmail.googleapis.com/gmail/v1/users/{userId}/drafts/{id}`”. The success body “contains an instance of `Draft`”. [Create](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts/create), [update](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts/update) |
| Version and discard boundary | The container “provides a stable ID because the underlying message IDs change every time the message is replaced”. After a send “the draft is automatically deleted” and the guide describes a separate new message in Sent. [Draft guide](https://developers.google.com/workspace/gmail/api/guides/drafts) |
| Read the draft or its version | “Gets the specified draft.” [Get draft](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts/get). Minimal “Returns only email message ID and labels”; full returns “body content parsed in the `payload` field”. [Format](https://developers.google.com/workspace/gmail/api/reference/rest/v1/Format) |
| Read the parent headers | “When given and format is `METADATA`, only include headers specified.” [Get message](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/get) |
| Join the requested conversation | “The requested `threadId` must be specified” on the message within the draft and “The `Subject` headers must match.” [Message resource](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages). “The `References` and `In-Reply-To` headers must be set in compliance with the RFC 2822 standard.” [Threads](https://developers.google.com/workspace/gmail/api/guides/threads) |
| Discard one draft | “Immediately and permanently deletes the specified draft. Does not simply trash it.” A successful body is “an empty JSON object”. [Delete draft](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts/delete) |
| Scope and refusal | Each method above lists `https://www.googleapis.com/auth/gmail.modify` in “Authorization scopes”. Google says of 404, “The requested resource couldn't be found.” [Errors](https://developers.google.com/workspace/gmail/api/guides/handle-errors) |

### Outputs

- Draft and parent-header requests through an open mailbox

### Check

[Effects](../effects/CONTEXT.md)' `test/drafts.test.ts` checks methods, URLs, headers, versions, responses, redirects, timeout and limits through the client. `test/never-delete.test.ts` checks that only Discard has a DELETE.

### Open

- The [format page](https://developers.google.com/workspace/gmail/api/reference/rest/v1/Format) does not promise a `threadId` for metadata or minimal. A parent without it cannot prove it is in the requested conversation and is refused. Save and read only report a conversation if Gmail supplies one. MIME and the partial response masks have been exercised against pretend Gmail. Google has not been asked in this slice.
- Gmail's update page documents no conditional version option. The live version check and update are two requests. The package that formats the message does not provide a Gmail client or change that boundary.

## Mail slice 3: the send and the Sent search (in review)

### Inputs

- Working: `src/google.ts`
- Working: `test/helpers/pretend-gmail.ts`, `test/never-delete.test.ts`

### Process

3. **Send and evidence requests**, written in `gmailAddress` beside the others. Each goes alone through `askGoogle`, to Gmail's one address, with the client's one wait of 10 seconds, its refusal of a redirect and the 65,536-byte cap on an answer. None can go in a bundle: a bundle takes no draft request.
   - **The send**, `draft_send`: a POST to `drafts/send`, Gmail's metadata address for the call and never its upload address. Its body is `{"id": "<the draft's ID>"}` and nothing else, built in one place from an ID of the form every draft request requires. It asks only for `fields=id,threadId`. This is the one request Diligent has that makes mail leave. There is no `messages.send`, no send that carries a message, no upload and no mail transport.
   - **A draft by its headers**, `draft_get` in the `metadata` format. Gmail's page for the call takes no list of header names, so the answer holds every header of the draft and no body. Of them the client hands on four facts and nothing else: whether a To, a Cc and a Bcc header hold anything, in any header of that name, and the draft's Message-ID when it is of Gmail's form, or none. No address, no subject and no other header value leaves the client.
   - **The Sent search**, `sent_find`: a GET of `messages` with `q=rfc822msgid:<the Message-ID>`, `labelIds=SENT`, `includeSpamTrash=true`, `maxResults=2` and `fields=messages(id,threadId),nextPageToken,resultSizeEstimate`. The address accepts a Gmail-form Message-ID or the Diligent-form UUID kept on an older claim. `URLSearchParams.set` takes the raw query and serializes literal `+` and `=` as `%2B` and `%3D`. A test checks the wire query and that the pretend Gmail receives the original `q` and finds the mail. The label keeps a draft's own copy, which carries the same Message-ID, out of the answer. Trash is included because a sent mail moved to Trash was still sent. Two are asked for so that more than one match can be told from exactly one. Two is a maximum, not a promise that the page is the whole search, so Gmail's token for a next page is asked for too.
   - **A sent message's header**, `sent_header`: a GET of `messages/{id}` in `metadata` format, filtered to `Message-ID`, with `fields=id,payload/headers`. It gives only the result of comparing that header with the claim's ID. The trial asks after a send has closed from Gmail's answer.
4. **What the send's answer is handed on as**, read by its status and its body and nothing guessed. `draft_sent`, with the message's ID and its conversation's when of their form, is a 200 whose body has an ID of Gmail's form. A refusal is one of the four statuses Gmail's page on errors lists for a request it did not carry out, 400, 401, 403 or 429, and only with a body that reads as Gmail's own error naming that same status: `rate_limited`, with the wait asked for, for a 429 or a 403 that names a rate limit; `domain_policy` for a 403 that names the organisation's policy; `send_refused` for any other. `gone` is a 404 whose body reads so: the draft is not there. `send_unknown` is everything else: no answer inside the wait, a redirect, a 5xx, any status the page does not list, a listed status whose body does not read or names another status, and a 200 that does not read or is over the cap. An answer to a send is never handed on as `not_reachable` or `refused_address`, which for other requests mean nothing changed. A send whose draft ID is not of its form is `refused_address`, and is not sent.
5. **What the search is handed on as.** `sent_found` with the messages on the page, none, one or two, each by its ID and conversation, and `more`, which is true when Gmail gave a token for a next page. The token itself is not handed on and no next page is asked for: a page with more to come is not the whole search, and [effects](../effects/CONTEXT.md) treats it as no evidence. None found is an object whose `resultSizeEstimate` is the number 0, with no `nextPageToken`, and with either no `messages` member or `messages: []`. The list page calls `resultSizeEstimate` “Estimated total number of results.”, an `integer (uint32 format)`, and shows no sample of an empty answer. An empty string in `nextPageToken` is a continuation. An object with no `resultSizeEstimate`, an estimate above 0 and no messages, an empty object, or an object with an `error` member is not none. A result that lists messages is read from that list, whatever the estimate says. The search uses its own entry check, apart from the general listing reader: each entry must carry both `id` and `threadId` as strings of Gmail's ID form. A list that is `null` or is not a list, a token that is not text, and an entry with a missing, `null`, non-string or malformed `id` or `threadId` each make the answer `not_reachable`: it is neither a mail found nor none.
6. **The pretend Gmail** replaces the submitted Message-ID on every draft create and update. It sends a draft as the pages say: the draft leaves Drafts, a new message with a new ID and the label `SENT` carries the draft's headers, and the answer is that message. Tests can switch the sent header to a different Gmail-form ID. A draft it does not have is answered 404. It refuses to answer, so the test that caused it fails, a send whose body holds anything but a draft's ID, a POST to `messages/send`, `messages/import` or `messages`, and any upload address. Its message search reads `rfc822msgid:` and finds every message with that Message-ID, a draft's own copy included, unless `labelIds` narrows it. A test can have it do what was asked and then give no answer inside the wait, or hold a request and do it when the test says, whether or not its caller has given up, so a send can be applied before or after a delete of the same draft.

Gmail facts checked 2026-12-01:

| What the client uses | Current wording and where it is stated |
| --- | --- |
| Send an existing draft | “Sends the specified, existing draft to the recipients in the `To`, `Cc`, and `Bcc` headers.” “Metadata URI, for metadata-only requests: `POST https://gmail.googleapis.com/gmail/v1/users/{userId}/drafts/send`”. “The request body contains an instance of `Draft`.” “If successful, the response body contains an instance of `Message`.” [Send draft](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts/send) |
| Send it as it is, by its ID | “When sending a draft, you can send it as-is, or you can provide updates in the send request.” [Draft guide](https://developers.google.com/workspace/gmail/api/guides/drafts). The resource's `id` is “The immutable ID of the draft.” [Draft resource](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts) |
| Read a draft's headers | `format`: “The format to return the draft in.” [Get draft](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts/get). `metadata`: “Returns only email message ID, labels, and email headers.” [Format](https://developers.google.com/workspace/gmail/api/reference/rest/v1/Format) |
| Search by Message-ID | `q`: “Supports the same query format as the Gmail search box. For example, `"from:someuser@example.com rfc822msgid:<somemsgid@example.com> is:unread"`.” [List messages](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/list). `rfc822msgid`: “Find emails with a specific message-id header.” [Search help](https://support.google.com/mail/answer/7190) |
| In Sent only | `labelIds[]`: “Only return messages with labels that match all of the specified label IDs.” [List messages](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/list) |
| Trash included | `includeSpamTrash`: “Include messages from `SPAM` and `TRASH` in the results.” [List messages](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/list) |
| What a listing gives | “each message resource contains only an `id` and a `threadId`” [List messages](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/list). On the [Message resource](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages), `id` (`string`) is “The immutable ID of the message.” and `threadId` (`string`) is “The ID of the thread the message belongs to.” |
| How many, and whether there are more | `maxResults`: “Maximum number of messages to return. This field defaults to 100. The maximum allowed value for this field is 500.” `nextPageToken`: “Token to retrieve the next page of results in the list.” The response is shown as `messages`, `nextPageToken` and `resultSizeEstimate`. `resultSizeEstimate`: “Estimated total number of results.”, `integer (uint32 format)`. The page shows no sample of an empty answer. [List messages](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/list) |
| The statuses read as a refusal, and their body | 400: “The server couldn't fulfill the request due to a client error.” 401: “The request contains invalid credentials.” 403: “The server received and understood the request, but the user doesn't have permission to perform the request.” 429: “Too many requests to the API.” Each sample body on the page begins `{ "error": { "code":` with that status, or holds it beside `"errors"`. [Errors](https://developers.google.com/workspace/gmail/api/guides/handle-errors) |
| Scope | The pages of the send, the draft read and the list each name `https://www.googleapis.com/auth/gmail.modify` under “Authorization scopes”. |

### Outputs

- The send of one draft by its ID, and the Sent search, through an open mailbox

### Check

| Hard rule | Test |
| --- | --- |
| The one send request is a POST to `drafts/send` whose body is the draft's ID alone; no other request goes to an address that sends, uploads, imports or inserts, and none but a save carries a message | `test/never-delete.test.ts`: "the one send request names a draft Gmail holds by its ID" |
| One send call exists in app code, asked for in one place in effects; `messages.send`, an upload, an import and a mail transport do not; the only two operations about sending are the owner's | `test/never-delete.test.ts`: "one send call exists in app code". It fails when a second is added |
| The Sent search is a GET for a claim's Message-ID with the label `SENT` and Trash included, and builds no address for any other text | `test/never-delete.test.ts`: "the one send request names a draft Gmail holds by its ID" |
| The pretend Gmail sends by draft ID alone and is never asked for another kind of send | `test/never-delete.test.ts`: "the pretend Gmail sends a draft by its ID alone" |
| Each answer to a send is handed on as step 4 says: a 200, the four listed refusals each with its error body, a 429's wait, a 404, a 5xx, a redirect, no answer, a status the page does not list, and a listed status whose body does not read | [Effects](../effects/CONTEXT.md)' `test/send.test.ts`: "a documented refusal closes the claim as not sent only with whole empty Sent and the same draft still there", "only what Gmail documents as a refusal closes a claim", "a 404 to the send proves only that the draft is gone" |
| A copy of a mail outside Sent is not found by the search, and two matches are handed on as two | [Effects](../effects/CONTEXT.md)' `test/send.test.ts`: "only exactly one mail in Sent with the Message-ID is proof" |
| Of a draft's headers only whether To, Cc and Bcc hold anything, and a Message-ID of Gmail's form, are handed on | [Effects](../effects/CONTEXT.md)' `test/send.test.ts`: "a refusal found by the read of the draft leaves no row behind" |

### Open

- Nothing here has been tried against Gmail. The trial must confirm that the send takes a body of the ID alone and honours `fields`, that a draft's `metadata` answer lists its Bcc header, that the search finds a sent mail by the Message-ID its draft carried, with the angle brackets the method page shows, that a search that finds nothing answers with `resultSizeEstimate` 0 and either no `messages` member or `messages` as an empty array, and no token, and that a refusal's body names its status as the page's samples do. Gmail's search help writes the same search word without the angle brackets.
- No page says that Gmail keeps the Message-ID it is given, or what a send of a draft already sent answers. [Effects](../effects/CONTEXT.md#open-1) says how its rules cope.
- A draft whose headers are over the 65,536-byte cap is not reachable, and so is not sent.

## Mail slice 4: reading one attachment (local candidate)

The provider half of the approved download path ([Mail plan](../../map/target.md), slice 4): one attachment of one message, read from the mailbox that holds it. [Sources](../sources/CONTEXT.md)' `attachment_get` calls it for the person alone, and the [host](../host/CONTEXT.md) hands the letters on as a [file frame](../../contracts/CONTEXT.md#file-frame). No agent tool or tally calls it.

### Inputs

- Working: `src/attachments.ts`, `src/google.ts`, `src/mail-words.ts`, `src/connections.ts`
- Tests: `test/attachments.test.ts`, `test/helpers/pretend-gmail.ts`

### Process

1. **The reference.** A caller names the message by Gmail's ID, of the form step 13 requires of every message request, and the attachment by its part ID. Gmail's [message page](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages) gives `partId` as a string, "The immutable ID of the message part.", with no form, so a part ID is any text up to 200 characters, the bound on every provider ID a caller gives (`SOURCE_LIMITS.provider_id`); the empty text is the message itself. It is only ever compared, whole, with the part IDs in Gmail's answer, and is never put in an address. A message ID not of its form, or a part ID over its bound, is `invalid`, and nothing is sent. The attachment ID Gmail needs is never taken from a caller.
2. **Two requests, each alone**, written in `gmailAddress` with an open mailbox's short-lived sign-in, which the caller never sees. `parts` goes through `askGoogle`; `attachment` through `openLetters`, which makes the request the same way (Gmail's own address only, the sign-in in its header, a redirect refused and not followed, the client's 10-second wait for the answer to begin) and reads any answer but a good one as `askGoogle` would:
   - `parts`: the message in the `full` format, with `fields` naming only each part's ID, file name, type, body size and attachment ID, nested as deep as the walk goes. No header, snippet or text is asked for. Its answer is read up to 256 KB.
   - `attachment`: [`messages.attachments.get`](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages.attachments/get) for that message, by the attachment ID the `parts` answer gave, with `fields=data` and `prettyPrint=false`, so a good answer is `{"data":"<letters>"}`. The page lists `gmail.readonly` among its scopes, so every connection can make it. It carries the size the part gave, which bounds the answer; a part with no size is not reachable, and no file is asked for.
   - The attachment ID is Gmail's own. [MessagePartBody](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages.attachments) gives `attachmentId` as a string, "the ID of an external attachment that can be retrieved in a separate messages.attachments.get request", and the method page's path parameter `id` as a string, "The ID of the attachment.", with no form, so none is imposed. It is sent back as exactly one path segment, escaped with `encodeURIComponent`. An empty ID, or one over 4,096 characters (Diligent's own bound on an address), counts as no ID. An ID of `.` or `..`, which an address reads as a step, or one that cannot be escaped, makes the address refused, and nothing is sent. Every request's address must be exactly the mailbox's address followed by the path written for it, so no value can move, drop or add a part of the path.
3. **Finding the part.** The `parts` answer is walked by the rule `readingOf` names attachments with (step 14): the same parts, in the same order, with the same name, type and size. A part with a file name at the part ID asked is the attachment. None is `gone`; two with one ID is not reachable. A message the mailbox does not hold is a 404, `gone`, so Home can never read Work's file, and no file is asked for. A file the message says is over 25 MB, the limit [Gmail's help](https://support.google.com/mail/answer/6584) gives personal accounts (a proposal), is `too_large` and is not asked for.
4. **The answer, read as it streams.** A 404 or a 400 is `gone`; other refusals read as step 8's, capped at 64 KB. A good answer is never read whole. It becomes `letters`, a stream of [MessagePartBody](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages.attachments)'s `data` letters, unpadded, which reads Gmail's answer one chunk at a time, only when its own reader asks, and checks each chunk as it passes:
   - The opening must be `{"data":"`, with JSON's white space allowed, within 64 bytes. `data` missing, `null`, a number or an object, or another field before it, does not read.
   - Each run of letters must be base64url, ASCII only, with no escape. Padding may come only at the end, and only as much as the length calls for, or none.
   - There are never more letters than the part's size calls for, `length` = ⌈4 × size ÷ 3⌉. The stream fails at the first chunk past that, so a long or endless answer is let go at once.
   - After the closing quote, only `}` and white space, within 64 bytes, then the end. Another field after `data` does not read.
   - The stream closes only when Gmail's answer has ended and all of it read so, with exactly `length` letters. Anything else errors the stream. So does no chunk inside the client's 10-second wait, or the whole answer taking more than 5 minutes (a proposal, enough for 25 MB to a phone on a slow line). Gmail's answer is then let go, and so it is when the reader cancels. A file Gmail put inside its part, with data and no attachment ID, is read by asking for the parts again with their data. It must still be the same name, type and size at that part, and it is handed on the same way.
5. **What is handed on.** `attachment`, with the name, type and size the message gives, `length`, and `letters`. No attachment ID, sign-in or other value of Gmail's is in it. Nothing is stored, logged or counted, and no more of the file than one chunk is held at once. The trial tallies do not count these two requests, because [host](../host/CONTEXT.md)'s list of calls names every call it counts.

### Outputs

- One attachment of a message, read by its part through an open mailbox

`readAttachment(mailbox, message, part)` answers `attachment`, `invalid`, `gone`, `too_large`, `rate_limited`, `domain_policy`, `not_reachable` or `refused_address`.

### Check

| Hard rule | Test |
| --- | --- |
| An attachment is read by its part from the mailbox that holds its message, in exactly two requests that ask for no words; another mailbox, a part that is not a file, and a message not there are gone with no file asked for; an ID not of its form sends nothing; nothing is kept | `test/attachments.test.ts`: "an attachment is read by its part" |
| Refusals read as for a message; a whole answer on one line, laid out, a byte at a time or padded reads; fewer or more letters than the part, `data` missing, null or a number, another field before or after, an escape, a letter outside base64url or ASCII, padding inside or too long, an answer cut short or with more after its end each error the stream | `test/attachments.test.ts`: "Gmail's refusals of an attachment" |
| A file over 25 MB, or with no size, is not asked for; an answer longer than its file errors at the first chunk past it and is let go | `test/attachments.test.ts`: "a file over 25 MB" |
| Gmail's answer is read only as the file is read; no chunk inside the wait errors the stream and lets the answer go; a reader that cancels lets it go, having read no more than it asked for | `test/attachments.test.ts`: "Gmail's answer is read only as fast as the file is" |
| A file inside its part is read from the parts again and must be unchanged; two parts with one ID are not reachable | `test/attachments.test.ts`: "a file Gmail put inside its part" |
| The walk names the same attachments as the Mail tab, in order, keeping Gmail's IDs as given, dots and all, within their bounds | `test/attachments.test.ts`: "the parts walked for attachments" |
| An opaque attachment ID with dots, a slash and other marks is sent back as one escaped path segment; `.`, `..` and text that cannot be escaped are never sent; an empty ID or one over its bound asks for no file | `test/attachments.test.ts`: "an attachment ID Gmail gives is sent back as one escaped part of the path" |

### Open

- Not tried against Gmail. The trial must confirm that nested `fields` cut the `parts` answer as written, that part IDs are as the page describes, that a stale attachment ID answers 400 or 404, and whether attachment IDs change between answers, which this design does not rest on.
- A 25 MB file is about 34 MB of base64url. Read whole, as an earlier candidate did, it held 92 to 103 MB of heap in Node on a PC. Streamed, read to its end in 534 chunks of 64 KB, the heap peaked at about 15 MB, and about 18 MB with buffers, from 8 MB at the start. The processor time stayed 170 to 200 ms, the synthetic answer's own making included. These are Node figures, not Cloudflare's. Cloudflare allows 128 MB per isolate and, on the Free plan, 10 ms of processor time a request. Whether the stream fits either on Cloudflare is measured after a candidate, on a deployed preview, under its own authority.
- The letters are handed on before Gmail's answer has been read to its end. A reader that hands them on as they come, such as a host answering a download, must treat an errored stream as an incomplete file. The host's file frame does: it declares its whole length and adds the answer only after the stream closes as complete, so an errored stream leaves the frame short and no caller saves it.
- Which callers may read a file, how the reference reaches the screen, and how the file is saved belong to the operation: the owner's screen and the command line are the plan's. Whether an agent may read a file at all is the owner's decision, still open; an agent at the reference level reads no file, as for words.

## Calendar: the owner's calendar grant (local candidate)

The connection half of the approved Calendar add ([first-app design](../../map/target.md), item 474): the owner's own grant to add events to one connected account's primary calendar, kept apart from the mailbox's sign-in, and the adapter in `src/calendar.ts` that is its only reader. [Effects](../effects/CONTEXT.md) owns the proposal, the owner's Add and the outcome. Built from source and synthetic tests only: no Google consent, credential or request has been made.

### Inputs

- Working: `src/connections.ts`, `src/calendar.ts`, `src/operations.ts`
- Tests: `test/calendar-grant.test.ts`, `test/calendar.test.ts`, `test/helpers/pretend-google.ts`

### Process

1. **A separate start, at You only.** `account_connect_start` with `grant: calendar` and `account`, and nothing else, starts it: no `label`, `client_id` or `client_secret`. It is the owner's operation, so no agent at any level and no unsigned caller can start one. The account must be one this install has and not disconnected; otherwise `no_google_setup`. It reuses step 5 whole: a one-time value, a PKCE verifier and a nonce, the set-up the account keeps, `access_type=offline` and `prompt=consent`. It asks Google for `openid`, `email` and `https://www.googleapis.com/auth/calendar.events.owned` and nothing else: no Gmail permission, and no `include_granted_scopes`, so it never widens the mailbox's sign-in and a Gmail sign-in never carries the calendar. The purpose is sealed with the verifier in the started connection, so a return cannot change it, and a started connection made before this slice is a mailbox's.
2. **The return.** Google's return goes to the same finish, as step 6 says, and is checked the same way, with three differences. The answer's `scope` must name `calendar.events.owned`: an answer that grants less, or does not say what it granted, keeps nothing, so no calendar grant is ever made from an answer that does not name it. The ID token's `sub` must be the Google account of the account the grant was started for, by Google's lasting ID alone, never by its label or address, and that account must not be disconnected. And it writes only the calendar grant. The mailbox's sign-in, set-up, state, label, address, permission and version are left exactly as they were. A refused return keeps nothing, and only a return that grants uses the value up.
3. **What is kept.** One row in `connections_calendar` per account at most: the calendar's own lasting sign-in and the set-up it was given to, sealed together against that row, the permissions Google's answer named, and its own version. A row is there exactly while a verified grant is. An account connected before this slice has none, so its mailbox works as before and it has no calendar.
4. **Each grant keeps the other.** Signing the mailbox in again, by step 6, never reads or writes the calendar grant, so a verified grant stays, and a renewal handed over before stays good. Granting the calendar again replaces only the calendar's own sign-in and puts its version up. A mailbox that Google's rejection marks `needs-sign-in` keeps its calendar grant, and a calendar grant Google rejects leaves the mailbox as it is.
5. **The seam, `calendarGrants()`**, for the adapter alone. `accounts()` lists, in one query, the accounts with a grant that are not disconnected, with `check(account)`, a write that makes a landing clash unless that is still so. `signIn(account)` renews the calendar's own lasting sign-in, never the mailbox's, each time it is asked:
   - No grant, or the account disconnected: `not_granted`, and nothing is sent to Google.
   - Google rejects the calendar's sign-in (revoked): the grant is erased, at the version read, and the answer is `not_granted`.
   - Google's answer names the permissions it grants, without `calendar.events.owned` (narrowed): the grant is erased the same way, and the answer is `not_granted`. A later renewal that names nothing cannot bring it back.
   - Google's answer names no permissions: unchanged, the grant as it was verified, and nothing is written. An omitted `scope` never takes the grant away.
   - A `scope` that does not read, a set-up refused, Google not reached, an answer that asked to be sent elsewhere, an answer not whole as step 7 asks, or a sealed grant that does not open with this install's key at this row: `not_reachable`, and nothing changes.
   - Otherwise `ready`, with the short-lived sign-in, the permissions, and `stillGranted()`, one query, true only while this grant is still at the version renewed and its account not disconnected. It is handed over only when that holds.
   Erasing a revoked or narrowed grant lands at once, by itself, apart from any operation, as step 7's mark of a rejected sign-in does. It is Diligent's own bookkeeping, with no activity line.
6. **Disconnect** stops the whole account: in the same landing as the mailbox's sign-in, it erases the calendar grant, and says so. Signing the mailbox in again does not bring the calendar back; it is granted again on its own.
7. **The adapter** (`googleCalendar`) takes the grants and a client, and checks before each request that the grant is ready, names `calendar.events.owned` and still holds, as its header says. A refusal it makes before sending anything, for no usable grant or sign-in, or a target or event not of its form, carries `sent: false`, and [Effects](../effects/CONTEXT.md) lets that claim go without reading the calendar. A read only ever answers what Google said: one it cannot make, for no usable grant, another calendar or an ID not of Google's form, is `unknown`, never `missing`. The real entry in [host](../host/CONTEXT.md)'s `worker.ts` is the only code that hands `googleCalendarClient` the runtime's fetch, through `calendarGrants()`; the test entry hands it a pretend Google Calendar instead.
8. **The account list's flag.** `account_list`, and the account in each connect, finish and disconnect answer, carries `can_calendar`: whether the account has a grant and is not disconnected, read with its row. It never carries the grant, its permissions or its sign-in. Mailboxes offers Grant calendar from it, and says when a calendar is granted.

### Writes

| Write | What changes | Rests on | Overlap |
| --- | --- | --- | --- |
| Finish, the calendar | The calendar grant, made or replaced, its version up, and removing the started connection | The started connection; the account still this Google account and not disconnected; the grant absent, or at its version | The mailbox's version is not read, so a mailbox signed in again meanwhile changes nothing here. A disconnect that lands first makes it clash, and it runs again and is refused |
| Disconnect | Also the calendar grant erased | The grant absent, or at its version | A calendar grant that lands first makes it clash, and the disconnect is made again and erases it |
| Revoked or narrowed, in the seam | The calendar grant erased | The grant at the version read | One statement, so a grant made again meanwhile is left as it is |

### Outputs

- The owner's calendar grants, for the calendar adapter alone

`account_connect_finish` answers `connected` with the account as it is, mailbox unchanged and `can_calendar` true, or `refused`. The grant is in no answer, activity line, kept answer or other part's table: an answer carries only the `can_calendar` flag.

### Check

| Hard rule | Test |
| --- | --- |
| The start is the owner's alone, for a connected account, asks for the calendar and nothing of Gmail with the account's own set-up, and changes nothing | `test/calendar-grant.test.ts`: "the calendar grant starts only at You" |
| A grant keeps its own sealed sign-in, leaves the mailbox exactly as it was, and renews with its own lasting sign-in | `test/calendar-grant.test.ts`: "a calendar grant keeps its own sealed sign-in" |
| A Gmail-only account, and one connected before the grant existed, has no calendar and keeps its mail; the adapter sends nothing for it | `test/calendar-grant.test.ts`: "a Gmail-only account, and an account connected before the grant existed" |
| Same-subject reauthorization both ways keeps the other grant | `test/calendar-grant.test.ts`: "same-subject reauthorization both ways" |
| A mailbox needing sign-in keeps its calendar; a revoked calendar sends nothing, is erased and keeps the mailbox | `test/calendar-grant.test.ts`: "a mailbox that needs signing in again keeps its calendar" |
| Declined, narrowed or unstated at the return keeps nothing | `test/calendar-grant.test.ts`: "a declined, narrowed or unstated grant" |
| Another Google account, a used or run-out value, and a disconnect meanwhile keep nothing | `test/calendar-grant.test.ts`: "another Google account, a used or run-out value" |
| An omitted renewal scope keeps the verified grant; a named one without the calendar narrows it, and it stays gone | `test/calendar-grant.test.ts`: "a renewal that omits the permissions keeps the verified grant" |
| Disconnect erases the grant, and signing in again does not restore it | `test/calendar-grant.test.ts`: "disconnect erases the calendar grant" |
| The adapter sends only with the granted account's own sign-in; a sealed grant moved to another account does not open | `test/calendar-grant.test.ts`: "the adapter sends only with the granted account's own sign-in" |
| No other part reads the grant; Effects, the command line and the agent connection hold no sign-in | `test/calendar-grant.test.ts`: "no other part reads the calendar grant" |
| A refusal made before sending says so, and a read that cannot be made is unknown, never missing | `test/calendar.test.ts`: "nothing is sent" cases |
| `account_list` and the connect and disconnect answers carry `can_calendar`: true while granted, kept through a mailbox needing sign-in, false once revoked or disconnected, true again once granted again | `test/calendar-grant.test.ts`: "a mailbox that needs signing in again keeps its calendar", "disconnect erases the calendar grant" |
| Only the real entry hands the real calendar client a way to send, through the grants | `test/google.test.ts`: "only the real entry file hands the real calendar client a way to send" |

### Open

- **Not tried against Google.** The provider check must confirm that a refresh answer names `scope`, what a narrowed grant's answer says, and that a Gmail consent with `prompt=consent` leaves the calendar's lasting sign-in working.

## GitHub issues

The install supplies the fixed name, numeric repository ID and sign-in using the [setup bindings](../../guides/set-up.md#create-github-issues-from-the-brief). The token stays in the adapter.

The adapter reads the configured name to pin its numeric ID to a GraphQL repository node ID. The implemented write first queries the pinned node and checks its name, numeric ID, private visibility and enabled Issues, then immediately sends `createIssue` addressed by that node ID. The only user text in the mutation is the approved title and body. A creation response must identify an issue in that same private repository. An ambiguous response leaves the claim unresolved.

Creation requires an explicit deployment opt-in. Direct submission by a named Act agent additionally requires the optional `GITHUB_ISSUE_DIRECT_AGENT_IDS` deployment binding to list that agent's exact durable 16-hex ID (omitted, blank, or malformed values fail closed to zero agents) and `GITHUB_ISSUE_WORKSPACE_ORIGIN` to specify the server-owned canonical workspace origin (`https://...`, or `http://` only for loopback hosts, with no path, query, fragment, or credentials). A failed or inconclusive final check sends no mutation. GitHub can still change the repository's visibility between the successful check and the mutation. A repository-scoped token limits the credential's access. See [GitHub's mutation inputs](https://docs.github.com/en/graphql/reference/issues#createissueinput).

Receipt resolution and recovery run read-only GraphQL queries by pinned repository node and issue number. They verify private visibility, numeric and node repository IDs, and the canonical GitHub issue URL returned by the current repository. The adapter passes neither provider error bodies nor credentials to the caller.

The issue read for sync walks the issue's assignees, labels and comments by their own cursors, and keeps for each page the collection, its subject, the repository it was read from, the cursor asked and the one returned, whether another page follows, and the entries read. Every page of one walk carries one fresh opaque observation id made by the adapter, never a content hash or a caller value. A page that names another repository is kept as a marker that carries nothing of it, and the walk stops. The shared check decides what a walk is worth, not this adapter.

The same deployment opt-in covers the issue edit and the comment. The edit sends `updateIssue` addressed by the verified issue node, with only the fields the shared check selected. The comment sends `addComment` to that node. Every answer is checked against the pinned repository identity, and no provider error body or token reaches the caller.

## Read-only Google Contacts

### Inputs

- Working: `src/connections.ts`, `src/google-contacts.ts`
- Reference: [Access](../access/CONTEXT.md)

### Process

1. The owner starts `account_connect_start` with `grant: contacts` and its dedicated Google setup. The request uses the existing read-only Contacts scope and a dedicated return path. The initiating owner session and the starting grant generation must still hold when the return lands.
2. Connections step 5 keeps the one separate, sealed grant. `contacts_status` reads its local state. `contacts_disconnect` removes the grant and its pending consent. People suggestions and decisions remain.
3. The reader accepts a bounded page with names and reach values and gives People a page ticket tied to the owner session, grant and expiry. The grant is checked again at landing. A revoked or narrowed grant is erased only while its generation still matches.

### Outputs

- One bounded read-only Google Contacts page

### Check

`../people/test/google-contacts.test.ts` checks the separate grant, access, bounded pages, and revocation with pretend Google. The rollback fixture verifies the grant across a local upgrade and reopen.

## Still to come in piece one (draft)

Draft. The [target map](../../map/target.md#rules-that-belong-to-one-part) is the plan for later work.

### Open

- **Piece two, slice 1, not tried against Gmail.** The trial must confirm:
  - The bundle's address, the discovery document's `batch`, which the guide would write `/batch/gmail/v1`.
  - That `fields` paths such as `messages(id,labelIds,internalDate,snippet,payload/headers)` cut a conversation's answer as written.
  - That a bundle's answer carries each part's `Content-ID` as the page shows.
- **Handing the HTML on undecoded.** A message's HTML is handed on as Gmail sent it, base64url, so the screen, not the Worker, decodes it. Decoding it was most of the processing of reading a large page (see [sources](../sources/CONTEXT.md), under Open). Its character set is the one its part names, as step 11 reads it for text.
- **A large page with no plain part.** Only the start of its HTML, 262,144 letters of base64url, about 190 KB, is turned into text for the text a caller is given; `text_cut` says so.
- Nothing here has been tried against Google itself. The trial must also confirm what slice 4c rests on: the `full` and `metadata` answers as step 10 reads them, and whether a part's data comes free of its transfer encoding, such as quoted-printable, which Google's page does not say. One left in would reach the agent as written.
- The address to open the original (step 12) rests on no page of Gmail's, which give no link form for its web mail. It rests on how Gmail's web mail is commonly linked to. If Gmail does not honour it, the person sees Gmail's own page, in whichever of its accounts the browser picks, perhaps its inbox or its own page saying the message cannot be found, and Diligent cannot tell.
- Google's [page on labels](https://developers.google.com/workspace/gmail/api/guides/labels) names `SPAM`, `TRASH`, `SENT` and `DRAFT`, and not `CHAT`, saying "other reserved label names exist". Mail labelled `CHAT` is still left out by that name, as before.
- The [list request's page](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/list) documents `includeSpamTrash` and does not state its default, so the list sends `false` every time.
- The HTML rule follows the standard's states for quoted attribute values and for the end of `script`, `style` and `head` only. It is not a parser: an unquoted value, a tag inside a comment that a browser would read otherwise, and every other state are read as the rule says, not as a browser does.
- An agent is not told when a body was cut at 6,000 characters, or that a body is Gmail's snippet of a message too large to read whole.
- Google's [page on formats](https://developers.google.com/workspace/gmail/api/reference/rest/v1/Format) does not promise a `snippet` for `metadata`: it names the ID, labels and headers only. So a message too large is read from its headers, and its snippet is used only when Gmail gives one. The pretend Gmail gives one unless a test says, and a test reads one with its headers alone.
- Which character sets the runtime's `TextDecoder` knows on Cloudflare is not checked here. ISO-8859-1 was read on the local runtime. A name it does not know is read as UTF-8.
- Turning a message of up to 256 KB into its words was not timed on Cloudflare, whose free plan allows 10 ms of processor time a request.
- Nothing here has been tried against Google itself, for slices 4a and 4b either. The trial must confirm what rests on Google's pages alone: exactly what Google's answer lists as granted for these three permissions; that its token address takes a PKCE verifier from a web set-up that also has a client secret; that its ID token carries the nonce and the address; and that no request's address is in a deployed install's logs.
- A return is refused when Google's answer lists neither Gmail permission as granted. What else it lists as granted is not checked, because Google may name a permission otherwise than it was asked for.
- Nothing blocks outbound requests from the local runtime or from the test process. The tests give them no outside address: the pretend Google is a function, the real client is tested with a way of sending that never sends, and an install started from the real entry has no key, so it cannot start a connection.
- A connect started from the command line shows no notice. The notice is on the screen only.
- An account whose sign-in will not open, with no key or another key, or whose Google set-up Google refuses, still lists as `connected`: that is its lasting state. The last try of its mail check, which [sources](../sources/CONTEXT.md) keeps, is what says why it could not be checked.
- A disconnect erases Diligent's sign-in and does not tell Google. Google keeps the permission until the person removes it in their Google account, as the notice says.
- If Google's answer to a renewal carries a new lasting sign-in, it is not kept.
- When a return's landing clashes with another change to the same account, the door runs it again, and that sends the code to Google again. Google takes a code once, so that return is refused, and the person starts again.
- The runtime's own tooling keeps Google's return's address, its code and one-time value included: see the [host](../host/CONTEXT.md) contract, under Open.
- The return address is the address the install was reached on at the start. Google needs it to match, character for character, the one given in the person's Google set-up.
- No operation deletes an account row yet.
- Cloudflare's free plan allows 50 outgoing requests, 50 database queries (a batch counts as one) and 10 ms of processor time per request, and its pages do not settle whether the queries are counted with the requests: [sources](../sources/CONTEXT.md) quotes them under Open ([Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [D1 limits](https://developers.cloudflare.com/d1/platform/limits/)). One call of this part's own operations makes at most two requests to Google, the second only when a return's landing clashed, and fewer than 15 queries. What a mail check may make is in [sources](../sources/CONTEXT.md). Sealing and opening one value took about 0.13 ms of processor time in Node on a PC. It was not measured on Cloudflare.
- Counted as characters divided by four, this contract with its references and working files is about 30,300 tokens, above the 8,000-token guide for one read. Without the working files it is about 13,900.
