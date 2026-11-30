# Recipe: Claude Code

Connect Claude Code to Diligent so it can sort the person's mail into the Brief. Claude Code starts Diligent's local bridge, `diligent mcp`, as a command. The bridge keeps the agent's token, so the token is typed once, hidden, and is in none of Claude Code's settings and no shell history.

In the commands below, `<repo>` is the folder this repository is checked out in, and `<address>` is the install's address, such as `http://localhost:8787`.

## What you need

- Node.js 24.12.0 or later, and this repository, checked out, with `npm ci --ignore-scripts` run once in it.
- A Diligent install you are signed in to, on the screen or at the command line.
- Claude Code.

## 1. Make the agent's sign-in

On the screen, under Settings, Agents, make an agent named `claude-code` at the level `prepare`. Or, at the command line:

```sh
node <repo>/modules/cli/src/bin.ts agent_create --name claude-code --level prepare
```

The token is shown once. Copy it for the next step.

## 2. Keep the token for the bridge

```sh
node <repo>/modules/cli/src/bin.ts --install <address> mcp --token
```

Paste the token when it asks. It is not shown as you type. The bridge keeps it only once the install has answered that it is an agent's token, and it says the name it keeps it under.

## 3. Add Diligent to Claude Code

```sh
claude mcp add --transport stdio --scope user diligent -- node <repo>/modules/cli/src/bin.ts mcp --agent claude-code
```

With `--scope user` it is there in every project, for your PC account only.

## 4. Check it

```sh
claude mcp get diligent
```

## 5. Ask it to sort

In Claude Code, say: "Sort my Diligent mail, following the sorting guide", and give it the [sorting guide](../sorting.md). Diligent never starts Claude Code: it sorts when you ask it to.

## Switch it off

On the screen, under Settings, Agents, switch `claude-code` off, or run `node <repo>/modules/cli/src/bin.ts agent_set --agent <its ID> --on false`. From its next call it is refused, and what it sorted stays. To stop the bridge keeping the token, run `node <repo>/modules/cli/src/bin.ts mcp --forget claude-code`.

## Another way: a direct connection

Claude Code can also send the token itself, to the install's agent connection:

```sh
claude mcp add --transport http --scope user diligent <address>/mcp --header "Authorization: Bearer <token>"
```

This puts the token on the command line, so in your shell's history, and in `~/.claude.json`. Claude Code's page says that file holds user-scoped servers; it does not say the file is encrypted. The bridge above keeps the token out of both.

## What this rests on

Each quote is from Claude Code's own page, [Connect Claude Code to tools via MCP](https://code.claude.com/docs/en/mcp), read 2026-11-29.

- How a command is added: "`claude mcp add [options] <name> -- <command> [args...]`", and "the `--` (double dash) separates Claude's own options, such as `--transport`, `--env`, and `--scope`, from the command and arguments that run the server."
- Where it is kept: "User-scoped servers are stored in `~/.claude.json` and provide cross-project accessibility, making them available across all projects on your machine while remaining private to your user account."
- How to check it: "To check that Claude Code connected, run `claude mcp get <name>`".
- How it stops the bridge on Windows: "Claude Code closes the server's stdin, then ends the server's process tree if the process is still running 300 milliseconds later."
- The direct connection, the page's example written there across two lines: "`claude mcp add --transport http secure-api https://api.example.com/mcp`" and "`--header "Authorization: Bearer your-token"`".

Not promised by that page, and not relied on here: how Claude Code finds a command by name on Windows, which is why the commands give Node and the full path.
