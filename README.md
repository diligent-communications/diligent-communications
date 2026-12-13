# Diligent Communications

<img src="modules/app/public/icon-192.png" width="88" alt="Diligent's red-cape pigeon with chat bubbles">

Diligent is a self-hosted app that brings follow-ups from email, calls, voicemail and texts into one place, the **Brief**. Each row gives you a next step and shows the source when one is available.

[Try the local demo](#try-the-brief) · [Project direction](#where-its-going) · [Contribute](CONTRIBUTING.md)

In the demo, the swim club asks which gala session you can help with. The Brief gives you a next step to say which session works and keeps a short quote under **Messages**.

> **Early development.** Explore with made-up data. There is no public hosted release or production support. Using real accounts depends on [provider review](map/target.md#one-outside-rule).

## Try the Brief

Use Node.js 24.12.0 or later with npm. The demo runs on your computer with sample data and needs no account or API key.

```sh
git clone https://github.com/diligent-communications/diligent-communications.git
cd diligent-communications
npm ci --ignore-scripts
node modules/app/test/look.ts
```

Open the local URL printed in the terminal (`http://127.0.0.1:<port>/`). Under **Already set up**, sign in with the temporary password printed below it.

Filter the Brief for **swim club**. On a wide screen, select the row's **Source** icon to jump to **Messages**. On a phone, open the follow-up and scroll to **Messages**. Look for the saved quote from Swim club asking which session you can help at.

The separate **Source** button beside the quote tries to open the original email. The demo simulates a mailbox sign-in failure, so the original is unavailable. Mailbox notices in the status bar are part of the demo. Press **Ctrl+C** in the terminal to stop. Changes to the sample data last only for that run.

![The Brief with sample Money and Do follow-ups, a filter and next steps alongside Source and Done controls.](.github/brief-demo.png)

[Open the full-size screenshot](.github/brief-demo.png)

## What works on main

- Open a follow-up, edit its details, mark it Done, or move it to Waiting. The Brief has filters, groups and saved column layouts.
- Local tests cover Gmail, text conversations, and importing call and voicemail transcripts. A linked source may show a message or transcript, depending on what is available. Sending SMS and a Contacts directory are future work.
- The server reads received Gmail bodies on demand without storing them. It saves follow-up details, source references and short quotes. It keeps captured text message content and call or voicemail transcripts for up to a year. The browser can show locally cached mail for up to 24 hours after reading it and clears the cache at sign-out. See the [retention table](map/target.md#what-is-stored-and-for-how-long) for details.

## Where it's going

The [target map](map/target.md) describes the planned app. Follow the work to [find a contact and see their linked history (#43)](https://github.com/diligent-communications/diligent-communications/issues/43), [start a reply from a Brief item (#101)](https://github.com/diligent-communications/diligent-communications/issues/101) and [reply by SMS in a Texts conversation (#163)](https://github.com/diligent-communications/diligent-communications/issues/163).

## Run it on a PC

Use the [local setup instructions](guides/set-up.md#1-the-install) to start an empty install. They cover the local settings file, first-run setup and command-line access.

### Try it from empty

Use the [empty-start trial](guides/set-up.md#try-it-first-with-made-up-mail) to walk through setup with a pretend mailbox. It runs locally with a disposable database.

### Look at the Brief with made-up matters

The [ready-made Brief demo](#try-the-brief) starts with the sample follow-ups already in place.

## Help improve Diligent

In the demo, can you find the saved swim club quote under **Messages** and tell what the club is asking? If you get stuck, tell us where in a [GitHub issue](https://github.com/diligent-communications/diligent-communications/issues) using only sample data.

- [Contributing guide](CONTRIBUTING.md) and [development checks](CONTRIBUTING.md#run-the-checks)
- [Repository guide](CONTEXT.md) and [generated map](map/README.md)
- [Private security reports](SECURITY.md)
- [Apache License 2.0](LICENSE)
