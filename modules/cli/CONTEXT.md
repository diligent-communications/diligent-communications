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

A command is an operation: `diligent <operation> --<input> <value>`. Run it from the repository root as `node modules/cli/src/bin.ts`, or as `diligent` after `npm link`.

1. The operation's name and inputs come from the [operations list](../operations/CONTEXT.md). An unknown operation or input is refused here and nothing is sent. What was typed is never said or printed back where it could be a secret typed in the wrong place: not an input's value, not a name the list does not hold, and not an address that is refused. One typed thing is said back: an address the command line accepted, which is a scheme, name and port and nothing more, when the install there does not answer.
2. A secret input is never a command-line argument. It is asked for without being shown, or read as one line from a pipe. One given as an argument is refused and nothing is sent. An optional secret is asked for when it is named without a value, such as `--code` or `--current`.
3. For an operation that takes a request ID, one is made up unless `--request_id` gives one. Give the same one again to send a change again: [rule 5](../../map/target.md#rules-every-part-keeps).
4. The call goes to the install as the [host](../host/CONTEXT.md) describes, with the session as a cookie. An install's address is its scheme, name and port. A plain `http://` address is refused unless it is this PC's own, before a secret is asked for, so neither a session nor a typed password travels in the clear. A redirect is an error and is never followed.
5. It prints what the operation returned and adds nothing of its own. Anything it says itself, such as a question or a failure, goes to standard error. It ends with 0 when an answer was printed and with 1 when there is none to print.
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
| A session the install no longer knows is dropped | "a session the install no longer knows" |
| The session file goes where `DILIGENT_HOME` says | "the program itself runs" |
| It prints a new agent token once and no other sign-in | [store](../store/CONTEXT.md)'s `test/nothing-secret.test.ts` |

## Slice 5a: the local bridge (complete)

### Inputs

- Working: `src/bridge.ts`, `src/diligent.ts`, `src/bin.ts`
- Reference: [mcp](../mcp/CONTEXT.md)
- Reference: [operations](../operations/CONTEXT.md)

### Process

The bridge, `diligent mcp`, is for an agent that starts a command rather than holding a token itself. It holds one agent sign-in for each agent it keeps, and uses nothing else: it never reads or sends the person's session, and it never asks for the password. `mcp` is the one command that is not an operation, and no operation may have that name.

1. **Keeping a token.** `diligent [--install <address>] mcp --token` asks for the token without showing it, or reads one line from a pipe, as any secret is asked for. Given on the line, `--token <value>` or `--token=<value>`, it is refused, nothing is sent, and the value is not said back. The address is the one given, or else the one the command line remembers, and it is checked as an operation's is (step 4 above): its scheme, name and port, `https://`, or `http://` only for this PC's own address. What is typed must have the form of an agent token, `dla_` and 43 characters, or nothing is sent. The bridge then sends `whoami` with the token as `Authorization: Bearer`, with no cookie, and with a redirect an error. It prints what `whoami` returned. Only when that answer is `agent` does it keep the token, with the address, under the agent's own name, in `agents.json` in the command line's folder, beside the session file and as it is: the folder readable by this PC account only, the file too, where the system has such a rule. Otherwise it keeps nothing and ends with 1.
2. **Serving.** `diligent mcp [--agent <name>]` speaks the agent protocol on standard input and output, with the protocol's own maintained server, `@modelcontextprotocol/server`, and its stdio transport. Nothing of the protocol is written here. It serves as the agent named, or as the only one kept; with none kept, or more than one and none named, it says so and ends with 1. It takes no `--install`: the address kept with the token is the only one it sends that token to, and that address is checked again before it serves.
3. **Its tools** are the agent connection's own list, `toolList` of [mcp](../mcp/CONTEXT.md), made from the operations list. A tool call that names an operation is a POST to that operation's address at the kept install, with the agent's token, as an operation is called (step 4 above), and with a redirect an error. Its answer goes back unchanged, as the agent connection gives it. A name that is no operation becomes no address: it is answered `invalid_input`, as the door answers a name it does not know. No answer within 30 seconds (a proposal), a failure, or an answer that is not Diligent's is `unavailable` and nothing else.
4. **What it shows.** Standard output carries the protocol and nothing else. On standard error it says only its own fixed lines, when it cannot start. It never prints the token, a tool's input or an answer. An answer `not_signed_in` or `switched_off` goes to the agent like any other, and the token stays kept.
5. **Forgetting.** `diligent mcp --forget <name>` stops keeping that agent's token. Switching an agent off is the person's, on the install.
6. It ends when standard input closes.

### Outputs

- The local bridge, `diligent mcp`, which keeps an agent's own sign-in

### Check

`npm test` passes, and each hard rule below has a test in `test/bridge.test.ts` that fails when the rule is broken. The bridge runs there as its own program, started by a real client of the agent protocol, as an agent starts it, against a test install on this PC.

| Hard rule | Test |
| --- | --- |
| A token is kept only once the install answers `agent` to it, under that agent's name, with the address; a token the install does not know is not kept; what does not have a token's form is sent nowhere; the request carries the token and no cookie, and the person's session is never sent | "the bridge keeps an agent token only once" |
| A token is never an argument: given as one, nothing is sent, nothing is asked, and it is not said back | "a token is never an argument of the bridge" |
| A token goes only to the address it was kept with: a plain `http://` address not on this PC is refused before the token is asked for; serving takes no address; a kept address the bridge would not send to is refused; a redirect is never followed, when keeping and when serving | "the bridge sends a token only to the address it was kept with" |
| The tools are the agent connection's own list, and each answer is the one the agent connection gives, a refused one and an unknown name included; a sort runs from start to receipt through it, recorded under the agent | "an agent client through the bridge is offered the agent connection's own tools" |
| A switched-off agent is answered `switched_off`, and its token stays kept until it is forgotten | "a switched-off agent is answered switched_off through the bridge" |
| An install that does not answer is `unavailable`, and nothing more, with nothing said | "an install that does not answer is unavailable" |
| It ends by itself when standard input closes; standard output holds the protocol only, and never the token | "the bridge ends when standard input closes" |
| `mcp` is the one command that is not an operation | "mcp is the one command that is not an operation" |
| The bridge commands each recipe gives run as written | "the bridge commands each recipe gives run as written" |

## Still to come in piece one (draft)

Draft. Nothing more is planned for the command line in piece one. The [target map](../../map/target.md#the-parts) is the plan.

### Open

- Counted as characters divided by four, this contract with its references and working files is about 10,000 tokens, above the 8,000-token guide for one read, because it reads the host contract whole.
- On Windows the session file and the bridge's file are protected by the PC account's own folder, not by a rule on the file.
- Any program that can run commands as that PC account can read the bridge's file and act as each agent it keeps, at that agent's level, as it can act through the signed-in command line at the person's ([rule 6](../../map/target.md#rules-every-part-keeps)).
- The bridge's tools are this checkout's operations list. An install of another version may lack one, and then answers it as a name it does not know.
- The 30-second wait on a call to the install is a constant, not tested by a test that waits that long.
- The test holds the bridge to ending within 2 seconds of standard input closing, the time the protocol's own client waits before ending a server. Claude Code on Windows waits 300 milliseconds, and that is not tested.
- Typing a token at a keyboard without it being shown is not covered by a test, as for every secret. The piped line is.
- Typing a secret at a keyboard without it being shown is not covered by a test, because a test has no keyboard. The piped line is.
