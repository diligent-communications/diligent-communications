# Finished application target

Diligent shows one Brief of what needs the person. The Brief is built from their mail, texts and calls. An outside agent sorts and prepares. The person accepts with a tap. Mail is read when it is needed, and what is kept of it is [rule 2](#rules-every-part-keeps). The program runs in the person's own Cloudflare account and is written so it can also run on a PC.

This is the target, a plan, not a contract. It may change a little as pieces are built. When a piece writes a part's contract, that contract is what holds. If it differs from this map, this map is corrected in the same change.

The [generated map](README.md) draws an arrow where a written contract reads another part. The picture below points along a call. Counted as characters divided by four, this page is about 15,600 tokens, above the 8,000-token guide for one read.

## Words

- **Matter.** One line on the Brief. One thing that needs the person, however many messages are behind it.
- **Source message.** One mail, text or call that came in.
- **Capture device.** Anything that brings texts or calls in with a sign-in of its own: the phone app, or a feeder, a small program such as one for a voicemail service.
- **Line.** What a text or a call arrives on: one phone number's stream of them.
- **Operation.** One thing Diligent can do, with a fixed input, a fixed list of named results, the level it needs, and a record of who did it. Every screen button, command and agent tool is an operation.
- **Seam.** Where two parts meet. A seam is the operations a part offers, their named results, the shapes it shares and its hard rules. It is written with that part's code and tests. Until then this map is the plan.
- **Worker.** The program as it runs inside Cloudflare.
- **D1.** Cloudflare's database. On a PC it is one local file.
- **MCP.** The open standard agents use to connect to a tool.
- **Token.** A long secret. The person is shown a new token once when it is made, and the agent presents it on every call. The command line does not show a token of the person's.
- **Password.** The person signs in with a long password, typed once per device. It is stored only as a hash. Wrong tries lock it for a while. A passkey can be added later. It is not how the person signs in now.

## The picture

```mermaid
flowchart TB
  person([Person, on a phone or PC])
  term([Person, at a command line])
  agent([An agent])
  capture([A capture device, such as the phone app])

  subgraph ways[Three ways in]
    app[app: the screens]
    cli[cli: the command line]
    mcp[mcp: the agent connection]
  end

  host[host: the running program and its schedule]
  access[access: who is calling, and at what level]
  ops[operations: the one door]

  subgraph work[Working parts]
    sorting[sorting: every message gets one outcome]
    brief[brief: the matters on the Brief]
    links[links: what belongs to what]
    people[people: a page per person]
    plans[plans: projects and goals]
    effects[effects: drafts and what leaves after a tap]
  end

  subgraph base[Foundations]
    sources[sources: mail, texts, calls]
    connections[connections: sign-ins to Google]
    store[store: the database]
  end

  google([Gmail, Calendar, Contacts])

  person --> app
  term --> cli
  agent --> mcp
  app & cli & mcp --> host
  host --> access --> ops
  host -. on a schedule .-> sources
  ops --> sorting & brief & links & people & plans & effects
  sorting --> sources
  sorting --> brief
  sorting --> links
  sorting --> people
  brief & people & plans --> links
  brief --> sources
  sources --> connections
  effects --> connections
  connections --> google
  capture -- texts and calls --> host
  sorting & brief & links & people & plans & sources & connections & access --> store
  effects --> store
```

Everything comes in through one door. Mail is read from Gmail when it is needed, and rule 2 says what is kept of it. A capture device pushes texts and calls in through the same door, and they reach sources as mail's operations do; the install never reaches out to a phone. Nothing leaves except through effects, and only after the person's tap.

operations writes its activity rows through store, because only store talks to the database.

## The parts

**app.** The screens: the Brief, a matter, Mail, a person, projects and goals, settings, and the first-run walk. Mail reads a mailbox live and keeps what it shows on the device for a day at most, never on the server; a mail's own HTML is shown only in a locked frame. The walk sets the password with the set-up code, or signs in, then connects a mailbox, makes an agent and picks lanes. Every step but the password can be skipped; skipping keeps nothing, and each step's state is worked out from the operations that say what is there, so a skipped step is found again from the Brief, Mailboxes and Settings. The Brief is a grid, like a CRM tool's, on a wide screen and as two-line rows on a phone, drawn by the owner's grid component, which this part keeps as a pinned copy. The look starts from the Primer tokens published by GitHub (MIT). It owns layout and wording, and the advice shown beside a result. It never talks to the database or to Google. It only calls operations.

**cli.** A small program on the PC called `diligent`. The command line stays signed in as the person, once per device, like the screens. It never keeps the password. It keeps its session on that PC, and the install keeps only a hash of it. The command-line limit is rule 6. It also runs as a local bridge an agent can start (`diligent mcp`), for an agent that cannot hold a token itself. The bridge uses an agent sign-in of its own, which the person makes and gives it, and nothing else. It never uses the person's password. It prints what the operation returned and adds nothing of its own, so its output holds a mail's words only where the operation returns them (`sort_next` at the `full` level), and a sign-in only where the operation returns one (a new agent token, a pairing code or a capture device's token, each once). It prints each of those once and holds no other sign-in in its output. It owns nothing about mail or matters.

**mcp.** The agent connection. It offers the same operations as tools an agent can call. It accepts agent sign-ins only, so an operation that needs the person's level answers `not_allowed`, and a capture device's sign-in is no sign-in there. A request with no agent sign-in, or from an agent that is switched off, is refused before the agent protocol reads it. Act is the highest level an agent can hold. It owns no behaviour of its own. A tool is an operation.

**host.** The running program. It takes each request, sends it to the right place, and runs the schedule. It owns the routes and the timer. It makes no decisions. Every outside request is identified before the door runs it. The calls that run for a caller with no sign-in are listed in the access rules. The schedule runs Diligent's own work, which no caller asks for: the mail check, as [sources](../modules/sources/CONTEXT.md) says, at the interval the setting gives, and every five minutes for a mailbox whose look back is under way, and from piece three `cleanup_run` once a day. It does not start an agent, and it never reaches out to a phone. On a PC a timer can run `mail_check` from the command line, which does the same check as the person's.

**access.** Who is calling. The command line stays signed in as the person, once per device, like the screens. It never keeps the password. It keeps its session on that PC, and the install keeps only a hash of it. The command-line limit is rule 6. Every sign-in is kept only as a hash. That covers the password, agent tokens, the person's sessions and capture device sign-ins. Wrong tries of the password lock it for a while. A passkey can be added later. A third kind of caller, `device`, is a capture device, recorded as `device:<id>`. It is not a fourth level, and its sign-in is built in piece three: the person pairs one with a one-time code from the screen and manages it with the `capture_*` operations. `device_list` and `device_remove` are not about capture devices: they are the person's own signed-in browsers and PCs. It owns sign-ins to Diligent, the list of agents and the list of capture devices. It never holds a Google sign-in.

**operations.** The one door. It owns the level check, makes repeats safe, and writes the record of who did what. What a caller may do depends on its sign-in, never on the way in. A capture device may call only the operations marked for a device. Every part's work is reached through it. It never contains the work itself. The list of operations is the table below.

**sorting.** Makes sure every source message ends with exactly one outcome: no action, linked to a matter, or held with a reason. It owns outcomes, sort runs and receipts, and the honest numbers at the top of the Brief. It never decides anything about a message. The agent or the person decides, and it records.

**brief.** The matters. It owns each matter's fields, state and dated history, and how the Brief is grouped and filtered. Each line shows its one main action, with Done and Source beside it. Lane is a tag and a filter, not a section. It never reads mail.

**links.** What belongs to what: a message to a matter, a matter to a person, and a matter to a project. It owns every link, who made it, who accepted it, and the undo. A link is never deleted, only marked removed. A matter is on one project at most. Putting it on another is the person's replacement: the link it replaces is marked removed and kept. A link to a project keeps its ID when the project is renamed or closed, and a closed project takes no new matter.

**people.** The light record of people: one page per person with what was said, their open matters and their projects. It owns person records and their ways to reach them: Diligent holds the people record, the phone app is its doorway, and syncing out to Google Contacts is not chosen. A phone number belongs to one person, and a mail address may be shared. From piece three a capture device may suggest a contact, and nothing becomes a person without the person's tap. No pipelines, no marketing.

**plans.** Projects and goals. Both are standalone and both are built from one block: steps with dates. A project and a goal each have their own ID. It owns projects, goals and steps. It holds the conversation side only. Estimates, costs and bills stay in the person's other apps, linked. Prepare may suggest a dated step. The suggestion is kept apart from the plan's steps, marked as suggested, until the person accepts it, when it becomes an open step, or declines it, when it is kept as declined and not suggested again. A suggestion creates, edits and closes no project, goal or step.

**effects.** The owner's unsent Gmail drafts and, in later slices, what leaves Diligent: a reply, an event, a contact change. It owns the draft operations, then prepared actions, acceptance, sending and receipts. Gmail holds drafts. Only the owner's Discard permanently deletes an unsent draft. Only effects asks connections to send, and only in the owner's `mail_send`, which sends a draft Gmail already holds, by its ID. What a prepared reply may hold is rule 2.

**sources.** What exists at each source. For mail it notices new messages and reads one when asked, and from piece two it reads a mailbox live for the Mail tab, keeping nothing of it. What it keeps of a mail is the [Source message](../contracts/CONTEXT.md#source-message) shape, which has no place for its words. How far back a newly connected mailbox is sorted is a setting, 14 days unless changed. Texts and calls are pushed in by a capture device, with `text_add` and `call_add`. A text or a call is a source message like a mail, on a line where a mail is in a mailbox. Their words live nowhere else, so they are kept, apart from the source message, in the [Kept words](../contracts/CONTEXT.md#kept-words) shape, for one year. It owns the list of source messages, the lines and the kept words. It does not own a clock.

**connections.** Sign-ins to outside accounts, Google first. It is the only part that holds or uses those sign-ins, and it makes calls to Google on behalf of other parts. Each outside sign-in is kept encrypted with a key that is not in the database. The encrypted sign-in lives only in this part's rows. A result, an activity line and a log hold no outside sign-in.

**store.** The database. It owns the tables, their upgrades, removing what has aged out, and the export for backup and restore. The clean-out, `cleanup_run`, is built in piece three, because the year for kept words needs it. Only store talks to D1. Each part's rows are its own. What the program stores of a mail is rule 2. What an export file leaves out, and what a host restore brings back, is in the storage section.

## Folder layout

Each part is a folder with a `CONTEXT.md`, and later `src/` and `test/`. Until its piece writes the contract, that file is a stub and this map is the plan.

| Folder | What it holds |
| --- | --- |
| `AGENTS.md`, `CLAUDE.md`, `README.md`, `CONTEXT.md` | Entry points and the repository guide |
| `contracts/` | The version rule. A shared shape is added here by the piece whose code first uses it |
| `map/` | The generated map and this target |
| `modules/app/` | Screens and the first-run walk |
| `modules/cli/` | The `diligent` command-line program |
| `modules/mcp/` | The agent connection |
| `modules/host/` | The running program, routes and schedule |
| `modules/access/` | The person's sign-in, agent sign-ins and capture devices |
| `modules/operations/` | The one door |
| `modules/sorting/` | Outcomes, sort runs, receipts, freshness |
| `modules/brief/` | Matters |
| `modules/links/` | Links and their undo |
| `modules/people/` | People |
| `modules/plans/` | Projects, goals and steps |
| `modules/effects/` | Unsent drafts, then prepared actions, acceptance, sending and receipts |
| `modules/sources/` | Mail, text and call lanes |
| `modules/connections/` | Sign-ins to Google |
| `modules/store/` | Database, upgrades, clean-out, export |
| `guides/` | The set-up walk in words, a recipe per agent, and the sorting guide |
| `_templates/`, `_tools/` | The contract template and the map tools |
| `wrangler.jsonc`, `worker-configuration.d.ts` | Cloudflare's settings file, and the binding types generated from it |

The phone app is not in this repository yet. Piece three builds it here, in a folder `phone/`. The optional helper for rooted phones is a separate package in a repository of its own.

The Cloudflare settings file is at the repository root, with one program in the repository. Cloudflare's [one-click deploy](https://developers.cloudflare.com/workers/platform/deploy-buttons/) does not fully support a repository that holds several programs.

These folders are not part of this design: an evidence archive, an attachment export, a separate calendar part, and a separate first-run part. Calendar changes are a lane of effects. The first-run walk is in app. The recipes are in `guides/`.

## Rules every part keeps

1. **No model inside.** No part calls a model.
2. **The program stores no received mail body.** This rule says exactly what is kept out, and what is not. What is guaranteed: the program itself never stores a mail body. `sort_next` passes a mail's words through and keeps no answer, and nothing a reader returns reaches a table, a kept answer, an activity line or a log. What is not: the program cannot tell whether the words an agent writes were copied from the mail. It stores what an agent or the person writes, within limits: a quote of at most 300 characters, a summary of at most 1,200, a reason of at most 200, and the shorter limits of a matter's other lines. A mail shorter than a limit can fit whole. The limits are the guard, and the [sorting guide](../guides/sorting.md) tells an agent to quote a line, not the message. A waiting prepared reply is keyed to a mailbox and conversation. It holds up to 10,000 characters of new words and, for a forward, the proposed To addresses. It holds no quoted original. A successful first save, a discard or 30 days removes its words. The Mail tab (piece two) reads mail live from Gmail and the server keeps none of it, not even briefly; the owner's choice is that the screen may keep what it has shown on the device that showed it, for at most 24 hours, wiped at sign-out. This rule is about mail. The words of a text or a call live nowhere else, so they are kept for one year. A text is released only while unexpired at the landing that returns it. See [storage](#what-is-stored-and-for-how-long).
3. **One door, three ways in.** The screen, the command line and an agent call the same operation. What a caller may do depends on its sign-in, never on the way in. The agent connection accepts agent sign-ins only, so an operation at the person's level answers `not_allowed` there. A capability counts as finished only when it works all three ways. A capture device is not a fourth way in with powers of its own: it calls the same door, and only the operations marked for a device. On those the door accepts a device or the person, and an agent is answered `not_allowed`. On the agent connection a device's sign-in is no sign-in.
4. **Every change records who did it.** The person, a named agent, a device (`device:<id>`), or Diligent itself on its schedule. The schedule's mail check is Diligent's own work: it is recorded on its own rows as `diligent`, with no activity line, because no caller asked. A refused attempt at a change by a caller with a sign-in is recorded too, except when current access withholds a kept reply to a matching device replay. A read is not recorded. Bookkeeping that Diligent writes by itself while sorting, such as closing a run that has gone quiet, is recorded on its own rows as `diligent`, with no activity line: the [sorting contract](../modules/sorting/CONTEXT.md) says which. A stranger's wrong sign-in try is not recorded, except that Diligent records one line itself when a stranger's wrong try locks the password. A lock started by a signed-in caller's wrong try is recorded as that caller's refused change. A capture device is paired in piece three, and the pairing that gives it its token is recorded as that device. Each text or call a device brings in is a change, with its one line. Its check-in, `capture_report`, is a read that writes the device's last report as bookkeeping, so a check-in leaves no line.
5. **A repeat is safe.** A database change takes a request ID and the door keeps the answer in the same landing as the change. Repeating that database change with the same ID is safe, including after `unavailable`: if the change had landed, its kept answer comes back and the change is not made a second time; if it had not, the call runs now, on things as they then are. A device's request IDs are scoped to the device. A protected answer for a device comes back only while its standing and any check supplied by the owning part still hold. An agent token is shown once by `agent_create` or by `agent_set` when it grants Act. A pairing code is shown once by `capture_pair_start`. Kept answers and repeats leave out those secrets. A read takes no request ID and is refused one, so the answer of a hand-over, which is what carries a mail's words to an agent, is never kept. What a kept `sort_record` answer holds depends on what it answered. For a message that was linked, it holds the matter as that record left it, with the summary and the other lines an agent wrote, within their limits, and the link's ID, not the quote. For no action or held, it holds the message's ID and the outcome, and no matter. A refusal as `matter_dismissed` names the dismissed matter by its title. An agent's own words in such an answer can repeat words from the mail, within their limits, as rule 2 says. After `unavailable` a read is called again, and rule 11 says what it may already have caused to be written. `sign_in`, `sign_out` and `password_set` take no request ID either: no answer and no value made from the password is kept for them. Nor do `account_connect_start`, whose answer carries a one-time value and whose input a secret, `account_connect_finish`, which is Google's return and works once, and `mail_check`, whose checks land apart from the door, so a kept answer could disagree with them: a check is safe to repeat by itself, since a message is noticed once and one check of an account runs at a time. `capture_pair_finish` takes none either, so a new capture device's token is in no kept answer. How the door keeps this rule, and where an `unavailable` answer comes from, is in the [operations contract](../modules/operations/CONTEXT.md).
   A Gmail write and the door's record cannot land together. For drafts, only a completed repeat with a kept answer is guaranteed to make no second request to Gmail. An operation may name results the door does not keep, each saying that nothing was done and to ask again. Such a call is treated as one answered `unavailable` is: it leaves its line, no answer is kept, and the same ID sent again runs afresh. `text_add` names `unknown_line`, `dated_ahead` and `limit_reached`. The draft and send operations name `draft_busy` and the six pre-hold account-state results on all three, plus `not_reachable` and `refused_address` on `mail_send`, each saying that run made no write to Gmail and holds nothing. See [effects](../modules/effects/CONTEXT.md#open) for overlapping requests and lost answers. A send is made safe to repeat by more than the kept answer: effects claims the draft before it asks Gmail to send, and a draft is sent at most once, ever, so no request, with the same ID or a new one, sends a draft that has a claim. See [effects](../modules/effects/CONTEXT.md#mail-slice-3-send-once-in-review).
6. **Nothing leaves without a tap.** Any program that can run commands on that PC, an agent included, can act through a signed-in command line at the owner's level. The owner's `mail_change` organises mail, the owner's draft operations manage unsent drafts, the owner's `mail_send` sends one draft Gmail holds, once, and the owner's `send_withdraw` deletes a draft whose send has no known outcome. Only effects asks connections to send, only inside `mail_send`, and no schedule, queue, retry or start-up step calls it. From the command line the command is the tap. An agent's own sign-in reaches the operations at its level. Act reaches the same operations as Prepare in this slice.
7. **Only connections holds outside sign-ins.**
8. **Not reachable is never gone, and never empty.** They are three different results. A mailbox that cannot be read is not reachable.
9. **Results say what was found, never what to do.** Every result has a name and a plain description that names what it is about. The screen gives the advice.
10. **Diligent never starts or wakes an agent.**
11. **One operation's changes land together or not at all.** Five things land apart. A password try is counted before it is checked, so the count stands even if the call does not finish. A sort run that has gone quiet is closed by itself, before the work of the sorting call that found it, so the close stands even when that call then fails or is refused. A Google sign-in that Google rejects is marked `needs-sign-in` at once, so the mark stands even when the call that found it fails. And a mail check claims each account by itself before it asks Gmail anything, and lands each account's check by itself when it stops, so one account's clash never undoes another's; the operation's own landing is its activity line, and `mail_check` keeps no answer. And effects takes a draft's row as held by itself before a save, a discard or a send asks Gmail anything of that draft, turns a send's hold into its claim by itself before it asks Gmail to send, marks that a withdrawal has started by itself immediately before the delete, and writes what came of the send by itself at once, as a check and a withdrawal write what they found, so a claim stands when the call that made it fails, and the work run again finds it and does not send. Effects also reserves a prepared reply apart from the answer before its first Gmail draft creation. A separate scheduled sweep erases expired proposals.
12. **What the person sets stays theirs.** A field the person edited on a matter is not overwritten by an agent. State is not one of those fields, so an agent may close again on a later message.

Any operation can also return `not_signed_in`, `not_allowed` (level too low), `switched_off`, `invalid_input`, `request_id_reused` (same ID, different input), `changed_since` (someone changed it first) and `unavailable`.

Operation names use lowercase and underscores (`sort_next`) so one name works as a command, an agent tool and a web address.

## Operations

Levels: **Read** (see everything), **Prepare** (Read, plus sort and prepare), **Act** (the same operations as Prepare in this slice), **You** (everything). Only the person's session holds You. A capture device is not a level: it may call only the operations whose level reads **You, or a device**, and nothing else, whatever else exists. A caller at Read changes nothing by its own choice. A read may still trigger Diligent's own bookkeeping by closing a quiet sort run, marking a message gone through `source_open`, closing a send claim on evidence through `send_status`, or marking a mailbox `needs-sign-in` when Google rejects its sign-in. A **—** marks an operation that has no level: its row, or its part's rules, say who may call it. Until a piece writes that part's contract, this table is the list of operations.

| Part | Operation | Meaning | Level | Named results |
| --- | --- | --- | --- | --- |
| access | `sign_in` | The person signs in with the password. See the access rules | — | `signed_in`, `wrong_password`, `locked_out` |
| access | `sign_out` | End the session on this device | You | `signed_out` |
| access | `password_set` | Set the password. See the access rules | — | `set`, `wrong_code`, `not_allowed`, `wrong_password`, `locked_out` |
| access | `whoami` | Who the caller is and its level | Read | `you`, `agent` |
| access | `agent_create` | Make an agent sign-in. See the access rules | You | `created`, `name_taken` |
| access | `agent_list` | Agents, levels, on or off, last used | Read | `listed` |
| access | `agent_set` | Change an agent's level, or switch it off or on. A grant of Act replaces the agent's token | You | `act_granted`, `act_removed`, `changed`, `unknown_agent` |
| access | `device_list`, `device_remove` | The person's own signed-in browsers and PCs. Not capture devices | You | `listed`, `removed`, `last_device` |
| access | `capture_pair_start` | Begin pairing a capture device: a new one, a phone or a feeder, under a name, or one there already is, which is how a lost token is replaced. Makes the device's line if it has none and returns the line ID with a one-time code, shown once, good for ten minutes and used once | You | `pair_this`, `name_taken`, `unknown_device`, `device_off` |
| access | `capture_pair_finish` | The device presents the code and is given its token and line ID. It takes no request ID and keeps no answer. See the access rules | — | `paired`, `refused` |
| access | `capture_list`, `capture_set`, `capture_remove` | The capture devices, each with its name, kind, doors, on or off, when it was made and last seen. Rename one, switch it or its doors on or off, or remove it | You | `listed`, `changed`, `removed`, `unknown_device`, `name_taken` |
| connections | `account_connect_start` | Begin connecting a mailbox. Returns an address to open in a browser | You | `open_this`, `no_google_setup`, `no_key` |
| connections | `account_connect_finish` | Receive Google's return, and only with the one-time value `account_connect_start` made | — | `connected`, `refused` |
| connections | `account_list` | Connected accounts and their state, and whether each may be organised | Read | `listed` |
| connections | `account_disconnect` | Erase the sign-in. The account row stays | You | `disconnected`, `unknown_account` |
| sources | `mail_check` | Look for new mail in one account or all. `checked` has one entry for each account it looked at, each with its own result: `checked`, `needs_sign_in`, `setup_refused`, `unreadable`, `not_reachable`, `refused_address`, `rate_limited`, `domain_policy`, `already_checking`, `later` or `disconnected` | You | `checked`, `unknown_account` |
| sources | `source_open` | Where to open the original. A text has an address inside Diligent while its words can be returned, and mail is checked live. A message found gone is marked so. Calls wait for their slice | Read | `open_this`, `gone`, `not_reachable`, `unknown_message`, `reference_level` |
| sources | `mail_labels`, `mail_changes` | The Mail tab's folders and labels with their counts, and what changed since a change number. Live from Gmail, nothing kept. An agent at `reference` is answered `reference_level`, and nothing is asked of Google | Read | `labels`, `start`, `changes`, `too_old`, `page_refused`, and what a mailbox that cannot be read answers |
| sources | `mail_list`, `thread_get` | A page of a place, a label or a search, reading again only what moved; one conversation, the messages asked for read whole, HTML for the person only. Live from Gmail, nothing kept. At `reference` as above | Prepare | `listed`, `thread`, `gone`, `page_refused`, and what a mailbox that cannot be read answers |
| sources | `mail_change` | Organise up to 50 whole conversations of one mailbox in Gmail: out of the Inbox or back, read or unread, starred or not, one of the person's labels on or off, to Trash or back, spam or not. No permanent deletion. The kept answer names the conversations by ID and what came of each. A mailbox signed in only to read is answered `needs_wider_permission`, and nothing is asked of Google | You | `changed`, `needs_wider_permission`, and what a mailbox that cannot be read answers |
| sources | `text_add` | The person or a paired device with its Texts door on brings in one text | You, or a device | `added`, `already_have`, `id_in_use`, `too_old`, `dated_ahead`, `limit_reached`, `unknown_line`, `door_off` |
| sources | `call_add` | A capture device, or the person with a transcript, brings in one call: its facts, and its words when there are any | You, or a device | `added`, `already_have`, `id_in_use`, `too_old`, `dated_ahead`, `unknown_line`, `door_off` |
| sources | `call_words_add` | Bring in an ordered transcript revision, which replaces the previous words whole on completion | You, or a device | `part_kept`, `words_added`, `words_replaced`, `already_have`, `unknown_call`, `out_of_order`, `too_long`, `door_off` |
| sources | `capture_report` | Record the latest capture check-in. The person names the device. A device reports for its own line even with its payload doors closed. The check-in has no activity line | You, or a device | `noted`, `unknown_device` |
| sources | `capture_status` | For each line: when its device last checked in and when it last had nothing left to send, the newest text and call the device says it has and the newest the install has, and one state | Read | `status` |
| sources | `line_list` | The lines, with ID, label and reported number | Read | `listed` |
| sources | `line_set` | Change a line's label | You | `changed`, `unknown_line` |
| sources | `text_threads`, `text_thread` | A page of the conversations of kept texts, newest first, each with the start of its newest text, optionally on one line or with a search of the kept words; and a page of one conversation, by its thread or a text in it, with its words. Texts past their year are left out, and a device reads neither | Prepare | `listed`, `thread`, `unknown_thread` |
| sources | `call_list`, `call_get` | The calls, newest first, and one call with its words | Prepare | `listed`, `call`, `gone`, `unknown_call` |
| sorting | `sort_status` | Per account: waiting, held, last complete sort, last attempt. And the open run. The last mail check, the last try and a look back under way join it with `mail_check`, and a separate `lines` list carries each capture line's last complete check-in and last try | Read | `status` |
| sorting | `sort_start` | Open a sort run, or pick up the caller's own open run | Prepare | `started`, `resumed`, `run_open_elsewhere`, `nothing_waiting` |
| sorting | `sort_next` | The oldest messages with no outcome, at most 10, for the run named, at `handover_level`. Available messages can be handed over again while they wait. The level applies to mail. `full` passes its words and `reference` makes no request to Google. A text or call comes whole while available. An expired text or call already offered can still be recorded in its open run. A read, as rule 5 means one | Prepare | `messages`, `none_left`, `run_ended` |
| sorting | `sort_record` | Record one message's outcome in the run named, including the matter changes the sorting rules name | Prepare | `recorded`, `owner_field`, `not_in_run`, `run_ended`, `unknown_matter`, `matter_dismissed`, `unknown_person`, `too_long` |
| sorting | `sort_finish` | Close the run named and return its receipt | Prepare | `receipt`, `run_ended` |
| sorting | `sort_stop` | Stop the run named | You, or the agent that owns the run | `receipt`, `run_ended` |
| sorting | `sort_receipt` | The same receipt again | Read | `receipt`, `unknown_run` |
| sorting | `held_list`, `held_release` | See held messages. Send one back to be sorted | Read, and You for release | `listed`, `released`, `not_held` |
| brief | `brief_list` | The Brief, grouped by kind, or the matters marked waiting, in one lane or all, with a line for each matter: since when it has waited, where it came from and who it is with; and beside them the person's fields and the matters' values in them. The caller asks `sort_status` for the freshness line | Read | `brief` |
| brief | `matter_get` | One matter with its messages, each saying whether its source still has it, its person links (the person's id and the link's state), its history, and its values in the person's fields. The caller asks people for the name | Read | `matter`, `unknown_matter` |
| brief | `matter_search` | Find matters, including closed ones | Read | `found` |
| brief | `matter_by_thread` | The matter each of a mailbox's mail conversations belongs to, through its linked messages. Asks Gmail nothing | Read | `found` |
| brief | `matter_edit` | Change title, notes, due date, kind or lane, on the version the caller was shown | You | `changed`, `already_so`, `unknown_matter` |
| brief | `matter_set_state` | Done, Waiting, snooze, dismiss or reopen. This stays the person's. The person reopens a done matter with one tap | You | `changed`, `already_so`, `unknown_matter` |
| brief | `link_move_message` | Move a message from one matter to another. Its work is brief's, which knows the matter it goes to; links moves the link | You | `moved`, `same_matter`, `unknown_link`, `unknown_matter` |
| brief | `view_list`, `view_save`, `view_remove` | The saved views of the Brief, each a name and a grid layout only. Save a new one, or change one on the version shown. A removed view is marked so and kept | Read, and You for a change | `listed`, `saved`, `already_so`, `name_taken`, `too_many`, `removed`, `unknown_view` |
| brief | `field_list`, `field_add`, `field_change` | The person's own fields on matters: text, a number, a date or one choice. Rename one, add choices, remove it or bring it back, on the version shown. A removed field is archived and keeps its values | Read, and You for a change | `listed`, `added`, `changed`, `already_so`, `name_taken`, `too_many`, `unknown_field` |
| brief | `matter_field_set` | Set or clear a matter's value in one of the person's fields, on the matter's version and the field's version shown | You | `changed`, `already_so`, `unknown_matter`, `unknown_field` |
| links | `link_accept_person`, `link_remove_person` | Accept or remove a person on a matter | You | `accepted`, `removed`, `already_so`, `unknown_link` |
| links | `matter_merge`, `matter_split` | Join two matters, or part one | You | `merged`, `split` |
| links | `link_set_project`, `link_remove_project` | Put a matter on an open project, replacing the one it was on, or take it off. The link it replaces or takes off is marked removed and kept | You | `project_set`, `removed`, `already_so`, `unknown_matter`, `unknown_project`, `project_closed`, `unknown_link` |
| links | `link_matter_project`, `link_project_matters` | A matter's project, and the matters on a project, each as it now is | Read | `project`, `no_project`, `matters`, `unknown_matter`, `unknown_project` |
| people | `contact_suggest` | A capture device suggests a contact: a name with its numbers and mail addresses. Nothing becomes a person by it | You, or a device | `suggested`, `already_have`, `door_off` |
| people | `person_list`, `person_get`, `person_edit` | The people and one person's page. Piece 1 has `person_get` only, with a person's name and whether the record is confirmed. It says nothing of a person's numbers or addresses | Read, and You for the edit | `listed`, `person`, `unknown_person`, `changed` |
| people | `person_find` | Which people hold each of up to 100 numbers or addresses, one to a line, by their whole identity. Never by last digits, and never one picked from several | Read | `found` |
| people | `person_add` | The person adds someone by name, confirmed | You | `added` |
| people | `person_reach_list`, `person_reach_add`, `person_reach_remove` | One person's numbers and mail addresses: list, add or remove. A phone number belongs to one person; a mail address may be shared. Adding takes no request ID, so the value is in no kept answer | You | `listed`, `added`, `already_have`, `number_taken`, `removed`, `unknown_person`, `unknown_reach` |
| plans | `project_*`, `goal_*`, `step_*` | Make, list, edit and close projects and goals, and add, edit and complete their dated steps. Prepare may suggest a step; only the person accepts or declines it | Read, Prepare for `step_suggest`, or You | `created`, `listed`, `changed`, `closed`, `added`, `done`, `suggested`, `accepted`, `declined`, `already_so`, `plan_closed`, `not_accepted` |
| effects | `draft_save`, `draft_discard` | Create, replace on a version or permanently discard one unsent Gmail draft. No draft words are kept in Diligent | You | `saved`, `discarded`, `draft_changed`, `gone`, `refused`, `too_long`, `draft_busy`, `send_open`, `send_closed`, `needs_wider_permission` and mailbox failures |
| effects | `draft_get` | Read an unsent draft from Gmail. See the [effects contract](../modules/effects/CONTEXT.md#mail-slice-3-unsent-drafts-complete) for what the caller is given | Prepare | `draft`, `gone`, `too_long`, `needs_wider_permission`, `reference_level` and mailbox failures |
| effects | `mail_send`, `send_withdraw` | Send one draft Gmail holds, as it is, while it is still the version given: a draft is sent at most once, ever. Withdraw a draft whose send has no known outcome, which deletes that unsent draft for good | You | `sent`, `not_sent`, `withdrawn`, `outcome_unknown`, `draft_gone`, `draft_busy`, `draft_changed`, `gone`, `no_recipient`, `has_bcc`, `not_own_draft`, `no_send`, `needs_wider_permission` and mailbox failures |
| effects | `send_status` | Read what came of a send, which may ask Gmail and never sends | Read | `sent`, `not_sent`, `withdrawn`, `cancelled`, `outcome_unknown`, `draft_gone`, `no_send`, `listed`, `needs_wider_permission`, `reference_level` and mailbox failures |
| effects | `action_prepare` | Propose a reply or forward in Mail | Prepare | `prepared` |
| effects | `action_list` | List the IDs of proposals that are waiting | Read | `listed` |
| effects | `action_get` | Read a proposal and its new words | Prepare | `action` |
| effects | `action_discard` | Erase a waiting proposal without changing any Gmail draft | You | `discarded` |
| effects | `action_accept` | The person's tap. It is carried out once | You | `done`, `failed`, `outcome_unknown`, `needs_sign_in` |
| store | `activity_list` | Who did what, optionally for one exact actor, within the caller's existing visibility | Read | `listed` |
| store | `settings_get`, `settings_set` | `handover_level`, `mail_look_back_days`, `mail_check_minutes`, the suggested `lanes` and the owner's install-wide plain-text `mail_signature`. How long each kind is kept comes later | Read, and You for the change | `settings`, `changed`, `already_so` |
| store | `export_make`, `export_restore` | A backup file of the Brief data, and putting one back into an empty install. `not_empty` writes nothing | You | `made`, `restored`, `not_empty` |
| store | `cleanup_run` | Remove what has passed its kept period, the words of texts and calls first. Built in piece three. The schedule runs it once a day, as it runs the mail check, and it is outside the operations list the door serves, so no caller can call it. The clean-out slice may add an operation at the level You to run it by hand | — | `cleaned` |

Signing in to Google happens on Google's own page in a browser. That step cannot be done from a command line or by an agent. `account_connect_start` and `account_disconnect` need the person's level, so on the agent connection they answer `not_allowed`. `account_list` is Read, so an agent may see the state.

## Rules that belong to one part

- **sorting.** Its written rules are the [sorting contract](../modules/sorting/CONTEXT.md). A source message has one current outcome, and its earlier outcomes stay in its history. One sort run is open at a time. Each call that acts on a run names it, and its own work acts on that run and no other, so the work of a call that lost its run changes nothing of a run that opened after it. A run with no activity for 30 minutes ends as `timed_out`. A stop ends a run. Picking up is `sort_start`: `resumed` while the caller's run is still open, and a new run after it ended, handed only what still waits. A message that cannot be read is left waiting, and the run's receipt counts it as left waiting; the run is handed no more of that account's messages, which the receipt counts as not offered. A run's receipt never changes once given. A run ends no earlier than anything its receipt counts was done or noticed, and only mail noticed by its end is in its receipt. A held message sent back by the person does not count as the sorter using the run. "Last complete sort" for an account moves only when a run ends with nothing left waiting for that account. A message that vanished before it was sorted is recorded as no action, reason "gone before sorting", by Diligent. A run's receipt says `complete` only when every message it was offered is in its counts and none is left waiting or was never offered. `handover_level` is `full` or `reference`, `full` unless changed. `reference` means no request to Google is made because an agent asked. `sort_next` offers the oldest messages with no outcome, at most 10, and hands one over again while it is available and waits. An expired text or call with an unrecorded offer is skipped without taking a batch slot. For a `linked` outcome, `sort_record` may create a matter or update an existing one's sorted fields (title, next action, who owes it, summary, latest update, timing, kind, lane, main action), attach the message with its short quote, and propose a person for the matter. A proposed person is unconfirmed until the person accepts, and one the person took off a matter is not proposed for it again. A matter takes at most 50 people, any taken off it included. It never overwrites a field the person set: that field is left, the rest of the record lands, and the answer is `owner_field`. The two state changes it may make, and no others, are a close, to `done`, from `open`, `waiting` or `snoozed`, and a reopen, from `done` to `open`, when the linked message happened after the matter was closed: after the moment the person closed it, or after the message whose record closed it. A matter that came back onto the Brief, by the person or by a reopen, is closed only by a message that happened after that. It never changes a dismissed matter: the answer is `matter_dismissed` and nothing is recorded. Only the person reopens a dismissed matter. The link that carries a close does not reopen the matter. The reopen is part of the `sort_record` that links the message, and it is recorded under its caller. Closing a quiet run, recording a gone message and noting what a run was handed are Diligent's own bookkeeping, which a read may trigger. Texts and calls are sorted by the same rules and the same operations, with two differences. `handover_level` applies to mail only: a text or a call is handed whole at either level. And a call sorted as needing no action before its words arrived goes back to wait when they arrive. A call already linked to a matter stays linked, and the matter shows the new words.
- **brief.** A matter's ID never changes and is never reused. Every change adds a history line. `matter_set_state` stays the person's. The state changes a sort may make are in the [brief contract](../modules/brief/CONTEXT.md#what-a-sort-writes-on-a-matter). The person reopens a done matter with one tap. When a linked message can no longer be found at its source, the matter stays with its summary, quote and history, and shows "source no longer available". Each message's Source checks its source when pressed, and opens, as a link, only the very address connections build for that message in Gmail's own web mail. A saved view holds a name and a grid layout only, and the person's own fields and their values are the person's alone: no sort writes one. The freshness line is sorting's; the caller asks `sort_status`. `matter_get` returns the person id; the caller asks people. Lines marked Waiting stay visible under Waiting, and details are edited in place. The order within a group, the owner's decision, is in the [brief contract](../modules/brief/CONTEXT.md). A snoozed matter comes back to the Brief when its time comes. Each device remembers the layout of the Brief's grid, as the [app contract](../modules/app/CONTEXT.md) says.
- **links.** A message-to-matter link made by sorting is in force at once. A person link proposed by an agent shows as unconfirmed until the person accepts it. Piece 1's undo is `link_move_message` and `link_remove_person`, with `link_accept_person`. links reads no other part, so the work of `link_move_message` is brief's, and links makes the writes. `matter_merge` and `matter_split` are later and belong to no piece yet. Undoing one of them, when they exist, is a new link change and does not erase the earlier line. A name in a message is not a verified contact.
- **sources.** A message is identified by its kind, Diligent's own ID for the account, and the provider's own message ID. Diligent also gives each message an ID of its own, which a link names. That account ID is not a mail address. Reconnecting the same Google account keeps the same account ID. For a text or a call the account is its line: this install's own ID for it, a label, and the number as the phone reported it, which is shown and never identifies the line. Pairing again for the same device keeps its line. A phone paired as a new device gets a new line. A line is never moved between devices. Mail is read from the provider's mail address only. This part never sees the sign-in. A mailbox that cannot be read is not reachable. `gone` means the provider no longer has that message. A read from connections is `read`, `gone`, `needs_sign_in`, `not_reachable`, `rate_limited` (with the wait asked for, if any) or `refused_address`. `already_have` means that text or transcript is already stored. A capture device pushes, and the install never reaches out to a phone. The row of a text or a call is a source message like a mail's, IDs and times only. Its words are kept apart, with the time after which no read may return them, and one already past its year when it arrives is answered `too_old` and not stored. A text or a call whose words have been removed reads `gone`, and its read never answers `not_reachable`. A file the person brings in comes through calls in piece 4. How far back a newly connected mailbox is sorted is a setting, 14 days unless changed. This part does not own a clock.
- **connections.** Its written rules are the [connections contract](../modules/connections/CONTEXT.md). The lasting states are `connected`, `needs-sign-in` and `disconnected`. A disconnect erases the sign-in and leaves the account's row, with Diligent's ID for it and the provider's lasting ID, in `disconnected`. The person's own Google set-up is kept with its mailbox, as carefully as the sign-in. Account rows are kept until the person deletes them. Each outside sign-in is kept encrypted with a key that is not in the database, and that sign-in lives only in this part's rows. A sign-in that Google rejects becomes `needs-sign-in` and stays so until the person signs in again. A network failure changes nothing. Mail is read over HTTPS from the provider's mail address only, and a redirect elsewhere is refused, and the sign-in is not attached. A failure has one name. A read returns `read`, `gone`, `needs_sign_in`, `not_reachable`, `rate_limited` (with the wait asked for, if any) or `refused_address`. From piece two a send returns `sent`, `failed`, `outcome_unknown` or `needs_sign_in`. This part does not check whether a send was accepted.
- **effects.** Its written rules are the [effects contract](../modules/effects/CONTEXT.md). A draft is sent at most once, ever: no state of its claim allows another send request, by any request. A claim closes on evidence only, never on a clock: Gmail's answer to its one request, a mail in Sent with its Message-ID, or the owner's withdrawal of the draft confirmed by Gmail. An outcome Diligent cannot tell stays open, and the owner's choices are to check it or to withdraw the draft and send a new one. A save, a discard and a send of one draft take one fence, so Diligent never changes a draft under its own send. `sent` means Gmail took the mail, not that it arrived. An event that invites or notifies someone shows who gets notified before the tap. Only this part asks connections to send, and only in the owner's `mail_send`. What a prepared reply may hold is rule 2.
- **guides.** A recipe stays inside the operations this map names. It holds no real mailbox, token or customer data. The sorting guide adds no rule of its own.
- **access.** The command-line limit is rule 6. Every sign-in is kept only as a hash. That covers the password, agent tokens, the person's sessions and capture device sign-ins. Wrong tries of the password lock it for a while, and the lock ends by itself. A passkey can be added later. `agent_create` starts an agent at Read or Prepare. The signed-in person gives or takes Act through `agent_set`, as the [access contract](../modules/access/CONTEXT.md) describes. Act lasts until the person lowers it or uses a set-up code to reset the password. The code lowers every Act agent to Prepare. No kept answer, row, backup, activity line or log holds an agent token. The install keeps a hash. The bridge's agent sign-in is an agent token, never the person's password. A capture device is paired by the person: `capture_pair_start` makes the device's line if needed and shows a one-time code once, good for ten minutes. `capture_pair_finish` gives the device presenting that code its token and line ID. A code is used once, and only inside its ten minutes, which the landing that gives the token checks by its own clock. A lost token is replaced by the person, who starts pairing again for that device: the new code gives it a new token and stops the old one in the same landing. Switching a device off or removing it ends a code that is waiting for it. The token is kept only as a hash, and it does not run out by itself: it ends when the person switches the device off or removes it. A device is not a level. It may call only the operations marked for a device, which let it add and report, and it reads nothing. Its four doors are `texts`, `calls`, `contacts_in` and `people_out`, and a call through one that is off answers `door_off`. `people_out` is reserved: it is off, and no operation reads through it. An agent that is switched off is refused at once. Switching it off erases nothing: its matters stay. `sign_in`, and `password_set` with an unused set-up code, are the only operations a caller with no session may call, apart from `account_connect_finish` and, from piece three, `capture_pair_finish`, as their rows say. `sign_in`, `sign_out`, `password_set` and `capture_pair_finish` answer `not_allowed` to an agent sign-in, whichever way it comes in. `password_set` with a one-time set-up code sets the password without a session, ends every other session, and signs the calling device in, so the way back gets the person in whatever the password lock says. Only someone who controls the install's own hosting account can set that code, the install never shows it, and a new code is the way back from a forgotten password. A wrong code is not locked: its length is the limit on guessing. Without a code, `password_set` needs the person's session and the current password. How the code is made and used up, how long a lock lasts, when a session ends and how each sign-in is hashed are in the [access contract](../modules/access/CONTEXT.md).

## Shared shapes

Until a piece writes code, the shapes below are the plan in this map. That piece adds the shape to [contracts](../contracts/CONTEXT.md), first and alone, when its code first uses it. Agent and Who did it are written there now, with the shapes the door uses, and so are Matter, its history line, Link, Person, Source message, the handover level, a reading, Sort run and its receipt, and the Brief line. The shapes of texts and calls are written there ahead of the code that uses them: the mark that opens an operation to a device, Line and its freshness, and Kept words. The `device` caller, its doors and Capture device are in use.

- **Matter.** Written in [contracts](../contracts/CONTEXT.md#matter), with its history line. `version` goes up with every change. `kind` is `money`, `do` or `reply`. `lane` is a short tag: the lanes the person picked are offered first, and any other is still a lane. The line is `title`, `next_action`, `owed_by`, `summary`, `latest_update` and `timing`. `owed_by` is the person, the other party, or a name. `state` is `open`, `waiting`, `snoozed` (until `snoozed_until`), `done` or `dismissed`. `main_action` is `reply`, `schedule`, `contact` or `none`. `notes` and `due` are the person's only. `set_by_you` lists the fields the person has edited.
- **Source message.** Written in [contracts](../contracts/CONTEXT.md#source-message). `id` is Diligent's own ID for the message. `kind` is `mail`, `text` or `call`. `account` is this install's ID for the mailbox, or for the line of a text or a call, and `provider_id` is the provider's own ID. `thread`, the UTC times `happened_at` and `noticed_at`, and `hints`, which are label IDs from the mail client for a mail, and for a text or a call what the capture device said of it. `reachable` is `yes`, `gone` or `not_reachable`. `outcome` is none yet, `no_action`, `linked`, or `held` with a `reason`. `outcome_by`, `outcome_at` and `run` say who recorded it, when, and in which run. No subject, no sender, no body.
- **Person.** Identity, name, ways to reach them, and `confirmed` (`yes` or `no`). The ID, name and `confirmed` are written in [contracts](../contracts/CONTEXT.md#person), and ways to reach them, with the one normaliser, in [contracts](../contracts/CONTEXT.md#way-to-reach).
- **Link.** Written in [contracts](../contracts/CONTEXT.md#link). The two ends. `kind` is a message to a matter or a matter to a person. `state` is `proposed`, `active` or `removed`. It records who made it and when, who accepted it and when, and who removed it and when. A message link also carries a short quote, the sender's name and the date. A matter's link to a project is kept by links in a table of its own, with the matter, the project, `active` or `removed`, who made it and when, and who removed it and when.
- **Agent.** Name, level (`read`, `prepare` or `act`), on or off, and when it was made and last used.
- **Sort run.** Written in [contracts](../contracts/CONTEXT.md#sort-run), with its [receipt](../contracts/CONTEXT.md#receipt). Who owns it, the times, and how it ended: `finished`, `stopped` or `timed_out`. The receipt counts, per account, offered, no action, linked, held, gone, left waiting and not offered, and says `complete` or `partial`.
- **Prepared reply.** See rule 2.
- **Who did it.** `you` for the person, `agent:<id>`, `device:<id>`, or `diligent`.
- **Device.** Written in [contracts](../contracts/CONTEXT.md#caller): a third kind of caller, with four [doors](../contracts/CONTEXT.md#doors) and no level. An [operation](../contracts/CONTEXT.md#operation) says when a device may call it.
- **Line.** Written in [contracts](../contracts/CONTEXT.md#line), with its [freshness](../contracts/CONTEXT.md#line-freshness): its last complete check-in and its last try.
- **Kept words.** Written in [contracts](../contracts/CONTEXT.md#kept-words): the words of a text or a call's transcript, with the time after which they must not be returned.

## What is stored, and for how long

| Record | Holds | Kept |
| --- | --- | --- |
| Accounts | Label, address, Diligent's ID for the account, the provider's lasting ID, state, whether its sign-in may change mail, the person's own Google set-up, the sign-in while connected (both encrypted with a key that is not in the database) | Until the person deletes the row. The export file includes the row and no sign-in or set-up |
| Mail checks | For each account: a bookmark of how far mail was checked (Gmail's history ID) and when it was known good, the later pass under way with its page and the IDs it set aside on it, the look back under way with its listing's page and the IDs set aside on it, how far back it has got, what it set aside, the bookmark its listing is watched from, whether a shift was seen and which of its four states it is in, the last complete check, the last try and its result, the order of turns, and the claim of a check under way. No word of a mail | As long as the account's row |
| Started connections | A fingerprint of the one-time value, the return address, and what the start was given, encrypted | Until it connects, or until it has run out and the next start removes it |
| Source messages | IDs, thread ID, two times, hints, reachable, outcome. No subject, no sender, no body | Linked ones as long as their matter. Others one year |
| Daily text capture counts | For one device and UTC day: the number of texts accepted and the stored UTF-8 bytes of their party, sender and words | Counted on the day of the add's landing |
| Text and call words | For one source message: who it was with, the sender, the direction, the words, the count of attachments, what made a transcript, who brought it in and the time after which they must not be returned | One year, then removed. Audio and pictures never reach the install |
| Call parts awaited | The parts of a transcript that has not all arrived | Until the transcript is completed or replaced. Never past the earlier of seven days and the time after which the call's words must not be returned |
| Lines | Diligent's ID for the line, its label, the number as the phone reported it, and which device feeds it | Until the person deletes one |
| Capture devices | Name, kind, on or off, doors, a hash of the token, when made and last seen | Until removed |
| Started pairings | A fingerprint of the one-time code, and when it runs out | Until it is used, its device is switched off or removed, or another is started for its device. One that ran out stays until the next start that makes a code; a refused or repeated start removes none, and a row that ran out cannot pair |
| Device reports | The last report of each capture device, and its last report with nothing left to send. No history | The last ones only |
| Contact suggestions | A name with its numbers and mail addresses, and where it came from | Until accepted or dismissed |
| Matters | The matter fields | Until the person deletes them |
| Matter history | One short dated line per change, and who | With the matter |
| Saved views | A name and the Brief's grid layout: columns, widths, pins, one sort and a grouping. No row and no word of a matter | Until removed, then kept marked removed. The export file should include them |
| The person's fields and values | Each field's name, type and choices, and what each matter holds in it, as the person typed it | With the matter. A removed field is kept with its values. The export file should include them |
| Links | The link fields, including a quote of at most 300 characters | With the matter |
| People, projects, goals, steps | As the parts describe | Until the person deletes them |
| A person's numbers and mail addresses | Each as the person typed it, with its identity from the one normaliser, and who added it | Until the person removes it. Removing it leaves no copy in people's tables, a kept answer or an activity line; a text or call keeps its party as it was reported. The export file should include them |
| Prepared replies | New words, source IDs, kind, attribution, time and optional forward addresses. The kept save answer holds the returned draft IDs | Words and forward addresses are erased on first save, discard or after 30 days |
| Agents, the person's signed-in devices, sessions | Names, levels, and hashes of the password, agent tokens and sessions. A fingerprint of each used set-up code, and the count of wrong password tries | Until removed. A session ends by itself when it is not used. The export file holds none of those sign-ins |
| Sort runs, what each was handed, receipts and each message's outcome history | IDs, times, counts, the names of outcomes and their one-line reasons | One year |
| Send claims | For a mailbox and a draft: their IDs, the request ID, the draft's version, its Message-ID, which is of the form Diligent writes, a state, a reason's name, three times, and Gmail's IDs of the sent message. Before it is a claim the row is a hold: a kind, a token and a time. No address, no subject, no text | A hold until it is let go. A claim is not removed yet, and how long is not decided |
| Request IDs | For each change, as rule 5 says: the ID, a fingerprint of the input, and the answer | 30 days |
| Activity | Time, who, which operation, on what, the result's name. No message content and no token | One year |
| Settings | Lanes, lengths, check interval, `handover_level`, how far back a new mailbox is sorted. `handover_level`, `mail_look_back_days`, `mail_check_minutes` and `lanes` are written so far | Always |

The lengths are settings. Two checks stand behind rule 2: the tables that hold source messages and sort runs have no column for a message's words, and an acceptance check sorts made-up mail whose body, subject and sender each carry a mark of their own, and then searches the whole database and the program's log for all three. Neither shows that no agent could put a mail's words into a field it may write: rule 2 says what bounds that.

The year for unlinked message IDs, the 30 days for request IDs and the two size limits are proposals. Nothing deletes kept request answers until the clean-out slice. The year for text and call words is the retention this design uses. It is kept three ways, each built in piece three. The time after which the words must not be returned is written with them: 365 days after the message happened, and never later than 365 days after it was stored, by the database clock. A read holds that deadline at the landing that releases the words. An agent can still record a text it was handed before the deadline while the same run is open. And `cleanup_run` deletes them, once a day. What an agent wrote about a text or a call stays with its matter, a quote and a summary within the limits rule 2 gives for mail.

No backup holds a sign-in is a rule about the file `export_make` makes. That file leaves out every sign-in: outside sign-ins, the password hash, agent token hashes, sessions and capture device sign-ins. It holds no password. `export_restore` does not change the password of the install it is put into. After that file is put back, the person connects each account again and makes each agent's sign-in again. Backup and restore by that file are not in the six-piece order. The host can also restore the database to an earlier minute, for 7 days on the free host plan and 30 days on the paid one ([Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)). That host restore puts every row back as it was then, sign-ins included, so an agent switched off since then is on again, a level taken away since then can come back, an erased sign-in is back, and so are words removed since then. It stays available after the export file exists.

## Which piece first touches each part

| Part | 1 Mail to Brief | 2 Reply | 3 Texts | 4 Calls | 5 Projects and goals | 6 Calendar and contacts |
| --- | --- | --- | --- | --- | --- | --- |
| host, operations, access, store, cli, mcp, app | First | adds | adds | adds | adds | adds |
| connections | First, read mail, read-only | adds organising mail and unsent draft calls, then sending | | | | adds Calendar and Contacts |
| sources | First, mail | reads a mailbox live for the Mail tab | adds texts | adds calls | | |
| sorting | First | | same rules | same rules | | |
| brief | First | | | | | |
| links | First, including `link_move_message` and `link_remove_person` | | | | adds project links | |
| people | First, a name on the line | | adds numbers and contact suggestions | | the page | |
| effects | | First, unsent drafts | | | | adds events and contacts |
| plans | | | | | First | |
| guides | First, the sorting guide and the recipes | | | | | |

Sending a text is in neither piece three nor piece four. It is a later slice of its own, after prepared actions. The clean-out, `cleanup_run` and its daily run, is built in piece three.

A later piece adds operations and lanes. It does not change an operation an earlier piece shipped without changing the shared shape in `contracts/` first. `matter_merge` and `matter_split` are later and belong to no piece yet.

## One outside rule

On 2026-11-24 Google published the [Workspace AI Tools Addendum](https://workspace.google.com/terms/ai-tools), in force from 2027-02-01. A tool that reaches Google Workspace data, where that tool is or is driven by an AI agent, must use a Google MCP. Google's [announcement](https://workspaceupdates.googleblog.com/2026/11/mcp-servers-cli-standardized-usage-tiers-now-available.html) says agents must use Workspace MCP servers or the Workspace CLI to access Workspace data, rather than calling Workspace REST APIs directly. Technical enforcement begins on 2027-02-01. The dates are also on Google's [usage tiers page](https://developers.google.com/workspace/guides/quota-usage-tiers).

As designed, Diligent reads Gmail through that REST interface. `sort_next` can hand an agent each message at one of two levels:

- **`full`.** Diligent reads the mail from Gmail and passes the words through. Use starts at `full`.
- **`reference`.** Diligent passes only the message's IDs. The agent reads the mail through Google's own connection, which Google offers for Gmail ([set-up guide](https://developers.google.com/workspace/guides/configure-mcp-servers)), and records the outcome in Diligent as before.

Both levels are part of the seam. They are for mail: a text or a call does not come from Google, and is handed whole at either level.

In `reference`, no request to Google is ever made because an agent asked. When an agent's call would ask Google, Diligent answers `reference_level` before making any request, including a sign-in renewal, and `sort_next` uses the ID-only handover described above. The person can open the mailbox at either handover level. The Brief, the outcomes, the receipts and the screen are the same either way. The cost of `reference` is set-up: each agent also needs Google's connection for each mailbox, and Google's free tier allows 5,000 such requests a day per project.

Whether this program counts as a tool driven by an agent under that addendum is a legal reading that is still open, before other people use it with their mail. That reading is [issue 18](https://github.com/diligent-communications/diligent-communications/issues/18).
