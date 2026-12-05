# Diligent Communications

Diligent is an app that gathers what needs a person from their mail, texts and calls onto one page, the Brief, without keeping a copy of the mail.

> [!WARNING]
> Early. Runs with made-up data only. Not ready for real mail.

![The Brief on a phone, filled with made-up matters, one two-line row each. Under Money are a lumber invoice, a water bill, two deposits, a stone invoice and an energy bill, each with how long it has waited and its lane under its title, and who it is with and where it came from where those are known, and its next step at the right. Above them are when each mailbox was last checked, how fresh the sorting is, and a filter.](.github/brief-phone.png)

## Works today

- A first-run walk on the screen, from an empty install: set the password with the set-up code, or sign in; connect a mailbox; make an agent, with the commands its recipe needs; and pick lanes. Every step but the password can be left for later, and each says what is set up, worked out from the install itself; a skipped step is found again from the Brief, Settings and Mailboxes.
- The person sets a password, signs in, makes a sign-in with its own level for each agent, and sees a list of who did what.
- The person picks lanes, such as Work and Home. They are suggestions: a matter's Lane offers them first, the sorting guide asks an agent to use one when it fits, and any other lane is still a lane.
- The Brief: a grid, like a CRM tool's, with a row per matter in its kind, Money, Do and Reply, and the matters marked waiting under Waiting. Each row says who the matter is with, where it came from and how long it has waited. On a phone each matter is a two-line row. Each matter has a page, beside the grid on a wide screen, where the person edits its details in place, moves a message to another matter, and accepts or removes a person.
- The person does all of this from the screen or from a command line.
- An agent, on its own connection, can read the Brief, search it, open a matter or a person, and ask who it is. It can also list activity and agent sign-ins, check send status and open sources at Read, and read drafts at Prepare. Agent reads that need Gmail require the `full` handover level. The [target map](map/target.md#rules-every-part-keeps) says how the three ways in share one set of operations.
- An agent with the level Prepare sorts mail and texts into the Brief: it gives every message one outcome, no action, linked to a matter, or held with a reason, and the top of the Brief says how fresh that sorting is. This is proved on a pretend mailbox, which is test code only. The [sorting guide](guides/sorting.md) is what an agent follows.
- The person connects Gmail mailboxes, several at once, each with their own Google set-up, and signs one in again or disconnects it, from the screen or the command line. An agent may only list them. The [connections contract](modules/connections/CONTEXT.md) says what is kept, and how. This is proved against a pretend Google, which is test code only, and has not yet been tried against Google itself.
- Diligent notices new mail in each connected mailbox, by its IDs only: when the person presses Check now on Mailboxes or runs `mail_check`, and every 15 minutes on its schedule. A new mailbox is looked at 14 days back. The top of the Brief says when each mailbox's mail was last checked, and how far back a mailbox still looking back has got; a mailbox that could not be checked says why. The [sources contract](modules/sources/CONTEXT.md) says how. This is proved against a pretend Gmail, which is test code only, and has not yet been tried against Gmail itself.
- An agent sorting at the handover level `full` is handed each mail's sender, subject and body as plain text, read from Gmail when it asks and kept nowhere. The person opens a message's original in Gmail from its Source on the matter's page, which checks with Gmail when pressed, or asks with a form under Settings or `source_open`; a message Gmail no longer has is marked gone, and its matter stays. The [sources contract](modules/sources/CONTEXT.md) says how. This is proved against a pretend Gmail, which is test code only, and has not yet been tried against Gmail itself.
- An agent that starts a command, rather than holding a token, connects through the local bridge, `diligent mcp`, which keeps that agent's own sign-in. There is a recipe for [Claude Code](guides/recipes/claude-code.md), [Codex](guides/recipes/codex.md) and [Orca](guides/recipes/orca.md), and the [set-up guide](guides/set-up.md) walks from an empty install to sorting, the Google set-up for a mailbox included.
- The person pairs a capture device, the phone app or a feeder such as a call service, with a one-time code, and lists, switches off and removes it, under Settings, Capture and from the command line. A device gets a narrow sign-in of its own. Pairing gives the device a line. A paired device with its Texts door on can add made-up texts to its own line, and the signed-in person can add them to any line. The sorter can read and record them into the Brief. The Texts tab shows each line's conversations, and a text's Source on its matter opens it there. The Android pairing and check-in source is in [`phone/`](phone/). Installing it on a real phone, and Calls intake, are later steps. Real phone intake waits for [issue #129](https://github.com/diligent-communications/diligent-communications/issues/129) and a deployed capacity check. The [access contract](modules/access/CONTEXT.md#texts-and-calls-slice-2-capture-devices-in-review) says how pairing works. The [set-up guide](guides/set-up.md#try-texts-in-the-trial) has a short exercise with a made-up text.
- It runs on a PC, on Cloudflare's local runtime. Nothing is deployed, and no real mailbox has been read.

## Next

1. Hardening how mail is noticed.
2. A trial on a real mailbox.

The later pieces, in order, are in the [target map](map/target.md#which-piece-first-touches-each-part), and so is the [outside rule](map/target.md#one-outside-rule) that applies before others use Diligent with their mail.

## Run it on a PC

1. Install Node.js 24.12.0 or later, with npm. Then, from the repository root:

   ```sh
   npm ci --ignore-scripts
   ```

2. Make a set-up code. This one command writes a random one to `.dev.vars`, Cloudflare's local secrets file, which git ignores. It will not overwrite a code that is already there.

   ```sh
   node -e "require('node:fs').writeFileSync('.dev.vars', 'SETUP_CODE=' + require('node:crypto').randomBytes(32).toString('base64url') + '\n', { flag: 'wx' })"
   ```

   Then make the key that mailbox sign-ins are kept with. This command adds a random one to the same file, and does nothing if the file already has one. A lost or changed key means each mailbox signs in again.

   ```sh
   node -e "const fs = require('node:fs'); if (!/^SIGN_IN_KEY=/m.test(fs.readFileSync('.dev.vars', 'utf8'))) fs.appendFileSync('.dev.vars', 'SIGN_IN_KEY=' + require('node:crypto').randomBytes(32).toString('base64url') + '\n')"
   ```

3. Start it. The setting before the command stops the local tooling from keeping a record of each request's address, which for Google's return holds a sign-in code. On Linux or macOS:

   ```sh
   X_LOCAL_OBSERVABILITY=false npx wrangler dev
   ```

   In Windows PowerShell:

   ```powershell
   $env:X_LOCAL_OBSERVABILITY='false'; npx wrangler dev
   ```

   It prints the address it answers on, usually `http://localhost:8787`. The database is a local file under `.wrangler/`, which git also ignores. The local runtime does not run the schedule by itself: Check now on Mailboxes, or `node modules/cli/src/bin.ts mail_check`, checks mail.

4. Open that address in a browser. The first-run walk asks for the set-up code: copy it from `.dev.vars` and set a password of 16 characters or more. That signs this browser in, and the walk goes on to a mailbox, an agent and lanes. A set-up code works once. If the password is ever forgotten, put a new code in `.dev.vars` and set the password again.

5. From a command line, the same operations are commands. The password is asked for, never typed as an argument:

   ```sh
   node modules/cli/src/bin.ts --install http://localhost:8787 sign_in
   node modules/cli/src/bin.ts whoami
   node modules/cli/src/bin.ts agent_create --name sorter --level read
   ```

6. An agent connects to `http://localhost:8787/mcp` with the token `agent_create` returned, sent as `Authorization: Bearer <token>`. The token is shown once. Or the agent starts the local bridge, `node modules/cli/src/bin.ts mcp`, which keeps the token for it: the recipe for [Claude Code](guides/recipes/claude-code.md), [Codex](guides/recipes/codex.md) or [Orca](guides/recipes/orca.md) says how.

### Try it from empty

After step 1:

```sh
node modules/host/test/try.ts
```

It starts an empty install that only this PC can reach, with a pretend Google, whose page is on the install itself, and a pretend Gmail holding ordinary made-up mail. It prints the address, a set-up code made for that run and a made-up Google set-up. From there, use the commands it prints, which keep the trial apart from your own Diligent: a private browser window, a command-line folder of its own, and Claude Code's or Codex's settings in folders of their own. The [set-up guide](guides/set-up.md#try-it-first-with-made-up-mail) says why. Set the password, connect a pretend mailbox, make an agent, and have your own agent sort the mail into the Brief. No model is called by Diligent and nothing reaches Google. Its database is in memory and its files are in one temporary folder, removed when it stops if it can be. Stop it with Ctrl+C. It stops by itself after an hour.

### Look at the Brief with made-up matters

After step 1:

```sh
node modules/app/test/look.ts
```

It starts a local install that only this PC can reach, loads a made-up Brief straight into its database, has a pretend agent sort a pretend mailbox through the agent connection, connects two pretend mailboxes through a pretend Google whose page is on the install itself, checks their mail against a pretend Gmail until each mailbox has looked back to its edge, and prints the address and a password made for that run. No model is called: each pretend mail says how it is to be sorted. Like the tests, it also lets Cloudflare's tooling build the program in the checkout's `.wrangler/` folder. Its database is in memory, so no matter or message outlasts the run. Its other files are in one temporary folder, which it removes when it stops if it can: a folder the system still holds open, or one whose run was ended by force, is left in the system's temporary folder. The build in `.wrangler/` stays. Stop it with Ctrl+C. It stops by itself after an hour. Run it as `node modules/app/test/look.ts looking-back` to check mail once only and sort nothing, so Mailboxes and the Brief show a mailbox still looking back.

## Learn more

- The [target map](map/target.md) is the design of the finished app.
- The [repository guide](CONTEXT.md) finds the folder and contract for each part. The [generated map](map/README.md) draws them.
- The [contributing guide](CONTRIBUTING.md) says how to help and how to run the checks.
- The [security page](SECURITY.md) says how to report a problem privately.
- Diligent is under the [Apache License 2.0](LICENSE).
