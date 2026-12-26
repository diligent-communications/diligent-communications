# Recipe: Orca

Give an Orca bot Diligent as a tool of its own, so it can sort the person's mail into the Brief, on a schedule the person sets. Orca starts Diligent's local bridge, `diligent mcp`, as a command. An Orca bot's own tools take a server's address or the command that starts it, with no way to send a token, so the bridge keeps the agent's token: it is typed once, hidden, and is in none of Orca's settings.

In the commands below, `<repo>` is the folder this repository is checked out in, `<address>` is the install's address, such as `http://localhost:8787`, and `<bot>` is the name of the Orca bot.

To try Diligent first, from an empty install with made-up mail, use the commands `node modules/host/test/try.ts` prints instead of these: they keep the trial's command line, agent and Claude Code and Codex settings apart from your own. See [trying it first](../set-up.md#try-it-first-with-made-up-mail).

## What you need

- Node.js 24.12.0 or later, and this repository, checked out, with `npm ci --ignore-scripts` run once in it.
- A Diligent install you are signed in to, on the screen or at the command line.
- Orca, with the bot that is to sort.

## 1. Make the agent's sign-in

Give the Orca bot an agent of its own, so the Brief's history says which agent did what. On the screen, under Settings, Agents, make an agent named `orca-sorter` at the level `prepare`. Or, at the command line:

```sh
node "<repo>/modules/cli/src/bin.ts" agent_create --name orca-sorter --level prepare
```

The token is shown once. Copy it for the next step.

## 2. Keep the token for the bridge

```sh
node "<repo>/modules/cli/src/bin.ts" --install <address> mcp --token
```

Paste the token when it asks. It is not shown as you type. On Windows, you can also pipe the copied token straight from your clipboard in PowerShell so it never touches shell history:

```powershell
Get-Clipboard | node "<repo>/modules/cli/src/bin.ts" --install <address> mcp --token
```

The bridge keeps it only once the install has answered that it is an agent's token, and it says the name it keeps it under.

## 3. Give the bot Diligent as its own tool

```sh
orca bot tools add "node <repo>/modules/cli/src/bin.ts mcp --agent orca-sorter" --name diligent-orca --bot <bot>
```

Only this bot gets the tool. A bot also keeps every tool from your own Claude Code or Codex set-up, so if you followed the Claude Code recipe, the bot sees that `diligent` too, signed in as the other agent. The name `diligent-orca` keeps the two apart: tell the bot to use `diligent-orca`.

## 4. Check it

```sh
orca bot tools --bot <bot>
```

A tool that will not start says so.

## 5. Sort on a schedule

```sh
orca automations create --name "Sort Diligent" --bot <bot> --trigger "*/30 * * * *" --prompt "Sort my Diligent mail with the diligent-orca tool, following the sorting guide."
```

Give the bot the [sorting guide](../sorting.md). The schedule is the person's, set in Orca: Diligent never starts or wakes an agent.

## Switch it off

On the screen, under Settings, Agents, switch `orca-sorter` off, or run `node "<repo>/modules/cli/src/bin.ts" agent_set --agent <its ID> --on false`. From its next call it is refused, and what it sorted stays. To stop the bridge keeping the token, run `node "<repo>/modules/cli/src/bin.ts" mcp --forget orca-sorter`. A bridge already running keeps the token it read until it stops, so switching the agent off is what stops it at once. To take the tool away, run `orca bot tools rm diligent-orca --bot <bot>`.

## What this rests on

Orca's own installed help and bundled guide, read 2026-11-29 from Orca 1.4.281. No public web page of Orca's was found for these; each quote names the command whose help it is from, or the bundled guide's page.

- How a bot gets a tool, from `orca bot tools add --help`: "Usage: orca bot tools add <url|command> [--name <name>] [--bot <name>] [--json]", "Give a bot a tool of its own: an MCP server by its URL or the command that starts it", and "Quote a command: orca bot tools add "npx -y @notionhq/notion-mcp-server". Only this bot gets it; it keeps every tool from your own setup too. A server that signs in in a browser needs `orca bot tools connect <name>` once." No option sends a header or a token, and Diligent's agent connection does not offer the sign-in in a browser that this names, so the bridge holds the token.
- How to check it, from `orca bot tools --help`: "List a bot's own tools (MCP servers) and the ones it gets from your Claude Code or Codex", and "Run from a bot’s chat it lists that bot’s tools; a tool that needs a sign-in or won’t start says so."
- How a tool is taken away, from `orca bot tools rm --help`: "Usage: orca bot tools rm <name> [--bot <name>] [--json]" and "Remove one of a bot's own tools".
- The schedule, from `orca automations create --help`: "Usage: orca automations create --name <name> (--trigger <preset|cron|rrule> | ...) --prompt <text> (... | --bot <name> ...)", and "--trigger accepts a preset: hourly, daily, weekdays or weekly ... Or a 5-field cron expression, e.g. --trigger "*/10 * * * *" (every 10 minutes)".

Not promised by Orca's help: how a quoted command is split, so the path inside it is not quoted, and a `<repo>` path with spaces in it is untried; and which environment and working folder the command runs with. The bridge finds its kept token in the command line's folder for your PC account, from that account's settings folder (`APPDATA` on Windows, `XDG_CONFIG_HOME` or the home folder elsewhere) or `DILIGENT_HOME`. A command started without those finds no token and says so; that is untried with Orca.
