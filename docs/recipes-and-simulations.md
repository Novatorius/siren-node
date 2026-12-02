# Recipes and simulations

`siren.recipes` passes recipe JSON to Siren without building or changing it. Use `check(recipe)`
to validate a recipe and view its preview. It writes nothing. Use `apply(recipe, { importKey })` to
start an import. `importKey` makes an apply run once per organization.

The resource also exposes `export`, `catalog`, `fetch`, `schema`, `imports` and `import`.
`fetch(token)` uses `POST /recipes/fetch`, because that is the controller's request contract.

`siren.simulations.run({ actions })` runs against the current organization and keeps nothing. Add
`recipe` to the document to simulate that recipe instead. Each action has `type`, `payload` and an
optional `as` label. `simulations.actions()` reads the live action schemas.

The local recipe schema is `schema/recipe.schema.json`. To update it from a Siren checkout, run:

```sh
node scripts/sync-recipe-schema.mjs /path/to/siren
npm run generate:recipe-types
```

The sync script records the source commit in `schema/recipe.schema.commit`. The generator creates
`src/generated/recipe.ts` for TypeScript.
`npm run check:recipe-types` fails if it is stale.
