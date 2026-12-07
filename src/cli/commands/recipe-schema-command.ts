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
  const required = Array.isArray(schema.required) ? schema.required.map(String) : [];
  const parts: RecipeSchemaPart[] = [];
  for (const [name, raw] of Object.entries(schema.properties)) {
    if (!isNode(raw) || (part !== undefined && name !== part)) continue;
    const node = resolved(raw);
    const entry = entryOf(node);
    parts.push({
      name,
      required: required.includes(name),
      type: typeOf(node),
      description: typeof node.description === 'string' ? node.description : '',
      ...(entry === undefined ? {} : { entryFields: Object.keys(entry.properties as Node), entryRequired: Array.isArray(entry.required) ? entry.required.map(String) : [] }),
      ...(part === undefined ? {} : { fields: fields(entry ?? node, true) }),
    });
  }
  return { parts };
}

/** `["a", "b", "c"]` as `a, b or c`. */
function orList(values: readonly unknown[]): string {
  const words = values.map((value) => (typeof value === 'string' ? value : JSON.stringify(value)));
  return words.length <= 1 ? (words[0] ?? '') : `${words.slice(0, -1).join(', ')} or ${words.at(-1)}`;
}

/** A field and the fields inside it as table rows, the inner ones named by their path, such as engagementTypes.type. */
function fieldRows(fields: readonly RecipeSchemaField[], prefix = ''): string[][] {
  return fields.flatMap((field) => {
    const about = [firstSentence(field.description), ...(Array.isArray(field.enum) && field.enum.length > 0 ? [`Takes ${orList(field.enum)}.`] : [])].filter((part) => part !== '').join(' ');
    const name = `${prefix}${field.name}`;
    return [[say(name), say(field.type), field.required ? 'yes' : '', say(about)], ...(Array.isArray(field.fields) ? fieldRows(field.fields, `${name}.`) : [])];
  });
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
    const rows = guide.parts.map((one) => [say(one.name), say(one.type), one.required ? 'yes' : '', say(firstSentence(one.description))]);
    for (const line of out.table(['PART', 'TYPE', 'NEEDED', 'WHAT IT IS'], rows, width)) run.print(line);
    const example = guide.parts.find((one) => Array.isArray(one.entryFields) && one.entryFields.length > 0)?.name ?? 'programs';
    run.aside(out, out.next(`${out.command(run.command(`recipes schema ${example}`))} lists what each entry of a part takes.`));
    return 0;
  }
  const one = guide.parts.find((candidate) => candidate.name === part) ?? guide.parts[0]!;
  const head = `${say(one.name)}: ${say(firstSentence(one.description)) || `a ${say(one.type)}`}`;
  run.print(out.rich ? out.bold(head) : head);
  const fields = Array.isArray(one.fields) ? one.fields : [];
  if (fields.length === 0) {
    run.print(`It is one ${say(one.type)} value, with no fields of its own.`);
    return 0;
  }
  run.print(Array.isArray(one.entryFields) ? 'Each entry, under a key of your own, takes:' : 'It takes:');
  for (const line of out.table(['FIELD', 'TYPE', 'NEEDED', 'WHAT IT IS'], fieldRows(fields), width)) run.print(line);
  run.aside(out, out.next(`${out.command(run.command(`recipes schema ${say(one.name)} --json`))} prints every description in full.`));
  return 0;
}
