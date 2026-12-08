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
  if?: unknown;
  else?: SchemaNode;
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
  for (let hops = 0; hops < 10; hops++) {
    // An entry that may instead name a record Siren has, {"if": {"required": ["targetId"]}, "then", "else"}, reads as its full shape.
    if (at?.if !== undefined && at.else !== undefined) {
      at = at.else;
      continue;
    }
    if (at?.$ref === undefined) break;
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

/**
 * True when the bundled schema describes the field at `path`, such as `collaborators.*.clearFields`, where `*` stands
 * for an entry's key and a number for a list item. test/recipe-schema-drift.test.ts holds the copy to what Siren says.
 */
export function describes(path: string): boolean {
  return nodeAt(path.split('.').filter((segment) => segment !== '')) !== undefined;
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

/** The sections a recipe holds records in, such as programs and programGroups, which an export can name. */
export function recipeSections(): string[] {
  return Object.keys(ROOT.properties ?? {}).filter((key) => !['version', 'name', 'description', 'recipeId'].includes(key));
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

/**
 * Keys a recipe spells differently from the record commands, so a field
 * copied from `programs create --help` is named in the recipe's spelling
 * (review round 3, C3-6).
 */
const RECIPE_SPELLINGS: Readonly<Record<string, string>> = { incentiveTypeArgs: 'incentiveArgs' };

/** A short sample of what the schema at `node` takes, such as `[{"type":"sale"}]`, for a refusal to show. */
function sample(node: SchemaNode | undefined, depth = 0): string {
  const at = followed(node);
  if (at === undefined) return '…';
  if (Array.isArray(at.enum) && at.enum.length > 0) return JSON.stringify(at.enum[0]);
  const type = Array.isArray(at.type) ? at.type[0] : at.type;
  if (type === 'array') return depth > 1 ? '[]' : `[${sample(at.items, depth + 1)}]`;
  if (type === 'object') {
    const required = ((at as { required?: string[] }).required ?? []).filter((key) => at.properties?.[key] !== undefined);
    if (required.length === 0 || depth > 1) return '{}';
    const typeKey = required.includes('type') ? '"type":"sale"' : undefined;
    return `{${required.map((key) => (key === 'type' && typeKey !== undefined ? typeKey : `${JSON.stringify(key)}:${sample(at.properties![key], depth + 1)}`)).join(',')}}`;
  }
  if (type === 'integer' || type === 'number') return '1';
  if (type === 'boolean') return 'true';
  return '"text"';
}

const TYPE_WORDS: Readonly<Record<string, string>> = { array: 'a list', object: 'an object', string: 'text', integer: 'a whole number', number: 'a number', boolean: 'true or false', null: 'null' };

/**
 * A validator problem in everyday words, or undefined to keep Siren's, and
 * null for one that only repeats another (review round 3, C3-6): a missing
 * field says what is missing, a wrong type says what the field takes with a
 * sample, and an unknown key names that key alone, in the recipe's spelling
 * where it has one. The validator lists every key of an object after one
 * bad key, keys the schema allows among them, and repeats that at the top,
 * so a list with no unknown key in it is dropped.
 */
/** True when the value at `segments` in `recipe` is an empty object or an empty list. */
function isEmptyAt(recipe: unknown, segments: readonly string[]): boolean {
  let at: unknown = recipe;
  for (const segment of segments) {
    if (typeof at !== 'object' || at === null) return false;
    at = (at as Record<string, unknown>)[segment];
  }
  return typeof at === 'object' && at !== null && Object.keys(at).length === 0;
}

export function schemaProblem(recipe: unknown, path: string, message: string, otherPaths: readonly string[] = []): string | null | undefined {
  const segments = path.split('.').filter((segment) => segment !== '');
  const where = segments.length === 0 ? 'The recipe' : segments.at(-1)!;
  const missing = /^The required properties \((\[.*\])\) are missing/.exec(message);
  if (missing !== null) {
    let names: string[] = [];
    try {
      names = (JSON.parse(missing[1]!) as unknown[]).map(String);
    } catch {
      return undefined;
    }
    return `${where} needs ${orList(names).replace(/ or /, ' and ')}.`;
  }
  const typed = /^The data \((\w+)\) must match the type: (\w+)/.exec(message);
  if (typed !== null) {
    // Review round 4, C4-n11: Siren decodes an empty {} as a list, so "and this is a list" contradicted the file.
    if (typed[1] === 'array' && typed[2] === 'object' && isEmptyAt(recipe, segments)) {
      return `${where} is empty, and Siren reads an empty {} as a list. Leave ${where} out, or give it a setting.`;
    }
    const wanted = TYPE_WORDS[typed[2]!] ?? typed[2]!;
    return `${where} takes ${wanted}, such as ${sample(nodeAt(segments))}, and this is ${TYPE_WORDS[typed[1]!] ?? typed[1]!}.`;
  }
  if (/^Additional object properties are not allowed/.test(message)) {
    // Siren's list of keys wins over the bundled copy, which lags it. UAT round 2: Siren refused the members a
    // collaborator group reference held, and the copy, which had no references, named targetId instead.
    const said = serverKeys(message);
    const node = nodeAt(segments);
    const value = segments.length === 0 ? recipe : valueAt(recipe, path);
    const known = node?.properties;
    const local = known === undefined || typeof value !== 'object' || value === null ? undefined : Object.keys(value).filter((key) => key !== '$schema' && !(key in known));
    // The validator lists every key after one bad key, good ones among them, so the copy narrows Siren's list when they agree.
    const both = said === undefined || local === undefined ? undefined : said.filter((key) => local.includes(key));
    const named = both !== undefined && both.length > 0 ? both : (said ?? local);
    // A list the validator repeats above a deeper problem adds nothing, so it goes. A problem alone always prints.
    const deeper = otherPaths.some((other) => (path === '' ? other !== '' : other.startsWith(`${path}.`)));
    if ((both !== undefined && both.length === 0 && deeper) || (said === undefined && local !== undefined && local.length === 0 && deeper)) return null;
    if (named === undefined || named.length === 0) return undefined;
    return named
      .map((key) => {
        const spelled = RECIPE_SPELLINGS[key];
        return spelled !== undefined && known !== undefined && spelled in known ? `${key} is ${spelled} in a recipe.` : `${where} takes no ${key}.`;
      })
      .join(' ');
  }
  return undefined;
}

/** The keys Siren's "Additional object properties are not allowed: [...]" names, or undefined when it names none. */
function serverKeys(message: string): string[] | undefined {
  const list = /not allowed:\s*(\[.*\])\s*$/.exec(message);
  if (list === null) return undefined;
  try {
    const keys = (JSON.parse(list[1]!) as unknown[]).map(String);
    return keys.length > 0 ? keys : undefined;
  } catch {
    return undefined;
  }
}

/** True when Siren's message is about the value itself, one of a list or a constant, which the copy's values can name. */
export function valueMessage(message: string): boolean {
  return /\benum\b|\bconst\b|one item|one of|must match one|must be equal/i.test(message);
}
