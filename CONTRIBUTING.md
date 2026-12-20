# Contributing to Chit

Thanks for helping. Chit keeps people's money records, so the bar for changes that touch money or signatures is
high, and everything else is meant to stay small and plain.

## Setup

```sh
npm ci              # Node 24 or newer
npm run build:web   # the dashboard bundle (web/dist/app.js)
npm start           # http://localhost:8080; see README "Run it locally"
```

There is no compile step for the server: Node runs the TypeScript directly.

## Before you open a pull request

```sh
npm run typecheck   # 0 errors
npm test            # 0 failures, no network
npm run e2e         # "all steps passed" (needs Google Chrome; CHROME=/path if it is elsewhere); run it for anything the dashboard or server touches
```

## The rules

- **Money, signing and the fold need tests and a second review.** Any change to `src/core/` (amounts, splits,
  rates, canonical bytes, signatures, `applyEvent`), to how the server builds or signs events, or to what the
  dashboard verifies, comes with tests that would have failed before it, and is reviewed by someone other than its
  author before it is merged.
- **Old records must fold the same.** A change may never alter the state, the balances or the check codes of a
  record that was valid before it. New fields are optional and leave existing bytes untouched.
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

## Security

Please do not open a public issue for a vulnerability: see [SECURITY.md](SECURITY.md).
