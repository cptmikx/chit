# Contributing to Chit

Thanks for helping. Chit keeps people's money records, so the bar for changes that touch money or signatures is
high, and everything else is meant to stay small and plain.

## Setup

Follow [README, "Run it locally"](README.md#run-it-locally): without its `.env` the server starts but nobody can make a
group. There is no compile step for the server: Node (24.2 or newer) runs the TypeScript directly; restart it after a
change. After a change in `web/`, run `npm run build:web` and reload.

Fast loops while you work:

```sh
node --test test/ledger.test.ts                                    # one file
node --test --test-name-pattern="^mergeNet:" test/ledger.test.ts    # one test, by its name (a pattern)
E2E_ONLY=tabs node scripts/e2e.ts                                  # the browser test, the two-person tabs only
```

## What fits

Fixes, clearer words, accessibility, other assistants and browsers, and anything in the README's "Status" list are
welcome. Open an issue first for a new feature, a new event type or field, or anything that changes what gets signed: the
maintainer decides those, because old records must read the same for good.

Out of scope: moving money, ads or paid plans, made-up exchange rates, deleting or rewriting entries.

## Before you open a pull request

```sh
npm run typecheck   # 0 errors
npm test            # 0 failures; nothing leaves your computer (servers on localhost, files in the temp folder)
npm run check:docs  # 0 problems: the docs still name every setting and tool; local links, paths and npm scripts exist (CI runs it too)
npm run e2e         # "all steps passed" (needs macOS or Linux, Google Chrome, CHROME=/path if it is elsewhere, and 2 GB of free disk); run it for anything the dashboard or server touches
```

## The rules

- **Money, signing and the fold need tests and a second review.** Any change to `src/core/` (amounts, splits,
  rates, canonical bytes, signatures, `applyEvent`), to how the server builds or signs events, or to what the
  dashboard verifies, comes with tests that would have failed before it, and is reviewed by someone other than its
  author before it is merged.
- **Old records must fold the same.** A change may never alter the state, the balances or the check codes of a
  record that was valid before it. New fields are optional and leave existing bytes untouched.
  That covers every event type in `src/core/types.ts`, also `box` and `unbox`, which no page uses today: a record may
  hold one.
- **Nothing is deleted.** No code path updates or deletes an event. A fix is a new event.
- **The server never invents a rate**, and never stores a balance.
- **No secrets in logs.** Never log a path, a header, a key, a seed or a request body.

## Code style

- TypeScript that Node can run as is: erasable syntax only (no enums, no namespaces, no parameter properties),
  imports with the `.ts` extension, `import type` for types.
- `src/core/` runs unchanged in Node and in browsers: no `node:` imports, no `Buffer`, WebCrypto only.
- Two-space indent, double quotes, semicolons, trailing commas, lines mostly within 120 characters. There is no
  formatter in the repo: match the code around you.
- Comments say why, in plain sentences. Errors and messages a person may read are plain words too.
- Few dependencies: the MCP SDK and zod at run time, esbuild and TypeScript for development. Adding one needs a
  good reason.
- Tests use Node's built-in runner (`node:test`, `node:assert/strict`) and `test/helpers.ts`, which builds groups
  with software passkeys that make real WebAuthn signatures. Test people are made up: Ana, Ben, Cy, Dana, Eli.

## Licence

Chit is under the [AGPL-3.0-or-later](LICENSE). By sending a pull request you agree that your contribution is under
the same licence.

## Security

Please do not open a public issue for a vulnerability: see [SECURITY.md](SECURITY.md).
