---
build_step: 1
status: draft
consumes: ["../access/CONTEXT.md", "../app/CONTEXT.md", "../brief/CONTEXT.md", "../connections/CONTEXT.md", "../effects/CONTEXT.md", "../links/CONTEXT.md", "../mcp/CONTEXT.md", "../operations/CONTEXT.md", "../people/CONTEXT.md", "../sorting/CONTEXT.md", "../sources/CONTEXT.md", "../store/CONTEXT.md", "../../contracts/CONTEXT.md#answer", "../../contracts/CONTEXT.md#caller", "../../contracts/CONTEXT.md#reading"]
produces: ["The running program", "The address of each operation, and the session cookie"]
---
# host — The running program

One job: take each request, send it to the right place, and run the schedule.

## What it owns

The routes and the timer.

## What it never does

It never decides a message, a matter or a send. It never keeps a sign-in, and it never runs a database query: it hands the database to [store](../store/CONTEXT.md).

## The running program (complete for slices 1 to 4c)

### Inputs

- Working: `src/worker.ts`, `src/parts.ts`, `src/body.ts`, `src/addresses.ts`, `src/trial-tallies.ts`, `../../wrangler.jsonc`
- Reference: [access](../access/CONTEXT.md)
- Reference: [app](../app/CONTEXT.md)
- Reference: [brief](../brief/CONTEXT.md)
- Reference: [connections](../connections/CONTEXT.md)
- Reference: [effects](../effects/CONTEXT.md)
- Reference: [links](../links/CONTEXT.md)
- Reference: [mcp](../mcp/CONTEXT.md)
- Reference: [operations](../operations/CONTEXT.md)
- Reference: [people](../people/CONTEXT.md)
- Reference: [sorting](../sorting/CONTEXT.md)
- Reference: [sources](../sources/CONTEXT.md)
- Reference: [store](../store/CONTEXT.md)
- Reference: [Answer](../../contracts/CONTEXT.md#answer)
- Reference: [Caller](../../contracts/CONTEXT.md#caller)
- Reference: [Reading](../../contracts/CONTEXT.md#reading)

### Process

The program is one Cloudflare Worker, set up by `wrangler.jsonc` at the repository root. The same code runs on Cloudflare and on Cloudflare's local runtime on a PC, where the database is one local file. It is bound to the database and to two secrets, and to nothing else: the set-up code, and `SIGN_IN_KEY`, the key [connections](../connections/CONTEXT.md) seals outside sign-ins with. Its one trigger wakes it every five minutes, for the schedule (step 9). The parts it is made of, each part's tables and the work behind each operation, are listed once in `src/parts.ts`.

The program is built around what makes a [reader](../../contracts/CONTEXT.md#reading) for each request, from that request's connections: the reader reads a message's words at its source for [sorting](../sorting/CONTEXT.md). `program(readerFor, google)` in `src/worker.ts` builds it, and `partsWork` in `src/parts.ts` gives each run of sorting's work a pass of that reader's own, so every pass and every tool call of a request spends the request's one budget, and the file's own export, which is the entry the settings file names, is `program(gmailReader, googleSignIn(...))`: the Gmail reader of [sources](../sources/CONTEXT.md), which reads through [connections](../connections/CONTEXT.md). It is also built around one way to reach Google, its sign-in and its mail, the [connections](../connections/CONTEXT.md) part's `Google`, its second argument. The real entry hands it `googleSignIn` with the runtime's own fetch, and is the only code that hands that client a way to send. An entry that names no Google has none. Which reader and which Google an install has is decided there, in code, and by nothing an install can be given: no setting, variable or header chooses them. The tests' pretend mail provider and pretend Google are reached only through test-only entry files, which a test names in place of the real one.

For each request:

1. The screen's own files are served to anyone, as plain files. They say nothing about the install.
2. Any other address that is not an operation's, the agent connection's or Google's return (step 8) answers 404.
3. A request that a page on another site started is refused, before anything else looks at it, except Google's return. A browser says where a request started, in its `Origin` and `Sec-Fetch-Site` headers. A caller that is not a browser sends neither.
4. On the agent connection, [access](../access/CONTEXT.md) identifies the caller from the token after `Bearer`. A request with no agent sign-in answers `not_signed_in` before the protocol handler reads it. A capture device's token is no agent sign-in: a request that presents one is refused the same way, switched on or off, nothing of it is recorded, and the device is not noted as seen. The host then reads the body itself, once, up to the size limit in step 5, for every agent. A body over the limit is refused before the handler, and a working agent is answered `invalid_input`. So there is no call a working agent could make that the host could not read.

   Every request from an agent that is switched off is refused here too, the handshake and the tool list included. It answers `switched_off`, and nothing that token sent reaches the handler, because an agent is often switched off when its token may have leaked.

   What that refused request records is said here and nowhere else. The host reads the tool calls in the body as plain JSON, without the protocol library: one request, or each request in an array of up to 100, which is what the handler takes. For each tool call that names an operation that changes something, the [door](../operations/CONTEXT.md) records one refusal, as it does for the same call on the operation address: one line each, by that agent, all landed together. Nothing else is recorded: not a connect, a handshake, a tool list, a read, a tool that is no operation, a body over the limit, an array of more than 100, or a body that cannot be understood. The reading errs toward recording. It does not repeat the handler's other checks, so a call the handler would have turned away for another reason, such as a missing header or a broken neighbour in the same array, is still recorded.

   Otherwise [mcp](../mcp/CONTEXT.md) answers, and is handed the body that was read, with the request's calls through the [door](../operations/CONTEXT.md)'s `calls`, so the request notes the agent seen once, however many tool calls it holds.
5. An operation is a POST of JSON, of at most 65,536 bytes, to `/api/` followed by its name. A body is read from the stream with a hard stop: the length a request declares is neither needed nor trusted, the bytes are counted as they arrive, and nothing past the limit is read. The agent connection uses the same reader and the same limit. A read is a POST too, so no operation can be called by following a link. Access identifies the caller from the session cookie or the token, and the [door](../operations/CONTEXT.md) runs the call. Every outside request is identified before the door runs it. With a capture device, access hands over the device's standing too, and the host passes it to the door with the call.

   A request that carries an `Authorization` header at all presents a token, here and on the agent connection, and is judged by that header alone: the word `Bearer` in any case, one space, and one token. On an operation's address the token is an agent's or a capture device's, and [access](../access/CONTEXT.md) says which. A header that cannot be read that way is a token no install made. So such a request is a caller with no sign-in, whatever session cookie comes with it, and one that presents a device's token is that device and never the person.
6. The answer goes back as JSON, marked not to be stored. An answer that hands over a file, which only the person's own call of an operation marked `file` gives, goes back as a [file frame](../../contracts/CONTEXT.md#file-frame) instead: the letters handed on chunk by chunk as the source gives them, and the answer added only when the source has closed as complete, all in a declared length, so a source that fails, after its last letter included, leaves the frame short. Nothing of it is kept or logged, and a caller that goes away lets the source go. It is marked `text/plain; charset=us-ascii`, `nosniff`, not to be stored, `attachment`, with no referrer and a policy that runs and loads nothing, so a browser never shows or runs it. When the source fails before the first letter goes, the runtime answers a short error that is no frame. When the door hands back a session to begin or end, it travels in the cookie `diligent_session`, never in the answer. The cookie is hidden from page scripts, is never sent with a request another site started, and is sent only over HTTPS, except on the PC's own address (`localhost`, `127.0.0.1`, `[::1]`).
7. If anything fails, the answer is `unavailable`. The details of the failure could hold what was sent, so the program discards them. A failure inside a tool call on the agent connection answers the same: see [mcp](../mcp/CONTEXT.md).

8. **Google's return** is a GET of `/connect/google`, which Google's site sends the person's browser to after they allow the permission. It is the one address another site may start a request to: that path, by GET, and no other. It carries no session, because the session cookie is never sent with a request another site started. The host takes `state` and `code` from its address and has the door run [connections](../connections/CONTEXT.md)' `account_connect_finish` as a caller with no sign-in. A return that carries Google's `error` is answered `refused` at once, before storage is opened and before anything is sent to Google, whatever else it carries. Every return, one that fails included, is answered by sending the browser on, with 303, to `/#/accounts?returned=` followed by the result's name, from a fixed set (`connected`, `refused`, `invalid_input`, or `unavailable` for any other), marked not to be stored and to send no referrer. So the code leaves the address bar. The screen draws the accounts from `account_list`.

   The return is outside the rule for a capture device, on purpose. That rule's boundary is an operation's address (step 5) and the agent connection (step 4). The return is a browser's route: it never reads an `Authorization` header, so it answers a request the same whoever sends it, one that carries a capture device's token, or an agent's, included, and it refuses no request as a device. What protects it is what protected it before there were devices: the pending state its start made, and Google's own proof.

9. **The schedule.** The settings file's one trigger wakes the program every five minutes. The scheduled handler opens storage, lets [effects](../effects/CONTEXT.md#mail-slice-3-prepared-replies) erase expired proposals and hands [sources](../sources/CONTEXT.md)' `scheduledMailCheck` the time the run was scheduled for. Sources decides from that time and the interval setting whether this run checks every mailbox, or only the ones whose look back is under way. This is Diligent's own work, outside the door and with no caller or level. The handler never starts or wakes an agent.

10. **Trial measurements.** The host emits one structured `trial_tallies` log at the end of an eligible invocation, including the failure paths. A streamed agent answer logs at stream completion or cancellation. A platform termination can prevent the line. On 2026-12-01, a custom request row observed on the trial carried the request's method, full address and path in Cloudflare metadata even with invocation logs off. Diligent writes no trial line for any request whose address has a query string. Those invocations are missing from the tallies, including Google's return and its `exchange` count.

    Request kinds come from the operations list, with `other` for unclassified requests or mixed tool calls. Scheduled kinds are `idle`, `check`, `look_back` and `both`, based on claimed work and whether the regular check also reached the look-back phase. Three numeric bands describe the largest bundle sent, notice attempts and the total size of inspected outer Gmail reply text. Bands 0 through 4 mean zero, up to the first, second or third upper bound, then above the third. The bounds are 5/25/50 parts, 5/20/45 notices, and 4,096/65,536/262,144 text code units. A capped reply contributes its read limit plus one. OAuth replies and inner parts add no size to the last band.

    Each Gmail row is `[call, transport, outcome, status, count]`. `call` is one of the Gmail client's own call names, from its fixed list: `profile`, `list`, `history`, `notice`, `message`, `full`, `headers`, `threads`, `estimate`, `thread`, `body`, `labels`, `label`, `changes`, `modify`, `trash`, `untrash`, `reply_parent`, `draft_create`, `draft_update`, `draft_get`, `draft_delete`, `draft_send`, which is the one request that sends, `sent_header`, which reads a sent message's Message-ID for the trial comparison, `sent_find`, which is the search of Sent, `drafts`, which lists draft IDs for the Drafts page, and `batch` for a bundle's envelope. A send is counted like any other request: after its reply is read, with no request added, and a failure while counting leaves the request's answer as it was. `direct` and `bundle_envelope` are outer HTTP attempts. `bundle_part` counts submitted parts, with status 0 where no unambiguous inner status was read. Status 0 also marks outer attempts with no HTTP response. Redirects keep their status and use `no_answer`. OAuth `renewal` and `exchange` rows are counted apart from Gmail. The other outcomes are `ok`, `gone`, `expired_history`, `refused_page`, `quota_user`, `quota_other`, `policy`, `auth`, `other_4xx`, and `5xx`. `ok` means HTTP 2xx, and an application result can still be unavailable. The summary holds up to 128 distinct rows. A nonzero `overflow` counts attempts omitted from those rows and makes that invocation's breakdown incomplete. The line contains only fixed field names, allowlisted values and numbers. Mail words, addresses, IDs, URLs, query strings, bodies, secrets, raw reasons and failure details stay out of the line. After Gmail's send response closes the claim, the trial compares the sent header with the draft's Message-ID. The comparison may add one metadata request and writes no database row. `sent_message_id_agree` and `sent_message_id_differ` are numeric counts. A header that cannot be read adds to neither count.

    The custom row observed on the trial on 2026-12-01 carried neither `cpuTimeMs` nor `wallTimeMs`. The join for processing time by kind is unavailable in the trial's log query. Cloudflare says “CPU time and Wall time are surfaced in the Invocation Log.” Invocation logging stays off because its request address fields would include Google's return query. The next option is an owner-authorized, filtered Tail Worker. Cloudflare puts CPU time and custom logs on the same trace event. The tail would read the fixed summary and emit only the kind, host CPU bucket and outcome. This change adds no tail. See the [owner's reading guide](../../guides/set-up.md#read-the-trial-tallies), [Cloudflare's timing announcement](https://developers.cloudflare.com/changelog/post/2025-04-09-workers-timing/) and [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/).

### Outputs

- The running program
- The address of each operation, and the session cookie

### Check

`npm test` passes, and each hard rule below has a test that fails when the rule is broken.

| Hard rule | Test |
| --- | --- |
| A request another site's page started is refused, even with the person's cookie | [access](../access/CONTEXT.md)'s `test/sign-in.test.ts`: "a request another site's page started is refused" |
| The session cookie is hidden from scripts, kept from other sites, and HTTPS-only off the PC's own address | the same file: "the session cookie is hidden from page scripts" |
| A request that carries an `Authorization` header is judged by that header alone, never by a session cookie beside it | [access](../access/CONTEXT.md)'s `test/levels.test.ts`: "a request that carries an Authorization header" |
| A request that calls a tool notes the agent seen, never seen or seen long ago, whatever its first call: a name that is no operation, a refused change, or a call from a switched-off agent, on the agent connection and on the operation address | `test/agent-connection.test.ts`: "an agent is noted as seen by a request that calls a tool" |
| The agent connection refuses a request with no agent sign-in before the protocol handler reads it | [access](../access/CONTEXT.md)'s `test/levels.test.ts`: "the agent connection refuses a request" |
| On the agent connection a capture device's token is no sign-in, switched on or off, and a request there neither records anything nor notes the device seen | [access](../access/CONTEXT.md)'s `test/capture.test.ts`: "on the agent connection a device's token is no sign-in" |
| On an operation's address a device's token is that device, with the person's session cookie beside it too | the same file: "a device can call nothing in the operations list" |
| Google's return reads no `Authorization` header: a request there that carries a device's token, switched on or off, is answered exactly as one without it, and the device is not noted as seen | the same file: "the Google return answers a request that carries a device's token" |
| The agent connection refuses every request from a switched-off agent the same way, with `switched_off` | the same file: "a switched-off agent is refused everything" |
| Every changing tool call the handler would run for a working agent is one recorded refusal for a switched-off one, and nothing else is recorded | `test/agent-connection.test.ts`: one test for each request shape in its table, each sent as both agents. The table holds both forms of the agent protocol that the handler runs |
| A file is a whole frame only when its source ended as complete: from the mailbox named only, byte for byte, an empty one and the 25 MB one included; over 25 MB is not asked for; a source with more after its data, cut short, or never ending gives no whole frame; a caller that goes away lets it go; nothing of it is in the database; an agent is answered `not_allowed`, though the tool is listed | `test/routes.test.ts`: "the owner downloads a file of a message as a whole frame" |
| One size limit for every body, read with a hard stop, on both addresses | `test/agent-connection.test.ts`: "a body is read up to the limit and no further", "a body over the size limit is refused for a working agent", "a body far over the size limit is never handled". `test/routes.test.ts`: "the host reads a request body in one place only" |
| An operation is called only by a POST of JSON to its own address | `test/routes.test.ts`: "an operation is called with a POST of JSON" |
| The database is the only binding, besides the two secrets, and the one trigger wakes the program every five minutes | `test/routes.test.ts`: "the database is the only thing the program is bound to" |
| The scheduled handler runs the mail check for every connected mailbox as `diligent`, with no activity line, through the running program | [sources](../sources/CONTEXT.md)' `test/mail-ways.test.ts`: "the schedule checks every connected mailbox". Only this handler calls it: [sources](../sources/CONTEXT.md)' `test/mail-overlap.test.ts`, "only the host's scheduled handler calls" |
| Google's return is let past the other-site refusal on its own path and method only, and its address leaves the address bar | [connections](../connections/CONTEXT.md)' `test/connect.test.ts`: "Google's return is let past" |
| Every return, one that fails included, ends with that 303; a return with Google's error is refused before storage is opened or anything is sent to Google | [connections](../connections/CONTEXT.md)' `test/connect.test.ts`: "every return ends with the 303", "a return that carries Google's error is refused before storage" |
| A test install keeps no local record of a request's address: the tooling's own answer says its record is off, and an install started without the setting, on the same harness, keeps a return's address within five seconds. A request that arrives at another address follows no redirect | [connections](../connections/CONTEXT.md)' `test/connect.test.ts`: "the local runtime keeps no record", "a request that arrives at another address" |
| No test file reaches the runtime's fetch, except the three files the check lists with their reason. The check reads each test file's code, its comments and the insides of its strings taken out, for the bare name `fetch` called or handed on, and for a member named `fetch` of `globalThis`, `window` or `self`, written with a dot or with brackets. Other ways of reaching it are not looked for: see Open | `test/routes.test.ts`: "no test sends a request with a fetch of its own" |
| On Cloudflare, no invocation log keeps a request's address | `test/routes.test.ts`: "the database is the only thing the program is bound to" (the setting only; what Cloudflare does with it is not tested) |
| A test install takes its secrets only from what the test hands it | `test/routes.test.ts`: "a test install is handed its secrets by the test alone" |
| Only the real entry hands the real Google client a way to send | [connections](../connections/CONTEXT.md)' `test/google.test.ts`: "only the real entry file hands" |
| The real entry's reader is fixed in code, and nothing an install can be given chooses another | [sources](../sources/CONTEXT.md)' `test/sources.test.ts`: "the real entry's reader is the Gmail reader" |
| A failure answers `unavailable` and says nothing about what failed | `test/routes.test.ts`: "when the install cannot finish", and "when the install cannot finish a tool call" for both forms of the agent protocol |
| The trial summary is bounded and exposes only fixed names and numbers, including on handled failures and on the send paths | `test/trial-tallies.test.ts` and [connections](../connections/CONTEXT.md)' `test/google.test.ts`. For a send, a refused send with its search, a check and a withdrawal, and for an observer that fails during a send, [effects](../effects/CONTEXT.md)' `test/send.test.ts`: "the trial tallies count a send", "an observer that fails changes nothing of a send" |
| A request whose address has a query string writes no trial line, including a successful or failed Google return and refused or streamed requests | `test/trial-tallies.test.ts`: "requests carrying a query string leave no trial log" |
| The same code runs on a PC with the database as a local file, which outlives a restart and holds no sign-in | `test/local-file.test.ts` |
| The binding types file matches the settings file | `test/routes.test.ts`: "the binding types file matches the settings file" |

## Still to come in piece one (draft)

Draft. The schedule runs the mail check, expires prepared replies and prunes expired [call words and staged parts](../sources/CONTEXT.md#calls-slice-v1-a-call-comes-in). The general `cleanup_run` and store clean-out are still on the [target map](../../map/target.md#the-parts).

### Open

- Every invocation sends one query to read which table steps are applied, and the first after an upgrade one more, which applies every step not yet applied ([store](../store/CONTEXT.md), step 1). The mail check counts them against the invocation's 50 queries ([sources](../sources/CONTEXT.md), step 9). No other operation does: a sort's hand-over measured 12 queries, so 13 with the upgrade's, and none is tested with it.
- Counted as characters divided by four, this contract with its references and working files is about 62,100 tokens, above the 8,000-token guide for one read, because it reads eleven other contracts whole. Splitting it is a hardening item.
- On the local runtime, when the program stops reading a body far over the limit, the tooling in front of it can drop the connection instead of passing on the refusal. The request is refused either way, and nothing is recorded. What Cloudflare itself does then is not known here.
- On a custom address, the agent protocol handler needs the install's own host name named in its settings. That is settled with deployment.
- Google's return carries its code and one-time value in its address. The program writes neither anywhere. Two records outside the program keep that address:
  - **On a PC.** The local runtime's own tooling (wrangler 4.169) records every request it runs, with its full address, for its Local Explorer, unless `X_LOCAL_OBSERVABILITY=false` is set when it starts, as its changelog documents. The README's run sets it, and so do the test installs and the script that shows the screen. A local run made without it keeps the address of every return in `.wrangler/state/v3/observability` on that PC, with no age limit, until it is cleared or the folder is removed. That record holds the return's code and one-time value together. Where the return failed before the exchange, the code there may not have been used. For up to ten minutes after its start, anyone who can read that record could send that return to the install again, which would connect the account the person allowed, and would give them nothing of its sign-in, which only the install holds.
  - **On Cloudflare.** The settings file turns invocation logs off. A custom row observed on the trial on 2026-12-01 still carried the request address. Diligent therefore skips the custom line for requests with a query string, as described in step 10.

  On its own, a code from either record cannot be exchanged: that needs the PKCE verifier the install holds sealed, and the set-up's secret.
- The check on test files' use of `fetch` reads for the forms its Check row names. A test that reached the runtime's fetch another way, such as through a name it was given under or a member reached by a computed key, would not be found.
- Cloudflare's local runtime is a development tool and is not a hardened sandbox. Running an install on a PC for real use is not settled.
