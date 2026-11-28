# Diligent Communications

Diligent is an app that gathers what needs a person from their mail, texts and calls onto one page, the Brief, without keeping a copy of the mail.

> [!WARNING]
> Early. Runs with made-up data only. Not ready for real mail.

![The Brief on a phone, filled with made-up matters. Under Money are a lumber invoice, a water bill and a porch deposit. Under Do are a trailer registration and an order of deck sealant. Each line shows its next step, its lane, and Done and Source buttons.](.github/brief-phone.png)

## Works today

- A person sets a password and signs in, and makes a sign-in with its own level for each agent.
- A list shows who did what.
- The Brief: one line per matter, grouped Money, Do and Reply, with lane and Waiting filters. Each matter has a page where its details are edited in place, a message is moved to another matter, and a person is accepted or removed.
- Every one of these is the same operation from the screen, from a command line and from an agent connection. An agent may use only what its level allows.
- It runs on a PC, on Cloudflare's local runtime. Nothing is deployed and no mailbox is read, so a real install's Brief is empty.

## Next

- Sorting: an agent gives each message one outcome ([#27](https://github.com/diligent-communications/diligent-communications/issues/27)).
- Reading a real mailbox, which finishes the first piece, mail to the Brief.
- A review of the mail provider's terms before anyone else uses Diligent with their mail ([#18](https://github.com/diligent-communications/diligent-communications/issues/18)).
- The later pieces, in order, are in the [target map](map/target.md#which-piece-first-touches-each-part).

## Run it on a PC

1. Install Node.js 24.12.0 or later, with npm. Then, from the repository root:

   ```sh
   npm ci --ignore-scripts
   ```

2. Make a set-up code. This one command writes a random one to `.dev.vars`, Cloudflare's local secrets file, which git ignores. It will not overwrite a code that is already there.

   ```sh
   node -e "require('node:fs').writeFileSync('.dev.vars', 'SETUP_CODE=' + require('node:crypto').randomBytes(32).toString('base64url') + '\n', { flag: 'wx' })"
   ```

3. Start it:

   ```sh
   npx wrangler dev
   ```

   It prints the address it answers on, usually `http://localhost:8787`. The database is a local file under `.wrangler/`, which git also ignores.

4. Open that address in a browser. Copy the set-up code from `.dev.vars` and set a password of 16 characters or more. That signs this browser in. A set-up code works once. If the password is ever forgotten, put a new code in `.dev.vars` and set the password again.

5. From a command line, the same operations are commands. The password is asked for, never typed as an argument:

   ```sh
   node modules/cli/src/bin.ts --install http://localhost:8787 sign_in
   node modules/cli/src/bin.ts whoami
   node modules/cli/src/bin.ts agent_create --name sorter --level read
   ```

6. An agent connects to `http://localhost:8787/mcp` with the token `agent_create` returned, sent as `Authorization: Bearer <token>`. The token is shown once.

### Look at the Brief with made-up matters

After step 1:

```sh
node modules/app/test/look.ts
```

It starts a local install that only this PC can reach, loads a made-up Brief straight into its database, and prints the address and a password made for that run. It keeps nothing: the database is in memory and its files are in one temporary folder, removed when it stops. Stop it with Ctrl+C. It stops by itself after an hour.

## Learn more

- The [target map](map/target.md) is the design of the finished app, and the plan until a piece writes a part's contract.
- The [repository guide](CONTEXT.md) finds the folder and contract for each part. The [generated map](map/README.md) draws them.
- The [contributing guide](CONTRIBUTING.md) says how to help and how to run the checks.
- The [security page](SECURITY.md) says how to report a problem privately.
- Diligent is under the [Apache License 2.0](LICENSE).
