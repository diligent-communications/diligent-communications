# Contributing

Welcome. Try the [Northbank sample without installing anything](README.md#try-the-brief) and tell us where the Brief is clear or confusing. Can you find the three sources for the pour, save a backup plan in **Notes**, then find the item under **Waiting** and bring it back to the Brief?

## How to help

- Share bug reports, questions and ideas in [GitHub issues](https://github.com/diligent-communications/diligent-communications/issues). For a bug, include the steps, what you expected and what happened.
- Use made-up data. Leave real mail, names, addresses, phone numbers, passwords and tokens out of reports.
- Use [private security reporting](SECURITY.md) for a security problem.

## Before you write code

Open an issue first and say what you want to change. The [target map](map/target.md) shows the planned app. The [repository guide](CONTEXT.md) shows where code and tests belong.

The maintainers use AI agents under the owner's direction. A maintainer reviews each change independently, and the required checks pass before merge. A pull request closes one issue and follows the [pull request template](.github/pull_request_template.md), including how you checked the change and how you used AI.

## Set up

Use Node.js 24.12.0 or later with npm, and Python 3.10 or later. From the repository root, run `npm ci --ignore-scripts`. See [Run it on a PC](README.md#run-it-on-a-pc) for local setup options.

## Run the checks

Run these commands from the repository root.

```sh
npm test
npm run typecheck
python -I _tools/links.py
python -I _tools/map.py --check
python -I _tools/test_map.py
```

- `npm test` runs the existing tests. Tests that start the app use Cloudflare's local runtime with made-up data. See [code and tests](CONTEXT.md#code-and-tests) for what they write and where.
- `npm run typecheck` checks the TypeScript.
- `links.py` checks local documentation links. See [the script](_tools/links.py) for what it covers.
- `map.py --check` compares the [generated map](map/README.md) with the folder contracts.
- `test_map.py` tests the map tool.

The repository checks run on pull requests on Linux and Windows.

## Rules every change keeps

Keep files, commit messages, branch names and pull requests suitable for a public repository. Leave out all of the following.

- Real names, email addresses, phone numbers, customer data and mail.
- Passwords, tokens and other secrets.
- Local machine paths and the names of private repositories, tools or bots.
- Internal process notes.
- Code, text, images or other assets copied from another project.

Use made-up data in tests, fixtures, examples and screenshots. Give each statement one home and link to it from the other documents. Follow the repository guide when [working across folders](CONTEXT.md#working-across-folders).

## License

Contributions are under the [Apache License 2.0](LICENSE).
