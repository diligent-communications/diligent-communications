# Diligent Communications

<img src="modules/app/public/icon-192.png" width="88" alt="Diligent's red-cape pigeon with chat bubbles">

**Your concrete truck is booked for 8. The inspector just called. Can you save the pour?**

Diligent is a self-hosted app that brings email, texts, calls and voicemail into one follow-up list, the **Brief**. [Try the sample](#try-the-brief) to see how it brings three messages about a fictional construction job into one decision.

[Run it on a PC](#run-it-on-a-pc) · [Project direction](#where-its-going) · [Contribute](CONTRIBUTING.md)

## Try the Brief

It's 6:50 on Thursday at Northbank Workshop. Leaving the 8:00 truck booked risks a $1,800 standby charge. Dispatch can offer 10:00 until 7:15, the crew needs a decision by 7:20, and inspection moved to 9:00 with clearance pending. The steel truck and a change order need attention too.

Use Node.js 24.12.0 or later with npm. The sample runs on your computer and needs no account or API key.

```sh
git clone https://github.com/diligent-communications/diligent-communications.git
cd diligent-communications
npm ci --ignore-scripts
node modules/app/test/try-diligent.ts
```

Open the local URL printed in the terminal (`http://127.0.0.1:<port>/`). Under **Already set up**, sign in with the temporary password printed below it.

![The Brief shows the pour alongside the steel delivery and change order, with quotes from the inspector, site lead and dispatch open beside the list.](.github/brief-demo.png)

[Open the full-size screenshot](.github/brief-demo.png)

1. Open **Save the Northbank slab pour** and find three saved quotes under **Messages**. To read the full sample email, open **Northbank slab truck slots** in **Mail**. For the text and voicemail transcript, choose **Source** beside the quote, then **Open in Texts** or **Open in Calls**. Use your browser's Back button once from Texts or Calls, or twice from the email conversation, to return to the follow-up.
2. Save a backup plan in **Notes**. For example, if dispatch holds 10:00, confirm the pump and crew by 7:20. Wait for inspection clearance before pouring.
3. Open **More** and choose **Mark waiting**. Find the pour in **Waiting**, then use **More** and **Back on the Brief** to reopen it. Your note stays with the follow-up.

![On a phone, the pour is marked Waiting and the backup plan is saved in Notes.](.github/brief-waiting.png)

Press **Ctrl+C** to stop. Run `node modules/app/test/try-diligent.ts` again and use the new URL and password to start fresh. The sample starts with the pour back on the Brief and empty Notes.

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

The [Northbank sample](#try-the-brief) starts with the follow-ups and their sources already in place. For development, `node modules/app/test/look.ts` opens a separate diagnostic fixture.

## Help improve Diligent

Can you find all three sources for the pour, save a note and bring the follow-up back from Waiting? If you get stuck, tell us where in a [GitHub issue](https://github.com/diligent-communications/diligent-communications/issues) using only sample data.

- [Contributing guide](CONTRIBUTING.md) and [development checks](CONTRIBUTING.md#run-the-checks)
- [Repository guide](CONTEXT.md) and [generated map](map/README.md)
- [Private security reports](SECURITY.md)
- [Apache License 2.0](LICENSE)
