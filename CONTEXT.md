# Repository guide

[Generated map](map/README.md) · [Finished application target](map/target.md) · [Project status](README.md) · [Contributing](CONTRIBUTING.md)

| Task | Folder contract |
| --- | --- |
| Show the screens and the first-run walk | [app](modules/app/CONTEXT.md) |
| Run a command on the person's install | [cli](modules/cli/CONTEXT.md) |
| Connect an agent | [mcp](modules/mcp/CONTEXT.md) |
| Run the program and its schedule | [host](modules/host/CONTEXT.md) |
| Tell who is calling, and at what level | [access](modules/access/CONTEXT.md) |
| Call the one door | [operations](modules/operations/CONTEXT.md) |
| Give every message one outcome | [sorting](modules/sorting/CONTEXT.md) |
| Keep the matters on the Brief | [brief](modules/brief/CONTEXT.md) |
| Record what belongs to what | [links](modules/links/CONTEXT.md) |
| Keep a page per person | [people](modules/people/CONTEXT.md) |
| Keep projects and goals | [plans](modules/plans/CONTEXT.md) |
| Prepare something that leaves, and send it after a tap | [effects](modules/effects/CONTEXT.md) |
| See what mail, texts and calls exist | [sources](modules/sources/CONTEXT.md) |
| Sign in to Google | [connections](modules/connections/CONTEXT.md) |
| Keep the database | [store](modules/store/CONTEXT.md) |
| Read a set-up recipe or the sorting guide | [guides](guides/CONTEXT.md) |
| Change a shape parts share | [contracts](contracts/CONTEXT.md) |

## Code and tests

Put code in `modules/<name>/src/` and tests in `modules/<name>/test/`, beside the part's `CONTEXT.md`. Put code for shared shapes in `contracts/` and its tests in `contracts/test/`. Name tests `*.test.ts`.

Put files that must retain their exact bytes in a part's or the shared contracts' `test/fixtures/` folder, where Git preserves them byte for byte.

Set up and run the checks as the [contributing guide](CONTRIBUTING.md#run-the-checks) says. Node runs TypeScript directly. Use only erasable TypeScript syntax, so removing the types leaves valid JavaScript. Include the `.ts` extension when importing a TypeScript file by relative path and use `import type` for type-only imports. The program itself runs on Cloudflare's runtime, with screens in a browser. `wrangler.jsonc` at the root sets it up, and [host](modules/host/CONTEXT.md) is its entry. The screen's own files, in `modules/app/public/`, are plain JavaScript, CSS and HTML with no build step, and are not type-checked.

A test that needs the running program starts it on Cloudflare's local runtime with `modules/host/test/helpers/local-install.ts`, and reaches it by one of the three ways in with `modules/host/test/helpers/ways.ts`. Such a test uses made-up data, reaches no network and leaves no program running. It writes in two places and no other. One is the temporary folder that helper makes under the system temporary folder, and removes when the run ends. If the system still holds one of its files open at that moment, the folder is left there. The other is the checkout's own `.wrangler/` folder, where Cloudflare's tooling builds the program for the tests that start it from the settings file, and clears its own older build folders. An install a test starts with `startInstall` is handed only the secrets the test gives it: its settings are rooted in an empty folder inside the temporary folder, so the checkout's own secrets file is never read, and its build goes there too. Every request a test sends to an install is sent with redirects not followed. Git ignores `.wrangler/`. No test may write to the home folder.

The made-up Brief, with invented people and businesses only, is `modules/brief/test/helpers/made-up.ts`. A test, or `modules/app/test/look.ts` for looking at the screen, writes it straight into a test install's own database. No operation, route or door loads it, and no program code imports from a `test/` folder.

The pretend mailbox, also invented, is in `modules/sources/test/helpers/`, and [sources](modules/sources/CONTEXT.md) says what is in it. It is test code like the made-up Brief: no operation, route or door loads it.

The pretend Google and the pretend Gmail are in `modules/connections/test/helpers/`, and [connections](modules/connections/CONTEXT.md) says what they are. Each is a function that sends nothing and listens nowhere. Only a test-only entry file gives it to a running install, and only that entry serves its page.

`worker-configuration.d.ts` is generated from `wrangler.jsonc`. After changing that file, run `npx wrangler types --include-runtime=false` and commit the result. A test fails when the two disagree.

## Working across folders

Until a piece writes a part's contract together with its code and tests, the [target map](map/target.md) is the plan. When that contract is written, it holds. If it differs from the target map, the map is corrected in the same change.

What the program stores of a received mail, and what it does not, is rule 2 of the [target map](map/target.md#rules-every-part-keeps).

`map/` holds the generated map and the hand-written target. `_tools/` holds the map tools. `guides/` holds recipes. `map/` and `_tools/` carry no contract. Update the [target map](map/target.md) when a part is added or removed or its edges change.

From the root, run `python -I _tools/map.py` and commit the output. The checks in the [contributing guide](CONTRIBUTING.md#run-the-checks) include the map's.

The map check rejects any frontmatter key the [template](_templates/module-CONTEXT.md) does not list. Under `## Lanes`, each lane is a `###` heading, and its only allowed sub-headings are Inputs, Process, Outputs, Check, and Open. Any other lane sub-heading is rejected.
