import { readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { NotFoundError, PermissionError, ValidationError } from '../../errors';
import { parseJsonBody } from '../../http';
import type { HttpTransport } from '../../http';
import { contextOf } from '../context';
import type { CommandContext, CommandInput } from '../context';
import { orgScope } from '../org';
import { recordLink } from '../links';
import { day, zoneName } from '../record-view';
import { isoTime } from '../times';
import { currenciesFor, moneyText } from '../money';
import type { CurrencyDefinition } from '../money';
import { clean, styleFor } from '../style';
import type { Style } from '../style';
import { CliRefusal, CliUsageError } from '../targets';

/*
 * `siren condition-sets`: the saved lists of conditions Siren checks each
 * day, such as "joined in the last 30 days", and who matches one now. On
 * Siren's /condition-sets routes, on main since PR 1142, which a plan with
 * the audience-conditions capability serves. Enrollers start from them.
 */


/** How many matching people `matches` names unless --limit says, and the most Siren's people page gives. */
const MATCH_ROWS = 5;
const MATCH_ROWS_MOST = 25;

/** One answer: Siren's JSON and the estimated count its header carries, when it sends one. */
export interface Answer {
  body: unknown;
  total?: number;
}

/** Sends one request through the organization's transport and reads its JSON. A refusal throws the SDK's error. */
export async function call(http: HttpTransport, method: 'GET' | 'POST' | 'PUT', path: string, options: { query?: Record<string, string>; body?: unknown } = {}): Promise<Answer> {
  const response = await http.request({ method, path, ...(options.query === undefined ? {} : { query: options.query }), ...(options.body === undefined ? {} : { body: options.body }), retriable: method === 'GET' });
  const body = await parseJsonBody(response);
  const header = response.headers.get('x-siren-estimated-count');
  const total = header === null ? (typeof body === 'object' && body !== null && typeof (body as { total?: unknown }).total === 'number' ? (body as { total: number }).total : undefined) : Number(header);
  return { body, ...(total === undefined || !Number.isFinite(total) ? {} : { total }) };
}

/** The items of a list answer, a bare array or an envelope with `items`. */
export function itemsOf(body: unknown): Array<Record<string, unknown>> {
  const items = Array.isArray(body) ? body : typeof body === 'object' && body !== null && Array.isArray((body as { items?: unknown }).items) ? (body as { items: unknown[] }).items : [];
  return items.filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null && !Array.isArray(item));
}

/** A feature a Siren may lack: its name in a sentence, and the route that serves it. */
export interface Feature {
  name: string;
  route: string;
}

/**
 * A refusal that says what's missing, in place of Siren's own: a Siren
 * that answers a bare "Not found." for the feature's route lacks the
 * feature, and a plan_required refusal means the plan lacks it. A record
 * that isn't there keeps Siren's own sentence, such as "Enroller not found."
 */
export function gated(error: unknown, feature: Feature): unknown {
  if (error instanceof NotFoundError && /^(?:siren: )?not found\.?$/i.test(error.message.trim())) {
    return new CliRefusal(`This Siren doesn't have ${feature.name} yet.`, {
      why: `It answers no ${feature.route} route, so it is older than the Siren that brings them.`,
      fixText: 'Point the tool at a Siren that has them with --base-url, or ask for this one to be updated.',
    });
  }
  if (error instanceof PermissionError && error.code === 'plan_required') {
    return new CliRefusal(`This organization's plan doesn't include ${feature.name}.`, {
      why: 'Siren checks the plan before it answers.',
      fixText: 'Use an organization whose plan includes them, with --org.',
    });
  }
  return error;
}

const SETS: Feature = { name: 'condition sets', route: '/condition-sets' };

/** The organization's transport, after sign-in, for `words`. */
export async function transportFor(input: CommandInput, words: string): Promise<{ run: CommandContext; http: HttpTransport }> {
  const run = contextOf(input);
  const session = await run.signedIn();
  const scope = await orgScope(run, input, session, words);
  return { run, http: scope.http };
}

/** A JSON object from a file, or from standard input when `given` is `-`, with a refusal that says what it should hold. */
export async function readJsonObject(input: CommandInput, given: string, what: string, holds: string): Promise<Record<string, unknown>> {
  const fromStdin = given === '-';
  const shown = fromStdin ? 'Standard input' : basename(given);
  let text: string;
  try {
    text = fromStdin ? await input.io.readStdin() : await readFile(resolve(input.io.cwd, given), 'utf8');
  } catch {
    throw new CliRefusal(`There is no file ${given}.`, { why: `The tool reads ${what} from the file named, or from standard input with -.`, fixText: `Name a file, or pipe ${what} in with -.` });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new CliRefusal(`${shown} isn't JSON.`, { why: `${error instanceof Error ? error.message : 'It does not parse'}.`, fixText: `Give ${what} as one JSON object with ${holds}.` });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new CliRefusal(`${shown} isn't ${what}.`, { why: `${what[0]!.toUpperCase()}${what.slice(1)} is one JSON object with ${holds}.`, fixText: `Give ${what} as one JSON object with ${holds}.` });
  }
  return parsed as Record<string, unknown>;
}

/**
 * Siren's 422 for a write, with each field it refused on its own row.
 * `problems` is `{field: message}` on condition sets and enrollers.
 */
export function fieldRefusal(error: unknown, headline: string, help: string): unknown {
  if (!(error instanceof ValidationError)) return error;
  const problems = (error.data as { problems?: unknown } | undefined)?.problems;
  const rows = typeof problems === 'object' && problems !== null && !Array.isArray(problems) ? Object.entries(problems).map(([at, message]) => ({ at: clean(at), message: clean(String(message)) })) : [];
  return new CliRefusal(headline, {
    why: rows.length === 0 ? clean(error.message.replace(/^Siren: /, '')) : rows.length === 1 ? '1 field needs fixing.' : `${rows.length} fields need fixing.`,
    ...(rows.length === 0 ? {} : { problems: rows, problemsAs: 'rows' as const }),
    // Every-command run, B28: the fix is a whole sentence, as "Run siren condition-sets conditions to see what it takes."
    fix: help,
    fixWords: 'to see what it takes',
  });
}

/** Lines for Next, printed to standard output in a terminal and to standard error through a pipe. */
export function printNext(input: CommandInput, style: Style, next: readonly string[]): void {
  // --quiet drops the Next steps, never the result (UAT round 3).
  if (next.length === 0 || input.values.quiet === true) return;
  const err = styleFor(input.io, 'stderr', input.values);
  // A single step carries no number, as every other Next block (review round 1, C24, and round 2, C2-18).
  const lead = (at: number) => (next.length === 1 ? '  ' : `  ${at + 1}  `);
  if (style.rich) {
    input.io.stdout(`${['', style.bold('Next'), ...next.map((words, at) => `${lead(at)}${style.command(input.command(words))}`)].join('\n')}\n`);
    return;
  }
  input.io.stderr(`${['', err.bold('Next'), ...next.map((words, at) => `${lead(at)}${input.command(words)}`)].join('\n')}\n`);
}

/** Rows padded to one width a column, the last column left whole. */
export function columns(rows: ReadonlyArray<readonly string[]>): string[] {
  const widths: number[] = [];
  for (const row of rows) row.forEach((cell, at) => (widths[at] = Math.max(widths[at] ?? 0, cell.length)));
  return rows.map((row) => row.map((cell, at) => (at === row.length - 1 ? cell : cell.padEnd(widths[at]!))).join('  ').trimEnd());
}

/** `programs 4 and 5`, `program 4`: a record type and its ids, in words. */
export function idsInWords(type: string, ids: readonly unknown[]): string {
  const word = type.replace(/_/g, ' ');
  const shown = ids.map((id) => clean(String(id)));
  const list = shown.length <= 1 ? shown.join('') : `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}`;
  return `${shown.length === 1 ? word : word.endsWith('y') ? `${word.slice(0, -1)}ies` : `${word}s`} ${list}`;
}

/** One argument of a condition or a trigger, as Siren's catalog describes it. */
export interface ArgDefinition {
  key: string;
  type: string;
  label?: string;
  choices?: Array<{ key: string; label: string }>;
  recordType?: string | null;
}

/** What the money words need: the organization's currencies, and the currency the condition names. */
export interface MoneyContext {
  definitions: CurrencyDefinition[] | undefined;
  currency: string | null;
}

/**
 * One value in words: a choice by its label, record ids by their type, a
 * list joined, and a money amount, a whole number in the currency's
 * smallest unit, as money with its currency, so 5000 reads $50.00 USD
 * (review round 2, C2-5).
 */
export function argInWords(definition: ArgDefinition | undefined, value: unknown, money?: MoneyContext): string {
  if (definition?.type === 'money' && money !== undefined && (typeof value === 'number' || typeof value === 'string')) {
    const text = moneyText(value, money.currency, money.definitions);
    if (text !== undefined) return clean(text);
  }
  if (definition !== undefined && (definition.type === 'ids' || definition.type === 'records') && Array.isArray(value)) {
    return idsInWords(definition.recordType ?? 'record', value);
  }
  if (definition?.type === 'choice' && typeof value === 'string') {
    const choice = definition.choices?.find((option) => option.key === value);
    if (choice !== undefined) return clean(choice.label.toLowerCase());
  }
  if (Array.isArray(value)) return value.map((item) => argInWords(definition, item)).join(', ');
  if (typeof value === 'object' && value !== null) return Object.values(value).map((item) => clean(String(item))).join(' ');
  return clean(String(value));
}

/**
 * A condition as the catalog's sentence with its values filled in, or its id
 * and values when the catalog lacks it. A money amount reads as money with
 * its currency, such as "Has at least $50.00 USD unpaid", so a developer
 * can check an amount typed in the smallest unit (review round 2, C2-5).
 */
export function conditionInWords(condition: Record<string, unknown>, catalog: ReadonlyMap<string, Record<string, unknown>>, definitions?: CurrencyDefinition[]): string {
  const id = clean(String(condition.id ?? ''));
  const args = typeof condition.args === 'object' && condition.args !== null ? (condition.args as Record<string, unknown>) : {};
  const known = catalog.get(id);
  if (known === undefined || typeof known.summaryTemplate !== 'string') {
    const values = Object.entries(args).map(([key, value]) => `${clean(key)} ${argInWords(undefined, value)}`);
    return values.length === 0 ? id : `${id}  ${values.join(', ')}`;
  }
  const argDefinitions = Array.isArray(known.args) ? (known.args as ArgDefinition[]) : [];
  const currencyKey = argDefinitions.find((definition) => definition.type === 'currency')?.key;
  const currency = currencyKey !== undefined && typeof args[currencyKey] === 'string' ? (args[currencyKey] as string) : null;
  const money: MoneyContext = { definitions, currency };
  let template = known.summaryTemplate;
  // The money text carries its currency code, so "{amount} {currency}" reads once: "$50.00 USD", not "$50.00 USD USD".
  for (const definition of argDefinitions.filter((one) => one.type === 'money')) {
    if (currencyKey !== undefined && currency !== null && moneyText(args[definition.key], currency, definitions) !== undefined) template = template.replace(`{${definition.key}} {${currencyKey}}`, `{${definition.key}}`);
  }
  return clean(template.replace(/\{([A-Za-z_]+)\}/g, (whole, key: string) => (args[key] === undefined || args[key] === null ? whole : argInWords(argDefinitions.find((definition) => definition.key === key), args[key], money))));
}

/** The organization's currencies, for money in a condition, or undefined when Siren gives none. */
async function currenciesOf(input: CommandInput, run: CommandContext, http: HttpTransport): Promise<CurrencyDefinition[] | undefined> {
  return currenciesFor(input.io.configDir, `${run.target.baseUrl} ${run.current().orgId}`, input.io.now(), async () => (await call(http, 'GET', '/registries/currencies')).body).catch(() => undefined);
}

/** What a money argument takes, in the words of the money ruling (Journal 34604). */
export const MONEY_ARG_WORDS = "a whole number in the currency's smallest unit: 5000 is $50.00";

/** A set id from the line, a whole number. */
function setIdOf(given: string): string {
  if (!/^\d+$/.test(given)) throw new CliUsageError(`${JSON.stringify(given)} isn't a condition set id. Ids are whole numbers, as siren condition-sets list shows them.`);
  return given;
}

/** `siren condition-sets list`: each set on one line. */
export async function conditionSetsList(input: CommandInput): Promise<number> {
  const { run, http } = await transportFor(input, 'condition-sets list');
  let answer: Answer;
  try {
    answer = await call(http, 'GET', '/condition-sets');
  } catch (error) {
    throw gated(error, SETS);
  }
  const limit = listLimitOf(input.values.limit);
  // Siren answers every set at once, so --limit keeps the first ones, as the other lists take it (review round 2, C2-27).
  const all = itemsOf(answer.body);
  const sets = limit === undefined ? all : all.slice(0, limit);
  if (input.values.json === true && limit !== undefined) {
    run.print(JSON.stringify({ items: sets, total: all.length, page: 1, perPage: limit, totalPages: Math.max(1, Math.ceil(all.length / limit)) }, null, 2));
    return 0;
  }
  if (input.values.json === true) {
    // Siren answers a bare array here. --json prints the page envelope every other list prints, so siblings read alike (review round 1, C12).
    run.print(JSON.stringify(Array.isArray(answer.body) ? { items: answer.body, total: answer.body.length, page: 1, perPage: answer.body.length, totalPages: 1 } : answer.body, null, 2));
    return 0;
  }
  const out = styleFor(input.io, 'stdout', input.values);
  if (sets.length === 0) {
    input.io.stderr('This organization has no condition sets.\n');
    return 0;
  }
  const zone = input.io.env.TZ;
  // Through a pipe a time is ISO 8601 with its offset (review round 2, C2-11).
  const when = (value: string) => (out.rich ? day(value, zone) : isoTime(value) ?? clean(value));
  const rows = sets.map((set) => {
    const count = Array.isArray(set.conditions) ? set.conditions.length : 0;
    return [
      clean(String(set.id ?? '')),
      clean(String(set.name ?? '')),
      `${count} ${count === 1 ? 'condition' : 'conditions'}`,
      [typeof set.lastCheckedAt === 'string' ? when(set.lastCheckedAt) : 'not yet', ...(set.archivedAt ? ['archived'] : [])].join('  '),
    ];
  });
  // A header row names each column, as every other list's does (review round 1, C28).
  for (const line of out.table(['ID', 'NAME', 'CONDITIONS', out.rich ? `LAST CHECKED (${zoneName(zone)})` : 'LAST CHECKED'], rows, out.rich ? out.width : Number.POSITIVE_INFINITY)) run.print(line);
  printNext(input, out, [`condition-sets matches ${clean(String(sets[0]!.id))}`]);
  return 0;
}

/** `--limit` for condition-sets list: a whole number of 1 or more, or undefined for every set. */
function listLimitOf(value: string | boolean | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^\d+$/.test(value) || Number(value) < 1) throw new CliUsageError(`--limit takes a whole number of 1 or more, and got ${JSON.stringify(value)}.`);
  return Number(value);
}

/** The condition catalog by id, or an empty map when Siren can't give it, so a set still prints. */
async function catalogOf(http: HttpTransport): Promise<Map<string, Record<string, unknown>>> {
  try {
    return new Map(itemsOf((await call(http, 'GET', '/condition-sets/conditions')).body).map((condition) => [String(condition.id), condition]));
  } catch {
    return new Map();
  }
}

/** `siren condition-sets get <id>`: one set, its conditions in Siren's words, and what uses it. */
export async function conditionSetsGet(input: CommandInput): Promise<number> {
  const id = setIdOf(input.args[0]!);
  const { run, http } = await transportFor(input, 'condition-sets get');
  let set: Record<string, unknown>;
  try {
    set = (await call(http, 'GET', `/condition-sets/${id}`)).body as Record<string, unknown>;
  } catch (error) {
    throw gated(error, SETS);
  }
  const current = run.current();
  const url = recordLink(run.target.baseUrl, input.io.env, current.orgSlug || String(current.orgId), 'condition_set', id);
  if (input.values.json === true) {
    run.print(JSON.stringify('url' in set ? set : { ...set, url }, null, 2));
    return 0;
  }
  const catalog = await catalogOf(http);
  const definitions = itemsOf(set.conditions).some((condition) => holdsMoneyArg(condition, catalog)) ? await currenciesOf(input, run, http) : undefined;
  let usedBy: Array<Record<string, unknown>> = [];
  try {
    const uses = (await call(http, 'GET', `/condition-sets/${id}/uses`)).body as { usedBy?: unknown };
    usedBy = itemsOf(uses.usedBy);
  } catch {
    usedBy = [];
  }
  const out = styleFor(input.io, 'stdout', input.values);
  const zone = input.io.env.TZ;
  const fit = (text: string) => out.fold(text);
  const when = (value: string) => (out.rich ? day(value, zone) : isoTime(value) ?? clean(value));
  const conditions = itemsOf(set.conditions);
  const rows: Array<[string, string]> = [
    ['checked', typeof set.lastCheckedAt === 'string' ? when(set.lastCheckedAt) : 'not yet'],
    ...(typeof set.archivedAt === 'string' ? ([['archived', when(set.archivedAt)]] as Array<[string, string]>) : []),
    ...(typeof set.sourceKey === 'string' ? ([['from recipe', clean(set.sourceKey)]] as Array<[string, string]>) : []),
  ];
  const labelWidth = Math.max(...rows.map(([label]) => label.length)) + 2;
  const lines = [
    out.bold(fit(`condition set ${clean(String(set.id ?? id))}${typeof set.name === 'string' ? ` · ${clean(set.name)}` : ''}`)),
    '',
    ...rows.map(([label, value]) => fit(`  ${out.dim(label.padEnd(labelWidth))}${value}`)),
    '',
    `  ${out.bold(`conditions (${conditions.length})`)}`,
    ...(conditions.length === 0 ? ['    none'] : conditions.map((condition) => fit(`    ${conditionInWords(condition, catalog, definitions)}`))),
  ];
  if (usedBy.length > 0) {
    lines.push('', `  ${out.bold(`used by (${usedBy.length})`)}`, ...columns(usedBy.map((use) => [`${clean(String(use.type ?? ''))} ${clean(String(use.id ?? ''))}`, clean(String(use.name ?? '')), clean(String(use.status ?? (use.enabled === false ? 'off' : '')))])).map((line) => fit(`    ${line}`)));
  }
  run.print([...lines, '', url].join('\n'));
  const firstEnroller = usedBy.find((use) => use.type === 'enroller');
  printNext(input, out, [`condition-sets matches ${id}`, ...(firstEnroller === undefined ? [] : [`enrollers get ${clean(String(firstEnroller.id))}`])]);
  return 0;
}

/** True when the catalog types one of the condition's arguments as money. */
function holdsMoneyArg(condition: Record<string, unknown>, catalog: ReadonlyMap<string, Record<string, unknown>>): boolean {
  const known = catalog.get(String(condition.id ?? ''));
  return Array.isArray(known?.args) && (known.args as ArgDefinition[]).some((arg) => arg.type === 'money');
}

/** `--limit` for matches: 1 to 25, 5 unless given. */
function matchLimitOf(value: string | boolean | undefined): number {
  if (value === undefined) return MATCH_ROWS;
  if (typeof value !== 'string' || !/^\d+$/.test(value) || Number(value) < 1 || Number(value) > MATCH_ROWS_MOST) {
    throw new CliUsageError(`--limit takes a whole number from 1 to ${MATCH_ROWS_MOST}, and got ${JSON.stringify(value)}.`);
  }
  return Number(value);
}

/** `3 people`, `1 person`, `1,000 or more people`. */
function peopleCount(count: number, more: boolean): string {
  const shown = count.toLocaleString('en-US');
  return more ? `${shown} or more people` : `${shown} ${count === 1 ? 'person' : 'people'}`;
}

/**
 * `siren condition-sets matches <id|file|->`: who matches a saved set now,
 * with the count and the first few people, or how many would match
 * conditions not yet saved.
 */
export async function conditionSetsMatches(input: CommandInput): Promise<number> {
  const given = input.args[0]!;
  const limit = matchLimitOf(input.values.limit);
  if (!/^\d+$/.test(given)) {
    const draft = await readJsonObject(input, given, 'a condition set', 'name and conditions');
    if (!Array.isArray(draft.conditions)) throw new CliRefusal(`${given === '-' ? 'Standard input' : basename(given)} has no conditions.`, { why: 'A condition set is one JSON object with name and conditions, a list.', fix: input.command('condition-sets conditions'), fixWords: 'lists the conditions a set can use' });
    const { run, http } = await transportFor(input, 'condition-sets matches');
    let counted: { count?: unknown; more?: unknown };
    try {
      counted = (await call(http, 'POST', '/condition-sets/matches', { body: { conditions: draft.conditions } })).body as typeof counted;
    } catch (error) {
      throw fieldRefusal(gated(error, SETS), "Siren couldn't count these conditions.", input.command('condition-sets conditions'));
    }
    // Review round 2, C2-5: each condition reads back as a sentence, with a money amount as money, so 5000 typed for $50.00 shows.
    const catalog = await catalogOf(http);
    const conditions = itemsOf(draft.conditions);
    const definitions = conditions.some((condition) => holdsMoneyArg(condition, catalog)) ? await currenciesOf(input, run, http) : undefined;
    const sentences = conditions.map((condition) => conditionInWords(condition, catalog, definitions));
    if (input.values.json === true) {
      run.print(JSON.stringify({ ...counted, conditions: conditions.map((condition, at) => ({ id: condition.id, args: condition.args ?? {}, text: sentences[at] })) }, null, 2));
      return 0;
    }
    run.print([`${peopleCount(Number(counted.count ?? 0), counted.more === true)} would match ${conditions.length === 1 ? 'this condition' : 'these conditions'} now:`, ...sentences.map((sentence) => `  ${sentence}`)].join('\n'));
    return 0;
  }

  const { run, http } = await transportFor(input, 'condition-sets matches');
  let counted: { count?: unknown; more?: unknown };
  let page: { collaboratorIds?: unknown; nextCursor?: unknown; unjudged?: unknown };
  try {
    counted = (await call(http, 'GET', `/condition-sets/${given}/matches`)).body as typeof counted;
    page = (await call(http, 'GET', `/condition-sets/${given}/people`, { query: { limit: String(limit) } })).body as typeof page;
  } catch (error) {
    throw gated(error, SETS);
  }
  const ids = Array.isArray(page.collaboratorIds) ? page.collaboratorIds.slice(0, limit) : [];
  // Each person is read on its own, since Siren's people page names ids alone. A person that can't be read keeps its id.
  const people: Array<Record<string, unknown>> = [];
  for (const id of ids) {
    try {
      people.push((await call(http, 'GET', `/collaborators/${clean(String(id))}`)).body as Record<string, unknown>);
    } catch {
      people.push({ id });
    }
  }
  const count = Number(counted.count ?? ids.length);
  const more = counted.more === true;
  const unjudged = Number(page.unjudged ?? 0);
  if (input.values.json === true) {
    run.print(JSON.stringify({ count, more, unjudged, collaborators: people }, null, 2));
    return 0;
  }
  const out = styleFor(input.io, 'stdout', input.values);
  const fit = (text: string) => out.fold(text);
  const lines = [`${peopleCount(count, more)} ${count === 1 && !more ? 'matches' : 'match'} condition set ${given} now.`];
  if (people.length > 0) {
    // A header row says the first column is each collaborator's id, not a row number (review round 2, C2-3).
    const table = [['ID', 'NAME', 'EMAIL'], ...people.map((person) => [clean(String(person.id ?? '')), clean(String(person.fullName ?? person.name ?? '')), clean(String(person.email ?? ''))])];
    // Through a pipe the rows are split by tabs, as every other list's.
    lines.push('', ...(out.rich ? columns(table).map((line) => fit(`  ${line}`)) : table.map((row) => row.join('\t'))));
    const rest = count - people.length;
    if (more || rest > 0) {
      const lead = more ? '  and more.' : `  and ${rest.toLocaleString('en-US')} more.`;
      lines.push(limit < MATCH_ROWS_MOST ? `${lead} --limit ${MATCH_ROWS_MOST} lists up to ${MATCH_ROWS_MOST}.` : lead);
    }
  }
  run.print(lines.join('\n'));
  if (unjudged > 0) input.io.stderr(`${unjudged} ${unjudged === 1 ? "person couldn't" : "people couldn't"} be checked yet. Siren checks them on its next pass.\n`);
  return 0;
}

/** `siren condition-sets create <file|->`: a new set from JSON with name and conditions. */
export async function conditionSetsCreate(input: CommandInput): Promise<number> {
  const given = input.args[0]!;
  const set = await readJsonObject(input, given, 'a condition set', 'name and conditions');
  if (typeof set.name !== 'string' || !Array.isArray(set.conditions)) {
    throw new CliRefusal(`${given === '-' ? 'Standard input' : basename(given)} isn't a condition set.`, {
      why: 'A condition set is one JSON object with name and conditions, such as {"name": "Joined this month", "conditions": [{"id": "joined_days", "args": {"comparison": "less_than", "days": 30}}]}.',
      fix: input.command('condition-sets conditions'),
      fixWords: 'lists the conditions and the values each takes',
    });
  }
  const { run, http } = await transportFor(input, 'condition-sets create');
  let made: Record<string, unknown>;
  try {
    made = (await call(http, 'POST', '/condition-sets', { body: { name: set.name, conditions: set.conditions } })).body as Record<string, unknown>;
  } catch (error) {
    throw fieldRefusal(gated(error, SETS), 'Siren refused the new condition set.', input.command('condition-sets conditions'));
  }
  if (input.values.json === true) {
    run.print(JSON.stringify(made, null, 2));
    return 0;
  }
  const out = styleFor(input.io, 'stdout', input.values);
  const id = clean(String(made.id ?? ''));
  run.print(out.success(`Made condition set ${id}${typeof made.name === 'string' ? ` · ${clean(made.name)}` : ''}.`));
  printNext(input, out, [`condition-sets matches ${id}`]);
  return 0;
}

/** `siren condition-sets conditions`: the conditions a set can use, each with its sentence and the values it takes. */
export async function conditionSetsConditions(input: CommandInput): Promise<number> {
  const { run, http } = await transportFor(input, 'condition-sets conditions');
  let answer: Answer;
  try {
    answer = await call(http, 'GET', '/condition-sets/conditions');
  } catch (error) {
    throw gated(error, SETS);
  }
  if (input.values.json === true) {
    // Every list's --json puts its rows under items, as the record lists do (test agents, round 4).
    run.print(JSON.stringify(Array.isArray(answer.body) ? { items: answer.body } : answer.body, null, 2));
    return 0;
  }
  const out = styleFor(input.io, 'stdout', input.values);
  const items = itemsOf(answer.body);
  const rows = items.map((condition) => {
    const args = (Array.isArray(condition.args) ? (condition.args as ArgDefinition[]) : []).map((arg) =>
      arg.choices !== undefined && arg.choices.length > 0 ? `${arg.key} (${arg.choices.map((choice) => choice.key).join(', ')})` : arg.type === 'money' ? `${arg.key} (smallest unit)` : arg.key,
    );
    return [clean(String(condition.id ?? '')), clean(String(condition.summaryTemplate ?? condition.name ?? '')), clean(args.join(', '))];
  });
  const header = ['ID', 'SENTENCE', 'VALUES'];
  // Through a pipe the rows are split by tabs under a header row, as every other list (review round 2, C2-27).
  if (!out.rich) {
    for (const row of [header, ...rows]) run.print(row.join('\t'));
  } else {
    for (const line of out.table(header, rows, out.width)) run.print(line);
  }
  // Review round 2, C2-5: a money value takes the smallest unit, as every money field does (Journal 34604).
  if (items.some((condition) => Array.isArray(condition.args) && (condition.args as ArgDefinition[]).some((arg) => arg.type === 'money'))) {
    input.io.stderr(`${out.rich ? '\n' : ''}An amount is ${MONEY_ARG_WORDS}, in the currency the condition names.\n`);
  }
  return 0;
}
