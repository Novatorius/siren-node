#!/usr/bin/env node
/**
 * Saves what a running Siren says a recipe takes, from `GET /recipes/schema`
 * and `GET /recipes/schema?part=<part>` for every part, as
 * test/fixtures/recipes/schema-guide.json.
 * test/recipe-schema-drift.test.ts checks that siren.recipe.schema.json, the
 * copy scripts/copy-recipe-schema.mjs makes, describes every part and field
 * in it, so a copy older than the Siren it was captured from fails.
 *
 * Usage: node scripts/capture-recipe-schema-guide.mjs <Siren commit the site runs>
 *
 * It runs the built CLI (npm run build first) as the signed-in user, so
 * SIREN_BASE_URL and SIREN_CONFIG_DIR pick the site as they do for `siren`.
 * Capture from the same Siren commit the schema copy came from.
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const [sirenCommit] = process.argv.slice(2);
if (sirenCommit === undefined || !/^[0-9a-f]{7,40}$/.test(sirenCommit)) {
  process.stderr.write(
    "Usage: node scripts/capture-recipe-schema-guide.mjs <Siren commit the site runs>\n",
  );
  process.exit(2);
}
const read = (...args) =>
  JSON.parse(
    execFileSync(
      process.execPath,
      [join(root, "dist/cli.js"), "recipes", "schema", ...args, "--json"],
      { encoding: "utf8", maxBuffer: 1 << 26 },
    ),
  );

const parts = read().parts.map((part) => read(part.name).parts[0] ?? part);
writeFileSync(
  join(root, "test/fixtures/recipes/schema-guide.json"),
  `${JSON.stringify({ sirenCommit, parts }, null, 2)}\n`,
);
process.stdout.write(
  `Captured ${parts.length} recipe parts from Siren at ${sirenCommit}.\n`,
);
