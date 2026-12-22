# Setting up Diligent

For a person starting from an empty install, following the set-up walk the screen opens on: the set-up code and the password, a Google set-up for each Gmail mailbox, connecting the mailbox, an agent to sort, and lanes. After the password, each step can be left for later and done in any order. The same steps work on the screen and at the command line.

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

### Try Texts in the trial

Texts come in on a line. A paired capture device can add texts to its own line, and the signed-in person can add a text to any line. The capture app is a separate part of the project, and installing it on a real phone is a later step, so in the trial you make a line and add a made-up text to it yourself.

First, on the screen, set the password with the trial's set-up code, connect the pretend mailbox and pick lanes, as the steps below say. Then, at a command line, set `DILIGENT_HOME` to the trial's own folder as the trial prints it, and start every command as it prints them, with the trial's address after `--install`. The commands below are written as they run from the repository root, with `<address>` for the trial's address.

Signing in on the screen signs in only that browser, so sign in at the command line too. Name `--password` without a value: it is asked for, and the typing is not shown.

```sh
node modules/cli/src/bin.ts --install <address> sign_in --password
```

Then make the agent that sorts, at the level `prepare`, under the name the trial's bridge starts, `try-sorter`, and keep its token for the bridge. These are the two commands the trial prints. `agent_create` shows the token once, and `mcp --token` asks for it:

```sh
node modules/cli/src/bin.ts --install <address> agent_create --name try-sorter --level prepare
node modules/cli/src/bin.ts --install <address> mcp --token
```

1. On the screen, open Settings, Capture, and choose **Pair a device**. Give it a name such as `Synthetic line`, leave the kind as Phone app, and choose **Create pairing code**. That makes the device and its line together. The code is for a capture app, and this exercise does not use it, so choose **Done** without copying it. The line says "Waiting to pair" from then on, because nothing finishes pairing.
2. Under the device, untick **Calls**. Nothing is changed until you choose **Save**: before that, the line above the switches still says Calls is on. After Save it reads "Doors on: Texts, Contacts". Check it at the command line before you add a text. `capture_list` shows `"calls": false` for the device:

   ```sh
   node modules/cli/src/bin.ts --install <address> capture_list
   ```

3. `line_list` shows each line with its `id` and label. The new line is there even though pairing was never finished:

   ```sh
   node modules/cli/src/bin.ts --install <address> line_list
   ```

4. Add one made-up text on that line. For `<UTC time>`, give a time from earlier today in the form `2026-12-03T16:45:00.000Z`. It must be within the last year and no more than five minutes ahead of now:

   ```sh
   node modules/cli/src/bin.ts --install <address> text_add --line <line ID> --via sms --provider_id made-up-0001 --direction in --with "Dana Whitcombe +1 555 0142" --sender "Dana Whitcombe" --happened_at <UTC time> --words "The tiler can come Thursday at 8 if someone can let him in. Can you confirm by tomorrow?" --attachments 0
   ```

   It answers `added`. A text dated a year ago or earlier is refused as too old, and one dated further ahead is refused until the clock catches up.
5. Ask your agent to sort, as [Sorting](#7-sorting) says. It connects through the bridge the trial prints for Claude Code or Codex, as `try-sorter`. The text is handed over whole, beside the made-up mail.
6. On the Brief, the text's matter says Text under From. Choose the row's **Source**. On the matter's page, choose Source beside the text, then **Open in Texts**. The Texts tab opens on that conversation with the text marked. On a narrow screen the rows have no Source, so open the matter first and choose Source beside the text there.

What this exercise was tried with: a fresh trial and made-up data only. A small client driven by hand spoke to the trial's own bridge as `try-sorter` and did the sorting, in place of Claude Code or Codex. The original's Source was opened at a desktop width and at 390 pixels wide in a browser's phone emulation, not on a phone. Pairing was never finished, and no capture device sent anything.

## 1. The install

These steps start an empty install on your PC. For a ready-made Brief, use the [local demo](../README.md#try-the-brief). For the first-run walk with a pretend mailbox, use the [empty-start trial](#try-it-first-with-made-up-mail).

1. Install Node.js 24.12.0 or later with npm. From the repository root, run `npm ci --ignore-scripts`.

2. Create a random setup code in `.dev.vars`, which Git ignores. The command leaves an existing file alone.

   ```sh
   node -e "require('node:fs').writeFileSync('.dev.vars', 'SETUP_CODE=' + require('node:crypto').randomBytes(32).toString('base64url') + '\n', { flag: 'wx' })"
   ```

   Add the key that protects saved mailbox sign-ins. Keep it with your local settings. If it changes or is lost, you will need to sign in to each mailbox again.

   ```sh
   node -e "const fs = require('node:fs'); if (!/^SIGN_IN_KEY=/m.test(fs.readFileSync('.dev.vars', 'utf8'))) fs.appendFileSync('.dev.vars', 'SIGN_IN_KEY=' + require('node:crypto').randomBytes(32).toString('base64url') + '\n')"
   ```

3. Start the local runtime. The setting keeps the tooling from recording request URLs, which can contain Google sign-in codes. On Linux or macOS, run:

   ```sh
   X_LOCAL_OBSERVABILITY=false npx wrangler dev
   ```

   In Windows PowerShell, run:

   ```powershell
   $env:X_LOCAL_OBSERVABILITY='false'; npx wrangler dev
   ```

   Open the address it prints, usually `http://localhost:8787`, and continue with the password step below. The database is under `.wrangler/`, which Git ignores. The local runtime needs a manual mail check. Use **Check now** in Mailboxes or, after signing in to the command line, run `node modules/cli/src/bin.ts --install <address> mail_check` with the address printed by the runtime. Press **Ctrl+C** to stop the runtime.

## 2. The password: the walk's first step

The set-up code is the install's secret `SETUP_CODE`. On a PC it is the `SETUP_CODE` line in `.dev.vars`. Only whoever controls the install's hosting account can set it, and the install never shows it. It works once.

On the screen, open the install's address. Anyone not signed in comes to the first step of the set-up walk, "Your password". Under "First time here", give the code and a password of 16 characters or more, and choose "Set the password". That signs this device in, it stays signed in, and the walk goes on to its next step. Under "Already set up", sign in with the password on another device.

Every step after this one can be skipped and done later. "Set-up steps", at the top of Settings and of Mailboxes, opens "What is set up", which says for each step what is there now and links to it; a mailbox that needs signing in again, or an agent that is switched off, is shown as needing attention. When no mailbox is connected, the top of the Brief says so, with Set up.

At the command line, the same is:

```sh
node modules/cli/src/bin.ts --install <address> password_set --code
```

It asks for the code and the new password without showing them. On another device, `sign_in` at the command line signs in with the password. The command line then stays signed in on that PC. That has a limit you should know: any program able to run commands as you on that PC, an agent included, can act as you through it, and that includes sending a draft. If the password is ever forgotten, put a new code in the install's secret and set the password again.

## 3. A Google set-up for each mailbox: the walk's second step

Diligent reads and organises Gmail through a Google set-up of your own, made in Google's console while signed in as the mailbox's own Google account. One set-up serves one mailbox. It takes a few minutes. The walk's step "Connect a Gmail mailbox" says the same, with the return address to give Google.

1. Open the [Personal mode page](https://console.cloud.google.com/auth/overview/personal) of Google's console. It makes a project and its sign-in set-up in one step.
2. Choose "Web application", and give it the return address the walk shows, which Mailboxes shows too beside the form that connects a Gmail mailbox. It is the install's address followed by `/connect/google`, and Google needs it to match exactly. It must be `https://`, unless the install is on this PC's own address.
3. Leave "Use this client for an AI-powered agent" unticked. Diligent itself reads Gmail with this set-up, and no agent ever holds it. Google says this setting cannot be changed once the set-up is made.
4. Agree to Google's terms and continue.
5. Copy the client ID and the client secret Google shows. Google shows the secret only once.
6. Switch on the Gmail API for the project: in the console's menu, APIs & Services, Library, Gmail API, Enable. Without it, the mailbox connects but its mail cannot be checked, and Mailboxes says it could not be reached.

A mailbox of a Google Workspace organisation may also need its administrator to allow the set-up.

Nothing in the console names the permission Diligent asks for. Google's page asks for the account, its address and `gmail.modify` to read, organise and draft mail. Google says the scope can also compose and send mail. Diligent sends a draft only when the owner asks it to, and never permanently deletes sent or received mail. The owner's Discard permanently deletes only the owner's unsent draft. A Personal mode set-up has no test users to add and no 7-day limit on its sign-ins, and only the Google account that made it can allow it.

**A mailbox connected before Diligent could organise mail** was allowed to read only. It still reads. To archive, label, star, move to Trash or mark as spam in it, sign it in again: on Mailboxes, choose Sign in again beside it, and allow on Google's page, leaving the Gmail permission ticked. Until then, those changes say the mailbox needs a wider permission. The same set-up serves; the console needs nothing new, as far as Google's pages say (see below).

## 4. Connect the mailbox

In the walk, choose "Continue to Mailboxes". There, read the notice, then give the mailbox a label and the client ID and client secret, and choose Continue to Google. Allow on Google's page. Back on Mailboxes, the list says the mailbox is connected. Check now notices its mail; after that the schedule checks it every 15 minutes on Cloudflare. Its last 14 days are looked back at. "Set-up steps" takes you back to the walk.

At the command line:

```sh
node modules/cli/src/bin.ts --install <address> account_connect_start --label Work --client_id <client ID> --client_secret
```

It asks for the client secret without showing it, and prints an address: open it in a browser and allow. The notice is on the screen only.

## 5. An agent to sort: the walk's third step

An agent sorts the mail into the Brief, with a sign-in of its own at the level `prepare`. The walk's step "Connect an agent" makes one, named `sorter` unless you change it, and shows its token once. Under it are two commands with this install's address: one to run once, which keeps the token for Diligent's local bridge, `diligent mcp`; and one to give your agent's tool, which starts the bridge as that agent, by its name. The recipe for your tool says where each goes:

- [Claude Code](recipes/claude-code.md)
- [Codex](recipes/codex.md)
- [Orca](recipes/orca.md)

The agent follows the [sorting guide](sorting.md).

## 6. Lanes: the walk's last step

A lane is a tag on each matter, such as Work or Home. In the walk's step "Your lanes", give the lanes you use, with a comma between them; an empty field picks none. They are suggestions: a matter's Lane offers them first, and an agent uses one when it fits, but any other lane is still a lane. At the command line, the same is `settings_set` with `--lanes`.

## 7. Sorting

Ask your agent to sort, or set a schedule for it in your agent's own tool. Diligent never starts or wakes an agent. The top of the Brief says how fresh the sorting is, how many messages wait to be sorted, and how many are held, and the walk's "What is set up" says the same in one line.

## If a token may be in the wrong hands

- **Capture device:** remove the device on Settings, Capture (or with `node modules/cli/src/bin.ts --install <address> capture_remove --device <its ID>`) or pair it again (`capture_pair_start` with `--device <its ID>` and finish pairing with the new code). Removing it stops the old token at once; pairing again stops it as soon as the new code is used. From then on the old token is treated as no sign-in at all. Switching a device off stops accepted work, while its token is still recognized and refused (refusal writes are bounded per UTC day; see the [door contract](../modules/operations/CONTEXT.md)).
- **Agent:** switch the agent off on Settings, Agents (or with `node modules/cli/src/bin.ts --install <address> agent_set --agent <its ID> --on false`), and stop any bridge from keeping the token as the agent's recipe says. Switching an agent off refuses every call at once, with refusal writes bounded per UTC day.

## Write mail

In Mail, choose Compose or open a conversation and choose Reply, Reply all or Forward. Use commas between addresses in To and Cc. The editor saves a draft after three quiet seconds and on Close. The editor's bar says when Gmail saved it or what got in the way.

Open Drafts to keep writing. A draft whose body Diligent cannot recreate opens read only. Its words can be copied into a new draft. If Gmail's draft ID is unavailable, the row opens the conversation for reading. Discard asks before deleting an unsent draft for good.

On a wide screen, drag the composer by its title bar, resize it from its edge, or open it full size in Mail. The title bar and bottom-right resize handle also take the arrow keys. Hold Shift for larger steps.

After Gmail saves the draft, Send starts a ten-second wait with Undo. Undo follows you to other screens and restores the saved draft in Mail. Closing the tab during the wait leaves the draft in Drafts. If Diligent cannot tell whether the mail went, Check reads what Gmail knows. An open claim shows the draft's subject and recipients when this device has them. Withdraw can permanently delete that unsent draft after you confirm. When Gmail takes the mail, the notice says so.

## Create GitHub issues from the Brief

Issue creation is off by default. To allow it on an authorized deployment, set all four Worker bindings below. The owner still reviews and confirms each issue in Brief.

| Binding | Value |
| --- | --- |
| `GITHUB_ISSUE_CREATION_ENABLED` | The string `true` enables creation. Omit it or use the string `false` to disable creation. |
| `GITHUB_ISSUE_DIRECT_AGENT_IDS` | Optional. Comma-separated durable 16-hex agent IDs (from `agent_list` or `whoami`, never display names) permitted to call `github_issue_submit` while switched on at Act. Omit or leave empty to keep direct agent submission off. Any malformed entry disables direct agent submission for all agents. |
| `GITHUB_ISSUE_WORKSPACE_ORIGIN` | Optional (required for `github_issue_submit`). The server-owned canonical workspace origin used to construct outbound Comms matter permalinks (for example `https://comms.example.com`; `http://` is permitted only for loopback hosts `127.0.0.1`, `localhost`, or `[::1]`). Must have no path, query, fragment, trailing slash, or credentials. |
| `GITHUB_ISSUE_REPOSITORY` | One private repository written as `OWNER/REPO`, with Issues enabled |
| `GITHUB_ISSUE_REPOSITORY_ID` | The same repository's numeric GitHub ID, set as a decimal string |
| `GITHUB_ISSUE_TOKEN` | A server-side secret with a fine-grained personal access token restricted to the selected repository. Grant Issues read and write, and Metadata read. Complete resource-owner approval if required. |

Use deployment-specific Worker variables for the switch, repository name and ID, and a Worker secret for the token. For local use, keep these values in the git-ignored `.dev.vars`. Use the numeric ID from GitHub's Get a repository response.

Diligent resolves that identity to GitHub's stable repository node ID. Immediately before sending the confirmed title and body, it checks that the same repository is private and still has Issues enabled. If the check fails or cannot verify the destination, creation stops. The check and creation are separate GitHub requests. A repository admin can still change visibility between them.

To roll back creation, remove the switch or set it to the string `false` in the active deployment. Existing issues, claims and receipts remain. Keep the repository settings and an Issues read and Metadata read credential to preserve receipt lookup and recovery. Disabling creation applies to new requests after the disabled configuration takes effect. A request already in flight may still finish.

For a saved receipt, select its issue number on the original Brief row to verify and open the current GitHub address. To recover an unresolved claim, open the matter's GitHub action, enter the existing issue number, review the verified title and destination, and select **Attach existing issue**. This adds a local receipt. A legacy receipt without a node ID needs the current configured name of the same numeric repository ID.

To try it locally with synthetic data and a fake GitHub provider, run `node modules/app/test/look-github-issues.ts` after installing dependencies. Add `--creation-off` to preview the disabled state.

## Read the trial tallies

In the Cloudflare dashboard, open the trial Worker and choose **Observability → Events**. Select the trial's time range and filter the custom field `event` to **trial_tallies**. Read or export `trigger`, `kind` and the `gmail` rows. Sum each row's count by call, transport, status and outcome. Compare the direct and bundle-envelope Gmail totals to the Gmail host totals in **Metrics**. Read inner parts and the OAuth calls separately. Check for nonzero `overflow` and missing invocations before treating the counts as complete.

On 2026-12-01, a custom row observed on the trial carried the request's method, full address and path in Cloudflare metadata even with invocation logs off. Diligent therefore skips the trial line for any request with a query string. These requests are missing from the totals, including Google's return and its `exchange` count.

The custom row observed on the trial carried neither CPU nor wall time. The log query cannot give processing time by invocation kind. The next option is an owner-authorized filtered Tail Worker that extracts only host CPU and the fixed trial summary from their shared trace event. See the [host contract](../modules/host/CONTEXT.md#process) for the fields and size bands.

## What this rests on

Google's own pages, read 2026-11-29, and those on permissions read again 2026-11-30. The console's screens need a sign-in and were not seen; these steps follow the pages, and are not yet checked against the console itself.

- [Get started with the Google Auth Platform](https://support.google.com/cloud/answer/15544987), on Personal mode: "If you are building an application solely for your own use, you can use the Personal mode onboarding page to configure your project in Personal mode and generate an OAuth 2.0 client ID in a single step." "Select an Application type: Choose the platform for your OAuth client (Web application, Android, iOS, or Desktop app) and enter any required platform details (such as authorized redirect URIs for a web application)." "In the OAuth client created dialog, copy your Client ID and Client secret ... after you close this dialog, the full client secret will not be visible or downloadable again." And: "Only the Google Account that created the Personal mode application can sign in or authorize scopes for its OAuth clients."
- [Manage App Audience](https://support.google.com/cloud/answer/15549945): "Personal mode apps do not require OAuth app verification, are not subject to the OAuth user cap or 7-day test user token expiration, and do not display the unverified app screen. If your account belongs to a Google Workspace organization, user authorization of scopes associated with restricted Google Workspace services might still require configuration by your organization's administrators." Read again on 2026-11-30, unchanged. The same page: "Projects configured with a user type of **Personal** limit authorization requests exclusively to the single Google Account that created the application."
- [Get started with the Google Auth Platform](https://support.google.com/cloud/answer/15544987), read 2026-11-30, says a Personal mode app does "not require verification: You do not need to submit your app for OAuth app branding verification or scope verification". Its steps for Personal mode name no page where a permission is added.
- [Manage App Data Access](https://support.google.com/cloud/answer/15549135), read 2026-11-30, is where a permission is added for any set-up: "To add a new scope, navigate to the Data Access page and click the "ADD OR REMOVE SCOPES" button". It also says "Using an unregistered scope, even if previously verified, will result in the user seeing the unverified app warning screen", and the Audience page says a Personal mode app does not display that screen. Neither page says whether a Personal mode set-up must add a permission there. These steps never added Diligent's read permission there either, and whether Google's page asked for it without that has not been seen here. If Google's page ever refuses the organising permission, add `https://www.googleapis.com/auth/gmail.modify` on the Data Access page and connect again.
- [Choose Gmail API scopes](https://developers.google.com/workspace/gmail/api/auth/scopes), on `gmail.modify`: "Read, compose, and send emails from your Gmail account. This scope does not allow immediate, permanent deletion of threads and messages".
- [Create access credentials](https://developers.google.com/workspace/guides/create-credentials), on the AI-agent box: "You can't change this setting after you create the client." The same page also says "Note that client secrets aren't used for Web applications", which the Personal mode page does not say. Diligent uses the secret, and whether Google takes it is checked in the trial.
- [Manage OAuth Clients](https://support.google.com/cloud/answer/15549257): "Tagging an OAuth client does not grant additional scopes or privileges to access user data."
- [Using OAuth 2.0 for Web Server Applications](https://developers.google.com/identity/protocols/oauth2/web-server), on the return address: "Redirect URIs must use the HTTPS scheme, not plain HTTP. Localhost URIs (including localhost IP address URIs) are exempt from this rule."
- [Enable Google Workspace APIs](https://developers.google.com/workspace/guides/enable-apis): "In the Google Cloud console, go to Menu > APIs & Services > Library ... Click the API that you want to turn on. Click Enable."
- For the trial's own folders, Claude Code's [environment variables](https://code.claude.com/docs/en/env-vars), read 2026-11-30: "`CLAUDE_CONFIG_DIR` | Override the configuration directory (default: `~/.claude`). All settings, session history, and plugins are stored under this path." And Codex's [advanced configuration](https://learn.chatgpt.com/docs/config-file/config-advanced), read 2026-11-30: "Codex stores its local state under `CODEX_HOME` (defaults to `~/.codex`)."
- [Using OAuth 2.0 to Access Google APIs](https://developers.google.com/identity/protocols/oauth2), on when a sign-in stops working: "The user has revoked your app's access", "The refresh token has not been used for six months", and "The user changed passwords and the refresh token contains Gmail scopes." Diligent then shows the mailbox as needing a sign-in.
