---
build_step: 2
status: draft
consumes: ["../connections/CONTEXT.md", "../../contracts/CONTEXT.md#operation", "../../contracts/CONTEXT.md#work"]
produces: ["Owner operations to create, replace, read and discard unsent Gmail drafts"]
---
# effects — Drafts and what leaves after a tap

One job: prepare the owner's outgoing changes, and carry them out when the owner asks.

## What it owns

The content of an outgoing draft and the owner's draft operations. Gmail holds the saved drafts. Prepared actions and sending are still planned.

## What it never does

It never holds a Google sign-in or calls a model. This part has no draft table, and no operation can send a message.

## Mail slice 3: unsent drafts (complete)

### Inputs

- Working: `src/drafts.ts`, `src/message.ts`
- Reference: [connections](../connections/CONTEXT.md)
- Reference: [Operation](../../contracts/CONTEXT.md#operation)
- Reference: [Work](../../contracts/CONTEXT.md#work)

### Process

1. The same door serves the screen's request code, the command line and the agent connection. All draft operations are at You. The agent connection answers `not_allowed` to a signed-in agent. The inputs are checked before opening a mailbox. A connected account granted `gmail.readonly` is answered `needs_wider_permission` before a request to Google, including the sign-in renewal.
2. **Build.** The owner supplies the recipient addresses as comma-separated, bare ASCII addresses, each with one `@` and a domain with a dot, up to 100 addresses in To and Cc together. Empty fields are allowed in an unsent draft. Bcc stays off and a nonempty Bcc is refused. Text is limited to 40,000 UTF-8 bytes after the door normalises line endings. A refusal names a field or rule, and carries no field value. The server uses the mailbox's own address for From, the call time for Date, and makes its own Message-ID. All header values are checked for controls and line breaks before MIME encoding. The plain part preserves text and spacing. In the HTML part the five special characters `&`, `<`, `>`, `"` and `'` are escaped and the same text is placed inside a fixed `white-space: pre-wrap` container. The server builds the text it is given. The signature setting belongs to the editor and is never appended here.
3. **MIME.** The project uses only [Nodemailer 10.6.2 MailComposer](https://nodemailer.com/extras/mailcomposer), under the [MIT-0 licence](https://github.com/nodemailer/nodemailer/blob/v10.6.2/LICENSE), with no npm dependencies. It encodes non-ASCII header text as RFC 2047 words, folds headers, writes the MIME boundary and writes the two UTF-8 parts in base64 on lines at most 76 characters, plain before HTML. The project controls the addresses, Date, Message-ID, subject and reply headers, rejects embedded line breaks, and supplies exactly two explicit byte-buffer alternatives with file and URL content access disabled. The project encodes the completed MIME as base64url for Gmail. No transport is imported.
4. **Reply or forward.** For `reply` and `reply_all`, the server asks for a live parent from the signed-in mailbox on every save. Its returned conversation must equal `thread`. Only RFC folding is unfolded. In-Reply-To is the parent's Message-ID. References is the parent's References followed by its Message-ID. The subject comes from the parent with one `Re: ` prefix. The server accepts no caller-supplied reply header or guessed recipient. It gives Gmail `threadId` and reports `joined` only if Gmail returns that conversation. A forward starts a conversation without reply headers and uses `Fwd: ` and the provided text. The three criteria and the response shapes are quoted in [connections](../connections/CONTEXT.md#mail-slice-3-unsent-drafts-complete). For the two reply headers, [RFC 2822 §3.6.4](https://www.rfc-editor.org/rfc/rfc2822#section-3.6.4) says “the contents of the parent's ‘References:’ field (if any) followed by the contents of the parent's ‘Message-ID:’ field (if any)”.
5. **Save.** With no draft ID, ask Gmail to create one. With a draft ID and version, read the live draft in minimal format and compare its message ID to `version`. A mismatch answers `draft_changed` before any replacement. The account must still be connected at the version connections renewed before either write. A successful save answers with the Gmail draft ID, current message ID (`version`), conversation ID when supplied by Gmail, and `joined`.
6. **Read and discard.** Read asks Gmail for the draft in full format and returns its current IDs, recipient headers, subject and text. Discard checks the renewal's account version and asks Gmail to delete one resource in the mailbox's drafts collection. A missing target answers `gone`; Diligent never permanently deletes sent or received mail. Gmail removes the draft resource when it sends it, so Discard cannot target the sent message. Connections takes either the documented empty JSON object or an HTTP 204 as a successful discard. The proof of the Gmail boundary is under [connections](../connections/CONTEXT.md#mail-slice-3-unsent-drafts-complete).
7. **Records.** Draft words pass through a request's memory. No table, kept answer, activity line, log or failure description contains the draft's addresses, subject or text. The existing door stores a request-ID fingerprint and the save or discard result's name and fixed description, with IDs and the join result when applicable. A completed repeat with the same request ID and input returns that answer. A different input for the same ID answers `request_id_reused`. The read keeps no answer and no activity line. The only database writes used by drafts are the door's activity and request record, access's caller-seen write and connections' existing guarded mark when Google rejects a sign-in. A body or error from Gmail is never copied into a refusal.

| Operation | Input | Level | Named results |
| --- | --- | --- | --- |
| `draft_save` | `request_id`, `account`, `kind` (`new`, `reply`, `reply_all`, `forward`), `to`, `text`; optional `cc`, `subject`, empty `bcc`; `thread` and `message` for a reply; `draft` and `version` together for a replacement | You | `saved`, `draft_changed`, `gone`, `too_long`, `refused`, `needs_wider_permission`, and mailbox failures |
| `draft_get` | `account`, `draft` | You | `draft`, `gone`, `too_long`, `needs_wider_permission`, and mailbox failures |
| `draft_discard` | `request_id`, `account`, `draft` | You | `discarded`, `gone`, `needs_wider_permission`, and mailbox failures |

The mailbox failures are `unknown_account`, `disconnected`, `needs_sign_in`, `setup_refused`, `unreadable`, `not_reachable`, `refused_address`, `rate_limited` and `domain_policy`. A rate limit may include a wait in the current response.

### Outputs

- Owner operations to create, replace, read and discard unsent Gmail drafts

### Check

| Rule | Proof |
| --- | --- |
| Rights, three ways in, no Google request on read-only or invalid input | `test/drafts.test.ts`, `test/ways.test.ts` |
| Saved draft, replacement version, serial repeat, reply headers and returned conversation, plain and escaped formatted alternatives, exact limits | `test/drafts.test.ts` |
| Draft words stay out of records and failure responses, including a redirect or a request that did not answer | `test/drafts.test.ts`, `test/ways.test.ts` |
| Only one unsent draft is discarded and nothing sends | `test/drafts.test.ts`, [connections](../connections/CONTEXT.md)' `test/never-delete.test.ts` |
| A full-size reply replacement stays within outbound and D1 budgets | `test/drafts.test.ts`, "40,000 bytes in a reply replacement" |

That replacement made four Google requests including renewal and seven D1 queries. `node modules/sources/test/time-mail-read.ts draft-save` measured local processing with immediate provider and database responses. Local workerd exposes time when there is no I/O. The Free plan tables list “Subrequests per invocation” at 50, “CPU time” at 10 ms, and “Queries per Worker invocation” at 50 for D1. [Worker limits](https://developers.cloudflare.com/workers/platform/limits/), [D1 limits](https://developers.cloudflare.com/d1/platform/limits/), [performance timers](https://developers.cloudflare.com/workers/runtime-apis/performance/)

### Open

- One install serves one owner. A completed sequential repeat returns the kept answer. Overlapping requests can pass the same version read, and Gmail offers no conditional replacement for that version. A first save can create a draft before its answer is lost, and a later save with a new request ID can create a second. Discard targets the ID the owner asked for even if the draft was edited meanwhile.
- Gmail's subject matching details and exact rewrites of parent headers, From, Date or Message-ID are not promised on the method pages. A reply with an unusable parent or missing conversation metadata is refused. MIME, reply joining, empty drafts and discard are exercised with pretend Gmail only. Gmail-native drafts with attachments or arbitrary formatting should be edited in Gmail. This slice handles plain text and provides no attachment round trip.
- The screen, sending, claims, prepared replies and signature insertion into the editor remain later work. The [store](../store/CONTEXT.md) owns the install's signature setting.
- Local elapsed processing varies with the PC's load and is not a hosted CPU measurement. The full-size probe averaged 5.42 ms after warm-up, with a 13 ms single-run maximum on the measured run. Hosting on the Free plan has not been tried.
