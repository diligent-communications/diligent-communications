# Diligent Communications

<img src="modules/app/public/icon-192.png" width="88" alt="Diligent's red-cape pigeon with chat bubbles">

**Your concrete truck is booked for 8. The inspector just called. Can you save the pour?**

**[Try Diligent without installing](modules/app/test/fixtures/Try-Diligent.html)**

In the GitHub file view, choose **Download raw file**. Open the downloaded `Try-Diligent.html` in a desktop browser and pick **Open the pour decision**.

Diligent is a self-hosted app that brings email, texts, calls and voicemail into one follow-up list, the **Brief**.

[Full local sample](#try-the-full-app-locally) · [Run it on a PC](#run-it-on-a-pc) · [Project direction](#where-its-going) · [Contribute](CONTRIBUTING.md)

## Try the Brief

Open [Try-Diligent.html](modules/app/test/fixtures/Try-Diligent.html) in GitHub's file view and choose **Download raw file**. Open the downloaded file in a desktop browser and pick **Open the pour decision**.

It's 6:50 on Thursday at Northbank Workshop. Leaving the 8:00 truck booked risks a $1,800 standby charge. Dispatch can offer 10:00 until 7:15, the crew needs a decision by 7:20, and inspection moved to 9:00 with clearance pending. The steel truck and a change order need attention too.

The downloaded file opens a preloaded fictional sample offline. It needs no account and sends nothing. Try the decision yourself.

1. In **Messages**, choose **Read sample** for the dispatch email, site lead text, and inspector voicemail.
2. Return to the Brief, open the pour by its title, and save a backup plan in **Notes**. If dispatch holds 10:00, confirm the pump and crew by 7:20. Wait for inspection clearance before pouring.
3. Choose **More** and **Mark waiting**. Open the pour from **Waiting** and choose **More** and **Back on the Brief**. Your note stays with the follow-up until you use **Reset sample** or reload the file.

![The full app at phone width shows the pour in Waiting and the saved backup plan in Notes.](.github/brief-waiting.png)

## Try the full app locally

The full app runs as a disposable development sample. The Brief and its notes use the app's local database. Mail, captured texts, voicemail and the paired SMS phone are fictional. The sample uses loopback and needs no account or API key. Use only made-up data.

Use Git, Node.js 24.12.0 or later, and the checkout's installed dependencies. From a PowerShell terminal in the repository, run the launcher below. For a new checkout, clone the repository and run `npm ci --ignore-scripts` once to prepare it. The clone and initial dependency install use the internet.

```powershell
node modules/app/test/try-diligent.ts
```

The terminal shows the Git revision and a clickable `http://127.0.0.1:<port>/` link. Open it and choose **Already set up**, then use the temporary sample password printed in the terminal. The sample has its own sign-in cookie. If the launcher says a sample is already running, use the link in the original terminal.

![The Brief shows the pour alongside the steel delivery and change order, with quotes from the inspector, site lead and dispatch open beside the list.](.github/brief-demo.png)

[Open the full-size screenshot](.github/brief-demo.png)

Open **Save the Northbank slab pour** and find its three saved quotes under **Messages**. Choose **Source** beside the dispatch quote to read the full fictional email right there. For the text and voicemail, choose **Source** beside each quote, then **Open in Texts** or **Open in Calls**. Use your browser’s Back button once to return to the follow-up. You can save a note and move the item to Waiting here too.

On a phone, the Brief and Waiting totals may lag after a move even though Notes and status save. Open **Waiting** or **The Brief** to refresh the totals.

Press **Enter** in the terminal to stop and close the sample tab. **Ctrl+C** also stops it. Run the same command again from the same checkout and revision before the displayed expiry, then open the URL it prints. Sign in with the printed password if prompted. Reopen **Save the Northbank slab pour** to see your saved note. Fictional messages you saved in **Drafts** or sent to **Sent** keep their identities and contents.

The workspace expires one hour after it first starts. Reopening keeps that deadline. A running sample stops at expiry. The next launch after expiry or a revision change starts fresh. If the launcher reports it cannot open the saved fictional state, keep the workspace for diagnosis. If your environment blocks the local Worker process, temporary files or the loopback listener, use the offline sample above.

The startup banner gives the exact Git revision. After a replacement Mail save times out, **Resume save** checks for the exact Gmail draft and keeps any newer edits on this device. The [launcher check](modules/app/test/northbank-restart.test.ts) uses the Brief and Mail operations, starts the paired SMS simulator, and replays its receipt. The simulated radio receipt stays on this PC.

```powershell
node --test modules/app/test/northbank-restart.test.ts
```

### Try a late fictional draft save

Stop any running Northbank sample, then launch it from the same Windows checkout with:

```powershell
node modules/app/test/try-diligent.ts --late-replacement
```

Sign in to the fictional sample and open **Save the Northbank slab pour**. Reply to the concrete dispatch email and send that first fictional reply. After the send settles, open **Reply** on the same Brief source again. Enter some replacement text and choose **Save as new draft**. The sample keeps that draft in fictional Gmail while withholding the answer for the normal 10-second timeout. When Mail says Gmail may have saved it, make another edit and choose **Resume save**. Mail should find the same draft and tell you that your newer edits are kept here.

The flag arms one guarded draft creation for the concrete dispatch reply after a send. Each launch starts with its own setting. To try again, stop with **Enter**, relaunch with the flag, and use the same fictional source. A plain launch answers draft requests normally, including when it reopens the same workspace. The launcher check reads the served assets and tests the real local timeout with the mounted Mail page.

### Try an unavailable original and renew a Calls text

Start a fresh Northbank workspace with `node modules/app/test/try-diligent.ts --missing-original`. The flag adds a **Workshop archive** history entry when the workspace is created. An existing workspace keeps the seed it started with. To run two independent samples before the hour expires, use a new temporary root for each. In a dedicated PowerShell terminal, run these commands once per sample:

```powershell
$northbankTemp = Join-Path $env:TEMP ('northbank-proof-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $northbankTemp | Out-Null
$env:TEMP = $env:TMP = $env:TMPDIR = $northbankTemp
node modules/app/test/try-diligent.ts --missing-original
```

To reopen that same sample, press **Enter** and rerun the launcher line alone from the same terminal and revision before the displayed expiry. Close the temporary terminal when finished. You can add `--late-replacement` to the launcher command to try the late draft save in the same sample.

1. Open **Contacts** and search for **Alex Nolan**. Open the entry with `alex.nolan@northbank-workshop.example`. One history entry says **Original record could not be found**. Check and open the inspector’s voicemail and follow the linked matter. In the Brief, choose **Source** beside the **Workshop archive** quote to see that its record could not be found. The voicemail and issue #25 still open. The other Alex Nolan has a separate entry with no linked history.
2. In **Calls**, open the inspector’s voicemail and choose **Reply by text**. Choose the captured number and the **Workshop site line**, enter fictional text, choose **Review text**, then **Send**. Leave the simulator idle for 15 minutes. On the same running page, choose **Check status** and then **Review again**. Verify the recipient, line, source and words before choosing **Send** again.

The mounted launcher check uses separate fresh samples at compact and wide media settings. It advances only the local simulator’s test counter, checks that review alone creates no approval, and replays the renewed approval’s single simulator receipt before and after reopening the same workspace.

## What works on main

**Early development.** The project is built for personal self-hosting. There is no public hosted release or production support. Using real accounts depends on [provider review](map/target.md#one-outside-rule).

- Open a follow-up, edit its details, mark it Done, or move it to Waiting. The Brief has filters, groups and saved column layouts.
- Local tests cover Gmail, text conversations, and importing call and voicemail transcripts. A linked source may show a message or transcript, depending on what is available. Sending SMS and a Contacts directory are future work.
- The server reads received Gmail bodies on demand without storing them. It saves follow-up details, source references and short quotes. Access to captured texts and call or voicemail transcripts expires after up to 365 days. The scheduled cleanup prunes expired call content. Expired text content can remain stored. The browser can show locally cached mail for up to 24 hours after reading it and clears the cache at sign-out. See the [target retention policy](map/target.md#what-is-stored-and-for-how-long).

## Where it's going

The [target map](map/target.md) describes the planned app. Follow the work to [find a contact and see their linked history (#43)](https://github.com/diligent-communications/diligent-communications/issues/43), [start a reply from a Brief item (#101)](https://github.com/diligent-communications/diligent-communications/issues/101) and [reply by SMS in a Texts conversation (#163)](https://github.com/diligent-communications/diligent-communications/issues/163).

## Run it on a PC

Use the [local setup instructions](guides/set-up.md#1-the-install) to start an empty install. They cover the local settings file, first-run setup and command-line access.

### Try it from empty

Use the [empty-start trial](guides/set-up.md#try-it-first-with-made-up-mail) to walk through setup with a pretend mailbox. It runs locally with a disposable database.

### Look at the Brief with made-up matters

The [offline sample](#try-the-brief) and the [full local app sample](#try-the-full-app-locally) start with the follow-ups and their sources already in place. For development, `node modules/app/test/look.ts` opens a separate diagnostic fixture.

## Help improve Diligent

Can you find all three sources for the pour, save a note and bring the follow-up back from Waiting? If you get stuck, tell us where in a [GitHub issue](https://github.com/diligent-communications/diligent-communications/issues) using only sample data.

- [Contributing guide](CONTRIBUTING.md) and [development checks](CONTRIBUTING.md#run-the-checks)
- [Repository guide](CONTEXT.md) and [generated map](map/README.md)
- [Private security reports](SECURITY.md)
- [Apache License 2.0](LICENSE)
