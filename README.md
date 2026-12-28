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

The full app runs here as a disposable development sample with the same fictional data. Use Git, Node.js 24.12.0 or later, and npm for the commands below. The clone and initial dependency install use the internet. The running sample needs no account or API key. Startup can fail if your environment blocks the local Worker process, its temporary files, or listening on a loopback port. Use the offline file above if startup is blocked.

Before running the sample, create a separate, clean browser profile and keep it signed out of personal accounts. Use it only for the sample. Browsers share sign-in cookies across ports on `127.0.0.1`, so the sample can replace another local Diligent session in the same profile.

```sh
git clone https://github.com/diligent-communications/diligent-communications.git
cd diligent-communications
npm ci --ignore-scripts
node modules/app/test/try-diligent.ts
```

In the separate sample profile, open the local URL printed in the terminal (`http://127.0.0.1:<port>/`). Under **Already set up**, sign in with the temporary password printed below it.

![The Brief shows the pour alongside the steel delivery and change order, with quotes from the inspector, site lead and dispatch open beside the list.](.github/brief-demo.png)

[Open the full-size screenshot](.github/brief-demo.png)

Open **Save the Northbank slab pour** and find its three saved quotes under **Messages**. Choose **Source** beside the dispatch quote to read the full fictional email right there. For the text and voicemail, choose **Source** beside each quote, then **Open in Texts** or **Open in Calls**. Use your browser’s Back button once to return to the follow-up. You can save a note and move the item to Waiting here too.

On a phone, the Brief and Waiting totals may lag after a move even though Notes and status save. Open **Waiting** or **The Brief** to refresh the totals.

Press **Ctrl+C** to stop, or let the server stop on its own one hour after the sample is ready. Close the sample tab. To start fresh, run `node modules/app/test/try-diligent.ts` again and use the new URL and password in the separate sample profile. The sample starts with the pour back on the Brief and empty Notes.

## What works on main

**Early development.** The project is built for personal self-hosting. There is no public hosted release or production support. Using real accounts depends on [provider review](map/target.md#one-outside-rule).

- Open a follow-up, edit its details, mark it Done, or move it to Waiting. The Brief has filters, groups and saved column layouts.
- Local tests cover Gmail, text conversations, and importing call and voicemail transcripts. A linked source may show a message or transcript, depending on what is available. Sending SMS and a Contacts directory are future work.
- The server reads received Gmail bodies on demand without storing them. It saves follow-up details, source references and short quotes. Access to captured texts and call or voicemail transcripts expires after up to 365 days. The schedule prunes expired call content and clears expired inbound SMS and MMS bodies in batches, keeping the text links and capture metadata. The browser can show locally cached mail for up to 24 hours after reading it and clears the cache at sign-out. See the [target retention policy](map/target.md#what-is-stored-and-for-how-long).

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
