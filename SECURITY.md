# Security

## Report a problem privately

Please do not report a security problem in a public issue or pull request.

Report it privately instead: open this repository's security page on GitHub and choose **Report a vulnerability**. A report sent this way is not public. GitHub explains the steps in [privately reporting a security vulnerability](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability).

Say what you found, how to make it happen and what someone could do with it. Show it with made-up data. Please send no real mail, passwords or tokens.

## What Diligent is

Diligent is early. It has had no outside security review and makes no security promise.

Each install belongs to one person. As designed, it runs in that person's own Cloudflare account and is written so it can also run on a PC. Nobody hosts Diligent for anyone else. The person signs in to their install with a password, and each agent they connect has its own sign-in and a level that limits what it may do.

## In scope

- The code in this repository.
- Someone without a sign-in reading or changing what an install holds.
- An agent doing more than its level allows, or changing something without the change being recorded.
- A received mail's body being stored, which the [target map](map/target.md#rules-every-part-keeps) forbids.
- A password, token or set-up code that is shown, kept or logged where it should not be. A new agent's token, shown once to the person who made it, is by design.

## Not in scope

- What a program on the same PC can do through a command line that is signed in as the person. That limit is by design, and rule 6 of the [target map](map/target.md#rules-every-part-keeps) states it.
- An attack that needs control of the person's PC, browser or Cloudflare account first.
- An agent the person connected using what its level allows.
- A problem in Cloudflare, Google, Node.js or another project Diligent uses. Report it to that project. If Diligent uses it in an unsafe way, that is in scope.
- A scanner's finding with no way shown to cause harm.

## Versions that get fixes

Only the latest version, the newest commit on `main`, gets fixes. There are no releases yet.
