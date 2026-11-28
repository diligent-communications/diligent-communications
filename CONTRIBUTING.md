# Contributing

Thank you for looking. This page says what helps now and how changes are made. How far along Diligent is, is at the top of the [README](README.md).

## What is welcome now

- Bug reports, questions and ideas, each as an [issue](https://github.com/diligent-communications/diligent-communications/issues).
- Use made-up data in an issue. Never paste real mail, names, addresses, phone numbers, passwords or tokens.
- A security problem goes through the [security page](SECURITY.md), not an issue.

## Before you write code

Open an issue first and say what you want to change. The design of the finished app is in the [target map](map/target.md). The [repository guide](CONTEXT.md) shows which folder holds each part and how code and tests are laid out.

## How work is done here

The maintainers' changes are written by AI agents under the owner's direction. Each change is reviewed independently before it merges, and the owner approves every merge.

A pull request closes one issue and fills in the pull request template.

## Set up

Install what step 1 of [Run it on a PC](README.md#run-it-on-a-pc) says, and Python 3.10 or later.

## Run the checks

From the repository root, after `npm ci --ignore-scripts`:

```sh
npm test
npm run typecheck
python -I _tools/links.py
python -I _tools/map.py --check
python -I _tools/test_map.py
```

- `npm test` runs every part's tests. They start the program on Cloudflare's local runtime on this PC, with made-up data. What they write, and where, is in the [repository guide](CONTEXT.md#code-and-tests).
- `npm run typecheck` checks the TypeScript.
- `links.py` checks the relative links in the Markdown files. The top of [the script](_tools/links.py) says which links and files it covers.
- `map.py --check` checks that the [generated map](map/README.md) matches the folder contracts.
- `test_map.py` tests the map tool.

All of them must pass. The same checks run on every pull request, on Linux and Windows.

## Rules every change keeps

This repository is public. A change adds none of these, in a file, a commit message, a branch name or a pull request:

- personal data: real names, mail addresses, phone numbers, customer data or mail;
- passwords, tokens or other secrets;
- local machine paths, or the names of private repositories;
- the names of private tools or bots;
- internal process notes;
- code, text or files copied from another project, images and other assets included.

Tests, fixtures, examples and screenshots use made-up data only. Each statement has one home: say a thing in one file and link to it from the others. The repository guide has the rules for [working across folders](CONTEXT.md#working-across-folders).

## Licence

A contribution you send is under the project's licence, the [Apache License 2.0](LICENSE).
