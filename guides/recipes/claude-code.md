# Recipe: Claude Code

Connect Claude Code to Diligent so it can sort the person's mail into the Brief. Claude Code starts Diligent's local bridge, `diligent mcp`, as a command. The bridge keeps the agent's token, so the token is typed once, hidden, and is in none of Claude Code's settings and no shell history.

In the commands below, `<repo>` is the folder this repository is checked out in, and `<address>` is the install's address, such as `http://localhost:8787`.

To try Diligent first, from an empty install with made-up mail, use the commands `node modules/host/test/try.ts` prints instead of these: they keep the trial's command line, agent and Claude Code and Codex settings apart from your own. See [trying it first](../set-up.md#try-it-first-with-made-up-mail).

## What you need

- Node.js 24.12.0 or later, and this repository, checked out, with `npm ci --ignore-scripts` run once in it.
- A Diligent install you are signed in to, on the screen or at the command line.
- Claude Code.

## 1. Make the agent's sign-in

On the screen, under Settings, Agents, make an agent named `claude-code` at the level `prepare`. Or, at the command line:

```sh
node "<repo>/modules/cli/src/bin.ts" agent_create --name claude-code --level prepare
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

## 3. Add Diligent to Claude Code

```sh
claude mcp add --transport stdio --scope user diligent -- node "<repo>/modules/cli/src/bin.ts" mcp --agent claude-code
```

With `--scope user` it is there in every project, for your PC account only.

## 4. Check it

```sh
claude mcp get diligent
```

## 5. Ask it to sort

In Claude Code, say: "Sort my Diligent mail, following the sorting guide", and give it the [sorting guide](../sorting.md). Diligent never starts Claude Code: it sorts when you ask it to.

## Switch it off

On the screen, under Settings, Agents, switch `claude-code` off, or run `node "<repo>/modules/cli/src/bin.ts" agent_set --agent <its ID> --on false`. From its next call it is refused, and what it sorted stays. To stop the bridge keeping the token, run `node "<repo>/modules/cli/src/bin.ts" mcp --forget claude-code`. A bridge already running keeps the token it read until it stops, so switching the agent off is what stops it at once.

## Another way: a direct connection

Claude Code can also send the token itself, to the install's agent connection, reading it from an environment variable, so the token is in no command and no settings file. In a project's `.mcp.json`:

```json
{
  "mcpServers": {
    "diligent": {
      "type": "http",
      "url": "<address>/mcp",
      "headers": { "Authorization": "Bearer ${DILIGENT_AGENT_TOKEN}" }
    }
  }
}
```

Then set `DILIGENT_AGENT_TOKEN` to the token in the environment Claude Code starts in, and approve the server when Claude Code asks. The address must be `https://`, unless the install is on this PC's own address, because the token goes with every request. How that variable is kept is your system's, not something Claude Code or Diligent promises.

## What this rests on

Each quote is from Claude Code's own page, [Connect Claude Code to tools via MCP](https://code.claude.com/docs/en/mcp), read 2026-11-29.

- How a command is added: "`claude mcp add [options] <name> -- <command> [args...]`", and "the `--` (double dash) separates Claude's own options, such as `--transport`, `--env`, and `--scope`, from the command and arguments that run the server."
- Where it is kept: "User-scoped servers are stored in `~/.claude.json` and provide cross-project accessibility, making them available across all projects on your machine while remaining private to your user account."
- How to check it: "To check that Claude Code connected, run `claude mcp get <name>`".
- How it stops the bridge on Windows: "Claude Code closes the server's stdin, then ends the server's process tree if the process is still running 300 milliseconds later."
- The direct connection: "Claude Code supports environment variable expansion in `.mcp.json` files, allowing teams to share configurations while maintaining flexibility for machine-specific paths and sensitive values like API keys." "You can reference an environment variable in a server's `command`, `args`, `env`, `url`, or `headers` value", and "`${VAR}`: expands to the value of environment variable `VAR`". And: "For security reasons, Claude Code prompts for approval in interactive sessions before using project-scoped servers from `.mcp.json` files."

Not promised by that page, and not relied on here: how Claude Code finds a command by name on Windows, which is why the commands give Node and the full path.
