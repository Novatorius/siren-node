import { NotFoundError, SirenError } from '../../errors';
import type { RecipeSchemaField, RecipeSchemaGuide, RecipeSchemaPart } from '../../resources/recipes';
import { contextOf } from '../context';
import type { CommandInput } from '../context';
import { clean, styleFor } from '../style';
import { CliRefusal, CliUsageError } from '../targets';
import { firstSentence } from './recipes';

/*
 * `siren recipes schema [<part>]`: what a recipe takes on this Siren, from
 * GET /recipes/schema. With no part it lists the parts, such as programs.
 * With one it lists each field an entry of that part takes, the values a
 * field takes, and the fields an entry needs. Before this, an agent learned
 * the field names by sending recipes until Siren stopped refusing them.
 */

type Node = Record<string, unknown>;

function say(value: unknown): string {
  return clean(typeof value === 'string' ? value : value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value));
}

function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The guide from Siren's answer. Siren sends the guide, with `parts`. A
 * Siren that sends the JSON Schema itself, bare or under `schema`, gets the
 * same guide read from it here, so the command reads either.
 */
export function guideFrom(body: unknown, part: string | undefined): RecipeSchemaGuide | undefined {
  if (!isNode(body)) return undefined;
  if (Array.isArray(body.parts)) return body as RecipeSchemaGuide;
  if (isNode(body.data) && Array.isArray(body.data.parts)) return body.data as RecipeSchemaGuide;
  const schema = isNode(body.schema) ? body.schema : body;
  if (!isNode(schema.properties)) return undefined;
  const defs = isNode(schema.$defs) ? schema.$defs : isNode(schema.definitions) ? schema.definitions : {};
  const resolved = (node: unknown): Node => {
    let at: unknown = node;
    for (let hops = 0; isNode(at) && hops < 10; hops++) {
      // An entry that may name a record Siren has, as {"if": {"required": ["targetId"]}, "then", "else"}, reads as its full shape.
      if (isNode(at.else) && at.if !== undefined) at = at.else;
      const ref = isNode(at) && typeof at.$ref === 'string' ? /^#\/(?:\$defs|definitions)\/([^/]+)$/.exec(at.$ref) : null;
      if (ref === null) break;
      const own = isNode(at) && typeof at.description === 'string' ? { description: at.description } : {};
      at = isNode(defs[ref[1]!]) ? { ...(defs[ref[1]!] as Node), ...own } : {};
    }
    return isNode(at) ? at : {};
  };
  const typeOf = (node: Node) => (Array.isArray(node.type) ? node.type.map(String).join('|') : typeof node.type === 'string' ? node.type : 'any');
  const entryOf = (node: Node): Node | undefined => {
    for (const holds of ['additionalProperties', 'items']) {
      if (isNode(node[holds])) {
        const entry = resolved(node[holds]);
        return isNode(entry.properties) ? entry : undefined;
      }
    }
    return undefined;
  };
  const fields = (node: Node, deeper: boolean): RecipeSchemaField[] => {
    const required = Array.isArray(node.required) ? node.required.map(String) : [];
    return Object.entries(isNode(node.properties) ? node.properties : {}).map(([name, raw]) => {
      const field = resolved(raw);
      const inner = isNode(field.properties) ? field : entryOf(field);
      return {
        name,
        required: required.includes(name),
        type: typeOf(field),
        description: typeof field.description === 'string' ? field.description : '',
        ...(Array.isArray(field.enum) ? { enum: field.enum } : {}),
        ...(deeper && inner !== undefined ? { fields: fields(inner, false) } : {}),
      };
    });
  };
  const referenceOf = (node: Node): Node | undefined => {
    const holds = isNode(node.additionalProperties) ? node.additionalProperties : isNode(node.items) ? node.items : undefined;
    if (holds === undefined || holds.if === undefined || !isNode(holds.then)) return undefined;
    const reference = resolved(holds.then);
    return isNode(reference.properties) ? reference : undefined;
  };
  const required = Array.isArray(schema.required) ? schema.required.map(String) : [];
  const parts: RecipeSchemaPart[] = [];
  for (const [name, raw] of Object.entries(schema.properties)) {
    if (!isNode(raw) || (part !== undefined && name !== part)) continue;
    const reference = referenceOf(raw);
    const node = resolved(raw);
    const entry = entryOf(node);
    parts.push({
      name,
      required: required.includes(name),
      type: typeOf(node),
      description: typeof node.description === 'string' ? node.description : '',
      ...(entry === undefined ? {} : { entryFields: Object.keys(entry.properties as Node), entryRequired: Array.isArray(entry.required) ? entry.required.map(String) : [] }),
      ...(reference === undefined ? {} : { referenceFields: Object.keys(reference.properties as Node), referenceDescription: typeof reference.description === 'string' ? reference.description : '' }),
      ...(part === undefined ? {} : { fields: fields(entry ?? node, true) }),
    });
  }
  return { parts };
}

/**
 * Words for the parts and fields Siren's schema describes with none, so no
 * row reads blank (UAT round 3: the name and description parts did).
 */
const PART_WORDS: Readonly<Record<string, string>> = {
  version: "The recipe format's version, 1.",
  name: "The recipe's name.",
  description: 'What the recipe sets up.',
  recipeId: "Beacon's id for a recipe fetched from Beacon.",
};
const FIELD_WORDS: Readonly<Record<string, string>> = {
  name: 'Its name.',
  description: 'What it is for.',
  targetId: 'The id of a record this organization has, in place of a new one.',
};

/**
 * A part's or field's description, its first sentence when `brief`, or the
 * tool's own words for it when Siren gave none. A part's own fields print
 * whole, since the values a field takes are often in its later sentences,
 * such as the two pool sources a distributor takes (UAT round 3).
 */
function about(description: unknown, name: string, words: Readonly<Record<string, string>>, brief = true): string {
  const said = brief ? firstSentence(description) : typeof description === 'string' ? description.replace(/\s+/g, ' ').trim() : '';
  return said !== '' ? said : (words[name] ?? '');
}

/** `["a", "b", "c"]` as `a, b and c`. */
function andList(words: readonly string[]): string {
  return words.length <= 1 ? (words[0] ?? '') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
}

/** `["a", "b", "c"]` as `a, b or c`. */
function orList(values: readonly unknown[]): string {
  const words = values.map((value) => (typeof value === 'string' ? value : JSON.stringify(value)));
  return words.length <= 1 ? (words[0] ?? '') : `${words.slice(0, -1).join(', ')} or ${words.at(-1)}`;
}

/**
 * A field and the fields inside it as table rows, the inner ones named by
 * their path, such as engagementTypes.type. `allowed` holds the values this
 * Siren takes by Siren's path, such as `programs.*.engagementTypes[].type`,
 * and `pattern` is that path up to the field.
 */
function fieldRows(fields: readonly RecipeSchemaField[], allowed: Readonly<Record<string, unknown>>, pattern: string, prefix = '', described: ReadonlySet<string> = new Set()): string[][] {
  return fields.flatMap((field) => {
    const listed = Array.isArray(field.enum) && field.enum.length > 0 ? field.enum : undefined;
    const site = allowed[`${pattern}${field.name}`] ?? allowed[`${pattern}${field.name}[]`];
    const values = listed ?? (Array.isArray(site) && site.length > 0 ? site : undefined);
    const name = `${prefix}${field.name}`;
    // A field whose values Siren describes points at the table of them under the fields, rather than listing them twice.
    const takes = described.has(name) ? ['The values it takes on this Siren are below, each with what it does.'] : values === undefined ? [] : [`${listed === undefined ? 'On this Siren it takes' : 'Takes'} ${orList(values)}.`];
    const words = [about(field.description, field.name, FIELD_WORDS, false), ...takes].filter((part) => part !== '').join(' ');
    const inner = `${pattern}${field.name}${field.type.split('|').includes('array') ? '[]' : ''}.`;
    return [[say(name), say(field.type), field.required ? 'yes' : '', say(words)], ...(Array.isArray(field.fields) ? fieldRows(field.fields, allowed, inner, `${name}.`, described) : [])];
  });
}

/**
 * The values Siren describes under one part, from the guide's
 * `valueDescriptions` (path to value to words), keyed by the field's name in
 * the table, such as engagementTypes.type for
 * `distributors.*.engagementTypes[].type`. They let a person pick a
 * distributor's resolver or pool source without guessing.
 */
function describedValues(guide: RecipeSchemaGuide, pattern: string): Map<string, Array<[string, string]>> {
  const found = new Map<string, Array<[string, string]>>();
  const all = guide.valueDescriptions;
  if (typeof all !== 'object' || all === null) return found;
  for (const [path, values] of Object.entries(all)) {
    if (!path.startsWith(pattern) || typeof values !== 'object' || values === null || Array.isArray(values)) continue;
    const rows = Object.entries(values).filter(([value]) => value !== '').map(([value, words]): [string, string] => [value, typeof words === 'string' ? words : '']);
    if (rows.length > 0) found.set(path.slice(pattern.length).replace(/\[\]/g, ''), rows);
  }
  return found;
}

/** What this organization's plan leaves out, as lines, only those under `part` when one is named. */
function limitLines(guide: RecipeSchemaGuide, part: string | undefined): string[] {
  const limits = (Array.isArray(guide.planLimits) ? guide.planLimits : []).filter((limit) => typeof limit?.where === 'string' && (part === undefined || limit.where === part || limit.where.startsWith(`${part}.`)));
  return limits.map((limit) => `  ${say(limit.where)}: ${say(limit.noun || limit.capability)}${typeof limit.plan === 'string' && limit.plan !== '' ? `, on the ${say(limit.plan)} plan` : ''}`);
}

/** `siren recipes schema [<part>]`: the parts a recipe takes on this Siren, or one part's fields. */
export async function recipesSchema(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  const part = input.args[0]?.trim();
  if (part !== undefined && !/^[A-Za-z][A-Za-z0-9_]*$/.test(part)) throw new CliUsageError(`A recipe's part is a name such as programs, and ${JSON.stringify(part)} isn't one. siren recipes schema lists them.`);
  await run.signedIn();
  let body: RecipeSchemaGuide;
  try {
    body = await run.siren().recipes.schema(part);
  } catch (error) {
    if (error instanceof NotFoundError) {
      throw new CliRefusal('This Siren is too old to describe its recipes.', {
        why: 'It has no GET /recipes/schema, which says what a recipe takes.',
        fixLead: 'Run',
        fix: run.command('recipes export'),
        fixWords: "for this organization's setup as a recipe, a worked example of the format",
      });
    }
    if (error instanceof SirenError && error.statusCode === 400 && part !== undefined) {
      throw new CliRefusal(`A recipe has no part named ${say(part)}.`, { why: say(error.message.replace(/^Siren: /, '')), fix: run.command('recipes schema'), fixWords: 'to list the parts' });
    }
    throw error;
  }
  if (input.values.json === true) {
    run.print(JSON.stringify(body, null, 2));
    return 0;
  }
  const guide = guideFrom(body, part);
  if (guide === undefined || guide.parts.length === 0) {
    throw new CliRefusal(part === undefined ? 'Siren described no parts of a recipe.' : `Siren described no part named ${say(part)}.`, { why: "Its answer held no parts this tool reads. --json prints what it sent.", fix: run.command(`recipes schema${part === undefined ? '' : ` ${part}`} --json`) });
  }
  const out = styleFor(input.io, 'stdout', input.values);
  const width = out.rich ? out.width : Number.POSITIVE_INFINITY;
  if (part === undefined) {
    run.print(out.rich ? out.bold("A recipe's parts on this Siren") : "A recipe's parts on this Siren");
    const rows = guide.parts.map((one) => [say(one.name), say(one.type), one.required ? 'yes' : '', say(about(one.description, one.name, PART_WORDS))]);
    for (const line of out.table(['PART', 'TYPE', 'NEEDED', 'WHAT IT IS'], rows, width)) run.print(line);
    // Source 18116: the overview never said an entry can change or remove what is there, so an agent undoing a launch deleted by hand.
    const referable = guide.parts.filter((one) => Array.isArray(one.referenceFields) && one.referenceFields.includes('targetId')).map((one) => say(one.name));
    if (referable.length > 0) {
      run.print('');
      run.print(out.wrap('', `An entry may name a record this organization has, by targetId, in place of a definition. It then takes changes to change that record, or remove: true to remove it, so a plan can undo what an import made. The parts that allow it are ${andList(referable)}.`, ''));
    }
    const limits = limitLines(guide, undefined);
    if (limits.length > 0) run.print(['', "This organization's plan leaves these out of a recipe:", ...limits].join('\n'));
    const example = guide.parts.some((one) => one.name === 'programs') ? 'programs' : (guide.parts.find((one) => Array.isArray(one.entryFields) && one.entryFields.length > 0)?.name ?? 'programs');
    run.hint(out, `${out.command(run.command(`recipes schema ${example}`))} lists what each entry of a part takes.`);
    return 0;
  }
  const one = guide.parts.find((candidate) => candidate.name === part) ?? guide.parts[0]!;
  const head = `${say(one.name)}: ${say(about(one.description, one.name, PART_WORDS)) || `a ${say(one.type)}`}`;
  run.print(out.rich ? out.bold(head) : head);
  const fields = Array.isArray(one.fields) ? one.fields : [];
  if (fields.length === 0) {
    run.print(`It is one ${say(one.type)} value, with no fields of its own.`);
    return 0;
  }
  run.print(Array.isArray(one.entryFields) ? 'Each entry, under a key of your own, takes:' : 'It takes:');
  const pattern = Array.isArray(one.entryFields) ? `${one.name}.*.` : `${one.name}.`;
  const values = describedValues(guide, pattern);
  for (const line of out.table(['FIELD', 'TYPE', 'NEEDED', 'WHAT IT IS'], fieldRows(fields, guide.allowed ?? {}, pattern, '', new Set(values.keys())), width)) run.print(line);
  for (const [field, rows] of values) {
    run.print('');
    run.print(out.rich ? out.bold(`${say(field)} takes`) : `${say(field)} takes`);
    for (const line of out.table(['VALUE', 'WHAT IT DOES'], rows.map(([value, words]) => [say(value), say(words)]), width)) run.print(line);
  }
  if (Array.isArray(one.referenceFields) && one.referenceFields.length > 0) {
    const words = firstSentence(one.referenceDescription);
    run.print(['', `An entry may instead name a record this organization has, by targetId. Such an entry takes ${andList(one.referenceFields.map(say))}.${words === '' ? '' : ` ${say(words)}`}`].map((line) => (line === '' ? line : out.wrap('', line, ''))).join('\n'));
  }
  const limits = limitLines(guide, one.name);
  if (limits.length > 0) run.print(['', "This organization's plan leaves these out:", ...limits].join('\n'));
  run.hint(out, `${out.command(run.command(`recipes schema ${say(one.name)} --json`))} prints Siren's whole answer.`);
  return 0;
}
