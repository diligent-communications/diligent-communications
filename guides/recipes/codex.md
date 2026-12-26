# Recipe: Codex

Connect Codex to Diligent so it can sort the person's mail into the Brief. Codex starts Diligent's local bridge, `diligent mcp`, as a command. The bridge keeps the agent's token, so the token is typed once, hidden, and is in none of Codex's settings and no shell history.

In the commands below, `<repo>` is the folder this repository is checked out in, and `<address>` is the install's address, such as `http://localhost:8787`.

To try Diligent first, from an empty install with made-up mail, use the commands `node modules/host/test/try.ts` prints instead of these: they keep the trial's command line, agent and Claude Code and Codex settings apart from your own. See [trying it first](../set-up.md#try-it-first-with-made-up-mail).

## What you need

- Node.js 24.12.0 or later, and this repository, checked out, with `npm ci --ignore-scripts` run once in it.
- A Diligent install you are signed in to, on the screen or at the command line.
- Codex: its command line, desktop app or editor extension.

## 1. Make the agent's sign-in

On the screen, under Settings, Agents, make an agent named `codex` at the level `prepare`. Or, at the command line:

```sh
node "<repo>/modules/cli/src/bin.ts" agent_create --name codex --level prepare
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

## 3. Add Diligent to Codex

```sh
codex mcp add diligent -- node "<repo>/modules/cli/src/bin.ts" mcp --agent codex
```

It goes into `~/.codex/config.toml`, which the Codex command line, desktop app and editor extension share.

## 4. Check it

```sh
codex mcp list
```

In Codex's terminal screen, `/mcp` shows the servers that are running.

## 5. Ask it to sort

In Codex, say: "Sort my Diligent mail, following the sorting guide", and give it the [sorting guide](../sorting.md). Diligent never starts Codex: it sorts when you ask it to.

## Switch it off

On the screen, under Settings, Agents, switch `codex` off, or run `node "<repo>/modules/cli/src/bin.ts" agent_set --agent <its ID> --on false`. From its next call it is refused, and what it sorted stays. To stop the bridge keeping the token, run `node "<repo>/modules/cli/src/bin.ts" mcp --forget codex`. A bridge already running keeps the token it read until it stops, so switching the agent off is what stops it at once.

## Another way: a direct connection

Codex can also send the token itself, to the install's agent connection, reading it from an environment variable. In `~/.codex/config.toml`:

```toml
[mcp_servers.diligent]
url = "<address>/mcp"
bearer_token_env_var = "DILIGENT_AGENT_TOKEN"
```

Then set `DILIGENT_AGENT_TOKEN` to the token in the environment Codex starts in. The address must be `https://`, unless the install is on this PC's own address, because the token goes with every request. How that variable is kept is your system's, not something Codex or Diligent promises.

## What this rests on

Each quote is from Codex's own pages, read 2026-11-29: [Model Context Protocol](https://developers.openai.com/codex/mcp), which now forwards to https://learn.chatgpt.com/docs/extend/mcp?surface=cli, and the [configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference).

- How a command is added: "`codex mcp add <server-name> --env VAR1=VALUE1 --env VAR2=VALUE2 -- <stdio server-command>`".
- Where it is kept: "Codex stores MCP configuration in `config.toml` alongside other Codex configuration settings. By default this is `~/.codex/config.toml`", and "The ChatGPT desktop app, Codex CLI, and IDE extension share this configuration."
- How to check it: "Run `codex mcp list` to see configured servers", and "In the `codex` TUI, use `/mcp` to see your active MCP servers."
- The direct connection: "`bearer_token_env_var` (optional): Environment variable name for a bearer token to send in `Authorization`." The configuration reference: "Environment variable sourcing the bearer token for an MCP HTTP server."

Not promised by those pages, and not relied on here: how Codex finds a command by name on Windows, which is why the commands give Node and the full path.
