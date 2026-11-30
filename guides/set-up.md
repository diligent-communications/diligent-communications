# Setting up Diligent

For a person starting from an empty install: the set-up code and the password, a Google set-up for each Gmail mailbox, connecting the mailbox, and an agent to sort. After the password, each step can be left for later and done in any order. The same steps work on the screen and at the command line.

## Try it first, with made-up mail

From the repository root, after `npm ci --ignore-scripts`:

```sh
node modules/host/test/try.ts
```

It starts an empty install that only this PC can reach, and prints its address, a set-up code made for that run, and a made-up Google set-up. Its Google is a pretend one, whose page is on the install itself and offers a work and a home account, and its Gmail holds made-up mail. Nothing reaches Google.

The trial is kept apart from your own Diligent. Use the commands it prints, not the ones below, which are for your own install:

- open its address in a private window or a browser profile of its own, so its sign-in is kept apart from any other install's;
- set `DILIGENT_HOME` to the trial's own command-line folder first, as it prints, so your own session and kept agents are never read or replaced, and give `--install` with the trial's address on every command;
- add the bridge to Claude Code or Codex with their settings in the trial's own folders (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`), under the trial's own names, `diligent-try` and the agent `try-sorter`, so nothing a recipe made is replaced. Each signs in again in that folder.

Skip the Google console in step 3. When the trial stops, its folders go with it. Stop it with Ctrl+C.

## 1. The install

[Run it on a PC](../README.md#run-it-on-a-pc) says how to start an install on your own PC, and how to make its set-up code and the key mailbox sign-ins are kept with. Running it in your own Cloudflare account comes with the trial.

## 2. The set-up code and the password

The set-up code is the install's secret `SETUP_CODE`. On a PC it is the `SETUP_CODE` line in `.dev.vars`. Only whoever controls the install's hosting account can set it, and the install never shows it. It works once.

On the screen, open the install's address: it goes to Settings. Under "Set the password with the set-up code", give the code and a password of 16 characters or more. That signs this device in, and it stays signed in.

At the command line, the same is:

```sh
node modules/cli/src/bin.ts --install <address> password_set --code
```

It asks for the code and the new password without showing them. On another device, sign in with the password: `sign_in` at the command line, or "Sign in" under Settings. If the password is ever forgotten, put a new code in the install's secret and set the password again.

## 3. A Google set-up for each mailbox

Diligent reads Gmail through a Google set-up of your own, made in Google's console while signed in as the mailbox's own Google account. One set-up serves one mailbox. It takes a few minutes.

1. Open the [Personal mode page](https://console.cloud.google.com/auth/overview/personal) of Google's console. It makes a project and its sign-in set-up in one step.
2. Choose "Web application", and give it the return address Diligent shows beside the form that connects a Gmail mailbox, under Settings, Mailboxes. It is the install's address followed by `/connect/google`, and Google needs it to match exactly. It must be `https://`, unless the install is on this PC's own address.
3. Leave "Use this client for an AI-powered agent" unticked. Diligent itself reads Gmail with this set-up, and no agent ever holds it. Google says this setting cannot be changed once the set-up is made.
4. Agree to Google's terms and continue.
5. Copy the client ID and the client secret Google shows. Google shows the secret only once.
6. Switch on the Gmail API for the project: in the console's menu, APIs & Services, Library, Gmail API, Enable. Without it, the mailbox connects but its mail cannot be checked, and Mailboxes says it could not be reached.

A mailbox of a Google Workspace organisation may also need its administrator to allow the set-up.

## 4. Connect the mailbox

On the screen, under Settings, Mailboxes, read the notice, then give the mailbox a label and the client ID and client secret, and choose Continue to Google. Allow on Google's page. Back on Mailboxes, the list says the mailbox is connected. Check now notices its mail; after that the schedule checks it every 15 minutes on Cloudflare. Its last 14 days are looked back at.

At the command line:

```sh
node modules/cli/src/bin.ts --install <address> account_connect_start --label Work --client_id <client ID> --client_secret
```

It asks for the client secret without showing it, and prints an address: open it in a browser and allow. The notice is on the screen only.

## 5. An agent to sort

An agent sorts the mail into the Brief, with a sign-in of its own at the level `prepare`. Follow the recipe for yours:

- [Claude Code](recipes/claude-code.md)
- [Codex](recipes/codex.md)
- [Orca](recipes/orca.md)

Each uses Diligent's local bridge, `diligent mcp`, which keeps the agent's token. The agent follows the [sorting guide](sorting.md).

## 6. Sorting

Ask your agent to sort, or set a schedule for it in your agent's own tool. Diligent never starts or wakes an agent. The top of the Brief says how fresh the sorting is, how many messages wait to be sorted, and how many are held.

## What this rests on

Google's own pages, read 2026-11-29. The console's screens need a sign-in and were not seen; these steps follow the pages.

- [Get started with the Google Auth Platform](https://support.google.com/cloud/answer/15544987), on Personal mode: "If you are building an application solely for your own use, you can use the Personal mode onboarding page to configure your project in Personal mode and generate an OAuth 2.0 client ID in a single step." "Select an Application type: Choose the platform for your OAuth client (Web application, Android, iOS, or Desktop app) and enter any required platform details (such as authorized redirect URIs for a web application)." "In the OAuth client created dialog, copy your Client ID and Client secret ... after you close this dialog, the full client secret will not be visible or downloadable again." And: "Only the Google Account that created the Personal mode application can sign in or authorize scopes for its OAuth clients."
- [Manage App Audience](https://support.google.com/cloud/answer/15549945): "Personal mode apps do not require OAuth app verification, are not subject to the OAuth user cap or 7-day test user token expiration, and do not display the unverified app screen. If your account belongs to a Google Workspace organization, user authorization of scopes associated with restricted Google Workspace services might still require configuration by your organization's administrators."
- [Create access credentials](https://developers.google.com/workspace/guides/create-credentials), on the AI-agent box: "You can't change this setting after you create the client." The same page also says "Note that client secrets aren't used for Web applications", which the Personal mode page does not say. Diligent uses the secret, and whether Google takes it is checked in the trial.
- [Manage OAuth Clients](https://support.google.com/cloud/answer/15549257): "Tagging an OAuth client does not grant additional scopes or privileges to access user data."
- [Using OAuth 2.0 for Web Server Applications](https://developers.google.com/identity/protocols/oauth2/web-server), on the return address: "Redirect URIs must use the HTTPS scheme, not plain HTTP. Localhost URIs (including localhost IP address URIs) are exempt from this rule."
- [Enable Google Workspace APIs](https://developers.google.com/workspace/guides/enable-apis): "In the Google Cloud console, go to Menu > APIs & Services > Library ... Click the API that you want to turn on. Click Enable."
- For the trial's own folders, Claude Code's [environment variables](https://code.claude.com/docs/en/env-vars), read 2026-11-30: "`CLAUDE_CONFIG_DIR` | Override the configuration directory (default: `~/.claude`). All settings, session history, and plugins are stored under this path." And Codex's [advanced configuration](https://learn.chatgpt.com/docs/config-file/config-advanced), read 2026-11-30: "Codex stores its local state under `CODEX_HOME` (defaults to `~/.codex`)."
- [Using OAuth 2.0 to Access Google APIs](https://developers.google.com/identity/protocols/oauth2), on when a sign-in stops working: "The user has revoked your app's access", "The refresh token has not been used for six months", and "The user changed passwords and the refresh token contains Gmail scopes." Diligent then shows the mailbox as needing a sign-in.
