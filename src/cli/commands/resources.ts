import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { ParseArgsConfig } from 'node:util';
import { CallbackAccessTokenSource } from '../../auth/callback-access-token-source';
import { createHttpTransport } from '../../client';
import { AppErrorCode, BadRequestError, SirenError, appErrorCode } from '../../errors';
import { parseJsonBody } from '../../http';
import type { HttpMethod } from '../../http';
import { contextOf } from '../context';
import type { CommandContext, CommandHandler, CommandInput } from '../context';
import { DELETE_ROUTES, RESOURCE_COMMANDS } from '../resources.generated';
import type { DeleteRoute, ResourceCommand, ResourceOp, ResourceRoute } from '../resources.generated';
import { fieldProblems, fieldsLine } from '../validation';
import { CliRefusal, CliUsageError } from '../targets';
import { clean, styleFor, unbroken } from '../style';
import { cell, table } from './resource-output';
import { recordView } from '../record-view';
import { recordLink, resourceTypeOf } from '../links';
import { nearest } from '../suggest';
import { FIELD_GUIDES, MONEY_WORDS, OPEN_BODY_FIELDS, READ_STATUSES, WRITE_NOTES, WRITE_VALUES } from '../record-values';
import type { FieldGuide } from '../record-values';
import { currenciesFor, currencyDecimalPlaces, holdsMoney, isAmountField, resolveCurrencyDefinition, toShownAmount, withMoney, withMoneyObjects } from '../money';
import type { CurrencyDefinitions } from '../money';
import { holdsPayouts, pairedForJson, payoutsAsMoney } from '../record-money';
import { withIsoTimes } from '../times';
import { appIncentiveRef, conversionTypesOf, holdsHeldAnswer, nextFor, nextSays, nextSteps, programSteps } from '../feature-picks';
import { waitingOf, waitingRefusal } from '../app-waits';
import { inUseRefusal } from './apply';
import { awardTransaction, shortId } from './requests';
import { unknownCodeFields } from '../refusal-fields';

/*
 * `siren <resource> <op>`, generated from Siren's openapi.json into
 * src/cli/resources.generated.ts, and `siren get|post|put|patch|delete
 * <path>`, which send any route. Contract: contract/devtools-resources.md in
 * the devtools run folder, section 4.
 */

type Options = NonNullable<ParseArgsConfig['options']>;

/** The raw request commands, in the order help lists them. */
export const RAW_VERBS = ['get', 'post', 'put', 'patch', 'delete'] as const;
type RawVerb = (typeof RAW_VERBS)[number];

/** The operations a resource command may have, in the order help lists them. */
export const RESOURCE_OPS: readonly ResourceOp[] = ['list', 'get', 'create', 'update', 'delete'];

/** The options the record commands take. `runCli` adds them to the first, loose read. */
export const OPTIONS: Options = {
  d: { type: 'string', short: 'd', multiple: true },
  data: { type: 'string' },
  json: { type: 'boolean' },
  limit: { type: 'string' },
  offset: { type: 'string' },
  all: { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  confirm: { type: 'string' },
  yes: { type: 'boolean' },
  ids: { type: 'boolean' },
  fields: { type: 'string' },
  money: { type: 'string' },
};

const FLAG = {
  d: ['-d <key=value>', 'A field, repeatable: a query parameter on a read, a body field on a write, a[b]=1 nested'],
  data: ['--data <json or @file>', 'A JSON body, or @file.json to read one, under any -d fields'],
  json: ['--json', "Print Siren's answer as JSON, and nothing else"],
  listJson: ['--json', 'Print the list as JSON, as {"items": [...]} with the rest of Siren\'s answer beside it'],
  limit: ['--limit <n>', 'How many records a page holds, sent as number'],
  offset: ['--offset <n>', 'How many records to skip, sent as offset'],
  all: ['--all', 'Read every page of the list'],
  'dry-run': ['--dry-run', 'Print the request and send nothing'],
  yes: ['--yes', 'Delete without asking. Needed on a live organization with no terminal'],
  confirm: ['--confirm <id>', 'The same yes as --yes, with the id again. A wrong id deletes nothing'],
  ids: ['--ids', 'Print one id a line and nothing else'],
  fields: ['--fields <a,b,c>', 'Show only these fields, in the table and in --json'],
  money: ['--money <formatted|raw>', 'How to print money. Default: formatted'],
} as const satisfies Record<string, readonly [string, string]>;

/** A command line's shape, as `runCli` reads it. The same fields as its own command table. */
export interface ResourceSpec {
  usage: string;
  summary: string;
  group: 'Records';
  /** The few words help prints beside it, with no full stop. */
  short: string;
  options: Options;
  flags: Readonly<Record<string, readonly [string, string]>>;
  examples: readonly string[];
  /** A write's body fields as help lists them: the name, and its type, allowed values and need. */
  fields?: ReadonlyArray<readonly [string, string]>;
  positionals: readonly [number, number];
  offline?: boolean;
  readsOnly?: boolean;
  run: CommandHandler;
}

/** The generated resource a name names, or undefined. */
export function resourceNamed(name: string | undefined): ResourceCommand | undefined {
  return RESOURCE_COMMANDS.find((resource) => resource.name === name);
}

/** The options of a route's command, and their help lines. */
function optionsFor(method: HttpMethod, list: boolean, listOp = list): { options: Options; flags: Record<string, readonly [string, string]> } {
  const keys: Array<keyof typeof FLAG> = ['d'];
  if (method !== 'GET' && method !== 'DELETE') keys.push('data');
  if (list) keys.push('limit', 'offset', 'all', 'ids', 'fields');
  keys.push('money');
  keys.push('json', 'dry-run');
  if (method === 'DELETE') keys.push('yes', 'confirm');
  return {
    options: Object.fromEntries(keys.map((key) => [key, OPTIONS[key]!])),
    flags: Object.fromEntries(keys.map((key) => [key, key === 'json' && listOp ? FLAG.listJson : FLAG[key]])),
  };
}

/** The flags a filter can't take, since a record command or every command already has them. */
const RESERVED_FLAGS = new Set([...Object.keys(FLAG), 'sandbox', 'live', 'base-url', 'quiet', 'verbose', 'org', 'help', 'stdin']);

type Filter = NonNullable<ResourceRoute['filters']>[number];

/** A filter's flag: its name in kebab case, and `s` as `search`. */
function filterFlag(filter: Filter, route: ResourceRoute): string {
  const name = filter.name === 's' && !route.filters?.some((other) => other.name === 'search') ? 'search' : filter.name;
  return name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
}

/** A filter's values as help and refusals show them: each once, lowercase where both cases are listed. */
function shownValues(filter: Filter): string[] {
  const values = filter.values ?? [];
  return values.filter((value) => !(value !== value.toLowerCase() && values.includes(value.toLowerCase())));
}

/**
 * The list's filter flags, each with its query parameter, leaving out any
 * whose flag another option has. A `status` filter openapi leaves as plain
 * text takes the words Siren stores for that resource ({@link READ_STATUSES}),
 * so a wrong word is refused before anything is sent (review round 1, C11).
 */
function filtersOf(route: ResourceRoute, resource?: ResourceCommand): Array<{ filter: Filter; flag: string; aliases?: Readonly<Record<string, string>>; note?: string }> {
  const extra = resource !== undefined && resource.ops.list === route ? (PAGED_BY_PAGE[resource.name]?.filters ?? []) : [];
  return [...(route.filters ?? []), ...extra]
    .map((given) => {
      const words = given.name === 'status' && given.values === undefined && resource !== undefined ? READ_STATUSES[resource.name] : undefined;
      const filter: Filter = words === undefined ? given : { ...given, values: [...words.values, ...Object.keys(words.aliases ?? {})] };
      return { filter, flag: filterFlag(filter, route), ...(words?.aliases === undefined ? {} : { aliases: words.aliases }), ...(words?.note === undefined ? {} : { note: words.note }) };
    })
    .filter(({ flag }) => !RESERVED_FLAGS.has(flag));
}

/** A filter's help line: `--status <pending|complete|…>`, `--program-id <n>`, `--order <asc|desc>`. */
function filterHelp(filter: Filter, flag: string, note?: string): readonly [string, string] {
  const values = shownValues(filter);
  const listed = values.join('|');
  const placeholder = values.length > 0 ? (listed.length <= 50 ? listed : 'value') : filter.type === 'integer' ? 'n' : filter.type === 'number' ? 'number' : filter.type === 'boolean' ? 'true|false' : 'text';
  const also = values.length > 0 && listed.length > 50 ? `: ${values.join(', ')}` : '';
  return [`--${flag} <${placeholder}>`, `Sent as ${filter.name}${also}${note === undefined ? '' : `. ${note}`}`];
}

/** "a, b or c". */
function orList(values: readonly string[]): string {
  return values.length < 2 ? values.join('') : `${values.slice(0, -1).join(', ')} or ${values.at(-1)}`;
}

/** "a, b and c", for fields that are each needed (every-command run, B15). */
function andList(values: readonly string[]): string {
  return values.length < 2 ? values.join('') : `${values.slice(0, -1).join(', ')} and ${values.at(-1)}`;
}

/** A resource's name as words in a sentence, "collaborator groups" for collaborator-groups (every-command run, B10). */
function inWords(name: string): string {
  return name.replace(/-/g, ' ');
}

/**
 * The lists Siren pages by `page` and `perPage` in place of `offset` and
 * `number`, with the filters openapi.json leaves out, from the route's
 * controller. GET /applications (ListApplications) takes status, formId,
 * page and perPage, at most 100 a page, so --limit sends perPage
 * (review round 1, C28).
 */
const PAGED_BY_PAGE: Readonly<Record<string, { most: number; filters: readonly Filter[] }>> = {
  applications: {
    most: 100,
    filters: [
      { name: 'status', type: 'string', values: ['waiting', 'approved', 'declined', 'all'] },
      { name: 'formId', type: 'integer' },
    ],
  },
};

/**
 * A query that pages by `page` and `perPage`, from the `number` and
 * `offset` --limit and --offset set, or `CliUsageError` for an offset that
 * starts no page.
 */
function byPage(query: Record<string, string>, most: number): Record<string, string> {
  const { number, offset, ...rest } = query;
  const perPage = number === undefined ? undefined : Number(number);
  if (perPage !== undefined && perPage > most) throw new CliUsageError(`--limit takes ${most} or fewer here, since Siren sends at most ${most} a page, and got ${perPage}.`);
  const size = perPage ?? 25;
  if (offset !== undefined && Number(offset) % size !== 0) throw new CliUsageError(`--offset takes a multiple of --limit here (${size}), since Siren pages this list by page, and got ${offset}.`);
  return { ...rest, ...(perPage === undefined ? {} : { perPage: String(perPage) }), ...(offset === undefined || Number(offset) === 0 ? {} : { page: String(Number(offset) / size + 1) }) };
}

/** The query parameters the filter flags send, each value checked against its type, or `CliUsageError`. */
function filterQuery(input: CommandInput, route: ResourceRoute, resource?: ResourceCommand): Record<string, string> {
  const query: Record<string, string> = {};
  for (const { filter, flag, aliases } of filtersOf(route, resource)) {
    const typed = (input.values as Record<string, unknown>)[flag];
    if (typeof typed !== 'string') continue;
    if (filter.values !== undefined && !filter.values.includes(typed)) throw new CliUsageError(`--${flag} takes ${orList(shownValues(filter))}, and ${JSON.stringify(typed)} isn't one.`);
    const given = aliases?.[typed] ?? typed;
    if (filter.type === 'integer' && !/^-?\d+$/.test(given)) throw new CliUsageError(`--${flag} takes a whole number, and ${JSON.stringify(given)} isn't one.`);
    if (filter.type === 'number' && !Number.isFinite(Number(given))) throw new CliUsageError(`--${flag} takes a number, and ${JSON.stringify(given)} isn't one.`);
    if (filter.type === 'boolean' && given !== 'true' && given !== 'false') throw new CliUsageError(`--${flag} takes true or false, and ${JSON.stringify(given)} isn't either.`);
    query[filter.name] = given;
  }
  return query;
}

/**
 * True when a list route takes both orderBy and order, and orders by id, so
 * the tool can ask for newest first. Siren refuses orderBy=id with a 400 on a
 * route whose orderBy names other values, such as collaborator-aliases
 * (every-command run, B9).
 */
function ordersNewestFirst(route: ResourceRoute): boolean {
  const by = route.filters?.find((filter) => filter.name === 'orderBy')?.values;
  return route.query?.includes('orderBy') === true && route.query.includes('order') && (by === undefined || by.includes('id'));
}

/**
 * The fields a list asks Siren for, where Siren's own default leaves out
 * what the table needs (review round 1, C13): a transaction's total and
 * currency, a conversion's program, an obligation's collaborator. The rest
 * are Siren's defaults, from each route's DEFAULT_FIELDS, so --fields can
 * name any of them and an unknown one is caught against a real record.
 */
const LIST_FIELDS: Readonly<Record<string, readonly string[]>> = {
  transactions: ['id', 'status', 'totalValue', 'currency', 'dateCreated'],
  // collaboratorId, which Siren leaves out by default, so a row and --json name the person by id (review round 2, C2-3).
  conversions: ['id', 'engagementId', 'transactionId', 'obligationId', 'collaboratorId', 'collaboratorName', 'amount', 'obligationAwardType', 'isTest', 'status', 'type', 'programId', 'programName', 'dateCreated', 'dateModified'],
  // programId and programName, which round 2's fixes named and the list left out (review round 3, C3-n24).
  obligations: ['id', 'collaboratorId', 'collaboratorName', 'programId', 'programName', 'status', 'awardType', 'value', 'payoutId', 'dateCreated', 'dateModified'],
  collaborators: ['id', 'status', 'fullName', 'nickname', 'email', 'createdDate', 'modifiedDate'],
  programs: ['id', 'name', 'description', 'status', 'units', 'incentiveType', 'incentiveResolverType', 'createdDate', 'modifiedDate'],
};

/** What `programs get` asks for: Siren's default fields for one program, with its incentive's settings and the actions it picks. */
const PROGRAM_FIELDS = ['id', 'name', 'description', 'status', 'units', 'incentiveType', 'incentiveTypeArgs', 'incentiveResolverType', 'postConversionActions', 'createdDate', 'modifiedDate'];

/** What `transactions get` asks for: what the list shows, with where the transaction came from and whether it is a test. */
const TRANSACTION_FIELDS = ['id', 'status', 'totalValue', 'currency', 'source', 'isTest', 'dateCreated'];

/** The statuses `programs list` reads when --status names none: all but deleted. */
const LISTED_PROGRAMS = 'active,inactive,draft';

/**
 * Header words one list uses in place of the field's, where the field says
 * the wrong thing: a conversion's amount is the obligation it earned, not the
 * transaction (review round 2, C2-29).
 */
const LIST_WORDS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  conversions: { amount: 'obligation' },
  obligations: { value: 'obligation' },
};

/**
 * What a list adds to the query it sends, the same for `siren programs
 * list` and `siren get /programs` (review round 1, C26): newest first where
 * the route takes an order, and the fields {@link LIST_FIELDS} names with
 * any --fields beside them. A query parameter the line names itself wins.
 */
function listDefaults(input: CommandInput, resource: ResourceCommand, route: ResourceRoute, query: Readonly<Record<string, string>>, fields: readonly string[] | undefined): Record<string, string> {
  const named = [...pairs(input).map(([key]) => key), ...Object.keys(query)];
  const added: Record<string, string> = {};
  if (ordersNewestFirst(route) && !named.includes('orderBy') && !named.includes('order')) Object.assign(added, { orderBy: 'id', order: 'desc' });
  // Review round 4, C4-7: a deleted program still lists, so they filled the list. GetPrograms takes a comma list of statuses.
  if (resource.name === 'programs' && route === resource.ops.list && !named.includes('status')) added.status = LISTED_PROGRAMS;
  if (named.includes('fields')) return added;
  const wanted = LIST_FIELDS[resource.name];
  if (wanted !== undefined) added.fields = [...new Set([...wanted, ...(fields ?? [])])].join(',');
  else if (fields !== undefined && route.query?.includes('fields')) added.fields = fields.join(',');
  return added;
}

/** What a generated command does, in a sentence: "List programs, newest first.", "Show one program.", "Create a program." */
function sentenceOf(resource: ResourceCommand, op: ResourceOp, route: ResourceRoute): string {
  const one = singular(resource.name).replace(/-/g, ' ');
  const a = /^[aeiou]/.test(one) ? 'an' : 'a';
  const words = resource.name.replace(/-/g, ' ');
  if (op === 'list') return `List ${words}${ordersNewestFirst(route) ? ', newest first' : ''}.`;
  if (op === 'get') return `Show one ${one}.`;
  if (op === 'create') return `Create ${a} ${one}.`;
  if (op === 'update') return `Change ${a} ${one}.`;
  return `Delete ${a} ${one}.`;
}

/** The fields `--fields` names, or undefined without it. */
function fieldsOf(value: string | boolean | undefined): string[] | undefined {
  if (typeof value !== 'string') return undefined;
  const fields = [...new Set(value.split(',').map((field) => field.trim()).filter((field) => field !== ''))];
  if (fields.length === 0) throw new CliUsageError('--fields takes field names joined by commas, such as --fields id,name,status.');
  return fields;
}

/** Singular, for a one-record headline: program-groups is program-group. */
function singular(name: string): string {
  // Every-command run, B8: "aliases" is one alias, not one aliase.
  if (/(alias|status)es$/.test(name)) return name.slice(0, -2);
  return name.endsWith('ies') ? `${name.slice(0, -3)}y` : name.endsWith('s') && !name.endsWith('ss') ? name.slice(0, -1) : name;
}

/**
 * The record command a line's words name, with its name and its line, or
 * undefined when they name none. `siren <resource>` alone and `siren
 * resources` list what there is. A resource with an operation it lacks is a
 * usage error that names the ones it has.
 */
export function commandFor(words: readonly string[]): { name: string; spec: ResourceSpec } | undefined {
  const [first, second] = words;
  if (first === 'resources') {
    return {
      name: 'resources',
      spec: { usage: 'resources', summary: "List the record commands generated from Siren's API.", short: 'List the record commands', group: 'Records', options: {}, flags: {}, examples: ['siren resources'], positionals: [0, 0], offline: true, run: listResources },
    };
  }

  if ((RAW_VERBS as readonly string[]).includes(first ?? '')) {
    const verb = first as RawVerb;
    const method = verb.toUpperCase() as HttpMethod;
    const { options, flags } = optionsFor(method, method === 'GET', false);
    return {
      name: verb,
      spec: {
        usage: `${verb} <path> ${method === 'GET' ? '[-d key=value] [--limit <n>] [--all]' : method === 'DELETE' ? '[--yes]' : '[-d key=value] [--data <json or @file>]'} [--json] [--dry-run]`,
        // Review round 5, C5-5: a transaction that asks the organization's apps goes through POST /event/sale, which no record command sends.
        summary: `Send ${method} to any of Siren's routes, such as /programs.${method === 'POST' ? ' POST /event/sale records a transaction that asks your apps. Its trackingId is the opportunity id of an earlier visit, such as a test transaction\'s, and its total is in whole units.' : ''}`,
        short: `Send ${method} to any route`,
        group: 'Records',
        options,
        flags,
        examples: [
          // Every-command run, B24: PATCH goes to a route that serves it, since /programs/12 takes PUT.
          method === 'GET' ? 'siren get /programs --limit 5' : method === 'DELETE' ? 'siren delete /programs/12' : method === 'PATCH' ? 'siren patch /coupons/12 -d holderId=14' : `siren ${verb} /programs${method === 'POST' ? '' : '/12'} -d name="Referral program"`,
          // The fix walk sent this body on PR 1188's preview, and Siren asked the program's app.
          // Every-command run, B23: a route that finds its record by query takes the keys with -d.
          ...(method === 'DELETE' ? ['siren delete /collaborator-programs -d collaboratorId=4 -d programId=21'] : []),
          ...(method === 'POST' ? ['siren post /event/sale -d source=my-shop -d externalId=order-1001 -d total=20.00 -d currency=USD -d trackingId=39797 --live'] : []),
        ],
        positionals: [1, 1],
        readsOnly: method === 'GET',
        run: (input) => sendRaw(input, method),
      },
    };
  }

  const resource = resourceNamed(first);
  if (resource === undefined) return undefined;
  const ops = RESOURCE_OPS.filter((op) => resource.ops[op] !== undefined);
  if (second === undefined) {
    return {
      name: resource.name,
      spec: {
        usage: `${resource.name} <${ops.join('|')}>`,
        summary: `Read and change ${resource.name} on Siren.`,
        short: `Read and change ${resource.name}`,
        group: 'Records',
        options: {},
        flags: {},
        examples: [`siren ${resource.name} ${ops[0]}`],
        positionals: [0, 0],
        offline: true,
        run: (input) => resourceHelp(input, resource),
      },
    };
  }

  if (second === 'bulk' && resource.bulk !== undefined) return bulkSpec(resource, resource.bulk);
  if (second === 'add' && MEMBER_ADD[resource.name] !== undefined) return addSpec(resource, MEMBER_ADD[resource.name]!);
  if (second === 'members' && MEMBER_ADD[resource.name] !== undefined) return membersSpec(resource, MEMBER_ADD[resource.name]!);

  const op = second as ResourceOp;
  const route = resource.ops[op];
  if (route === undefined) {
    // A typo names the operation it was near, as a command typo does (review round 2, C2-22).
    const have = [...ops, ...(resource.bulk === undefined ? [] : ['bulk']), ...(MEMBER_ADD[resource.name] === undefined ? [] : ['add', 'members'])];
    const meant = nearest(second, have);
    throw new CliUsageError(`siren ${resource.name} has no ${second}. It has ${have.length < 2 ? have.join('') : `${have.slice(0, -1).join(', ')} and ${have.at(-1)}`}.${meant === undefined ? '' : ` Did you mean siren ${resource.name} ${meant}?`}`);
  }

  const takesId = route.param !== undefined;
  const shaped = optionsFor(route.method, op === 'list' && (route.paginated === true || PAGED_BY_PAGE[resource.name] !== undefined), op === 'list');
  // A list's query parameters are flags of their own (lean output, section 5).
  const filters = op === 'list' ? filtersOf(route, resource) : [];
  const options: Options = { ...shaped.options, ...Object.fromEntries(filters.map(({ flag }) => [flag, { type: 'string' as const }])) };
  const flags: Record<string, readonly [string, string]> = { ...shaped.flags, ...Object.fromEntries(filters.map(({ filter, flag, note }) => [flag, filterHelp(filter, flag, note)])) };
  const writes = op === 'create' || op === 'update';
  const example = `siren ${resource.name} ${op}${takesId ? ' 12' : ''}${writes ? ` ${exampleBody(resource, route, op)}` : ''}`;
  return {
    name: `${resource.name} ${op}`,
    spec: {
      usage: `${resource.name} ${op}${takesId ? ' <id>' : ''}${Object.keys(flags).length > 0 ? ' [options]' : ''}`,
      summary: `${sentenceOf(resource, op, route)} Sends ${route.method} ${route.path}.${route.required?.length ? ` Siren requires ${route.required.join(', ')}.` : ''}${resource.name === 'test-sales' && op === 'create' ? ` A test transaction asks no app. ${unbroken('siren post --help')} shows how to send a real transaction, which does.` : ''}`,
      short: sentenceOf(resource, op, route).replace(/\.$/, '').replace(/, newest first$/, ''),
      group: 'Records',
      options,
      flags,
      // Every delete takes --yes, so its help shows it (test agents, 2026-12-07).
      examples: route.method === 'DELETE' ? [example, `${example} --yes`] : [example],
      ...(writes && bodyFields(resource, route).length > 0 ? { fields: fieldRows(resource, route) } : {}),
      positionals: takesId ? [1, 1] : [0, 0],
      readsOnly: route.method === 'GET',
      run: (input) => sendResource(input, resource, op, route),
    },
  };
}

/** The values a body field takes: openapi's enum, else the words {@link WRITE_VALUES} names, else none. */
function fieldValues(resource: ResourceCommand | undefined, route: ResourceRoute, field: string): readonly string[] | undefined {
  return route.enums?.[field] ?? (resource === undefined ? undefined : WRITE_VALUES[`${resource.name} ${route.method}`]?.[field]);
}

/** A field's type in words, as help names it. */
function typeWords(type: string | undefined, field = 'field'): string | undefined {
  const base = type?.replace(/\|null$/, '');
  const words =
    base === 'integer'
      ? 'a whole number'
      : base === 'number'
        ? 'a number'
        : base === 'boolean'
          ? 'true or false'
          : base === 'string'
            ? 'text'
            : base === 'array'
              ? `a JSON list, such as -d '${field}=["a","b"]'`
              : base === 'object'
                ? `a JSON object, such as -d '${field}={"key":"value"}'`
                : undefined;
  return words === undefined ? undefined : `${words}${type?.endsWith('|null') ? ', or null to clear it' : ''}`;
}

/** The guide for a body field, from {@link FIELD_GUIDES} or a route whose open body {@link OPEN_BODY_FIELDS} describes. */
function guideOf(resource: ResourceCommand, route: ResourceRoute, field: string): (FieldGuide & { required?: boolean }) | undefined {
  return FIELD_GUIDES[resource.name]?.[field] ?? OPEN_BODY_FIELDS[`${resource.name} ${route.method}`]?.find(([name]) => name === field)?.[1];
}

/**
 * The body field types -d reads by: openapi's, and for a field it leaves
 * unreadable, the list or object its guide shows, so -d 'programIds=[12]'
 * sends a list (review round 2, C2-4).
 */
function typesFor(resource: ResourceCommand, route: ResourceRoute): Readonly<Record<string, string>> {
  const types: Record<string, string> = { ...(route.types ?? {}) };
  for (const field of bodyFields(resource, route)) {
    if (types[field] !== undefined) continue;
    const sample = guideOf(resource, route, field)?.sample;
    if (Array.isArray(sample)) types[field] = 'array';
    else if (typeof sample === 'object' && sample !== null) types[field] = 'object';
  }
  return types;
}

/**
 * Fields a route applies that Siren's copied spec leaves out. UpdateProgram
 * applies a new incentive type and incentive resolver, and openapi names
 * them only on the create, so update warned that Siren may drop them and
 * its help left them out (review round 4, C4-5).
 */
const SPEC_GAPS: Readonly<Record<string, readonly string[]>> = {
  'programs PUT': ['incentiveType', 'incentiveResolverType'],
};

/** A write's body fields: openapi's, with {@link SPEC_GAPS}, or for an open body the ones {@link OPEN_BODY_FIELDS} names. */
function bodyFields(resource: ResourceCommand, route: ResourceRoute): readonly string[] {
  const gaps = (SPEC_GAPS[`${resource.name} ${route.method}`] ?? []).filter((field) => !(route.fields ?? []).includes(field));
  return route.fields === undefined ? (OPEN_BODY_FIELDS[`${resource.name} ${route.method}`]?.map(([name]) => name) ?? []) : [...route.fields, ...gaps];
}

/**
 * A dim note on standard error for each field of the body the route takes
 * no field by, with the one it most likely meant, before anything is sent
 * (review round 3, C3-n14). Siren drops a field it doesn't know, and said
 * nothing, so `-d name=...` on a collaborator left it nameless. A route
 * whose fields openapi leaves open is left alone.
 */
function warnUnknownFields(input: CommandInput, resource: ResourceCommand, route: ResourceRoute, words: string, body: unknown): void {
  // Only Siren's own spec says what a route drops. A list the tool keeps for an open body is a guide for help, and
  // warned of fields Siren saves, such as triggerArgs on notifications create (test agents, round 4).
  if (route.fields === undefined) return;
  const known = bodyFields(resource, route);
  if (known.length === 0 || typeof body !== 'object' || body === null || Array.isArray(body)) return;
  const top = new Set(known.map((field) => field.split('.')[0]!));
  for (const field of Object.keys(body)) {
    if (top.has(field)) continue;
    const meant = nearest(field, [...top]);
    const note = `siren: ${clean(field)} isn't a field ${words} takes, so Siren may drop it.${meant === undefined ? ` siren ${words} --help lists the fields.` : ` Did you mean ${meant}?`}`;
    input.io.stderr(`${styleFor(input.io, 'stderr', {}).dim(note)}\n`);
  }
}

/** The body fields Siren requires on a write. */
function requiredFields(resource: ResourceCommand, route: ResourceRoute): readonly string[] {
  return route.required ?? OPEN_BODY_FIELDS[`${resource.name} ${route.method}`]?.filter(([, guide]) => guide.required === true).map(([name]) => name) ?? [];
}

/**
 * A write's body fields as help lists them: each name, then the values it
 * takes, its shape or its type, and whether Siren requires it (review round
 * 1, C20). Every field says what it takes (review round 2, C2-14), a list or
 * an object shows its shape and an example (C2-4), and every money field
 * says it takes the smallest unit (C2-5). Nested fields, such as
 * incentiveTypeArgs.x, keep their dotted name, which -d takes as
 * incentiveTypeArgs[x].
 */
function fieldRows(resource: ResourceCommand, route: ResourceRoute): Array<readonly [string, string]> {
  const fields = bodyFields(resource, route);
  const required = requiredFields(resource, route);
  return fields.map((field) => {
    const values = fieldValues(resource, route, field);
    // Money is a whole number in the currency's smallest unit, in every flag and field (Alex, 2026-11-27).
    const money = isAmountField(field, fields) ? MONEY_WORDS : undefined;
    const shown = field.includes('.') ? field.replace(/\.(.+)$/, '[$1]') : field;
    const parts = [values !== undefined ? `One of ${orList(values)}` : (guideOf(resource, route, field)?.words ?? money ?? typeWords(route.types?.[field], shown)), required.includes(field) ? 'required' : undefined, WRITE_NOTES[resource.name]?.[field]];
    const said = parts.filter((part): part is string => part !== undefined && part !== '');
    const text = said.length === 0 ? 'Any value Siren takes' : said.map((part) => `${part[0]!.toUpperCase()}${part.slice(1)}`).join('. ');
    return [shown, `${text}.`.replace(/\.\.$/, '.')] as const;
  });
}

/** Text for an example, by field name, where nothing else gives one. */
const SAMPLE_TEXT: Readonly<Record<string, string>> = {
  name: 'Referral program',
  description: 'Pays a share of each referred transaction',
  nickname: 'ana',
  email: 'ana@example.com',
  type: 'sale',
  submitMessage: 'Thanks, we will be in touch',
  code: 'SPRING20',
  token: 'checkout-1',
  platformId: 'stripe',
  structure: 'flat',
  localType: 'collaborator',
  externalId: 'cus_123',
  externalType: 'customer',
  source: 'api',
  signingSecret: 'a-long-random-secret',
  targetUrl: 'https://example.com/siren',
};

/** A real value for one field of an example: its guide's sample, a value it takes, or one of its type. */
function sampleOf(resource: ResourceCommand, route: ResourceRoute, field: string): unknown {
  const guide = guideOf(resource, route, field);
  if (guide?.sample !== undefined) return guide.sample;
  const values = fieldValues(resource, route, field);
  if (values !== undefined) return values.includes('approved') ? 'approved' : values.includes('active') ? 'active' : values[0];
  const type = route.types?.[field]?.replace(/\|null$/, '');
  if (isAmountField(field, bodyFields(resource, route))) return 5000;
  if (type === 'integer' || type === 'number') return /Id$/.test(field) ? 12 : 1;
  if (type === 'boolean') return true;
  if (type === 'array') return [];
  if (type === 'object') return {};
  if (field === 'name' && resource.name !== 'programs') return `Example ${singular(resource.name).replace(/-/g, ' ')}`;
  return SAMPLE_TEXT[field] ?? (/Id$/.test(field) ? 12 : 'example');
}

/** One `-d key=value` for a shell. */
function dPair(key: string, value: unknown): string {
  return `-d ${shellWord(`${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)}`;
}

/**
 * The body part of a write's example (review round 2, C2-14). A create sends
 * every field Siren requires, with real values, so it runs as printed. An
 * update changes one field: one with values, such as status=approved, else
 * the first plain one. A list or an object is JSON in its -d.
 */
function exampleBody(resource: ResourceCommand, route: ResourceRoute, op: ResourceOp): string {
  const fields = bodyFields(resource, route);
  const required = requiredFields(resource, route);
  const top = fields.filter((field) => !field.includes('.'));
  const chosen = op === 'create' && required.length > 0 ? [...required] : [top.find((field) => fieldValues(resource, route, field) !== undefined) ?? top.find((field) => typeof sampleOf(resource, route, field) !== 'object') ?? top[0] ?? 'name'];
  const body = Object.fromEntries(chosen.map((field) => [field, sampleOf(resource, route, field)]));
  // A list or an object goes as JSON in -d, which the tool parses for a field typed as one.
  return Object.entries(body)
    .map(([key, value]) => dPair(key, value))
    .join(' ');
}

/** The global flags {@link commandLine} adds again, or that a hint leaves off. */
const HINT_DROPS = new Set(['sandbox', 'live', 'base-url', 'quiet', 'verbose', 'help', 'dry-run', 'json']);

/** One word of a command line, quoted for a shell when it holds anything but plain characters. */
export function shellWord(word: string): string {
  // Brackets are quoted, since zsh and bash read [12] as a file pattern (review round 2, C2-14).
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

/**
 * The command as typed: `words`, its arguments, and each flag but the
 * global ones, such as `collaborators update 99999 -d nickname=x`, so a
 * hint offers the same line again (review round 1, C10).
 */
export function typedLine(input: Partial<Pick<CommandInput, 'args' | 'values'>>, words: string): string {
  const parts = [words, ...(input.args ?? []).map(shellWord)];
  for (const [key, value] of Object.entries(input.values ?? {})) {
    if (HINT_DROPS.has(key) || value === undefined || value === false) continue;
    const flag = key.length === 1 ? `-${key}` : `--${key}`;
    for (const one of Array.isArray(value) ? (value as unknown[]) : [value]) parts.push(one === true ? flag : `${flag} ${shellWord(String(one))}`);
  }
  return parts.join(' ');
}

/** `siren resources`: every generated resource and its operations. */
async function listResources(input: CommandInput): Promise<number> {
  const style = styleFor(input.io, 'stdout', {});
  const width = Math.max(...RESOURCE_COMMANDS.map((resource) => resource.name.length));
  if (!style.rich) {
    // Through a pipe, standard output holds one resource a line with its operations, and the rest goes to standard error (review round 1, C12).
    input.io.stdout(`${RESOURCE_COMMANDS.map((resource) => `${resource.name.padEnd(width)}  ${RESOURCE_OPS.filter((op) => resource.ops[op]).join(' ')}`).join('\n')}\n`);
    // A single Next step carries no number (review round 2, C2-18).
    input.io.stderr(`${RESOURCE_COMMANDS.length} resources, generated from Siren's API\n${input.values.quiet === true ? '' : '\nNext\n  siren programs list\n\nsiren get <path> reaches any other route.\n'}`);
    return 0;
  }
  const lines = [
    style.success(`${style.bold(String(RESOURCE_COMMANDS.length))} resources, generated from Siren's API`),
    '',
    ...RESOURCE_COMMANDS.map((resource) => style.fold(`  ${style.bold(resource.name.padEnd(width))}  ${RESOURCE_OPS.filter((op) => resource.ops[op]).join(' ')}`)),
    ...(input.values.quiet === true
      ? []
      : ['', style.bold('Next'), `  ${style.command(`siren ${RESOURCE_COMMANDS.find((resource) => resource.name === 'programs')?.name ?? RESOURCE_COMMANDS[0]?.name ?? 'programs'} list`)}`, '', style.next(style.dim('siren get <path> reaches any other route.'))]),
  ];
  input.io.stdout(`${lines.join('\n')}\n`);
  return 0;
}

/** `siren <resource>`: its operations, each with the route it sends. */
async function resourceHelp(input: CommandInput, resource: ResourceCommand): Promise<number> {
  const style = styleFor(input.io, 'stdout', {});
  const ops = RESOURCE_OPS.filter((op) => resource.ops[op]);
  const rows = [
    ...ops.map((op) => [`siren ${resource.name} ${op}${resource.ops[op]!.param ? ' <id>' : ''}`, `${resource.ops[op]!.method} ${resource.ops[op]!.path}`] as const),
    ...(resource.bulk === undefined ? [] : [[`siren ${resource.name} bulk <action>`, `POST ${resource.bulk.path}`] as const]),
    ...(MEMBER_ADD[resource.name] === undefined
      ? []
      : ([
          [`siren ${resource.name} members <id>`, `GET ${MEMBER_ADD[resource.name]!.path}`],
          [`siren ${resource.name} add <id>`, `POST ${MEMBER_ADD[resource.name]!.path}`],
        ] as const)),
  ];
  const width = Math.max(...rows.map(([left]) => left.length)) + 3;
  input.io.stdout(
    [
      `Read and change ${resource.name} on Siren.`,
      '',
      style.bold('USAGE'),
      `  siren ${resource.name} <${[...ops, ...(resource.bulk === undefined ? [] : ['bulk']), ...(MEMBER_ADD[resource.name] === undefined ? [] : ['members', 'add'])].join('|')}> [flags]`,
      '',
      style.bold('COMMANDS'),
      ...rows.map(([left, right]) => style.fold(`  ${style.bold(left)}${' '.repeat(width - left.length)}${right}`)),
      '',
      style.bold('LEARN MORE'),
      `  Run ${style.command(`siren ${resource.name} <command> --help`)} for its flags and an example.`,
      '',
    ].join('\n'),
  );
  return 0;
}

/** What one record command sends. */
interface Outgoing {
  method: HttpMethod;
  path: string;
  query: Record<string, string>;
  body: Record<string, unknown> | undefined;
}

/** The parts of a command line that say what to send and how to print it. */
interface Plan {
  outgoing: Outgoing;
  json: boolean;
  dryRun: boolean;
  all: boolean;
  money: 'formatted' | 'raw';
  /** The id a live delete asks to be typed, or undefined for anything but a delete. */
  deleteId?: string;
  /** Names the record command, for the hints a list or an error prints. */
  resource?: ResourceCommand;
  /** The command's words, for an error's fix: `programs get` or `get`. */
  words: string;
  /** `--ids`: one id a line and nothing else. */
  ids?: boolean;
  /** `--fields`: the fields the table and --json show. */
  fields?: readonly string[];
  /** A raw write to a route no record command has, which prints a few rows in place of the record (review round 4, C4-7). */
  unmatched?: boolean;
  /** A program create or update, with the id an update names, so the tool can fill and check the conversion types an app's incentive pays (review round 4, C4-1). */
  programWrite?: { id?: string };
}

/** `siren get|post|put|patch|delete <path>`. */
async function sendRaw(input: CommandInput, method: HttpMethod): Promise<number> {
  const money = moneyMode(input.values.money);
  const { path, query } = apiPath(input.args[0]!);
  const deleteId = method === 'DELETE' ? recordIdOf(path, { ...query, ...Object.fromEntries(pairs(input)) }) : undefined;
  const matched = routeOf(method, path);
  if (matched !== undefined && method !== 'GET' && method !== 'DELETE') checkFieldValues(input, matched.resource, matched.route, `${method.toLowerCase()} ${path}`.replace(/^(\S+) .*$/, '$1'));
  const fields = method === 'GET' ? fieldsOf(input.values.fields) : undefined;
  const listing = method === 'GET' && matched?.op === 'list' ? listDefaults(input, matched.resource, matched.route, query, fields) : {};
  const outgoing = await outgoingOf(input, method, path, { ...query, ...listing }, typesOf(method, path));
  return send(input, {
    outgoing,
    ...(method === 'GET' && input.values.ids === true ? { ids: true } : {}),
    ...(fields === undefined ? {} : { fields }),
    json: input.values.json === true,
    dryRun: input.values['dry-run'] === true,
    all: input.values.all === true,
    money,
    ...(deleteId !== undefined ? { deleteId } : {}),
    ...(matched === undefined && method !== 'GET' ? { unmatched: true } : {}),
    words: method.toLowerCase(),
  });
}

/**
 * The DELETE routes Siren finds a record by its query, and the keys each
 * requires, from openapi.json (every-command run, B23). DELETE /test-sales
 * is left out, since it clears every test transaction, and the tool never sends it.
 */
const KEYED_DELETES: Readonly<Record<string, readonly string[]>> = {
  '/collaborator-aliases': ['code', 'type'],
  '/collaborator-programs': ['collaboratorId', 'programId'],
  '/coupon-codes': ['code'],
  '/mappings': ['localType'],
};

/** The DELETE route in openapi.json a path matches, the one with the most fixed segments, or undefined. */
function deleteRouteOf(path: string): DeleteRoute | undefined {
  const given = path.split('/').filter(Boolean);
  const matches = DELETE_ROUTES.filter((route) => {
    const parts = route.path.split('/').filter(Boolean);
    return parts.length === given.length && parts.every((part, i) => /^\{[^}]+\}$/.test(part) || part === given[i]);
  });
  const fixed = (route: DeleteRoute) => route.path.split('/').filter((part) => part !== '' && !part.startsWith('{')).length;
  return matches.sort((a, b) => fixed(b) - fixed(a))[0];
}

/**
 * The id of the record a raw delete removes: the value at the last parameter
 * of the DELETE route in openapi.json that the path matches. A route Siren
 * finds the record on by its query, such as DELETE /collaborator-programs,
 * takes its keys with -d, and the id is those keys, such as
 * `collaboratorId=4,programId=21`. A path that matches no DELETE route, or
 * one that names no record, is refused before anything is asked or sent.
 */
export function recordIdOf(path: string, query: Readonly<Record<string, string>> = {}): string {
  const given = path.split('/').filter(Boolean);
  const route = deleteRouteOf(path);
  const keys = route === undefined ? undefined : KEYED_DELETES[route.path];
  if (route !== undefined && route.param === undefined && keys !== undefined) {
    const missing = keys.filter((key) => query[key] === undefined || query[key] === '');
    if (missing.length > 0) {
      throw new CliUsageError(`siren delete ${path} needs ${andList(missing.map((key) => `-d ${key}=...`))}, since Siren finds the record by ${missing.length === 1 ? 'it' : 'them'}, so nothing was sent.`);
    }
    return keys.map((key) => `${key}=${query[key]}`).join(',');
  }
  const at = route?.param === undefined ? -1 : route.path.split('/').filter(Boolean).indexOf(`{${route.param}}`);
  if (route === undefined || at < 0) {
    throw new CliUsageError(
      `siren delete needs a path that names one record, such as /programs/7. ${route === undefined ? `Siren has no DELETE route at ${path}` : `${path} names no record`}, so nothing was sent.`,
    );
  }
  try {
    return decodeURIComponent(given[at]!);
  } catch {
    return given[at]!;
  }
}

/** `siren <resource> <op> [id]`. */
async function sendResource(input: CommandInput, resource: ResourceCommand, op: ResourceOp, route: ResourceRoute): Promise<number> {
  const money = moneyMode(input.values.money);
  const id = input.args[0];
  if (id !== undefined && /^\.{1,2}$/.test(fullyDecoded(id))) throw new CliUsageError(`${JSON.stringify(id)} is not a record id. Give the id Siren lists, such as 7.`);
  // Every record Siren names by id names it by a whole number, so a word is refused here, before
  // anything is sent, in explain's words (review round 2, C2-21).
  if (id !== undefined && (route.param === 'id' || route.param === 'collaboratorId') && !/^\d+$/.test(id)) {
    const list = resource.ops.list === undefined ? '' : ` siren ${resource.name} list shows them.`;
    throw new CliUsageError(`${JSON.stringify(id)} isn't ${/^[aeiou]/.test(singular(resource.name)) ? 'an' : 'a'} ${singular(resource.name).replace(/-/g, ' ')} id. Ids are whole numbers, such as 12.${list}`);
  }
  const path = route.param !== undefined && id !== undefined ? route.path.replace(`{${route.param}}`, encodeURIComponent(id)) : route.path;
  const fields = op === 'list' ? fieldsOf(input.values.fields) : undefined;
  const base: Record<string, string> = {};
  if (op === 'list') {
    Object.assign(base, filterQuery(input, route, resource));
    Object.assign(base, listDefaults(input, resource, route, base, fields));
  }
  // Review round 3, C3-9: one read names the program's post-conversion actions too, which Siren's default fields leave out.
  if (resource.name === 'programs' && op === 'get' && input.values.fields === undefined) base.fields = PROGRAM_FIELDS.join(',');
  // Every-command run, B41: Siren's default fields for one transaction leave out its total, which the list asks for.
  if (resource.name === 'transactions' && op === 'get' && input.values.fields === undefined) base.fields = TRANSACTION_FIELDS.join(',');
  if (route.method !== 'GET' && route.method !== 'DELETE') checkFieldValues(input, resource, route, `${resource.name} ${op}`);
  const sent = await outgoingOf(input, route.method, path, base, typesFor(resource, route));
  if (op === 'create') refuseMissing(resource, route, sent.body ?? {});
  if (op === 'create' || op === 'update') warnUnknownFields(input, resource, route, `${resource.name} ${op}`, sent.body);
  const paged = op === 'list' ? PAGED_BY_PAGE[resource.name] : undefined;
  const outgoing = paged === undefined ? sent : { ...sent, query: byPage(sent.query, paged.most) };
  return send(input, {
    outgoing,
    ...(op === 'list' && input.values.ids === true ? { ids: true } : {}),
    ...(fields === undefined ? {} : { fields }),
    json: input.values.json === true,
    dryRun: input.values['dry-run'] === true,
    all: input.values.all === true,
    money,
    ...(op === 'delete' && id !== undefined ? { deleteId: id } : {}),
    resource,
    words: `${resource.name} ${op}`,
    ...(resource.name === 'programs' && (op === 'create' || op === 'update') ? { programWrite: op === 'update' && id !== undefined ? { id } : {} } : {}),
  });
}

function moneyMode(value: unknown): 'formatted' | 'raw' {
  if (value === undefined || value === 'formatted') return 'formatted';
  if (value === 'raw') return 'raw';
  throw new CliUsageError('--money takes formatted or raw.');
}

/**
 * Refuses a create that leaves out a field Siren requires, before anything
 * is sent and in --dry-run too, naming each one and a line with them all
 * (review round 2, C2-14). Siren would refuse the body, and --dry-run showed
 * it as if it would go through.
 */
function refuseMissing(resource: ResourceCommand, route: ResourceRoute, body: Record<string, unknown>): void {
  const missing = requiredFields(resource, route).filter((field) => !field.includes('.') && body[field] === undefined);
  if (missing.length === 0) return;
  const them = missing.length === 1 ? 'it' : 'them';
  throw new CliUsageError(
    `siren ${resource.name} create needs ${andList(missing)}, since Siren requires ${them}, so nothing was sent. For example: siren ${resource.name} create ${exampleBody(resource, route, 'create')}`,
  );
}

/**
 * A path as the tool sends it: after /siren/v1, with a leading slash, and
 * its query string split off. A full address is refused, since the session
 * goes only to the Siren the command targets, and so is a path whose `..`
 * segments climb out of /siren/v1 (see {@link insideApi}).
 */
export function apiPath(given: string): { path: string; query: Record<string, string> } {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(given)) {
    throw new CliUsageError(`Give a path such as /programs, not an address. The tool sends it to the Siren you target, with --base-url to choose another.`);
  }
  const [rawPath, search = ''] = given.split('?', 2) as [string, string?];
  let path = `/${rawPath.replace(/^[/\\]+/, '')}`.replace(/\/+$/, '') || '/';
  path = path.replace(/^\/siren\/v1(?=\/|$)/, '') || '/';
  return { path: insideApi(path, given), query: Object.fromEntries(new URLSearchParams(search)) };
}

/** A path segment decoded until it stops changing, so `%252e` reads as `.`. */
function fullyDecoded(segment: string): string {
  let current = segment;
  for (let i = 0; i < 5; i++) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return current;
    }
    if (next === current) return current;
    current = next;
  }
  return current;
}

/**
 * The path with its `.` and `..` segments resolved, the way a URL parser and
 * a web server would. A dot written as `%2e`, or encoded twice, counts, and
 * so does a backslash or an encoded slash between segments. A path that
 * climbs above /siren/v1 is refused, since the bearer token would go to
 * whatever else the host serves, such as WordPress's own REST API.
 */
export function insideApi(path: string, given: string = path): string {
  const kept: string[] = [];
  for (const segment of path.split(/[/\\]/)) {
    const pieces = fullyDecoded(segment).split(/[/\\]/);
    if (pieces.length > 1 && pieces.some((piece) => piece === '.' || piece === '..')) {
      throw new CliUsageError(`${given} leaves /siren/v1 through an encoded slash, so nothing was sent. Give a path such as /programs/7.`);
    }
    const decoded = pieces[0]!;
    if (decoded === '' || decoded === '.') continue;
    if (decoded === '..') {
      if (kept.length === 0) throw new CliUsageError(`${given} leaves /siren/v1, so nothing was sent. Give a path under it, such as /programs/7.`);
      kept.pop();
      continue;
    }
    kept.push(segment);
  }
  return `/${kept.join('/')}`;
}

/**
 * A `-d` value as Siren gets it: a JSON number, true, false or null as that,
 * anything else as text. Where openapi types the field, the type decides, so
 * a name such as 2026 stays text (review of PR 94). `null` clears a field
 * openapi marks nullable, and is refused for a typed field it doesn't, since
 * Siren would store the word.
 */
export function fieldValue(text: string, type?: string, key = 'The field'): unknown {
  const nullable = type === undefined || type.endsWith('|null');
  const base = type?.replace(/\|null$/, '');
  if (text === 'null') {
    if (nullable) return null;
    throw new CliUsageError(`${key} can't be cleared with null, since Siren's route takes a ${base === 'string' ? 'text' : base} value there. Give it a value.`);
  }
  if (base === 'string') return text;
  // A list or an object takes JSON, so -d 'postConversionActions=[{"type":"app:6"}]' sends a list (review round 2, C2-4).
  if (base === 'array' || base === 'object') {
    const want = base === 'array' ? 'a JSON list, such as [1,2]' : 'a JSON object, such as {"key":"value"}';
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new CliUsageError(`${key} takes ${want}, and ${JSON.stringify(text)} isn't JSON.`);
    }
    if (base === 'array' ? !Array.isArray(parsed) : typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new CliUsageError(`${key} takes ${want}, and ${JSON.stringify(text)} isn't one.`);
    return parsed;
  }
  if ((base === 'integer' || base === 'number') && text.trim() !== '' && Number.isFinite(Number(text))) return Number(text);
  if (base === 'boolean' && (text === 'true' || text === 'false')) return text === 'true';
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (/^-?(0|[1-9]\d*)(\.\d+)?$/.test(text) && Number.isSafeInteger(Math.trunc(Number(text)))) return Number(text);
  return text;
}

/** The generated route a raw call reaches, such as POST /programs, with its resource, or undefined. */
function routeOf(method: HttpMethod, path: string): { resource: ResourceCommand; route: ResourceRoute; op: ResourceOp } | undefined {
  const bare = path.split('?')[0]!.replace(/\/+$/, '');
  for (const resource of RESOURCE_COMMANDS) {
    for (const [op, route] of Object.entries(resource.ops) as Array<[ResourceOp, ResourceRoute | undefined]>) {
      if (route === undefined || route.method !== method) continue;
      const pattern = new RegExp(`^${route.path.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\\?\{[^}]+\\?\}/g, '[^/]+')}$`);
      if (pattern.test(bare)) return { resource, route, op };
    }
  }
  return undefined;
}

/** The body field types of the generated route a raw call reaches, such as POST /programs, or none. */
function typesOf(method: HttpMethod, path: string): Readonly<Record<string, string>> {
  for (const resource of RESOURCE_COMMANDS) {
    for (const route of Object.values(resource.ops)) {
      if (route === undefined || route.method !== method || route.types === undefined) continue;
      const pattern = new RegExp(`^${route.path.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\\?\{[^}]+\\?\}/g, '[^/]+')}$`);
      if (pattern.test(path.split('?')[0]!.replace(/\/+$/, ''))) return route.types;
    }
  }
  return {};
}

/**
 * Refuses, before anything is sent, a `-d` value a field doesn't take, such
 * as status=complete on a conversion, naming the values it does and the
 * help that lists every field (review round 1, C11).
 */
function checkFieldValues(input: CommandInput, resource: ResourceCommand | undefined, route: ResourceRoute, words: string): void {
  for (const [key, value] of pairs(input)) {
    const field = key.replace(/\[([^\]]*)\]/g, '.$1').replace(/^\./, '');
    const values = fieldValues(resource, route, field);
    if (values === undefined || values.includes(value) || value === 'null') continue;
    const note = resource === undefined ? undefined : WRITE_NOTES[resource.name]?.[field];
    const hint = note !== undefined && value === 'complete' && values.includes('approved') ? ` ${note} Send ${field}=approved to approve one.` : '';
    throw new CliUsageError(`${field} takes ${orList(values)}, and ${JSON.stringify(value)} isn't one.${hint} siren ${words} --help lists every field.`);
  }
}

/** `-d` pairs as written, each split at its first `=`. */
function pairs(input: CommandInput): Array<[string, string]> {
  const raw = (input.values as Record<string, unknown>).d;
  const given = Array.isArray(raw) ? raw.map(String) : typeof raw === 'string' ? [raw] : [];
  return given.map((pair) => {
    const at = pair.indexOf('=');
    if (at <= 0) throw new CliUsageError(`-d takes key=value, and ${JSON.stringify(pair)} has no key or no =.`);
    return [pair.slice(0, at), pair.slice(at + 1)];
  });
}

/**
 * A dotted key as the bracket form -d sets, when the route types its first
 * part as an object: `incentiveTypeArgs.transactionPercent` is
 * `incentiveTypeArgs[transactionPercent]`, the name Siren's own refusals and
 * the help give (review round 6, C6-n4). Any other key is left as typed, so
 * a field whose name really holds a dot still goes out whole.
 */
export function bracketed(key: string, types: Readonly<Record<string, string>>): string {
  if (key.includes('[') || !key.includes('.')) return key;
  const [first, ...rest] = key.split('.');
  if (first === undefined || first === '' || rest.some((part) => part === '') || !types[first]?.startsWith('object')) return key;
  return `${first}${rest.map((part) => `[${part}]`).join('')}`;
}

/** Sets `a[b][c]` in `target`, making the objects on the way. */
export function setNested(target: Record<string, unknown>, key: string, value: unknown): void {
  const parts = key.split(/\[|\]\[|\]/).filter((part) => part !== '');
  if (parts.length === 0) throw new CliUsageError(`-d needs a key, and ${JSON.stringify(key)} names none.`);
  // A key that reaches an object's prototype would change every object in the tool (review of PR 94).
  const unsafe = parts.find((part) => part === '__proto__' || part === 'constructor' || part === 'prototype');
  if (unsafe !== undefined) throw new CliUsageError(`-d can't set ${unsafe}. Use --data with a JSON body for a field Siren really names that.`);
  // a[]=x adds x to the list at a, so -d 'transactionCompilers[]=includeLineItems' sends a list (review round 2, C2-4).
  const appends = /\[\]$/.test(key);
  let node = target;
  for (const part of parts.slice(0, -1)) {
    const next = node[part];
    if (typeof next !== 'object' || next === null || Array.isArray(next)) node[part] = {};
    node = node[part] as Record<string, unknown>;
  }
  const last = parts[parts.length - 1]!;
  if (!appends) {
    node[last] = value;
    return;
  }
  const list = Array.isArray(node[last]) ? (node[last] as unknown[]) : [];
  list.push(value);
  node[last] = list;
}

/**
 * The body with each field openapi types as a list made one, where -d gave
 * it by position, as postConversionActions[0][type]=app:6 does (review
 * round 2, C2-4). Without this the list went out as {"0": {...}}, which
 * Siren doesn't read as a list.
 */
export function listsByPosition(body: Record<string, unknown>, types: Readonly<Record<string, string>>): Record<string, unknown> {
  for (const [key, value] of Object.entries(body)) {
    if (!types[key]?.startsWith('array') || typeof value !== 'object' || value === null || Array.isArray(value)) continue;
    const keys = Object.keys(value);
    if (keys.length === 0 || !keys.every((one) => /^\d+$/.test(one))) continue;
    body[key] = keys.sort((a, b) => Number(a) - Number(b)).map((one) => (value as Record<string, unknown>)[one]);
  }
  return body;
}

/** A whole number of 0 or more from a flag, or `CliUsageError` naming it. */
function count(flag: string, value: unknown, least: number): number | undefined {
  if (value === undefined) return undefined;
  const text = String(value);
  if (!/^\d+$/.test(text) || Number(text) < least) throw new CliUsageError(`${flag} takes a whole number of ${least} or more, and got ${JSON.stringify(text)}.`);
  return Number(text);
}

/** What a command line sends: the method, path, query and body its flags make. */
async function outgoingOf(input: CommandInput, method: HttpMethod, given: string, query: Record<string, string>, types: Readonly<Record<string, string>> = {}): Promise<Outgoing> {
  const path = insideApi(given);
  const fields = pairs(input);
  const limit = count('--limit', input.values.limit, 1);
  const offset = count('--offset', input.values.offset, 0);
  if (method === 'GET' || method === 'DELETE') {
    const outQuery = { ...query };
    for (const [key, value] of fields) outQuery[key] = value;
    if (limit !== undefined) outQuery.number = String(limit);
    if (offset !== undefined) outQuery.offset = String(offset);
    return { method, path, query: outQuery, body: undefined };
  }

  let body: Record<string, unknown> = {};
  const data = input.values.data;
  if (typeof data === 'string') {
    const text = data.startsWith('@') ? await readFile(resolve(input.io.cwd, data.slice(1)), 'utf8').catch(() => {
      throw new CliRefusal(`Couldn't read ${data.slice(1)}.`, { why: 'A path after @ starts from this folder.', fixText: 'Check the path, then run it again.' });
    }) : data;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new CliUsageError(`--data must be JSON, such as '{"name":"Referral program"}', or @file.json.`);
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new CliUsageError('--data must be a JSON object, with the fields as its keys.');
    body = parsed as Record<string, unknown>;
  }
  for (const [typed, value] of fields) {
    const key = bracketed(typed, types);
    const field = key.replace(/\[\]$/, '').replace(/\[([^\]]*)\]/g, '.$1').replace(/^\./, '');
    // An item added with a[]=x is one value, not the whole list.
    const type = key.endsWith('[]') ? undefined : types[field];
    setNested(body, key, fieldValue(value, type, key));
  }
  return { method, path, query, body: listsByPosition(body, types) };
}

/** The address a request goes to, with its query, as `--dry-run` prints it. */
function urlOf(baseUrl: string, outgoing: Outgoing): string {
  const search = new URLSearchParams(outgoing.query).toString();
  return `${baseUrl}${outgoing.path}${search ? `?${search}` : ''}`;
}

/** Sends one plan, after the live guard, and prints the answer. */
async function send(input: CommandInput, plan: Plan): Promise<number> {
  const run = contextOf(input);
  const { outgoing } = plan;
  if (plan.dryRun) {
    const url = urlOf(run.target.baseUrl, outgoing);
    if (plan.json) {
      run.print(JSON.stringify({ method: outgoing.method, url, ...(outgoing.body !== undefined ? { body: outgoing.body } : {}) }, null, 2));
      return 0;
    }
    const style = styleFor(input.io, 'stdout', {});
    input.io.stdout(
      style.report({
        headline: `Would send ${style.bold(`${outgoing.method} ${url}`)}`,
        ...(outgoing.body !== undefined ? { rows: [['body', JSON.stringify(outgoing.body)]] } : {}),
        // Through a pipe the note goes to standard error, as every list's does (review round 1, C12).
        ...(style.rich ? { tips: ['Nothing was sent.'] } : {}),
      }),
    );
    if (!style.rich) input.io.stderr('Nothing was sent.\n');
    return 0;
  }

  await run.signedIn();
  if (plan.deleteId !== undefined && (await run.targetEdition()) === 'production') await confirmLiveDelete(input, run, plan, plan.deleteId);

  const transport = createHttpTransport({
    accessToken: new CallbackAccessTokenSource(
      () => run.accessToken(),
      () => run.refresh(),
    ),
    httpClient: input.io.httpClient,
    baseUrl: run.target.baseUrl,
  });

  const request = async (query: Record<string, string>) => {
    const response = await transport.request({
      method: outgoing.method,
      path: outgoing.path,
      query,
      ...(outgoing.body !== undefined ? { body: outgoing.body } : {}),
      retriable: outgoing.method === 'GET',
    });
    return { status: response.status, body: await parseJsonBody(response) };
  };

  // A read for what a view names. GET /apps is read once a command, since a program write and its view both name the app.
  const apps = new Map<string, Promise<unknown>>();
  const readBack = (path: string, query: Record<string, string>): Promise<unknown> => {
    const once = async () => parseJsonBody(await transport.request({ method: 'GET', path, query, retriable: true }));
    if (path !== '/apps') return once();
    if (!apps.has(path)) apps.set(path, once());
    return apps.get(path)!;
  };

  try {
    // Review round 4, C4-1: a program paid by an app's incentive structure names the conversion types it pays, or
    // Siren never asks the app. The dashboard fills them, and POST /programs doesn't, so the tool does.
    const filled: string[] = [];
    if (plan.programWrite !== undefined && outgoing.body !== undefined) outgoing.body = (await withConversionTypes(input, plan, outgoing.body, readBack, filled)) as Record<string, unknown>;
    let { status, body } = await request(outgoing.query);
    if (plan.all && outgoing.method === 'GET' && isEnvelope(body)) {
      const paged = plan.resource === undefined ? undefined : PAGED_BY_PAGE[plan.resource.name];
      body = await allPages(body, outgoing.query, async (query) => (await request(paged === undefined ? query : byPage(query, paged.most))).body);
    }
    // Amounts beside a currency print as money, read with the organization's currencies. --json keeps Siren's integers and adds the text beside each (review round 1, C4). --ids prints ids alone.
    const definitions = () => currenciesFor(input.io.configDir, `${run.target.baseUrl} ${run.current().orgId}`, input.io.now(), async () => parseJsonBody(await transport.request({ method: 'GET', path: '/registries/currencies', retriable: true }))).catch(() => undefined);
    // In --json each amount sits beside its currency and its text, a program's payouts too, and a time is ISO 8601 with its offset (review round 2, C2-5, C2-11 and C2-29).
    const money = !plan.ids && (holdsMoney(body) || holdsPayouts(body));
    const defined = money ? await definitions() : undefined;
    body = await withPicks(plan, body, readBack);
    const after: Array<{ rich: string; plain: string }> = [];
    body = await programView(input, plan, body, readBack, after);
    body = await withPrograms(plan, body, readBack);
    let shown = !money || plan.money === 'raw' ? body : plan.json ? withMoneyObjects(body, defined) : withMoney(payoutsAsMoney(body, defined), defined);
    if (plan.json && !plan.ids) shown = withIsoTimes(plan.money === 'raw' ? shown : pairedForJson(shown, defined));
    // A record read names its page in Siren's app: the last line of the view, and `url` in --json.
    const linkType = plan.resource !== undefined && plan.words === `${plan.resource.name} get` ? resourceTypeOf(plan.resource.name) : undefined;
    const current = run.current();
    // Only a plain id goes into an address, so nothing Siren sends can make the link say something else.
    const link = linkType !== undefined && isObject(body) && /^\d+$/.test(String(body.id ?? '')) ? recordLink(run.target.baseUrl, input.io.env, current.orgSlug || String(current.orgId), linkType, String(body.id), { fulfillmentId: body.fulfillmentId }) : undefined;
    print(input, plan, status, shown, outgoing.method === 'GET' ? undefined : orgLabel(run), link);
    for (const line of filled) run.aside(styleFor(input.io, 'stdout', {}), line);
    // Review round 6, C6-n5: the warning follows the ✓ in a terminal, with its command on a › line of its own.
    const asideOut = styleFor(input.io, 'stdout', {});
    for (const line of after) run.aside(asideOut, asideOut.rich ? line.rich : line.plain);
    if (plan.words === 'test-sales create' && !plan.json) await realTransactionLine(input, run, outgoing.body, body, readBack, definitions);
    const held = outgoing.method === 'DELETE' && !plan.json ? await deletedProgramAsks(input, run, outgoing.path, body, readBack) : false;
    // Review round 13, R13-1: a record a delete moved to the trash is removed for good by the same delete again, which
    // Siren refuses while a program's asks wait, so the lines above come first then.
    if (outgoing.method === 'DELETE' && !plan.json && !held && isObject(body) && inTrash(body)) {
      run.hint(asideOut, `${asideOut.command(unbroken(run.command(typedLine(input, plan.words))))} again deletes it for good.`);
    }
    return 0;
  } catch (error) {
    if (!(error instanceof SirenError) || error.statusCode === undefined) throw error;
    // Review round 11: Siren refuses a change that would leave open app requests behind, such as a program's move off
    // its app or its purge, and lists them, so each gets the command that clears it. --json keeps Siren's context.
    // Review round 12, R12-3: an app's delete Siren refuses while records still select its features gets the refusal
    // `apps delete` gives, which lists the records and the requests, with this command to run again.
    const appKey = plan.json || outgoing.method !== 'DELETE' || appErrorCode(error) !== AppErrorCode.AppInUse ? undefined : /^\/apps\/([^/]+)\/?$/.exec(outgoing.path)?.[1];
    if (appKey !== undefined) throw await inUseRefusal(run, decodeURIComponent(appKey), error, run.command(typedLine(input, plan.words)));
    const waiting = plan.json ? undefined : waitingOf(error);
    // Review round 13, R13-1: a program's delete may purge it, and its lines may restore it first.
    const purges = outgoing.method === 'DELETE' ? /^\/programs\/(\d+)\/?$/.exec(outgoing.path)?.[1] : undefined;
    if (waiting !== undefined) throw await waitingRefusal(run, error, waiting, run.command(typedLine(input, plan.words)), purges === undefined ? undefined : Number(purges));
    const refusal = refusalOf(error, plan, input, orgSlug(run));
    if (!plan.json) throw refusal;
    const fix = refusal.parts.fix === undefined ? null : `${refusal.parts.fix}${refusal.parts.fixWords === undefined ? '' : ` ${refusal.parts.fixWords}`}`;
    // Siren's context goes through untouched, so a script sees each failed field (failedValidations) and any other detail.
    input.io.stderr(`${JSON.stringify({ error: { message: error.message.replace(/^Siren: /, ''), status: error.statusCode, code: error.code ?? null, fix, context: error.data ?? null } }, null, 2)}\n`);
    return 1;
  }
}

/**
 * A program as `programs get`, `create` and `update` answer it, with the
 * post-conversion actions it picks, which Siren's default fields leave out
 * (review round 3, C3-9). In a view each is named, as `Acme CRM: Tell the
 * CRM (app:1)`, from GET /programs/post-conversion-action-types. --json
 * keeps Siren's list. A read that fails leaves the record as it came.
 */
async function withPicks(plan: Plan, body: unknown, read: (path: string, query: Record<string, string>) => Promise<unknown>): Promise<unknown> {
  if (plan.resource?.name !== 'programs' || !['programs get', 'programs create', 'programs update'].includes(plan.words) || plan.ids === true) return body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return body;
  const record = body as Record<string, unknown>;
  if (typeof record.id !== 'number' && typeof record.id !== 'string') return body;
  try {
    // A get asked for them in its one request. A write's answer holds Siren's default fields, so the picks take one read more.
    if (record.postConversionActions === undefined && plan.words === 'programs get') return body;
    const picks = record.postConversionActions ?? ((await read(`/programs/${encodeURIComponent(String(record.id))}`, { fields: 'postConversionActions' })) as Record<string, unknown> | null)?.postConversionActions;
    if (!Array.isArray(picks)) return body;
    if (plan.json) return { ...record, postConversionActions: picks };
    const types = picks.map((pick) => (typeof pick === 'string' ? pick : typeof pick === 'object' && pick !== null ? String((pick as { type?: unknown }).type ?? '') : '')).filter((type) => type !== '');
    if (types.length === 0) return { ...record, postConversionActions: 'none' };
    const options = ((await read('/programs/post-conversion-action-types', {}).catch(() => null)) as { options?: Array<{ id?: unknown; name?: unknown }> } | null)?.options ?? [];
    const named = new Map(options.map((option) => [String(option.id), typeof option.name === 'string' ? option.name : undefined]));
    return { ...record, postConversionActions: types.map((type) => (named.get(type) === undefined ? type : `${named.get(type)!} (${type})`)).join(', ') };
  } catch {
    return body;
  }
}

/**
 * A collaborator write that names programs, with the programs it joined
 * (review round 5, C5-n9). Siren's answer leaves them out, so the view reads
 * them back with `fields=programs`, each named with its id. --json keeps
 * Siren's answer, and a read that fails leaves the view as it came.
 */
async function withPrograms(plan: Plan, body: unknown, read: (path: string, query: Record<string, string>) => Promise<unknown>): Promise<unknown> {
  if (plan.json || plan.ids || !['collaborators create', 'collaborators update'].includes(plan.words) || !isObject(body) || !/^\d+$/.test(String(body.id ?? ''))) return body;
  if (!isObject(plan.outgoing.body) || !('programs' in plan.outgoing.body) || 'programs' in body) return body;
  const held = await read(`/collaborators/${String(body.id)}`, { fields: 'id,programs' }).catch(() => undefined);
  const programs = isObject(held) && Array.isArray(held.programs) ? held.programs.filter(isObject) : undefined;
  if (programs === undefined) return body;
  return { ...body, programs: programs.length === 0 ? 'none' : programs.map((program) => `${clean(String(program.name ?? 'a program'))} (program ${clean(String(program.id))})`).join(', ') };
}

/** The conversion types an app's incentive structure can pay, in Siren's order (AppIncentiveType::CONVERSION_TYPES). */
const APP_CONVERSION_TYPES: readonly string[] = ['sale', 'lead', 'renewal'];

/** The `app:{id}` an incentive type names, as Siren's object, bare, or in a label, or undefined. */
const appRefIn = appIncentiveRef;

/** The conversion types `args` names, or undefined when it names none. Siren answers them as JSON text. */
const conversionTypesIn = conversionTypesOf;

/** The app and feature that own `ref`, from GET /apps, or undefined when the read fails or none does. */
async function featureOf(ref: string, read: (path: string, query: Record<string, string>) => Promise<unknown>): Promise<{ app: string; feature: string; key: string; conversionTypes: string[] } | undefined> {
  try {
    const answer = await read('/apps', {});
    const apps = (Array.isArray(answer) ? answer : isObject(answer) && Array.isArray(answer.data) ? answer.data : []) as Array<Record<string, unknown>>;
    for (const app of apps) {
      const features = Array.isArray(app.features) ? (app.features as Array<Record<string, unknown>>) : [];
      const feature = features.find((item) => item.ref === ref);
      if (feature === undefined) continue;
      // AppIncentiveType::getConversionTypes reads the feature's conversionTypes setting, and every type when it has none.
      const settings = isObject(feature.settings) ? feature.settings : {};
      const named = Array.isArray(settings.conversionTypes) ? settings.conversionTypes : Array.isArray(feature.conversionTypes) ? feature.conversionTypes : undefined;
      const types = named === undefined ? [...APP_CONVERSION_TYPES] : named.map(String).filter((type) => APP_CONVERSION_TYPES.includes(type));
      return { app: clean(String(app.name ?? app.key ?? '')), feature: clean(String(feature.name ?? feature.key ?? ref)), key: clean(String(feature.key ?? feature.name ?? ref)), conversionTypes: types };
    }
  } catch {
    // A token that can't read apps leaves the program as typed, and the view says what it pays.
  }
  return undefined;
}

/** The line that sets a program's conversion types, as a person types it. */
function typesFix(input: CommandInput, id: string, types: readonly string[]): string {
  return input.command(`programs update ${id} -d 'incentiveTypeArgs[activeConversionTypes]=${JSON.stringify(types)}'`);
}

/**
 * A program create or update that pays through an app's incentive structure
 * (`incentiveType=app:{id}`) and names no conversion types gets the ones the
 * feature names, from GET /apps, and one line on standard error says so.
 * Siren's conversion check passes nothing for a program with none, so it
 * would never ask the app, and nothing said why (review round 4, C4-1).
 * An update keeps the types the program already has. A feature that names
 * none is refused before anything is sent, with the line that sets them.
 */
async function withConversionTypes(input: CommandInput, plan: Plan, body: unknown, read: (path: string, query: Record<string, string>) => Promise<unknown>, filled: string[]): Promise<unknown> {
  if (!isObject(body)) return body;
  const ref = appRefIn(body.incentiveType);
  if (ref === undefined || conversionTypesIn(body.incentiveTypeArgs) !== undefined) return body;
  if (isObject(body.incentiveTypeArgs) && 'activeConversionTypes' in body.incentiveTypeArgs && Array.isArray(body.incentiveTypeArgs.activeConversionTypes)) {
    // An empty list typed on purpose is the person's choice, and the view says the program pays nothing.
    return body;
  }
  const id = plan.programWrite?.id;
  if (id !== undefined) {
    const held = await read(`/programs/${encodeURIComponent(id)}`, { fields: 'incentiveTypeArgs' }).catch(() => undefined);
    if (isObject(held) && conversionTypesIn(held.incentiveTypeArgs) !== undefined) return body;
  }
  const owner = await featureOf(ref, read);
  if (owner === undefined) return body;
  if (owner.conversionTypes.length === 0) {
    throw new CliRefusal(`${ref}, ${owner.feature}, names no conversion types to pay.`, {
      why: `A program paid by it would never ask ${owner.app}, so nothing was sent.`,
      fixLead: 'Name the conversion types it pays, with',
      fix: input.command(`${typedLine(input, plan.words)} -d 'incentiveTypeArgs[activeConversionTypes]=["sale"]'`),
    });
  }
  const types = owner.conversionTypes;
  const args = isObject(body.incentiveTypeArgs) ? body.incentiveTypeArgs : {};
  // Review round 5, C5-6: one short line, printed once Siren made the program, so a refusal never follows a fill.
  filled.push(`Filled activeConversionTypes with ${JSON.stringify(types)} from ${owner.key} (${ref}).`);
  return { ...body, incentiveTypeArgs: { ...args, activeConversionTypes: types } };
}

/**
 * A program as `programs get`, `create` and `update` print it in a view
 * (review round 4, C4-1 and C4-7). An app's incentive structure is named as
 * its app and feature, as the post-conversion actions are. A program paid
 * by one that names no conversion type says it pays nothing, in place of
 * its settings, and a write says so on standard error with the line that
 * sets them. An empty description and empty settings print no line.
 * --json keeps Siren's record.
 */
async function programView(input: CommandInput, plan: Plan, body: unknown, read: (path: string, query: Record<string, string>) => Promise<unknown>, after: Array<{ rich: string; plain: string }> = []): Promise<unknown> {
  if (plan.resource?.name !== 'programs' || !['programs get', 'programs create', 'programs update'].includes(plan.words) || plan.ids === true || plan.json) return body;
  if (!isObject(body) || (typeof body.id !== 'number' && typeof body.id !== 'string')) return body;
  const record: Record<string, unknown> = { ...body };
  const ref = appRefIn(record.incentiveType);
  // Review round 5, C5-n7: PUT /programs answers without incentiveTypeArgs, so an update that empties the list is read from what it sent.
  const sentArgs = isObject(plan.outgoing.body) && isObject(plan.outgoing.body.incentiveTypeArgs) ? plan.outgoing.body.incentiveTypeArgs : undefined;
  const emptied = plan.words === 'programs update' && sentArgs !== undefined && 'activeConversionTypes' in sentArgs && conversionTypesIn(sentArgs) === undefined;
  // A read that left the settings out says nothing of them.
  const nothing = ref !== undefined && (('incentiveTypeArgs' in body && conversionTypesIn(record.incentiveTypeArgs) === undefined) || emptied);
  if (ref !== undefined) {
    const owner = await featureOf(ref, read);
    if (owner !== undefined) record.incentiveType = `${owner.app}: ${owner.feature} (${ref})`;
    if (nothing) {
      delete record.incentiveTypeArgs;
      record['conversion types'] = 'none, so it pays nothing';
      if (plan.words !== 'programs get') {
        const types = owner !== undefined && owner.conversionTypes.length > 0 ? owner.conversionTypes : ['sale'];
        const words = `Program ${String(record.id)} pays no conversion type yet, so Siren never asks ${owner?.app ?? 'its app'}.`;
        const fix = typesFix(input, String(record.id), types);
        const out = styleFor(input.io, 'stdout', {});
        after.push({ rich: out.warning(`${words} This sets them:`), plain: `siren: ${words}` }, { rich: out.next(out.command(unbroken(fix))), plain: `${fix} sets it.` });
      }
    }
  }
  // Review round 6, C6-n5: PUT /programs answers without incentiveTypeArgs, so an update that names the types reads them from what it sent.
  if (plan.words === 'programs update' && !('incentiveTypeArgs' in body) && sentArgs !== undefined && conversionTypesIn(sentArgs) !== undefined) {
    record['conversion types'] = conversionTypesIn(sentArgs)!.join(', ');
  }
  // Review round 5, C5-6: the conversion types get a short row of their own, so the key column stays narrow.
  const types = conversionTypesIn(record.incentiveTypeArgs);
  if (types !== undefined && isObject(record.incentiveTypeArgs)) {
    const { activeConversionTypes: _types, ...rest } = record.incentiveTypeArgs;
    record.incentiveTypeArgs = rest;
    record['conversion types'] = types.join(', ');
  }
  const args = record.incentiveTypeArgs;
  if (args === null || args === undefined || args === '' || args === 'none' || (isObject(args) && Object.keys(args).length === 0) || (Array.isArray(args) && args.length === 0)) delete record.incentiveTypeArgs;
  if (record.description === null || record.description === undefined || (typeof record.description === 'string' && record.description.trim() === '')) delete record.description;
  return record;
}

/**
 * The yes a delete on a live organization needs, the same as apps delete
 * takes (review round 2, C2-23): --yes, or the id typed in a terminal. With
 * no terminal, --yes is the yes. --confirm <id> still counts, so a script
 * that names the record twice keeps working, and a wrong one sends nothing.
 * The question names the record by its type, as "This deletes program 26".
 */
async function confirmLiveDelete(input: CommandInput, run: CommandContext, plan: Plan, id: string): Promise<void> {
  const line = `${plan.words} ${plan.words.includes(' ') ? id : plan.outgoing.path}`;
  const confirm = input.values.confirm;
  if (typeof confirm === 'string') {
    if (confirm !== id) throw new CliRefusal('Nothing was deleted.', { why: `--confirm names ${JSON.stringify(confirm)}, and the record is ${JSON.stringify(id)}.`, fix: input.command(`${line} --yes`) });
    return;
  }
  if (input.values.yes === true) return;
  const matched = plan.resource ?? routeOf('DELETE', plan.outgoing.path)?.resource;
  const what = matched === undefined ? `${id} at ${plan.outgoing.path}` : `${singular(matched.name).replace(/-/g, ' ')} ${id}`;
  if (!input.io.interactive) {
    throw new CliRefusal('Nothing was deleted.', { why: `Deleting ${what} from ${orgLabel(run)} needs a yes, and there is no terminal to ask in.`, fix: input.command(`${line} --yes`) });
  }
  const typed = (await input.io.prompt(`This deletes ${what} from ${orgLabel(run)}, and it can't be undone. Type ${id} to delete it: `)).trim();
  if (typed !== id) throw new CliRefusal('Nothing was deleted.', { why: `You typed ${JSON.stringify(typed)}, not ${JSON.stringify(id)}.`, fix: input.command(line), fixWords: 'to be asked again' });
}

/** The organization this run acts in, as apply names it: `Acme (acme), live`. */
/** The organization's slug, or its id, as a refusal names it, or undefined with no session to read it from. */
function orgSlug(run: CommandContext): string | undefined {
  try {
    const session = run.current();
    return session.orgSlug === undefined ? `organization ${clean(String(session.orgId))}` : clean(session.orgSlug);
  } catch {
    return undefined;
  }
}

function orgLabel(run: CommandContext): string {
  const session = run.current();
  return `${clean(session.orgName)} (${session.orgSlug === undefined ? session.orgId : clean(session.orgSlug)}), ${session.edition === 'production' ? 'live' : 'sandbox'}`;
}

/** A list in Siren's page envelope: `{items, total, page, perPage, totalPages}`. */
interface Envelope {
  items: unknown[];
  total?: number;
  page?: number;
  perPage?: number;
  totalPages?: number;
}

function isEnvelope(body: unknown): body is Envelope {
  return typeof body === 'object' && body !== null && Array.isArray((body as Envelope).items);
}

/**
 * Every page of a list, read with `offset` one page further each time, until
 * a page comes back short or the envelope's last page is read. Answers the
 * items in one envelope whose `page` is 1 and `totalPages` 1.
 */
/** The most pages --all reads, so a route that never says it has ended can't read forever. */
const MAX_PAGES = 1000;

async function allPages(first: Envelope, query: Record<string, string>, read: (query: Record<string, string>) => Promise<unknown>): Promise<Envelope> {
  const items = [...first.items];
  const perPage = first.perPage ?? first.items.length;
  let offset = Number(query.offset ?? 0) + first.items.length;
  let page = first.page ?? 1;
  const last = first.totalPages ?? Infinity;
  const seen = new Set(first.items.map((item) => JSON.stringify(item)));
  while (perPage > 0 && items.length < (first.total ?? Infinity) && page < last && page < MAX_PAGES) {
    const next = await read({ ...query, number: String(perPage), offset: String(offset) });
    if (!isEnvelope(next) || next.items.length === 0) break;
    // A route that ignores offset sends the same page again. Stop there rather than read forever (review of PR 94).
    if (next.items.every((item) => seen.has(JSON.stringify(item)))) break;
    for (const item of next.items) seen.add(JSON.stringify(item));
    items.push(...next.items);
    offset += next.items.length;
    page += 1;
    if (next.items.length < perPage) break;
  }
  return { items, total: first.total ?? items.length, page: 1, perPage: items.length, totalPages: 1 };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The key a list answer keeps its rows under, where Siren names it apart
 * from the route, as GET /notifications answers its rules beside the events
 * they take.
 */
const WRAPPED_ROWS: Readonly<Record<string, string>> = { notifications: 'rules' };

/**
 * A read's answer as the table or record view reads it (every-command run,
 * B12). Siren answers some lists as `{properties: [...], total}` and some
 * records, read or written, as `{coupon: {...}, mergedFrom: null}`. A list's rows become an
 * envelope, from the one list of records the answer holds, or with several,
 * the one its route or {@link WRAPPED_ROWS} names. A record comes out of the
 * key its singular names, with the answer's other filled fields beside it.
 * --json keeps Siren's answer whole.
 */
function unwrapped(plan: Plan, name: string, body: unknown): unknown {
  // A registry, such as GET /programs/currency-types, prints as its own table further on.
  if (plan.outgoing.method === 'DELETE' || !isObject(body) || isEnvelope(body) || body.id !== undefined || /(^\/registries\/|types$)/.test(plan.outgoing.path)) return body;
  const op = plan.resource === undefined ? routeOf(plan.outgoing.method, plan.outgoing.path)?.op : plan.words.split(' ').at(-1);
  const camel = (words: string) => words.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
  const lists = Object.entries(body).filter(([, value]) => Array.isArray(value) && value.every(isObject));
  const parts = name.split('-');
  const wanted = [WRAPPED_ROWS[name], camel(name), parts.at(-1), `${parts[0]}s`].filter((key): key is string => key !== undefined);
  const listKey = lists.length === 1 && /s$/.test(lists[0]![0]) ? lists[0]![0] : wanted.find((key) => lists.some(([listed]) => listed === key));
  const one = camel(singular(name));
  if ((op === 'get' || op === 'create' || op === 'update') && isObject(body[one])) {
    const rest = Object.fromEntries(Object.entries(body).filter(([key, value]) => key !== one && value !== null && value !== undefined && !(Array.isArray(value) && value.length === 0)));
    return { ...(body[one] as Record<string, unknown>), ...rest };
  }
  if (op !== 'list' || listKey === undefined) return body;
  const items = body[listKey] as unknown[];
  const number = (key: string) => (typeof body[key] === 'number' ? (body[key] as number) : undefined);
  const total = number('total');
  const perPage = number('perPage');
  const page = number('page');
  const totalPages = perPage !== undefined && perPage > 0 && total !== undefined ? Math.ceil(total / perPage) : undefined;
  return { items, ...(total === undefined ? {} : { total }), ...(page === undefined ? {} : { page }), ...(perPage === undefined ? {} : { perPage }), ...(totalPages === undefined ? {} : { totalPages }) };
}

/**
 * A list command's answer as --json prints it: the rows under `items`, as
 * most of Siren's lists answer them, with paging and the answer's other
 * fields beside them. GET /notifications answers `{rules, events, ...}` and
 * GET /webhooks a bare array, so a script that read `items` crashed on them
 * (test agents, 2026-12-07). `siren get <path>` keeps Siren's answer whole.
 */
function listJson(answer: unknown, body: unknown): unknown {
  if (isEnvelope(answer)) return answer;
  if (Array.isArray(answer)) return { items: answer };
  if (!isObject(answer) || !isEnvelope(body)) return answer;
  const rows = body.items;
  const rest = Object.fromEntries(Object.entries(answer).filter(([, value]) => value !== rows));
  const { items: _items, ...paging } = body;
  return { items: rows, ...rest, ...paging };
}

/**
 * Siren's answer as --json prints it. --fields cuts each record to the
 * fields named, and keeps the answer's shape. A money field named keeps its
 * text beside it.
 */
function jsonShaped(plan: Plan, body: unknown): unknown {
  const pick = (record: unknown) => (plan.fields !== undefined && isObject(record) ? Object.fromEntries(plan.fields.filter((field) => field in record).map((field) => [field, record[field]])) : record);
  const items = isEnvelope(body) ? body.items.map(pick) : Array.isArray(body) ? body.map(pick) : undefined;
  return items === undefined ? body : isEnvelope(body) ? { ...body, items } : items;
}

/** Prints Siren's answer: JSON, a table, a record, or one line. A record read ends with its page in Siren's app. */
function print(input: CommandInput, plan: Plan, status: number, answer: unknown, org?: string, link?: string): void {
  const out = (text: string) => input.io.stdout(text.endsWith('\n') ? text : `${text}\n`);
  // Review round 3, C3-10: a feature's route sits under its app's, so it names a feature, not an app.
  const name = plan.resource?.name ?? (/^\/apps\/[^/]+\/features(\/|$)/.test(plan.outgoing.path) ? 'features' : (plan.outgoing.path.split('/').filter(Boolean)[0] ?? 'records'));
  const body = unwrapped(plan, name, answer);
  const listed = isEnvelope(body) ? body.items : Array.isArray(body) ? body : undefined;
  const listedRecords = (listed ?? []).filter(isObject);
  if (plan.fields !== undefined && listedRecords.length > 0) {
    const known = [...new Set(listedRecords.flatMap((record) => Object.keys(record)))];
    const unknown = plan.fields.filter((field) => !known.includes(field));
    if (unknown.length > 0) {
      // A typo names the field it was near, such as email for emial (review round 1, C10).
      const meant = unknown.map((field) => nearest(field, known)).filter((field): field is string => field !== undefined);
      const fixed = meant.length === unknown.length ? ` Did you mean --fields ${plan.fields.map((field) => (unknown.includes(field) ? nearest(field, known)! : field)).map(clean).join(',')}?` : '';
      throw new CliUsageError(`${unknown.map((field) => clean(field)).join(', ')} ${unknown.length === 1 ? "isn't a field" : "aren't fields"} of these records. They have ${known.map((field) => clean(field)).join(', ')}.${fixed}`);
    }
  }
  if (plan.ids && listed !== undefined) {
    for (const record of listedRecords) out(cell(record.id ?? record.key));
    return;
  }
  if (plan.json) {
    const list = plan.resource !== undefined && plan.words.split(' ').at(-1) === 'list';
    const shaped = jsonShaped(plan, list ? listJson(answer, body) : answer);
    out(JSON.stringify(link !== undefined && isObject(shaped) && !('url' in shaped) ? { ...shaped, url: link } : (shaped ?? null), null, 2));
    return;
  }

  const style = styleFor(input.io, 'stdout', {});
  const rows = isEnvelope(body) ? body.items : Array.isArray(body) ? body : undefined;
  if (rows !== undefined) {
    const records = rows.filter((row): row is Record<string, unknown> => typeof row === 'object' && row !== null && !Array.isArray(row));
    const paged = isEnvelope(body) && body.totalPages !== undefined && body.totalPages > 1;
    const page = paged ? style.dim(`  page ${(body as Envelope).page ?? 1} of ${(body as Envelope).totalPages}`) : '';
    // Review round 3, C3-n24: a page of a longer list says how many there are, so "3 conversions" never reads as the whole.
    const total = isEnvelope(body) && typeof body.total === 'number' && body.total > rows.length ? body.total : undefined;
    const counted = total === undefined ? `${rows.length} ${inWords(rows.length === 1 ? singular(name) : name)}` : `${rows.length} of ${total} ${inWords(name)}`;
    const headline = style.success(`${style.bold(counted)}${page}`);
    const own = LIST_WORDS[name];
    const dated = { zone: input.io.env.TZ, now: input.io.now(), ...(plan.fields === undefined ? {} : { keys: plan.fields }), ...(own === undefined ? {} : { words: own }) };
    // Review round 4, C4-7: a list names no Next step. The first row's id was a guess at what the person wanted.
    const hints: string[] = [];
    // Review round 3, C3-12: the flags a list takes are in its --help, so the list names only --all, and only when there are more pages.
    // Review round 5, C5-n10: --all is named only for a list it can read in a few pages. A long one names the next page.
    const pages = paged ? (body as Envelope).totalPages! : 0;
    const nextOffset = Number(plan.outgoing.query.offset ?? 0) + rows.length;
    // --quiet keeps the count, which says the page is part of a longer list, and drops the hint (UAT round 3).
    const more = !paged || input.values.quiet === true ? [] : pages <= 10 ? ['', '--all reads every page.'] : ((body as Envelope).page ?? 1) >= pages ? [] : ['', `--offset ${nextOffset} reads the next page.`];
    if (!style.rich) {
      // Through a pipe, standard output carries the table alone, and the count and Next go to standard error (lean output, section 5).
      const shown = records.length === rows.length ? table(style, records, { ...dated, indent: false }) : rows.map((row) => cell(row));
      if (shown.length > 0) out(shown.join('\n'));
      input.io.stderr(`${[headline, ...hints, ...more].join('\n')}\n`);
      return;
    }
    const lines = [headline];
    const shown = records.length === rows.length ? table(style, records, dated) : rows.map((row) => style.fold(`  ${cell(row)}`));
    if (shown.length > 0) lines.push('', ...shown);
    lines.push(...hints, ...more.map((line) => (line === '' ? line : style.next(style.dim(line)))));
    out(lines.join('\n'));
    return;
  }

  if (typeof body === 'object' && body !== null) {
    const record = body as Record<string, unknown>;
    const id = record.id;
    const viewOptions = { what: inWords(singular(name)), words: name, zone: input.io.env.TZ, iso: !style.rich, resources: RESOURCE_COMMANDS.filter((resource) => resource.ops.get !== undefined).map((resource) => resource.name) };
    // Every-command run, B6: a raw delete of a route under a record, such as an app's key, whose path ends past the
    // record's id, removed that alone, so it prints what Siren answered, as any raw write no record command has does.
    const wholeRecord = plan.unmatched !== true || plan.deleteId === plan.outgoing.path.split('/').filter(Boolean).at(-1);
    if (plan.outgoing.method === 'DELETE' && wholeRecord) {
      // A feature no record selects is deleted outright, and Siren's answer may not name it, so the path's id does.
      const featureId = /^\/apps\/[^/]+\/features\/(\d+)$/.exec(plan.outgoing.path)?.[1];
      // Every-command run, B18: an answer that names no id, as an autofulfiller's, is named by the id the command typed.
      out(style.success(deletedWords(record, inWords(singular(name)), id ?? (featureId === undefined ? plan.deleteId : `app:${featureId}`))));
      return;
    }
    if (plan.outgoing.method !== 'GET' && plan.unmatched === true) {
      // Review round 4, C4-7 and C4-n5: a raw write says what it sent and what it changed, in a few rows, as the route
      // names it, since its first path word is no record type (POST /apps/requests/apr_.../close is no app). --json prints the record.
      // The ids it names, such as a transaction's transactionId, and what it says of itself, in Siren's order.
      const shown = (field: string) => field === 'id' || /Id$/.test(field) || ['key', 'ref', 'name', 'status', 'reason', 'message'].includes(field);
      const rows = Object.keys(record).filter((field) => shown(field) && record[field] !== undefined && record[field] !== null && typeof record[field] !== 'object').map((field) => [clean(field), clean(cell(record[field]))] as [string, string]);
      out(style.report({ headline: `${style.bold(`${plan.outgoing.method} ${plan.outgoing.path}`)} answered ${status}${org === undefined ? '' : ` in ${org}`}.`, ...(rows.length > 0 ? { rows } : {}), ...(style.rich ? { tips: ['--json prints the whole answer.'] } : {}) }).replace(/\n+$/, ''));
      return;
    }
    if (plan.words === 'test-sales create' && (typeof record.transactionId === 'number' || typeof record.transactionId === 'string')) {
      // Review round 5, C5-6: a test transaction's answer names the transaction once, and leaves out what its headline says or what is empty.
      const kept = Object.fromEntries(Object.entries(record).filter(([key, value]) => !['transactionId', 'created', 'isTest'].includes(key) && !(key === 'status' && value === 'recorded') && !(key === 'conversions' && (value === 'none' || (Array.isArray(value) && value.length === 0)))));
      const written = recordView(style, kept, { ...viewOptions, nameRow: true });
      const what = `test transaction ${cell(record.transactionId)} ${record.created === false ? 'was already' : ''}`.trim();
      out([style.report({ headline: `${style.bold(what)} recorded in ${org}` }).replace(/\n+$/, ''), ...written.lines.slice(1)].join('\n'));
      return;
    }
    if (plan.outgoing.method !== 'GET') {
      // A write's answer reads as the record view does, with labels and each time's zone, under what was done (review round 2, C2-19 and C2-11).
      const written = recordView(style, record, { ...viewOptions, nameRow: true });
      const what = `${inWords(singular(name))}${id !== undefined && id !== null ? ` ${cell(id)}` : ''}`;
      out([style.report({ headline: `${style.bold(what)} ${pastTense(plan.outgoing.method)} in ${org}` }).replace(/\n+$/, ''), ...written.lines.slice(1)].join('\n'));
      return;
    }
    // Review round 3, C3-n26: a registry, such as GET /programs/currency-types or /engagements/types, answers a map
    // of entries or a list of options with no id. It prints as a table, a row an entry, under how many there are.
    const registry = /(^\/registries\/|types$)/.test(plan.outgoing.path);
    const entries = registry && plan.resource === undefined && (id === undefined || id === null) ? registryRows(record) : undefined;
    if (entries !== undefined) {
      const words = registryWords(plan.outgoing.path);
      const headline = style.success(style.bold(`${entries.length} ${words}`));
      const shown = table(style, entries, { zone: input.io.env.TZ, now: input.io.now(), indent: style.rich });
      if (style.rich) out([headline, '', ...shown].join('\n'));
      else {
        out(shown.join('\n'));
        input.io.stderr(`${headline}\n`);
      }
      return;
    }
    // A record read prints as a record view (lean-output.md, section 1).
    const view = recordView(style, record, viewOptions);
    const next = input.values.quiet === true ? [] : view.next;
    out([...view.lines, ...(link === undefined ? [] : ['', link])].join('\n'));
    if (next.length > 0) {
      const steps = ['', style.bold('Next'), ...next.map((words, at) => `  ${next.length === 1 ? '' : `${at + 1}  `}${style.command(input.command(words))}`)].join('\n');
      // Through a pipe, Next goes to standard error, so standard output carries the record alone.
      if (style.rich) out(steps);
      else input.io.stderr(`${steps}\n`);
    }
    return;
  }

  // Review round 3, C3-n15: a write whose answer is no record still says what it did to which record, as every other write does.
  const written = plan.resource !== undefined && plan.outgoing.method !== 'GET' ? /\/(\d+)$/.exec(plan.outgoing.path)?.[1] : undefined;
  if (written !== undefined && (body === null || body === undefined || body === true || body === '')) {
    out(style.success(`${style.bold(`${inWords(singular(name))} ${written}`)} ${pastTense(plan.outgoing.method)}${org === undefined ? '' : ` in ${org}`}.`));
    return;
  }
  out(style.report({ headline: `${plan.outgoing.method} ${plan.outgoing.path} answered ${status}${org === undefined ? '' : ` in ${org}`}.`, ...(body !== undefined && body !== null ? { rows: [['answer', cell(body)]] } : {}) }));
}

/**
 * The rows of a registry answer, or undefined for a record: the entries of
 * a map whose every value is an object, each with its key first, or the
 * items of an answer that holds one list of objects, such as `{"options":
 * [...]}`. A row keeps its plain values, so a table can show them.
 */
function registryRows(record: Record<string, unknown>): Array<Record<string, unknown>> | undefined {
  const values = Object.values(record);
  if (values.length === 0) return undefined;
  const plain = (row: Record<string, unknown>) => Object.fromEntries(Object.entries(row).filter(([, value]) => value === null || typeof value !== 'object'));
  if (values.length === 1 && Array.isArray(values[0]) && values[0].length > 0 && values[0].every(isObject)) return (values[0] as Array<Record<string, unknown>>).map(plain);
  if (values.length > 1 && values.every((value) => isObject(value))) return Object.entries(record).map(([key, value]) => ({ key, ...plain(value as Record<string, unknown>) }));
  return undefined;
}

/**
 * After a program's delete, the open asks Siren still holds about its
 * transactions (review round 9, C9-n6). Siren answers a program's first delete
 * with the program, now in the trash, and from PR 1188's 4ceacdc60d holds
 * its asks until a restore, and takes no answer for them (review round
 * 10, C10-2). So that delete names the steps Siren's next code gives for
 * the ask's status: the restore and the turn-on, then the answer for an
 * ask a person answers, or the app's own answer for one sent to it
 * (review round 11, R11-1). From 76a3212fa0 Siren refuses a purge while an
 * ask waits, so a purge leaves none to name. Only a program whose answer
 * names an app's incentive is read, so other deletes cost no more reads.
 */
/** True for a listed ask that holds an answer Siren kept, read as {@link holdsHeldAnswer} reads a request. */
function heldRow(row: Record<string, unknown>): boolean {
  const text = (key: string) => (typeof row[key] === 'string' ? (row[key] as string) : null);
  return holdsHeldAnswer({ mode: String(row.mode), status: String(row.status), answeredBy: text('answeredBy'), lastError: text('lastError') });
}

async function deletedProgramAsks(input: CommandInput, run: CommandContext, path: string, answer: unknown, read: (path: string, query: Record<string, string>) => Promise<unknown>): Promise<boolean> {
  const id = /^\/programs\/(\d+)\/?$/.exec(path)?.[1];
  // Siren answers a program's first delete with the program, and only one that paid through an app's incentive has asks.
  if (id === undefined || !isObject(answer) || appIncentiveRef(answer.incentiveType) === undefined) return false;
  const pages = await Promise.all(['pending', 'sent', 'needs_attention'].map((status) => read('/apps/requests', { status, limit: '100' }).catch(() => undefined)));
  const asks = pages
    .flatMap((page) => (isObject(page) && Array.isArray(page.requests) ? page.requests.filter(isObject) : []))
    .filter((row) => row.kind === 'incentiveType' && isObject(row.subject) && awardTransaction({ type: String(row.subject.type), id: String(row.subject.id) })?.program === Number(id));
  if (asks.length === 0) return false;
  const style = styleFor(input.io, 'stdout', {});
  const step = (one: { command?: string; words: string }) => style.next(one.command === undefined ? one.words : `${style.command(unbroken(one.command))} ${one.words}`);
  // A program in a group may not be the one that pays its asks' transactions: the award queue goes on at the program its group
  // order reaches, which only the refusal of an answer or a send names (PR 1188, bc8adf3bd3). So no steps for this one.
  const group = await read(`/programs/${id}`, { fields: 'programGroupId' }).then((row) => (isObject(row) && typeof row.programGroupId === 'number' && row.programGroupId > 0 ? row.programGroupId : undefined)).catch(() => undefined);
  if (group !== undefined) {
    const which = asks.length === 1 ? `its ask ${shortId(String(asks[0]!.id))}'s transaction` : `its ${asks.length} asks' transactions`;
    run.aside(style, style.wrap('', `Program ${id} is in the trash, and it sits in program group ${group}, so Siren may pay ${which} at another program in that group. An answer or a send that can't pay names the program to turn on.`, ''));
    run.hint(style, `${style.command(unbroken(run.command(asks.length === 1 ? `apps requests ${shortId(String(asks[0]!.id))}` : 'apps requests --attention')))} ${asks.length === 1 ? 'shows it' : 'lists the ones that need you'}.`);
    return true;
  }
  if (asks.length === 1) {
    const short = shortId(String(asks[0]!.id));
    const subject = asks[0]!.subject as Record<string, unknown>;
    const transaction = awardTransaction({ type: String(subject.type), id: String(subject.id) })?.transaction;
    // Review round 14, R14-1: an ask that holds an answer Siren kept is sent again, never answered again.
    const held = heldRow(asks[0]!);
    const next = nextFor('trashed', String(asks[0]!.status), held);
    const holds = held ? `keeps the answer its ask ${short} about transaction ${String(transaction)} holds and doesn't apply it` : `holds its ask ${short} about transaction ${String(transaction)} and takes no answer for it`;
    run.aside(style, style.wrap('', `Program ${id} is in the trash, so Siren ${holds}. ${nextSays(next, held)}`, ''));
    for (const one of nextSteps(next, Number(id), short, (words) => run.command(words), undefined, held)) run.aside(style, step(one));
    run.hint(style, `${style.command(unbroken(run.command(`apps requests ${short}`)))} shows it.`);
    return true;
  }
  // Each ask's last step hangs on its status, so the program's steps print once, and the list shows each ask's own.
  const next = nextFor('trashed', 'needs_attention');
  // The fix walk: the line wraps at the terminal's width, as the steps under it do.
  // Review round 14, R14-1: an ask that holds an answer is sent again, and Siren applies it by itself within a few
  // minutes of the turn-on, so the words name both kinds when both wait.
  const heldCount = asks.filter((row) => heldRow(row)).length;
  const then =
    heldCount === 0
      ? 'then answer each one that needs you'
      : heldCount === asks.length
        ? 'and Siren then applies the answers they hold within a few minutes, or send each one again to apply it now'
        : 'then answer each one that needs you, and send again each one that holds an answer, which Siren otherwise applies within a few minutes';
  // Review round 15, R15-n2: with both kinds, the opening holds for each, since Siren holds every one and applies or
  // takes no answer for any while the program is in the trash.
  const holds =
    heldCount === asks.length
      ? `keeps the answers its ${asks.length} asks hold and doesn't apply them`
      : heldCount === 0
        ? `holds its ${asks.length} asks about its transactions and takes no answer for them`
        : `holds its ${asks.length} asks about its transactions. It doesn't apply the ${heldCount === 1 ? 'answer one already holds' : `answers ${heldCount} already hold`}, and takes no answer for the ${asks.length - heldCount === 1 ? 'other' : `other ${asks.length - heldCount}`}`;
  run.aside(style, style.wrap('', `Program ${id} is in the trash, so Siren ${holds}. Restore the program and turn it on, ${then}.`, ''));
  for (const one of programSteps(next, Number(id), (words) => run.command(words))) run.aside(style, step(one));
  run.hint(style, `${style.command(unbroken(run.command('apps requests --attention')))} lists the ones that need you.`);
  return true;
}

/**
 * After a test transaction that asked no app, the command that sends a real transaction on
 * the same visit, which does ask it (review round 5, C5-5). Siren's answer
 * says so by its reason code, `test_sale_asks_no_app`, never by its words.
 * The visit is the opportunity the test transaction's chain names, and the total
 * is the test transaction's value in the currency's own units, as POST /event/sale
 * takes it. When either can't be read, no line prints, so nothing holds a
 * placeholder.
 */
async function realTransactionLine(input: CommandInput, run: CommandContext, sent: unknown, answer: unknown, read: (path: string, query: Record<string, string>) => Promise<unknown>, definitions: () => Promise<CurrencyDefinitions>): Promise<void> {
  if (!isObject(answer) || answer.reason !== 'test_sale_asks_no_app' || !/^\d+$/.test(String(answer.transactionId ?? ''))) return;
  const id = Number(answer.transactionId);
  const chain = await read('/notes/chain', { recordType: 'sale', recordId: String(id) }).catch(() => undefined);
  const transactions = (isObject(chain) && Array.isArray(chain.chains) ? chain.chains : []).filter(isObject).flatMap((one) => (Array.isArray(one.transactions) ? one.transactions.filter(isObject) : []));
  const opportunity = transactions.find((one) => Number(one.id) === id)?.opportunityId;
  if (typeof opportunity !== 'number' && !/^\d+$/.test(String(opportunity ?? ''))) return;
  const value = isObject(sent) ? Number(sent.value) : NaN;
  const code = isObject(sent) && typeof sent.currency === 'string' && sent.currency !== '' ? sent.currency : undefined;
  const definition = resolveCurrencyDefinition(code ?? null, await definitions());
  if (!Number.isSafeInteger(value) || definition === undefined) return;
  const total = toShownAmount(value, definition).toFixed(currencyDecimalPlaces(definition));
  const style = styleFor(input.io, 'stdout', {});
  run.hint(style, 'A real transaction on the same visit asks the app:');
  run.aside(style, `  ${unbroken(input.command(`post /event/sale -d source=siren-cli -d externalId=real-transaction-${id} -d total=${total} -d currency=${definition.code} -d trackingId=${String(opportunity)}`))}`.replace(/ /g, ' '));
}

/** Registries whose path names them for something else. */
const REGISTRY_WORDS: Readonly<Record<string, string>> = { '/programs/incentive-types': 'attribution models (incentiveResolverType)', '/incentives/types': 'incentive types (incentiveType)' };

/** A registry's name from its path: /programs/currency-types is "currency types", /engagements/types "engagement types". */
function registryWords(path: string): string {
  // Review round 5, C5-n1: GET /programs/incentive-types answers the attribution models, the incentiveResolverType
  // values, so its footer names them apart from GET /incentives/types, the ways a program pays.
  const own = REGISTRY_WORDS[path.replace(/\/+$/, '')];
  if (own !== undefined) return own;
  const parts = path.split('/').filter(Boolean);
  const last = (parts.at(-1) ?? 'entries').replace(/-/g, ' ');
  return last === 'types' && parts.length > 1 ? `${singular(parts.at(-2)!).replace(/-/g, ' ')} types` : last;
}

/**
 * What a delete did, in one line, named from Siren's answer (review round
 * 3, C3-10 and C3-12): `Deleted program 31 · Spring.`, and for an app's
 * feature that records still select, which Siren archives, `Archived
 * feature notify-crm (app:44). Program 31 still selects it.`
 */
function deletedWords(record: Record<string, unknown>, what: string, id: unknown): string {
  const feature = isObject(record.feature) ? record.feature : undefined;
  if (feature !== undefined) {
    const named = `feature ${clean(String(feature.key ?? feature.id ?? ''))}${typeof feature.ref === 'string' ? ` (${clean(feature.ref)})` : ''}`;
    if (record.archived !== true && feature.status !== 'archived') return `Deleted ${named}.`;
    const users = Array.isArray(feature.usedBy) ? (feature.usedBy as unknown[]).filter(isObject) : [];
    const records = users.map((use) => `${clean(String(use.record ?? 'record'))} ${clean(String(use.id ?? ''))}`.trim());
    // Review round 8, C8-1: Siren's uses counts open asks with records, so a feature no record selects is kept for its open asks.
    const asks = records.length === 0 && typeof feature.uses === 'number' && feature.uses > 0 ? ' No record selects it, and Siren keeps it while its open asks wait.' : '';
    const listed = records.length === 0 ? asks : ` ${upperFirst(records.length === 1 ? records[0]! : `${records.slice(0, -1).join(', ')} and ${records.at(-1)!}`)} still ${records.length === 1 ? 'selects' : 'select'} it.`;
    return `Archived ${named}.${listed}`;
  }
  const nameKey = ['name', 'fullName', 'nickname', 'email', 'key'].find((key) => typeof record[key] === 'string' && record[key] !== '');
  const shownId = id === undefined || id === null ? '' : ` ${clean(String(id))}`;
  const named = `${what}${shownId}${nameKey === undefined ? '' : ` · ${clean(String(record[nameKey]))}`}`;
  // Review round 13, R13-1: Siren answers a first delete with the record, now in the trash, and only a second delete
  // removes it for good, so the line says which this was.
  if (record.status === 'deleted') return `Moved ${named} to the trash. It isn't deleted for good yet.`;
  // Every-command run, B21: Siren's first delete of an obligation cancels it, and of a personal token revokes it.
  if (record.status === 'cancelled') return `Cancelled ${named}. It isn't deleted for good yet.`;
  if (record.status === 'revoked') return `Revoked ${named}.`;
  return `Deleted ${named}.`;
}

/**
 * True for a record Siren answered a delete with that a second delete
 * removes for good: one in the trash, which it serves with the status
 * `deleted`, and a cancelled obligation (every-command run, B21).
 */
function inTrash(record: Record<string, unknown>): boolean {
  return record.status === 'deleted' || record.status === 'cancelled';
}

function upperFirst(text: string): string {
  return text === '' ? text : `${text[0]!.toUpperCase()}${text.slice(1)}`;
}

function pastTense(method: HttpMethod): string {
  return method === 'POST' ? 'saved' : method === 'DELETE' ? 'deleted' : 'updated';
}

/**
 * Siren's refusal as the three-part error: what was refused, what Siren
 * said, and the command that helps. Its status and code are the detail
 * --verbose shows.
 */
/** The fields a PROGRAM_NOT_READY refusal names in `missing`, such as `engagementTypes.referredSiteVisit.collaboratorGroupId`, or undefined. */
function notReadyFields(data: unknown): string[] | undefined {
  const missing = typeof data === 'object' && data !== null ? (data as { missing?: unknown }).missing : undefined;
  if (!Array.isArray(missing)) return undefined;
  const fields = missing.filter((field): field is string => typeof field === 'string').map((field) => clean(field));
  return fields.length > 0 ? fields : undefined;
}

/**
 * What a 405 says to do (every-command run, B24): the methods this tool
 * knows Siren serves at the path, from openapi.json, or where to look when
 * it knows none.
 */
function methodsWords(method: HttpMethod, path: string): string {
  const served = (['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const).filter((each) => each !== method && (routeOf(each, path) !== undefined || (each === 'DELETE' && deleteRouteOf(path) !== undefined)));
  if (served.length === 0) return `Siren serves no ${method} on ${path}. siren resources lists the routes this tool knows.`;
  return `Siren serves no ${method} on ${path}. Send ${served.length === 1 ? served[0] : `${served.slice(0, -1).join(', ')} or ${served.at(-1)}`} there instead.`;
}

/**
 * The help that lists a write's fields: its record command's, as `programs
 * create --help`, for a raw write too, whose own help lists none
 * (every-command run, B24). Undefined for a read, a delete, or a route no
 * record command writes.
 */
function writeHelp(plan: Pick<Plan, 'outgoing' | 'resource' | 'words'>): string | undefined {
  const reached = plan.resource === undefined ? routeOf(plan.outgoing.method, plan.outgoing.path) : { resource: plan.resource, op: plan.words.slice(plan.resource.name.length + 1) };
  return reached !== undefined && (reached.op === 'create' || reached.op === 'update') ? `${reached.resource.name} ${reached.op} --help` : undefined;
}

export function refusalOf(error: SirenError, plan: Pick<Plan, 'outgoing' | 'resource' | 'words'>, input: Pick<CommandInput, 'command'> & Partial<Pick<CommandInput, 'args' | 'values'>>, org?: string): CliRefusal {
  const { method, path } = plan.outgoing;
  // The line as typed, -d and all, so a hint that offers it again runs as printed (review round 1, C10).
  const again = typedLine(input, plan.words);
  const problems = fieldProblems(error);
  if (problems.length > 0) {
    // A validation failure: what was refused, how many fields, then one row a field (lean output, "Validation failures").
    const op = plan.resource === undefined ? undefined : plan.words.slice(plan.resource.name.length + 1);
    const thing = plan.resource === undefined ? '' : inWords(singular(plan.resource.name));
    const what =
      op === 'create' ? `the new ${thing}` : op === 'update' ? `the change to ${thing} ${clean(decodeURIComponent(path.split('/').filter(Boolean).at(-1) ?? ''))}` : `${method} ${path}`;
    const them = problems.length === 1 ? 'it' : 'them';
    return new CliRefusal(`Siren refused ${what}.`, {
      why: fieldsLine(problems),
      problems,
      problemsAs: 'rows',
      // Only a write's help lists fields, so a read or a delete never says it does (review round 2, C2-21).
      ...(writeHelp(plan) === undefined ? { fixText: `Fix ${them} and run again.` } : { fixLead: `Fix ${them} and run again.`, fix: `siren ${writeHelp(plan)}`, fixWords: 'lists the fields' }),
      detail: [`HTTP status: ${error.statusCode ?? 400}`, ...(error.code === undefined ? [] : [`Error code: ${error.code}`])],
    });
  }
  const status = error.statusCode ?? 0;
  // A program that can't go active or inactive yet: Siren lists the fields it still needs in `missing`, in its setup order.
  const missing = error.code === 'PROGRAM_NOT_READY' ? notReadyFields(error.data) : undefined;
  if (missing !== undefined) {
    const op = plan.resource === undefined ? undefined : plan.words.slice(plan.resource.name.length + 1);
    return new CliRefusal(op === 'create' ? 'Siren refused the new program, since it is not ready to run.' : `Siren refused ${method} ${path}, since the program is not ready to run.`, {
      why: `An active or inactive program needs its setup done. It still needs ${missing.length === 1 ? missing[0]! : `${missing.slice(0, -1).join(', ')} and ${missing.at(-1)!}`}.`,
      fixText: 'Send those fields too, or send -d status=draft, since a draft needs only a name.',
      detail: [`HTTP status: ${status}`, `Error code: ${error.code}`],
    });
  }
  const said = clean(error.message.replace(/^Siren: /, '')).replace(/\.?$/, '.');
  const fields = error instanceof BadRequestError && error.fieldErrors.length > 0 ? ` ${error.fieldErrors.map((field) => `${clean(field.field)}: ${clean(field.message)}`).join(' ')}` : '';
  // A code this SDK doesn't know, as a newer Siren sends, keeps the fields Siren sent with it, such as the requests that hold a delete back.
  // Review round 11, R11-n6: the code as the SDK reads it, from `code` or, failing that, `context.reason`.
  const sent = unknownCodeFields(appErrorCode(error), error.data);
  const why = `Siren answered ${status}${error.code ? ` ${clean(error.code)}` : ''}: ${said}${fields}${sent === undefined ? '' : ` ${sent}`}`;
  // A raw call on a route no generated list reaches, such as get /nope, points to siren resources, never to the same failing call.
  const listed = plan.resource ?? routeOf('GET', `/${path.split('/').filter(Boolean)[0] ?? ''}`)?.resource;
  const list = listed?.ops.list !== undefined ? `${listed.name} list` : 'resources';
  const help = writeHelp(plan) ?? `${plan.words} --help`;
  const typedId = plan.resource !== undefined && input.args?.[0] !== undefined ? input.args[0] : undefined;
  if (status === 404 && typedId !== undefined && plan.resource !== undefined) {
    // A record that isn't there is named the way siren explain names it (review round 1, C16).
    // The transport's own "Request failed with status 404" repeats the headline, so only Siren's own words go under it.
    const generic = /^Request failed with status \d+\.$/.test(said) && fields === '';
    return new CliRefusal(`Siren has no ${inWords(singular(plan.resource.name))} ${clean(typedId)}${org === undefined ? '' : ` in ${org}`}.`, {
      why: generic ? (method === 'GET' ? 'So there is nothing to show.' : 'So nothing was changed.') : why,
      fix: input.command(list),
      fixWords: `to list the ${plan.resource.name.replace(/-/g, ' ')} there`,
      detail: [`HTTP status: ${status}`, ...(error.code === undefined ? [] : [`Error code: ${error.code}`])],
    });
  }
  // Every-command run, B11: a list Siren has no route for is a Siren older or newer than the tool, and the same list fails again.
  if (status === 404 && (plan.words === list || (plan.resource === undefined && listed === undefined))) {
    return new CliRefusal(`Siren has no route at ${method} ${path}.`, {
      why,
      fix: input.command('resources'),
      fixWords: 'to see the records this tool reads and writes',
      detail: [`HTTP status: ${status}`, ...(error.code === undefined ? [] : [`Error code: ${error.code}`])],
    });
  }
  const fix: { fix: string; fixWords: string } | { fixText: string } =
    status === 401
      ? { fix: input.command('login'), fixWords: 'to log in again' }
      : status === 403
        ? { fix: input.command('whoami'), fixWords: 'to see your role' }
        : status === 404
          ? { fix: input.command(list), fixWords: 'to see what is there' }
          : status === 400 || status === 422
            ? { fix: `siren ${help}`, fixWords: 'for the fields it takes' }
            : status === 405
              ? { fixText: methodsWords(method, path) }
              : status >= 500
                ? { fix: input.command(`${again} --dry-run`), fixWords: 'to see what was sent, and try again in a minute' }
                : { fix: input.command(`${again} --dry-run`), fixWords: 'to see what was sent' };
  return new CliRefusal(`Siren refused ${method} ${path}.`, {
    why,
    ...fix,
    detail: [`HTTP status: ${status}`, ...(error.code === undefined ? [] : [`Error code: ${error.code}`])],
  });
}

/*
 * Pipes, both ends (lean output, section 5): --ids prints ids, and --stdin
 * reads them, so one command's list feeds another's bulk change, as
 * `siren conversions list --status pending --ids | siren conversions bulk approve --stdin --yes`.
 */

/** The most ids one bulk request carries. */
const BULK_CHUNK = 1000;

/** The member routes `siren <name> add <id>` sends: the path, and the key each member's id goes under. */
const MEMBER_ADD: Readonly<Record<string, { path: string; key: string; max: number }>> = {
  'collaborator-groups': { path: '/collaborator-groups/{id}/members', key: 'collaboratorId', max: 5000 },
};

const PIPE_OPTIONS: Options = { stdin: { type: 'boolean' }, yes: { type: 'boolean' }, d: OPTIONS.d!, json: OPTIONS.json!, 'dry-run': OPTIONS['dry-run']! };
const PIPE_FLAGS = {
  stdin: ['--stdin', 'Read the ids from standard input, one a line, as --ids prints them'],
  yes: ['--yes', 'Send it without asking'],
  d: ['-d <key=value>', 'Another field the request takes, such as programId=4, repeatable'],
  json: FLAG.json,
  'dry-run': FLAG['dry-run'],
} as const;

/** `siren <name> bulk <action> [ids…]`. */
function bulkSpec(resource: ResourceCommand, bulk: NonNullable<ResourceCommand['bulk']>): { name: string; spec: ResourceSpec } {
  return {
    name: `${resource.name} bulk`,
    spec: {
      usage: `${resource.name} bulk <action> [<id>…] [--stdin] [options]`,
      summary: `Run one action on many ${resource.name} at once: ${orList(bulk.actions)}. Sends POST ${bulk.path}, ${BULK_CHUNK} ids a request.`,
      short: `Run one action on many ${resource.name}`,
      group: 'Records',
      options: PIPE_OPTIONS,
      flags: PIPE_FLAGS,
      examples: [`siren ${resource.name} list --ids | siren ${resource.name} bulk ${bulk.actions[0]} --stdin --yes`],
      positionals: [1, 100000],
      run: (input) => sendBulk(input, resource, bulk),
    },
  };
}

/** `siren <name> add <id> [ids…]`: people into a group. */
function addSpec(resource: ResourceCommand, route: { path: string; key: string; max: number }): { name: string; spec: ResourceSpec } {
  return {
    name: `${resource.name} add`,
    spec: {
      usage: `${resource.name} add <id> [<collaborator id>…] [--stdin] [options]`,
      summary: `Add people to one of the ${resource.name} by their ids, in one request. Sends POST ${route.path}.`,
      short: `Add people to one of the ${resource.name}`,
      group: 'Records',
      options: PIPE_OPTIONS,
      flags: PIPE_FLAGS,
      examples: [`siren collaborators list --ids | siren ${resource.name} add 5 --stdin --yes`],
      positionals: [1, 100000],
      run: (input) => sendAdd(input, resource, route),
    },
  };
}

/** The most members `members` reads, a page of {@link MEMBERS_PAGE} at a time, the most a group takes in one add. */
const MEMBERS_PAGE = 100;

/** `siren <name> members <id>`: who is in a group, by name, from GET /collaborator-groups/{id}/members (round 10). */
function membersSpec(resource: ResourceCommand, route: { path: string; key: string; max: number }): { name: string; spec: ResourceSpec } {
  return {
    name: `${resource.name} members`,
    spec: {
      usage: `${resource.name} members <id> [options]`,
      summary: `List who is in one of the ${resource.name}, by collaborator id, name and email, every page. Sends GET ${route.path}, then reads the people it names.`,
      short: `List who is in one of the ${resource.name}`,
      group: 'Records',
      options: { json: OPTIONS.json!, ids: OPTIONS.ids! },
      flags: { json: ['--json', "Print Siren's member rows as JSON, as {\"items\": [...]}"], ids: ['--ids', 'Print one collaborator id a line and nothing else'] },
      examples: [`siren ${resource.name} members 12`, `siren ${resource.name} members 12 --ids | siren ${resource.name} add 13 --stdin --yes`],
      positionals: [1, 1],
      readsOnly: true,
      run: (input) => listMembers(input, resource, route),
    },
  };
}

async function listMembers(input: CommandInput, resource: ResourceCommand, route: { path: string; key: string; max: number }): Promise<number> {
  const run = contextOf(input);
  const id = input.args[0]!;
  if (!/^\d+$/.test(id)) throw new CliUsageError(`${JSON.stringify(id)} is not a record id. Give the id Siren lists, such as 7.`);
  await run.signedIn();
  const siren = run.siren();
  const members: Array<Record<string, unknown>> = [];
  try {
    for (let page = 1; members.length < route.max; page++) {
      const one = await siren.collaboratorGroups.members.list(Number(id), { page, perPage: MEMBERS_PAGE });
      members.push(...one);
      if (one.length < MEMBERS_PAGE) break;
    }
    // Siren lists no members for a group it doesn't have, so an empty list reads the group to tell the two apart.
    if (members.length === 0) await siren.collaboratorGroups.retrieve(Number(id));
  } catch (error) {
    if (error instanceof SirenError && (error as { statusCode?: number }).statusCode === 404) {
      throw new CliRefusal(`Siren has no ${singular(resource.name).replace(/-/g, ' ')} ${id}.`, { code: 'not_found', why: 'So it has no members to list.', fix: run.command(`${resource.name} list`), fixWords: 'to list them' });
    }
    throw error;
  }
  if (input.values.json === true) {
    run.print(JSON.stringify({ items: withIsoTimes(members) }, null, 2));
    return 0;
  }
  const people = members.map((member) => member[route.key]).filter((one): one is number => typeof one === 'number');
  if (input.values.ids === true) {
    if (people.length > 0) run.print(people.join('\n'));
    return 0;
  }
  const what = `${singular(resource.name).replace(/-/g, ' ')} ${id}`;
  if (people.length === 0) {
    run.print(`Nobody is in ${what}.`);
    return 0;
  }
  // The member rows name each person by id, so a read of those people gives their names, 100 ids a request.
  const named = new Map<number, Record<string, unknown>>();
  for (let at = 0; at < people.length; at += MEMBERS_PAGE) {
    const ids = people.slice(at, at + MEMBERS_PAGE);
    for (const person of await siren.collaborators.list({ id: ids, perPage: MEMBERS_PAGE })) named.set(Number(person.id), person as Record<string, unknown>);
  }
  const style = styleFor(input.io, 'stdout', input.values);
  const rows = people.map((person) => ({ id: person, name: named.get(person)?.fullName ?? named.get(person)?.nickname ?? null, email: named.get(person)?.email ?? null, status: named.get(person)?.status ?? null }));
  run.print(table(style, rows, { keys: ['id', 'name', 'email', 'status'], indent: style.rich }).join('\n'));
  run.hint(style, `${people.length} ${people.length === 1 ? 'person is' : 'people are'} in ${what}.`);
  return 0;
}

/** The ids typed after the command, then those read from standard input with --stdin, each a whole number. */
async function idsOf(input: CommandInput, typed: readonly string[], words: string): Promise<number[]> {
  const piped = input.values.stdin === true ? (await input.io.readStdin()).split(/\s+/) : [];
  const given = [...typed, ...piped].map((id) => id.trim()).filter((id) => id !== '');
  for (const id of given) if (!/^\d+$/.test(id)) throw new CliUsageError(`${JSON.stringify(id)} is not a record id. Give the ids Siren lists, such as 7.`);
  if (given.length === 0) throw new CliUsageError(`Give the ids, or pipe them in with --stdin, as siren ${words.split(' ')[0]} list --ids prints them.`);
  return [...new Set(given.map(Number))];
}

/** A yes for a change to many records: --yes, or a typed yes in a terminal. Standard input that carried ids is no terminal. */
async function confirmMany(input: CommandInput, run: CommandContext, question: string, again: string): Promise<void> {
  if (input.values.yes === true) return;
  if (input.values.stdin === true || !input.io.interactive) {
    throw new CliRefusal('Nothing was sent.', { why: 'A change to many records needs a yes, and there is no terminal to ask in.', fix: run.command(again), fixWords: 'to send it without asking' });
  }
  const typed = (await input.io.prompt(`${question} [y/N] `)).trim().toLowerCase();
  if (typed !== 'y' && typed !== 'yes') throw new CliRefusal('Nothing was sent.', { why: "You didn't answer yes.", fix: run.command(again), fixWords: 'to send it without asking' });
}

/** The -d fields as a body, each read by its type. */
function extraFields(input: CommandInput): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const [key, value] of pairs(input)) setNested(body, key, fieldValue(value));
  return body;
}

/** The line to run again with --yes. */
function againLine(input: CommandInput, words: string, lead: readonly string[], typedIds: readonly string[]): string {
  const ids = input.values.stdin === true ? ' --stdin' : typedIds.length > 0 ? ` ${typedIds.join(' ')}` : '';
  const extra = pairs(input).map(([key, value]) => ` -d ${shellWord(`${key}=${value}`)}`).join('');
  return `${words}${lead.length > 0 ? ` ${lead.join(' ')}` : ''}${ids}${extra} --yes`;
}

/** Prints the requests a --dry-run would send. */
function printDryRun(input: CommandInput, run: CommandContext, bodies: ReadonlyArray<{ path: string; body: Record<string, unknown> }>): void {
  if (input.values.json === true) {
    run.print(JSON.stringify(bodies.map(({ path, body }) => ({ method: 'POST', url: urlOf(run.target.baseUrl, { method: 'POST', path, query: {}, body }), body })), null, 2));
    return;
  }
  const style = styleFor(input.io, 'stdout', {});
  for (const { path, body } of bodies) input.io.stdout(`Would send ${style.bold(`POST ${urlOf(run.target.baseUrl, { method: 'POST', path, query: {}, body })}`)}\n  ${JSON.stringify(body)}\n`);
  // What would go out is the answer, on standard output, and the note beside it is chatter, on standard error (review round 1, C12).
  input.io.stderr('Nothing was sent.\n');
}

function transportOf(input: CommandInput, run: CommandContext) {
  return createHttpTransport({
    accessToken: new CallbackAccessTokenSource(
      () => run.accessToken(),
      () => run.refresh(),
    ),
    httpClient: input.io.httpClient,
    baseUrl: run.target.baseUrl,
  });
}

/** Siren's refusal of a pipe write, as the record commands give it, to throw. A strand guard refusal names each request. */
async function pipeRefusal(error: unknown, input: CommandInput, resource: ResourceCommand, path: string, words: string): Promise<unknown> {
  if (!(error instanceof SirenError) || error.statusCode === undefined) return error;
  const waiting = input.values.json === true ? undefined : waitingOf(error);
  if (waiting !== undefined) return waitingRefusal(contextOf(input), error, waiting, input.command(typedLine(input, words)));
  return refusalOf(error, { outgoing: { method: 'POST', path, query: {}, body: undefined }, resource, words }, input);
}

async function sendBulk(input: CommandInput, resource: ResourceCommand, bulk: NonNullable<ResourceCommand['bulk']>): Promise<number> {
  const run = contextOf(input);
  const [action, ...typed] = input.args as [string, ...string[]];
  const words = `${resource.name} bulk`;
  if (!bulk.actions.includes(action)) throw new CliUsageError(`${words} takes ${orList(bulk.actions)}, and ${JSON.stringify(action)} isn't one.`);
  const ids = await idsOf(input, typed, words);
  const extra = extraFields(input);
  const bodies: Array<{ path: string; body: Record<string, unknown> }> = [];
  for (let at = 0; at < ids.length; at += BULK_CHUNK) bodies.push({ path: bulk.path, body: { action, ids: ids.slice(at, at + BULK_CHUNK), ...extra } });
  if (input.values['dry-run'] === true) {
    printDryRun(input, run, bodies);
    return 0;
  }
  await run.signedIn();
  const many = `${ids.length} ${ids.length === 1 ? inWords(singular(resource.name)) : inWords(resource.name)}`;
  await confirmMany(input, run, `Run ${action} on ${many} in ${orgLabel(run)}?`, againLine(input, words, [action], typed));
  const transport = transportOf(input, run);
  const answers: unknown[] = [];
  let changed: number | undefined = 0;
  for (const { path, body } of bodies) {
    try {
      const answer = await parseJsonBody(await transport.request({ method: 'POST', path, body, retriable: false }));
      answers.push(answer);
      const affected = isObject(answer) && typeof answer.affected === 'number' ? answer.affected : undefined;
      changed = changed === undefined || affected === undefined ? undefined : changed + affected;
    } catch (error) {
      if (answers.length > 0) input.io.stderr(`siren: ${answers.length} of ${bodies.length} requests went through before Siren refused one.\n`);
      throw await pipeRefusal(error, input, resource, path, words);
    }
  }
  if (input.values.json === true) {
    run.print(JSON.stringify(answers, null, 2));
    return 0;
  }
  const requests = bodies.length > 1 ? `, in ${bodies.length} requests` : '';
  run.print(`Siren ran ${action} on ${many}${requests}${changed === undefined ? '.' : `, and ${changed} changed.`}`);
  return 0;
}

async function sendAdd(input: CommandInput, resource: ResourceCommand, route: { path: string; key: string; max: number }): Promise<number> {
  const run = contextOf(input);
  const [id, ...typed] = input.args as [string, ...string[]];
  if (!/^\d+$/.test(id)) throw new CliUsageError(`${JSON.stringify(id)} is not a record id. Give the id Siren lists, such as 7.`);
  const words = `${resource.name} add`;
  const ids = await idsOf(input, typed, 'collaborators add');
  if (ids.length > route.max) throw new CliUsageError(`Siren adds at most ${route.max} people a request, and ${ids.length} were given. Split them, or pipe them in parts.`);
  const path = route.path.replace('{id}', id);
  const body = { members: ids.map((member) => ({ [route.key]: member })), ...extraFields(input) };
  if (input.values['dry-run'] === true) {
    printDryRun(input, run, [{ path, body }]);
    return 0;
  }
  await run.signedIn();
  const what = `${singular(resource.name).replace(/-/g, ' ')} ${id}`;
  await confirmMany(input, run, `Add ${ids.length} ${ids.length === 1 ? 'person' : 'people'} to ${what} in ${orgLabel(run)}?`, againLine(input, words, [id], typed));
  let answer: unknown;
  try {
    answer = await parseJsonBody(await transportOf(input, run).request({ method: 'POST', path, body, retriable: false }));
  } catch (error) {
    throw await pipeRefusal(error, input, resource, path, words);
  }
  if (input.values.json === true) {
    run.print(JSON.stringify(answer, null, 2));
    return 0;
  }
  const added = Array.isArray(answer) ? answer.length : isObject(answer) && Array.isArray(answer.data) ? answer.data.length : undefined;
  if (added === undefined) {
    run.print(`Added ${ids.length} ${ids.length === 1 ? 'person' : 'people'} to ${what}.`);
    return 0;
  }
  const already = ids.length - added;
  run.print(`Added ${added} ${added === 1 ? 'person' : 'people'} to ${what}.${already > 0 ? ` ${already} ${already === 1 ? 'was' : 'were'} in it already.` : ''}`);
  return 0;
}
