# Contributing to the Siren SDK for Node.js

Thanks for taking the time to contribute. This document explains how to get set up, run the checks,
and open a pull request.

## Getting started

You'll need Node.js 18 or newer.

```sh
git clone https://github.com/Novatorius/siren-node.git
cd siren-node
npm install
```

## Development workflow

```sh
npm test           # run the test suite (vitest, fully offline — fetch is mocked)
npm run build      # bundle to dist/ (ESM + CJS + .d.ts) with tsup, including the browser-safe storefront entry
npm run typecheck  # tsc --noEmit
```

The test suite makes no network calls, so you can run everything locally without credentials.

Two scripts check the tests themselves:

```sh
node scripts/siren-fixtures.mjs <path-to-siren> --check                   # report a catalog fixture that no longer matches Siren
node scripts/mutation-proof.mjs scripts/mutations/ncc-slice-1-surface.json   # break each guard once and confirm a test fails
```

## Before a release

The package ships `siren.recipe.schema.json`, a copy of the recipe schema Siren checks recipes against. The CLI uses
it to word Siren's refusals, so an old copy words them wrong. Before each release, refresh the copy and the list of
fields a running Siren documents, both from one fresh Siren build:

```sh
node scripts/copy-recipe-schema.mjs <path-to-siren> <commit>   # copy the schema at that commit
npm run build
node scripts/capture-recipe-schema-guide.mjs <commit>          # save what a site running that commit documents
npm test
```

The capture uses the signed-in CLI, so set `SIREN_BASE_URL` to a site that runs the commit. `test/recipe-schema-drift.test.ts`
fails when the copy lacks a part or field the capture lists, and its message names the commit to copy from.

## Pull requests

1. Fork the repository and create a branch off `main`.
2. Make your change, and add or update tests to cover it. New functionality requires new tests.
3. Make sure `npm test`, `npm run build`, and `npm run typecheck` all pass.
4. Keep the change focused. Unrelated refactors are harder to review — open a separate PR.
5. Update `CHANGELOG.md` under the `Unreleased` heading if your change is user-facing.
6. Open the pull request against `main` and fill out the template. Describe what changed and why.

## Reporting bugs and requesting features

Use the [issue tracker](https://github.com/Novatorius/siren-node/issues) and pick the appropriate
template. For anything security-sensitive, follow [SECURITY.md](./SECURITY.md) instead of opening a
public issue.

## Code of Conduct

By participating in this project you agree to abide by our
[Code of Conduct](./CODE_OF_CONDUCT.md).
