---
build_step: 1
status: draft
consumes: ["../host/CONTEXT.md", "../mcp/CONTEXT.md", "../operations/CONTEXT.md", "../../contracts/CONTEXT.md#answer", "../../contracts/CONTEXT.md#operation"]
produces: ["The `diligent` command: one operation per command", "The local bridge, `diligent mcp`, which keeps an agent's own sign-in"]
---
# cli — The command line

One job: `diligent` on the person's PC.

## What it owns

Nothing about mail or matters. It owns its session file on that PC.

## What it never does

It never holds a Google sign-in, it never writes the database, and it never keeps the password.

## Slice 1: the door (complete)

### Inputs

- Working: `src/diligent.ts`, `src/bin.ts`
- Reference: [host](../host/CONTEXT.md)
- Reference: [operations](../operations/CONTEXT.md)
- Reference: [Answer](../../contracts/CONTEXT.md#answer)
- Reference: [Operation](../../contracts/CONTEXT.md#operation)

### Process

The owner CLI obtains a view proof from `whoami` with its fixed session cookie, then echoes it for hosted SMS and sign-out. A confirmed sign-out clears that saved session and its proof.

A command is an operation: `diligent <operation> --<input> <value>`. Run it from the repository root as `node modules/cli/src/bin.ts`, or as `diligent` after `npm link`.

For a manual call transcript, use `diligent call_add --happened_at <UTC-time> --words-file <path>`. The CLI reads one UTF-8 text file, normalizes CRLF and sends its words as `words`, without sending the filename. The file option is exclusive with `--words` and uses the same 20,000 UTF-16-unit limit. `call_list` and `call_get --message <id>` use the same Prepare access as the other ways in.

1. The operation's name and inputs come from the [operations list](../operations/CONTEXT.md). An unknown operation or input is refused here and nothing is sent. What was typed is never said or printed back where it could be a secret typed in the wrong place: not an input's value, not a name the list does not hold, and not an address that is refused. One typed thing is said back: an address the command line accepted, which is a scheme, name and port and nothing more, when the install there does not answer.
2. A secret input is never a command-line argument. It is asked for without being shown, or read as one line from a pipe. One given as an argument is refused and nothing is sent. An optional secret is asked for when it is named without a value, such as `--code` or `--current`.
3. For an operation that takes a request ID, one is made up unless `--request_id` gives one. Give the same one again to send a change again: [rule 5](../../map/target.md#rules-every-part-keeps).
4. The call goes to the install as the [host](../host/CONTEXT.md) describes, with the session as a cookie. An install's address is its scheme, name and port. A plain `http://` address is refused unless it is this PC's own, before a secret is asked for, so neither a session nor a typed password travels in the clear. A redirect is an error and is never followed.
5. It prints what the operation returned and adds nothing of its own. Anything it says itself, such as a question or a failure, goes to standard error. It ends with 0 when an answer was printed and with 1 when there is none to print.
5a. An operation that hands over a file, `attachment_get`, saves it to the file `--save <file>` names, which must not be there yet: one that is, or no `--save`, is refused before anything is asked for. `--save` is the command line's own, taken only after such an operation, and refused after any other. The answer comes as a [file frame](../../contracts/CONTEXT.md#file-frame), read up to 36 MB. Only a whole frame is saved, made new so nothing is written over, and then the answer is printed, never the file's data. A frame cut short, or not ending in its answer, even after every letter of the file came, saves nothing and ends with 1.
6. The session file is `session.json` in the folder `DILIGENT_HOME` names. With that unset it is in the PC account's own settings folder: `%APPDATA%\diligent` on Windows, and `$XDG_CONFIG_HOME/diligent` or `~/.config/diligent` elsewhere. It holds the install's address, given once with `--install`, and the session. It never holds the password. A session belongs to the address that issued it: it is sent nowhere else, and it is dropped at once when `--install` names another address. The new address is remembered only after it has answered as an install does, so a mistyped one that fails is never where a later command sends a typed password. A session the install answers `not_signed_in` to is dropped too.

The command line stays signed in as the person, once per device. The limit that comes with that is [rule 6](../../map/target.md#rules-every-part-keeps).

### Outputs

- The `diligent` command: one operation per command

### Check

`npm test` passes, and each hard rule below has a test in `test/command-line.test.ts` that fails when the rule is broken.

| Hard rule | Test |
| --- | --- |
| It keeps its session on that PC and never the password | "the command line stays signed in on that PC" |
| It prints what the operation returned and adds nothing of its own | "it prints what the operation returned" |
| A secret is never a command-line argument | "a secret is never a command-line argument" |
| With no answer it prints nothing and ends with 1 | "when there is no answer to print" |
| No value, unknown name or refused address typed on the line is said or printed back. An accepted address is, when it does not answer | "nothing typed on the line that could be a secret is ever said or printed back", and "when there is no answer to print" for the address |
| A session is sent only to the address that issued it, and dropped when the address changes | "a session is sent only to the address that issued it" |
| A new address is remembered only after it answers as an install | "a new address is remembered only after it answers as an install" |
| A plain `http://` address is refused unless it is this PC's own | "a plain http address is refused" |
| A redirect is an error and is never followed | "a redirect is an error and is never followed" |
| A file is saved only when it came whole, to a new file named with `--save`, and its data is never printed; an empty file is saved; a frame cut anywhere or a body that fails saves nothing; a file already there, no `--save`, or `--save` after another operation sends nothing | "a file is saved only when it came whole" |
| A session the install no longer knows is dropped | "a session the install no longer knows" |
| The session file goes where `DILIGENT_HOME` says | "the program itself runs" |
| It prints a new agent token, a pairing code and a capture device's token once each, in the answer that carries it, and no other sign-in | [store](../store/CONTEXT.md)'s `test/nothing-secret.test.ts` |

## Slice 5a: the local bridge (complete)

### Inputs

- Working: `src/bridge.ts`, `src/diligent.ts`, `src/bin.ts`
- Reference: [mcp](../mcp/CONTEXT.md)
- Reference: [operations](../operations/CONTEXT.md)

### Process

The bridge, `diligent mcp`, is for an agent that starts a command rather than holding a token itself. It holds one agent sign-in for each agent it keeps, and uses nothing else: it never reads or sends the person's session, and it never asks for the password. `mcp` is the one command that is not an operation, and no operation may have that name.

1. **Where tokens are kept.** In `agents.json` in the command line's folder (step 6 above), beside the session file. The folder must be this PC account's alone, or the bridge keeps and reads nothing there: on Windows a folder inside the account's own profile folder; elsewhere a real folder, not a link, that this account owns and nobody else may read, write or enter. A new folder is made so. The file is written whole to a new file of this account's alone and then put in place of the old one in one step. Keeping and forgetting take a lock file first, so changes made at once all land. A file that is there but cannot be read, or that the bridge did not write, is never written over: the change is refused. Every agent name is kept as it is, `__proto__` among them.
2. **Keeping a token.** `diligent --install <address> mcp --token` asks for the token without showing it (ignoring leading empty line breaks before any key on a keyboard), or reads one line from a pipe, as any secret is asked for. The address is always given: it is never taken from the session file. Given on the line, `--token <value>` or `--token=<value>`, the token is refused, nothing is sent, and the value is not said back. The address is checked as an operation's is (step 4 above). Empty input is refused as nothing typed without sending or keeping anything, and non-empty input must have the form of an agent token, `dla_` and 43 characters, or nothing is sent. The bridge then sends `whoami` with the token as `Authorization: Bearer`, with no cookie, and with a redirect an error. It keeps the token only on a success that answers `agent` with the agent's ID, name and level and does not hold the token, and prints those fields and no others; on a refusal it prints the refusal's name only. An agent of the same name already kept for another install is not replaced: the keep is refused, and the person forgets that one first. The same agent kept again from its own install is kept again. The next command it says is written with the agent's name only when the name can be written into a command as it is.
3. **Serving.** `diligent mcp [--agent <name>]` speaks the agent protocol on standard input and output, with the protocol's own maintained server, `@modelcontextprotocol/server`, and its stdio transport. Nothing of the protocol is written here. It serves as the agent named, or as the only one kept. It takes no `--install`: the address kept with the token is the only one it sends that token to, and that address is checked again before it serves.
4. **Its tools** are the agent connection's own list, `toolList` of [mcp](../mcp/CONTEXT.md). Each call is answered as the install's agent connection answers it for that token, whatever state the token is in, and the bridge sends the install only what the agent connection would let reach it:
   - An operation that needs a level is a POST to that operation's address at the kept install, with the agent's token, as an operation is called (step 4 above). The install reads the current level on every request. After a grant of Act, keep the replacement token and restart a bridge that was already running with the old token. The door refuses a token it does not know before any work, and that answer, that no one is signed in, is given back as the agent connection refuses such a request.
   - An operation that is the person's and needs no sign-in, such as `sign_in` or `password_set`, and a name that is no operation, are never sent. The bridge asks `whoami`, a read, and answers from it: a token the install does not know is refused as the agent connection refuses it; a switched-off agent is answered `switched_off`; an agent is answered `not_allowed`, or `invalid_input` for a name that is no operation, as the door answers an agent. Such a refused call leaves no line in the install's record, where on the agent connection it would leave one.
   - No answer within 30 seconds (a proposal), a failure, an answer that is not Diligent's, or one that holds the bridge's own token, is `unavailable` and nothing else.
5. **What it shows.** Standard output carries the protocol and nothing else. On standard error it says only its own fixed lines, when it cannot start. It never prints the token, a tool's input or an answer.
6. **Forgetting.** `diligent mcp --forget <name>` stops keeping that agent's token for any bridge started after it. A bridge already running keeps the token it read until it stops; switching the agent off on the install is what stops it at once.
7. It ends when standard input closes.

### Outputs

- The local bridge, `diligent mcp`, which keeps an agent's own sign-in

### Check

`npm test` passes, and each hard rule below has a test in `test/bridge.test.ts` that fails when the rule is broken. The bridge runs there as its own program, started by a real client of the agent protocol, as an agent starts it, against a test install on this PC. The command line's own requests in those tests go through a way of sending that refuses any address but this PC's before it sends anything.

| Hard rule | Test |
| --- | --- |
| A token is kept only on a success that answers `agent`, under that agent's name, with the address; only the agent's ID, name and level are printed, or a refusal's name; a token the install does not know is not kept; what does not have a token's form is sent nowhere; the request carries the token and no cookie, asks for a redirect to be an error, and the person's session is never sent | "the bridge keeps an agent token only once" |
| A token is never an argument; keeping one needs the address given and never takes the one the command line remembers | "a token is never an argument of the bridge" |
| A token goes only to the address it was kept with: a plain `http://` address not on this PC is refused before the token is asked for; serving takes no address; a kept address the bridge would not send to is refused; a redirect is never followed, when keeping and when serving | "the bridge sends a token only to the address it was kept with" |
| In each state of the token, an agent at `prepare`, one at `read`, one switched off, and one the install does not know, every call, the person's own that need no sign-in among them and names that are no operation, is answered as the agent connection answers it; with a token the install does not know, no call changes anything in the install, a `password_set` with an unused set-up code among them | "in every state of its token the bridge answers as the agent connection does" |
| An answer that holds the bridge's own token reaches neither the terminal nor the agent; keeping trusts only a successful answer, prints only the agent's fields, and writes no name into a command that cannot be written there as it is | "an answer that holds the bridge's own token" |
| The tools are the agent connection's own list, and a sort runs from start to receipt through it, recorded under the agent | "an agent client through the bridge is offered the agent connection's own tools" |
| The folder must be this account's alone: on Windows one outside the profile folder is refused before it is made; elsewhere one others can reach is refused before the token is asked for, and a new one, with its file, is this account's alone | "the bridge keeps its tokens in a folder of this PC account's alone" |
| Keeping and forgetting at once lose nothing; a file that cannot be read is never written over; `__proto__` is kept and forgotten like any name | "keeping and forgetting at once lose nothing" |
| An agent of the same name from another install is refused, and the kept one stays as it was; the same agent from its own install is kept again | "an agent of the same name from another install is refused" |
| A switched-off agent is answered `switched_off`, and its token stays kept until it is forgotten | "a switched-off agent is answered switched_off through the bridge" |
| An install that does not answer is `unavailable`, and nothing more, with nothing said | "an install that does not answer is unavailable" |
| It ends by itself when standard input closes; standard output holds the protocol only, and never the token; the test's child is ended whatever fails | "the bridge ends when standard input closes" |
| `mcp` is the one command that is not an operation | "mcp is the one command that is not an operation" |
| The bridge commands each recipe gives, run with the same words, keep, start and forget that recipe's own agent. How the outside tool itself starts the command is not tested | "the bridge commands each recipe gives, run with the same words" |
| Trying it from empty prints commands that use a command-line folder of its own, name the trial's install on every command, register the bridge in agent-tool folders of its own under names of its own, and leave the person's own command-line folder as it was | "trying it from empty uses its own command-line folder" |
| The hidden prompt ignores leading empty line breaks before any key, handles backspace, Ctrl+C, Ctrl+D, EOF and piped lines without echoing the secret, and empty token input reports that nothing was typed without sending or keeping anything | `test/hidden-prompt.test.ts` |

## Slice 5b: a named agent in ordinary commands

### Process

`--agent <name>` calls an ordinary operation as the agent the bridge keeps under that name, with the token kept for it, instead of as the person's session. It is the same kept identity the bridge serves: the same `agents.json`, the same operation list and input handling, and the same Host authorization at the install.

1. The name is read from `agents.json` as the bridge reads it. A name it does not keep, a file it cannot read, or more than one agent of that name, is refused, and nothing is sent. There is no fallback to the person's session: a named command does not read, write or send `session.json`.
2. The token goes only to the address kept with it, checked as an operation's address is. A `--install` that names another address is refused, and a redirect is an error, never followed.
3. The operation is the ordinary one, with the same inputs. A secret is still asked for, never taken from an argument. For an operation at the person's level (`you` or `none`) no secret is asked. An operation that needs no sign-in is answered only after the agent is checked, as the bridge checks it, so a token the install does not know runs nothing; the install refuses the rest. A file operation is the person's, and a named agent never saves its file.
4. It prints the install's answer and adds nothing of its own. A switched-off agent, a token the install no longer knows, and a level too low are the install's own explicit refusals, unchanged.
5. `--agent <name>` before an operation selects the caller's identity. After an operation with an `agent` input, it names that operation's subject. For operations without that input, a trailing `--agent <name>` is also accepted. Duplicate identity selectors are refused. `diligent mcp --agent <name>` still serves as that agent.

### Check

`npm test` passes, and each hard rule below has a test in `test/named-cli.test.ts` that fails when the rule is broken.

| Hard rule | Test |
| --- | --- |
| A named command is the same kept identity, operation and answer through the ordinary command line and the bridge, and a repeat with the same request ID is the kept answer, recorded once under the agent | "a named agent reads and acts through the ordinary command line exactly as through the bridge" |
| Read and Prepare agents are refused an Act operation, and the matter is unchanged | "Read and Prepare agents are refused an Act operation through the named command line" |
| The person's own operations are refused, no secret is asked for them, and no file is saved | "the person's own operations are refused to a named agent, and no file is saved" |
| A named command never falls back to the person's session; a missing, unreadable, rotated or switched-off credential is refused explicitly | "a named command never falls back to the person's session, and a missing, unreadable, rotated or switched-off credential is refused" |
| The token goes only to the address it was kept with; a mismatched `--install`, an address not fit for a token, or two agents of one name is refused | "a named agent sends its token only to the install it was kept with, and one name means one agent" |
| A redirect is never followed, and no token reaches the terminal, even from an answer that holds it | "a named call follows no redirect, and no token reaches its output" |
| Existing forms stay: `agent_set --agent` is still its own input | "the existing forms are kept: --agent is still agent_set's own input" |

## Still to come in piece one (draft)

Draft. Nothing more is planned for the command line in piece one. The [target map](../../map/target.md#the-parts) is the plan.

### Open

- Use `text_add` on the command line with made-up texts. Shell history can keep the words and other arguments.

- Counted as characters divided by four, this contract with its references and working files is about 10,000 tokens, above the 8,000-token guide for one read, because it reads the host contract whole.
- On Windows the session file and the bridge's file are protected by the PC account's own folder, not by a rule on the file. That the profile folder is the account's alone is Windows' own default, which the bridge does not check and no test shows.
- Any program that can run commands as that PC account can read the bridge's file and act as each agent it keeps, at that agent's level, as it can act through the signed-in command line at the person's ([rule 6](../../map/target.md#rules-every-part-keeps)).
- The bridge's tools are this checkout's operations list. An install of another version may lack one, and then answers it as a name it does not know.
- The 30-second wait on a call to the install is a constant, not tested by a test that waits that long.
- The test holds the bridge to ending within 2 seconds of standard input closing, the time the protocol's own client waits before ending a server. Claude Code on Windows waits 300 milliseconds, and that is not tested.
- A real operating-system keyboard is not driven by an automated test; the raw-mode hidden prompt stream (including leading line breaks, backspace, Ctrl+C, Ctrl+D, EOF and no echo) and piped lines are covered in `test/hidden-prompt.test.ts`.
- A bridge started with a token the install does not know, or no longer knows, still lists its tools, which the agent connection refuses to such a token. Every call it then makes is refused as the agent connection refuses it.
- A lock file left by a program that stopped is taken over after 60 seconds, and a change waits 10 seconds for another to finish (both proposals). Neither time is tested.
- A malformed answer, and a wait that runs out while a call is on its way, are tested only as an install that cannot be reached.
- A real operating-system keyboard is not driven by an automated test for other secret prompts either; the raw-mode hidden prompt stream and piped lines are covered in `test/hidden-prompt.test.ts`.
