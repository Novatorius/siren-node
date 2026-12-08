import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { describes } from "../src/cli/recipe-schema";
import type {
  RecipeSchemaField,
  RecipeSchemaPart,
} from "../src/resources/recipes";

/*
 * siren.recipe.schema.json words Siren's refusals of a recipe: the values a
 * field takes, a sample of its shape, and which keys are unknown. A copy older
 * than Siren words them wrong. Round 1 named targetId for a reference the copy
 * had no shape for, and the copy taken at 0ed87eba23 had no removeBindings or
 * clearFields. test/fixtures/recipes/schema-guide.json is what a
 * running Siren answered to GET /recipes/schema for every part, saved by
 * scripts/capture-recipe-schema-guide.mjs. Every part and field in it must be
 * in the copy. When this fails, run scripts/copy-recipe-schema.mjs at the
 * commit the capture names.
 */
const root = join(__dirname, "..");
const guide = JSON.parse(
  readFileSync(join(root, "test/fixtures/recipes/schema-guide.json"), "utf8"),
) as { sirenCommit: string; parts: RecipeSchemaPart[] };

/** Every field path the guide documents under `at`, such as `collaborators.*.bindings.0.targetId`. */
function paths(
  at: string,
  fields: readonly RecipeSchemaField[] | undefined,
): string[] {
  return (fields ?? []).flatMap((field) => {
    const here = `${at}.${field.name}`;
    const inner =
      field.fields === undefined
        ? []
        : paths(
            field.type.split("|").includes("array") ? `${here}.0` : here,
            field.fields,
          );
    return [here, ...inner];
  });
}

describe("the shipped recipe schema against what Siren documents", () => {
  it("was captured from a Siren commit, with fields for every part that has entries", () => {
    expect(guide.sirenCommit).toMatch(/^[0-9a-f]{7,40}$/);
    expect(guide.parts.length).toBeGreaterThan(10);
    expect(
      guide.parts.find((part) => part.name === "collaborators")?.fields?.length,
    ).toBeGreaterThan(0);
  });

  it("describes every part and every field Siren documents", () => {
    // A part of keyed entries, such as programs, holds them under `*`, and a list part, such as mappings, under `0`.
    const entries = (part: RecipeSchemaPart): string =>
      part.entryFields === undefined
        ? part.name
        : part.type.split("|").includes("array")
          ? `${part.name}.0`
          : `${part.name}.*`;
    const documented = guide.parts.flatMap((part) => [
      part.name,
      ...paths(entries(part), part.fields),
    ]);
    const source = JSON.parse(
      readFileSync(join(root, "siren.recipe.schema.source.json"), "utf8"),
    ) as { sirenCommit: string };
    const missing = documented.filter((path) => !describes(path));
    expect(
      missing,
      `siren.recipe.schema.json, copied at ${source.sirenCommit.slice(0, 10)}, lacks what Siren at ${guide.sirenCommit} documents. Run node scripts/copy-recipe-schema.mjs <siren checkout> ${guide.sirenCommit}.`,
    ).toEqual([]);
  });
});
