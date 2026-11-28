import schema from '../../siren.recipe.schema.json';

/*
 * The values a recipe field takes, from the siren.recipe.schema.json the
 * package ships, a byte copy of the schema Siren checks a recipe against.
 * Siren's own words for a wrong value name the field but not the values,
 * "The data should match one item from enum", so a refusal adds them from
 * here (review round 2, C2-16).
 */

interface SchemaNode {
  $ref?: string;
  type?: string | string[];
  enum?: unknown[];
  oneOf?: SchemaNode[];
  anyOf?: SchemaNode[];
  const?: unknown;
  properties?: Record<string, SchemaNode>;
  additionalProperties?: SchemaNode | boolean;
  items?: SchemaNode;
}

const ROOT = schema as unknown as SchemaNode & { $defs?: Record<string, SchemaNode> };

/** The node a `$ref` names, such as `#/$defs/program`, followed until it names none. */
function followed(node: SchemaNode | undefined): SchemaNode | undefined {
  let at = node;
  for (let hops = 0; at?.$ref !== undefined && hops < 10; hops++) {
    const match = /^#\/\$defs\/([^/]+)$/.exec(at.$ref);
    at = match === null ? undefined : ROOT.$defs?.[match[1]!];
  }
  return at;
}

/** The schema of the field at `path`, such as `programs.gold.status`, or undefined when the schema doesn't say. */
function nodeAt(path: readonly string[]): SchemaNode | undefined {
  let node = followed(ROOT);
  for (const segment of path) {
    if (node === undefined) return undefined;
    const next = node.properties?.[segment] ?? (typeof node.additionalProperties === 'object' ? node.additionalProperties : undefined) ?? (/^\d+$/.test(segment) ? node.items : undefined);
    node = followed(next);
  }
  return node;
}

/** The values the field at `path` takes, when the schema lists them, such as ["active", "inactive"]. */
export function allowedValues(path: string): unknown[] | undefined {
  const node = nodeAt(path.split('.').filter((segment) => segment !== ''));
  if (node === undefined) return undefined;
  if (Array.isArray(node.enum) && node.enum.length > 0) return node.enum;
  const choices = node.oneOf ?? node.anyOf;
  if (Array.isArray(choices) && choices.length > 0 && choices.every((choice) => 'const' in followed(choice)!)) return choices.map((choice) => followed(choice)!.const);
  return undefined;
}

/** The value at `path` in `recipe`, or undefined when there is none. */
export function valueAt(recipe: unknown, path: string): unknown {
  let at = recipe;
  for (const segment of path.split('.').filter((part) => part !== '')) {
    if (typeof at !== 'object' || at === null) return undefined;
    at = (at as Record<string, unknown>)[segment];
  }
  return at;
}

/** `["a", "b", "c"]` as `a, b or c`. */
function orList(values: readonly unknown[]): string {
  const words = values.map((value) => (typeof value === 'string' ? value : JSON.stringify(value)));
  return words.length <= 1 ? (words[0] ?? '') : `${words.slice(0, -1).join(', ')} or ${words.at(-1)}`;
}

/**
 * The words for a wrong value, such as `status takes active or inactive,
 * and "draft" isn't one.`, the wording `--status` uses, or undefined when
 * the schema lists no values for the field or the recipe's value is one.
 */
export function enumProblem(recipe: unknown, path: string): string | undefined {
  const allowed = allowedValues(path);
  if (allowed === undefined) return undefined;
  const value = valueAt(recipe, path);
  if (value === undefined || allowed.some((one) => one === value)) return undefined;
  const key = path.split('.').filter((part) => part !== '').at(-1) ?? 'It';
  return `${key} takes ${orList(allowed)}, and ${JSON.stringify(value)} isn't one.`;
}
