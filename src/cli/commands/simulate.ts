import { CallbackAccessTokenSource } from '../../auth/callback-access-token-source';
import { createHttpTransport } from '../../client';
import { NotFoundError, SirenError } from '../../errors';
import { parseJsonBody } from '../../http';
import { contextOf } from '../context';
import type { CommandContext, CommandInput } from '../context';
import { currenciesFor, currencyScale, isoDefinition, moneyText, resolveCurrencyDefinition, toShownAmount, withMoneyText } from '../money';
import type { CurrencyDefinition } from '../money';
import { clean, styleFor, wrapWords } from '../style';
import { CliRefusal, CliUsageError } from '../targets';
import { readJsonObject } from './condition-sets';
import { DEV_TOOLS_WORDS } from '../sandboxes';
import { TestActivityClient, orgLabel, simulationReport } from './trigger-client';

/*
 * `siren simulate`: a scenario run through the organization's own setup
 * that keeps nothing, on Siren's POST /simulations/scenario (Siren PR 1253).
 * It takes Beacon's scenario document, `{recipe?, actions}`, from a file or
 * standard input, or writes one from flags. Design:
 * review/cli-dx/simulate-redesign.md in the run folder.
 *
 * The tool never picks a participant. A transaction needs --referred-by, a
 * --coupon, or --direct for a visit nobody referred, because any default
 * reads as "this person always earns".
 *
 * A Siren without the scenario route gets the older POST /simulations/sale
 * for a referred transaction written from flags, and a clear refusal for anything
 * else.
 */


/**
 * What a Siren that can't simulate needs. No Siren has the developer tools
 * today, so it sends no one to another Siren (review round 4, C4-n12).
 */
const SIMULATE_FIX = `siren simulate needs ${DEV_TOOLS_WORDS.name}. ${DEV_TOOLS_WORDS.ships}`;

/** One `--line`: the fields Siren's sale_triggered takes for a line item. */
interface LineItem {
  name: string;
  description: string;
  type: string;
  quantity: number;
  value: number;
  /** The currency code Siren stores the value in. Without it Siren stores a line with no amount it can read (review round 1, C6). */
  units: string;
  attributes?: Record<string, unknown>;
}

interface Action {
  type: string;
  as: string;
  payload: Record<string, unknown>;
}

/** How many people a --referred-by search reads. */
const SEARCH_PAGE = 25;

/** The refusal when the registry can't be read, so a stored amount or the currency can't be worked out. */
function unreadCurrencies(what: string): CliRefusal {
  return new CliRefusal("The tool can't read this organization's currencies.", {
    why: `Siren answered no currency registry, so the tool can't tell ${what}, and won't guess.`,
    fixText: 'Give each --line its currency, such as currency=USD price=2500 for $25.00, or try again in a moment.',
  });
}

const LINE_KEYS = ['name', 'sku', 'type', 'qty', 'price', 'category', 'currency'];

/** The currency a --line names with currency=, upper-cased, or undefined. */
function lineCurrency(text: string): string | undefined {
  const given = linePairs(text).find(([key]) => key === 'currency')?.[1];
  return given === undefined || given.trim() === '' ? undefined : given.trim().toUpperCase();
}

/** `sku=TEE name="Tee shirt" qty=2 price=2500` as its key and value pairs. */
function linePairs(text: string): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  const rest = text.replace(/([A-Za-z]+)=("([^"]*)"|'([^']*)'|(\S+))/g, (_whole, key: string, _value, double?: string, single?: string, bare?: string) => {
    pairs.push([key, double ?? single ?? bare ?? '']);
    return '';
  });
  if (rest.trim() !== '') throw new CliUsageError(`--line takes key=value pairs, such as "sku=TEE qty=2 price=2500", and ${JSON.stringify(rest.trim())} isn't one.`);
  return pairs;
}

/**
 * A --line as a line item. `price` is a whole number in the currency's
 * smallest unit, as Siren stores it: 2500 is $25.00 (Alex, 2026-11-27:
 * "currency int is always the smallest unit"). The line's currency is its
 * own, or `definition`'s.
 */
function lineOf(text: string, definition: CurrencyDefinition | undefined): LineItem {
  const fields = new Map<string, string>();
  for (const [key, value] of linePairs(text)) {
    if (!LINE_KEYS.includes(key)) throw new CliUsageError(`--line takes ${LINE_KEYS.join(', ')}, and ${key} isn't one.`);
    fields.set(key, value);
  }
  const quantity = fields.get('qty') ?? '1';
  if (!/^[1-9]\d*$/.test(quantity)) throw new CliUsageError(`qty takes a whole number of 1 or more, and ${JSON.stringify(quantity)} isn't one.`);
  const price = fields.get('price');
  if (price === undefined) throw new CliUsageError("A --line needs a price in the currency's smallest unit, such as price=2500 for $25.00.");
  if (!/^\d+$/.test(price)) throw new CliUsageError(`price takes a whole number in the currency's smallest unit, such as 2500 for $25.00, and ${JSON.stringify(price)} isn't one.`);
  const name = fields.get('name') ?? fields.get('sku') ?? 'Item';
  const attributes: Record<string, unknown> = {};
  if (fields.has('sku')) attributes.sku = fields.get('sku');
  if (fields.has('category')) attributes.categories = [fields.get('category')];
  return {
    name,
    description: name,
    type: fields.get('type') ?? 'product',
    quantity: Number(quantity),
    value: Number(price),
    units: lineCurrency(text) ?? definition?.code ?? '',
    ...(Object.keys(attributes).length > 0 ? { attributes } : {}),
  };
}

function texts(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : typeof value === 'string' ? [value] : [];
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

type Transport = ReturnType<typeof transportOf>;

/** The organization's currencies, read once an hour, or undefined. */
async function currencies(input: CommandInput, run: CommandContext, transport: Transport): Promise<CurrencyDefinition[] | undefined> {
  return currenciesFor(input.io.configDir, `${run.target.baseUrl} ${run.current().orgId}`, input.io.now(), async () => parseJsonBody(await transport.request({ method: 'GET', path: '/registries/currencies', retriable: true })));
}

/** The export key of the collaborator --referred-by names: an id, a key, or an email or name Siren finds once. */
async function collaboratorKey(given: string, signIn: () => Promise<Transport>): Promise<string> {
  if (/^\d+$/.test(given)) return `collaborator_${given}`;
  if (/^collaborator_\d+$/.test(given)) return given;
  const transport = await signIn();
  const body = await parseJsonBody(await transport.request({ method: 'GET', path: '/collaborators', query: { s: given, number: String(SEARCH_PAGE) }, retriable: true }));
  const items = (Array.isArray(body) ? body : typeof body === 'object' && body !== null && Array.isArray((body as { items?: unknown }).items) ? (body as { items: unknown[] }).items : []) as Array<Record<string, unknown>>;
  const wanted = given.trim().toLowerCase();
  const same = (value: unknown) => typeof value === 'string' && value.trim().toLowerCase() === wanted;
  // An email names one person. A name can name several, and a full page may hide another, so either asks for an email or id.
  const byEmail = items.filter((item) => same(item.email));
  if (byEmail.length === 1) return `collaborator_${clean(String(byEmail[0]!.id))}`;
  const found = items.filter((item) => same(item.fullName) || same(item.nickname) || same(item.name));
  if (found.length === 0) throw new CliRefusal(`No collaborator matches ${clean(given)}.`, { why: '--referred-by takes an id, an export key such as collaborator_12, or an email or name that names one person.', fixText: 'Check the spelling, or give the id siren collaborators list shows.' });
  if (found.length > 1 || items.length >= SEARCH_PAGE) {
    const why = found.length > 1 ? `${found.length} collaborators are named ${clean(given)}: ${found.map((item) => clean(String(item.id))).join(', ')}.` : `Siren found ${SEARCH_PAGE} or more people for ${clean(given)}, so another may have the same name.`;
    throw new CliRefusal(`${clean(given)} may not name one person.`, { why, fixText: 'Give their email or id with --referred-by.' });
  }
  return `collaborator_${clean(String(found[0]!.id))}`;
}

/**
 * The one currency every active program `collaboratorId` is enrolled in pays,
 * or undefined when they pay several, none is found, or a read fails. A line
 * that names no currency takes it, so a transaction is in the currency the programs
 * pay and Siren doesn't hold its obligation as foreign currency (review round 2,
 * C2-7). Reads GET /collaborator-programs and GET /programs once each.
 */
async function reachedCurrency(transport: Transport, collaboratorId: string): Promise<string | undefined> {
  const items = (body: unknown) => list(Array.isArray(body) ? body : typeof body === 'object' && body !== null ? (body as { items?: unknown }).items : undefined);
  try {
    const enrolled = items(await parseJsonBody(await transport.request({ method: 'GET', path: '/collaborator-programs', query: { collaboratorId, orderBy: 'programId', number: '100' }, retriable: true })));
    const ids = new Set(enrolled.filter((row) => String(row.collaboratorId) === collaboratorId).map((row) => String(row.programId)));
    if (ids.size === 0) return undefined;
    const programs = items(await parseJsonBody(await transport.request({ method: 'GET', path: '/programs', query: { number: '100', fields: 'id,units,status' }, retriable: true })));
    const codes = new Set(programs.filter((program) => ids.has(String(program.id)) && program.status === 'active' && typeof program.units === 'string' && program.units !== '').map((program) => String(program.units).toUpperCase()));
    return codes.size === 1 ? [...codes][0] : undefined;
  } catch {
    return undefined;
  }
}

/** What the flags wrote, and whether the older transaction route could run it. */
interface Written {
  document: { actions: Action[] };
  /** The collaborator id and total of a plain referred transaction, which the older route can run. */
  plainTransaction?: { collaboratorId: number; total: number; definition: CurrencyDefinition | undefined };
}

/**
 * The scenario the flags describe, or `CliRefusal` when they name nobody.
 * `keyOf`, when given, names the referrer first, such as a collaborator a
 * plan's recipe makes, by its key in the recipe.
 */
async function writeScenario(
  input: CommandInput,
  signIn: () => Promise<Transport>,
  currencyOf: (code: string | undefined) => Promise<CurrencyDefinition | undefined>,
  keyOf?: (given: string) => string | undefined,
): Promise<Written> {
  const { values } = input;
  const referredBy = typeof values['referred-by'] === 'string' ? values['referred-by'] : undefined;
  const coupon = typeof values.coupon === 'string' ? values.coupon : undefined;
  const close = typeof values.close === 'string' ? values.close : undefined;
  const direct = values.direct === true;
  const lines = texts(values.line);
  if (referredBy !== undefined && direct) throw new CliUsageError('Give --referred-by or --direct, not both.');
  // Read every line first, so a typo is named before anything is sent.
  for (const line of lines) lineOf(line, undefined);
  const named = referredBy !== undefined || coupon !== undefined || direct;
  if (lines.length === 0 && named) throw new CliUsageError('Describe the transaction with --line, such as --line "sku=TEE qty=2 price=2500".');
  if (lines.length > 0 && !named) {
    throw new CliRefusal("Can't simulate a transaction nobody referred.", {
      why: 'The tool never picks a collaborator, since any default reads as the one who always earns.',
      fixText: 'Name who referred it with --referred-by <id or email>, add the --coupon they gave, or pass --direct for a transaction nobody referred.',
    });
  }
  if (lines.length === 0 && close === undefined) {
    throw new CliUsageError('Give a scenario file, or describe a transaction with --referred-by and --line, or close a distributor with --close <id>.');
  }

  const actions: Action[] = [];
  let collaborator: string | undefined;
  let items: LineItem[] = [];
  let definition: CurrencyDefinition | undefined;
  if (lines.length > 0) {
    collaborator = referredBy === undefined ? undefined : (keyOf?.(referredBy) ?? (await collaboratorKey(referredBy, signIn)));
    const live = collaborator?.startsWith('collaborator_') === true;
    // Each line carries its currency. A line that names none takes the one the referrer's programs pay, when they
    // all pay one (review round 2, C2-7), else the organization's, read from its registry.
    const definitions = new Map<string, CurrencyDefinition>();
    const bare = lines.some((line) => lineCurrency(line) === undefined);
    const reached = bare && live ? await reachedCurrency(await signIn(), collaborator!.slice('collaborator_'.length)) : undefined;
    if (bare) {
      const found = await currencyOf(reached);
      if (found === undefined) throw unreadCurrencies(reached === undefined ? "the organization's currency" : `how many decimal places ${reached} has`);
      definitions.set('', found);
    }
    items = lines.map((line) => lineOf(line, definitions.get('')));
    const coded = lines.map(lineCurrency).find((code) => code !== undefined);
    definition = definitions.get('') ?? isoDefinition(coded);
    actions.push({ type: 'site_visited', as: 'visit', payload: collaborator === undefined ? {} : { collaborator } });
    if (coupon !== undefined) actions.push({ type: 'coupon_used', as: 'coupon', payload: { code: coupon, opportunity: '@visit' } });
    actions.push({ type: 'sale_triggered', as: 'sale', payload: { opportunity: '@visit', source: 'simulation', lineItems: items } });
  }
  if (close !== undefined) {
    if (!/^(?:distributor_)?\d+$/.test(close)) throw new CliUsageError(`--close takes a distributor's id or export key, such as 5 or distributor_5, and ${JSON.stringify(close)} isn't one.`);
    actions.push({ type: 'distribution_completed', as: 'close', payload: { distributorKey: close.startsWith('distributor_') ? close : `distributor_${close}` } });
  }
  const plain = collaborator?.startsWith('collaborator_') === true && coupon === undefined && close === undefined;
  return {
    document: { actions },
    ...(plain ? { plainTransaction: { collaboratorId: Number(collaborator!.slice('collaborator_'.length)), total: items.reduce((sum, item) => sum + item.value * item.quantity, 0), definition } } : {}),
  };
}

/** The flags `siren simulate` writes a scenario from, which `siren plan simulate` takes too. */
export const SCENARIO_FLAGS = ['referred-by', 'coupon', 'close', 'line', 'direct'] as const;

/**
 * For `siren plan simulate`: the scenario the flags write, or the one in
 * `given`, with the organization's currencies read at most once for the
 * report. `keyOf` names a referrer by its key in the plan's recipe first.
 */
export async function scenarioFor(
  input: CommandInput,
  run: CommandContext,
  given: string | undefined,
  keyOf: (given: string) => string | undefined,
): Promise<{ document: Record<string, unknown>; registry: () => Promise<CurrencyDefinition[] | undefined> }> {
  let transport: Transport | undefined;
  const signIn = async () => {
    if (transport === undefined) {
      await run.signedIn();
      transport = transportOf(input, run);
    }
    return transport;
  };
  let definitions: CurrencyDefinition[] | undefined;
  let read = false;
  const registry = async () => {
    if (!read) {
      definitions = await currencies(input, run, await signIn());
      read = true;
    }
    return definitions;
  };
  if (given !== undefined) {
    if (SCENARIO_FLAGS.some((flag) => input.values[flag] !== undefined)) throw new CliUsageError('Give a scenario file or flags that write one, not both. --print-scenario shows what the flags write.');
    return { document: await readJsonObject(input, given, 'a scenario', 'actions, a list'), registry };
  }
  const written = await writeScenario(input, signIn, async (code) => resolveCurrencyDefinition(code ?? null, await registry()), keyOf);
  return { document: written.document, registry };
}

/**
 * `siren simulate [<scenario.json|->]`: runs the scenario, undoes every
 * write, and prints the transaction, conversions, obligations, why and what
 * was skipped. It changes nothing, so a live organization serves it
 * without `--live`.
 */
export async function simulate(input: CommandInput): Promise<number> {
  const { values, io } = input;
  if (values.money !== undefined && values.money !== 'formatted' && values.money !== 'raw') throw new CliUsageError('--money takes formatted or raw.');
  const run = contextOf(input);
  const given = input.args[0];
  const flagged = SCENARIO_FLAGS.some((flag) => values[flag] !== undefined);
  if (given !== undefined && flagged) throw new CliUsageError('Give a scenario file or flags that write one, not both. --print-scenario shows what the flags write.');

  let transport: Transport | undefined;
  const signIn = async () => {
    if (transport === undefined) {
      await run.signedIn();
      transport = transportOf(input, run);
    }
    return transport;
  };
  let definitions: CurrencyDefinition[] | undefined;
  let read = false;
  const registry = async () => {
    if (!read) {
      definitions = await currencies(input, run, await signIn());
      read = true;
    }
    return definitions;
  };

  const written = given === undefined ? await writeScenario(input, signIn, async (code) => resolveCurrencyDefinition(code ?? null, await registry())) : undefined;
  const document = written?.document ?? (await readJsonObject(input, given!, 'a scenario', 'actions, a list, and a recipe if you want one'));
  if (values['print-scenario'] === true) {
    io.stdout(`${JSON.stringify(document, null, 2)}\n`);
    return 0;
  }

  const http = await signIn();
  let result: Record<string, unknown>;
  try {
    // A 422 carries the whole result with each recipe problem in validation.errors, so it is an answer to print.
    result = (await parseJsonBody(await http.request({ method: 'POST', path: '/simulations/scenario', body: document, retriable: false, answers: [422] }))) as Record<string, unknown>;
  } catch (error) {
    const missing = error instanceof NotFoundError && /^(?:siren: )?not found\.?$/i.test(error.message.trim());
    if (missing && written?.plainTransaction !== undefined) return olderTransaction(input, run, written.plainTransaction, async () => resolveCurrencyDefinition(null, await registry()));
    if (missing) {
      // Review round 3, C3-8: the tool can't tell from here whether the older route is there, so it promises neither.
      // Review round 4, C4-n12: the older transaction simulation already had its turn above, so the refusal sends no one to it.
      throw new CliRefusal("This Siren can't simulate transactions.", {
        why: 'It answers no /simulations/scenario route, so nothing ran.',
        fixText: SIMULATE_FIX,
      });
    }
    if (error instanceof SirenError && error.statusCode !== undefined) {
      throw new CliRefusal(error.statusCode === 501 ? "This Siren can't simulate here." : 'Siren refused the scenario.', {
        why: clean(error.message.replace(/^Siren: /, '')),
        fixText: error.statusCode === 501 ? 'Simulate on Siren Cloud, which undoes the run.' : 'Fix the scenario, then run it again. --print-scenario shows what the flags write.',
        detail: [`HTTP status: ${error.statusCode}`],
      });
    }
    throw error;
  }

  const invalid = ((result.validation ?? {}) as { valid?: unknown }).valid === false;
  const refused = list(result.actions)
    .map((action, at) => ({ action, at }))
    .filter(({ action }) => typeof action.error === 'string');
  const failed = invalid || refused.length > 0;
  if (values.json === true) {
    // Siren's integers stay as they are, each with its currency and money text beside it (Alex, 2026-11-27, Journal 34604).
    io.stdout(`${JSON.stringify(values.money === 'raw' || !holdsMoneyIn(result) ? result : scenarioJson(result, await registry()), null, 2)}\n`);
    if (!failed) return 0;
    // Review round 2, C2-24: with --json the failure goes to standard error, as every other failure does.
    const first = refused[0];
    throw new CliRefusal(first === undefined ? 'Siren refused the recipe in the scenario.' : `Siren refused action ${first.at + 1}, ${clean(String(first.action.label ?? ''))} (${clean(String(first.action.type ?? ''))}).`, {
      why: first === undefined ? 'validation.errors in the JSON names each problem.' : clean(String(first.action.error)),
      fixText: 'Fix the scenario, then run it again. Nothing was written.',
    });
  }
  // Review round 2, C2-8: wrap at the terminal's own width, and never through a pipe.
  const width = io.stdoutTty === true ? styleFor(io, 'stdout', {}).width : undefined;
  const report = scenarioReport(orgLabel(run), result, holdsMoneyIn(result) ? await registry() : undefined, width, values.money !== 'raw');
  io.stdout(`${report.join('\n')}\n`);
  return failed ? 1 : 0;
}

/** A referred transaction on a Siren with only the older route: one total, through POST /simulations/sale. */
async function olderTransaction(input: CommandInput, run: CommandContext, transaction: NonNullable<Written['plainTransaction']>, currencyOf: () => Promise<CurrencyDefinition | undefined>): Promise<number> {
  // The older route takes the total as decimal text, so the tool shifts the smallest unit by the currency's scale.
  const definition = transaction.definition ?? (await currencyOf());
  if (definition === undefined) throw unreadCurrencies('the total');
  const amount = toShownAmount(transaction.total, definition).toFixed(currencyScale(definition));
  let answer: Awaited<ReturnType<TestActivityClient['simulate']>>;
  try {
    answer = await new TestActivityClient(run).simulate({ collaboratorId: transaction.collaboratorId, amount });
  } catch (error) {
    // Review round 3, C3-8: Siren PR 1188's preview has neither route, as no Siren on main does yet, so the refusal says so in one line.
    if (error instanceof NotFoundError) {
      throw new CliRefusal("This Siren can't simulate transactions.", {
        why: 'It answers neither /simulations/scenario nor the older /simulations/sale, so nothing ran.',
        fixText: SIMULATE_FIX,
      });
    }
    throw error;
  }
  // The notice comes once the older route answers, wrapped in a terminal (review round 3, C3-8).
  const notice = 'This Siren has no scenario simulation, so this is its older transaction simulation: one total, with no line items.';
  const err = styleFor(input.io, 'stderr', {});
  input.io.stderr(err.rich ? `${err.wrap('› ', notice)}\n` : `siren: ${notice}\n`);
  if (input.values.json === true) input.io.stdout(`${JSON.stringify(answer, null, 2)}\n`);
  else input.io.stdout(simulationReport(styleFor(input.io, 'stdout', {}), run, answer));
  return 0;
}

function list(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null && !Array.isArray(item)) : [];
}

function holdsMoneyIn(result: Record<string, unknown>): boolean {
  const ledgers = (result.ledgers ?? {}) as Record<string, unknown>;
  return list(ledgers.transactions).length > 0 || list(ledgers.obligations).length > 0 || list(result.distributions).length > 0;
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

function and(parts: readonly string[]): string {
  return parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
}

/** Siren's code as words: `awaiting_conversion_approval` as `awaiting conversion approval`. */
function words(code: unknown): string {
  return clean(String(code ?? '')).replace(/[_-]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().trim();
}

function userWords(value: unknown): string {
  return String(value ?? '').replace(/\bsales\b/gi, 'transactions').replace(/\bsale\b/gi, 'transaction').replace(/\brewards\b/gi, 'obligations').replace(/\breward\b/gi, 'obligation');
}

function capital(text: string): string {
  return text === '' ? text : `${text[0]!.toUpperCase()}${text.slice(1)}`;
}

/** Rows whose columns line up, two spaces apart, the last column as long as it is. */
function aligned(rows: ReadonlyArray<readonly string[]>, indent = '  '): string[] {
  const widths: number[] = [];
  for (const row of rows) row.slice(0, -1).forEach((cell, at) => (widths[at] = Math.max(widths[at] ?? 0, [...cell].length)));
  return rows.map((row) => `${indent}${row.map((cell, at) => (at < row.length - 1 ? cell.padEnd(widths[at]!) : cell)).join('  ')}`.trimEnd());
}

/** A number Siren sent, or undefined. */
function amountOf(value: unknown): number | undefined {
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
  return Number.isFinite(number) ? number : undefined;
}

/** `name (type id)`, the way explain names a record, so piped output carries every id (review round 2, C2-3). */
function named(name: unknown, type: string, id: unknown): string {
  const words = clean(String(name ?? '')).trim();
  const key = id === null || id === undefined || id === '' ? '' : `${type} ${clean(String(id))}`;
  if (words === '') return key === '' ? `a ${type}` : key;
  return key === '' ? words : `${words} (${key})`;
}

/** Each line item Siren kept for the run, by id: records.transactionDetails holds the amount even when the ledger line shows `{}`. */
function detailsOf(result: Record<string, unknown>): Map<string, Record<string, unknown>> {
  const records = (result.records ?? {}) as Record<string, unknown>;
  return new Map(list(records.transactionDetails).map((detail) => [String(detail.id), detail]));
}

/**
 * The result for --json (review round 2, C2-6). A ledger line whose `value`
 * Siren sent as `{}` takes its amount from records.transactionDetails, or
 * loses the field when Siren kept none, so no amount is an empty object.
 * Each program's baseAmount and each counted line's lineTotal gets the
 * transaction's currency and its money text, and a distribution's amounts get
 * theirs, so no amount stands without its currency. Every other field is
 * Siren's own.
 */
export function scenarioJson(result: Record<string, unknown>, definitions: CurrencyDefinition[] | undefined): Record<string, unknown> {
  const details = detailsOf(result);
  const text = (amount: unknown, units: unknown) => moneyText(amount, typeof units === 'string' ? units : null, definitions);
  const paired = (row: Record<string, unknown>, key: string, units: unknown): Record<string, unknown> => {
    if (amountOf(row[key]) === undefined || typeof units !== 'string' || units === '') return row;
    const formatted = text(row[key], units);
    return { ...row, units: row.units ?? units, ...(formatted === undefined ? {} : { [`${key}Formatted`]: formatted }) };
  };
  const ledgers = (result.ledgers ?? {}) as Record<string, unknown>;
  const transactions = list(ledgers.transactions).map((transaction) => {
    const lineItems = list(transaction.lineItems).map((item) => {
      if (amountOf(item.value) !== undefined) return item;
      const detail = details.get(String(item.id));
      const { value: _empty, ...rest } = item;
      if (detail === undefined || amountOf(detail.value) === undefined) return rest;
      const units = typeof item.units === 'string' && item.units !== '' ? item.units : detail.units;
      return { ...rest, value: amountOf(detail.value), units };
    });
    const units = lineItems.find((item) => typeof item.units === 'string' && item.units !== '')?.units;
    const programs = list(transaction.programs).map((program) => ({ ...paired(program, 'baseAmount', units), lines: list(program.lines).map((line) => paired(line, 'lineTotal', units)) }));
    return { ...transaction, lineItems, programs };
  });
  const distributions = list(result.distributions).map((distribution) => {
    const units = distribution.units;
    let out: Record<string, unknown> = { ...distribution };
    for (const key of ['allocated', 'unallocated']) {
      const formatted = text(distribution[key], units);
      if (formatted !== undefined) out = { ...out, [`${key}Formatted`]: formatted };
    }
    const pot = distribution.pot;
    if (typeof pot === 'object' && pot !== null && !Array.isArray(pot)) out = { ...out, pot: { ...(pot as Record<string, unknown>), units: (pot as Record<string, unknown>).units ?? units } };
    out = { ...out, recipients: list(distribution.recipients).map((recipient) => ({ ...recipient, units: recipient.units ?? units })) };
    return out;
  });
  const shaped = {
    ...result,
    ...(result.ledgers === undefined ? {} : { ledgers: { ...ledgers, transactions } }),
    ...(result.distributions === undefined ? {} : { distributions }),
  };
  return moneyObjects(withMoneyText(shaped, definitions)) as Record<string, unknown>;
}

/** Formats every money field for JSON as its stored integer, currency and display text. */
function moneyObjects(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(moneyObjects);
  if (typeof value !== 'object' || value === null) return value;
  const row = value as Record<string, unknown>;
  const out = Object.fromEntries(Object.entries(row).map(([key, member]) => [key, moneyObjects(member)]));
  for (const [key, display] of Object.entries(row)) {
    if (!key.endsWith('Formatted') || typeof display !== 'string') continue;
    const amountKey = key.slice(0, -'Formatted'.length);
    const amount = row[amountKey];
    const currency = row.units ?? row.currency ?? row.awardType;
    if (typeof amount !== 'number' || typeof currency !== 'string') continue;
    delete out[key];
    out[amountKey] = { amount, currency, display };
  }
  return out;
}

/** The run as Siren's screens say it: transaction, conversions, obligations, why, skipped, distributions, failures. */
export function scenarioReport(org: string, result: Record<string, unknown>, definitions: CurrencyDefinition[] | undefined, width?: number, formatted = true): string[] {
  // Text wrapped to the terminal under `indent`, or kept whole through a pipe (review round 2, C2-8).
  const wrapped = (text: string, indent = '  '): string[] => (width === undefined ? [`${indent}${clean(text)}`] : wrapWords(clean(text), Math.max(20, width - indent.length)).map((line) => `${indent}${line}`));
  const ledgers = (result.ledgers ?? {}) as Record<string, unknown>;
  const transactions = list(ledgers.transactions);
  const conversions = list(ledgers.conversions);
  const obligations = list(ledgers.obligations);
  const distributions = list(result.distributions);
  const money = (amount: unknown, units: unknown) => (formatted ? moneyText(amount, typeof units === 'string' ? units : null, definitions) : undefined) ?? clean(String(amount ?? ''));
  const lines: string[] = [];

  // The ledger shows a line's amount as `{}`. records.transactionDetails holds it (review round 2, C2-6), and a program's
  // counted line total stands in when Siren kept no detail either (review round 1, C6).
  const details = detailsOf(result);
  const counted = new Map<string, number>();
  for (const transaction of transactions) {
    for (const program of list(transaction.programs)) {
      for (const line of list(program.lines)) if (typeof line.lineTotal === 'number' && !counted.has(String(line.lineItemId))) counted.set(String(line.lineItemId), line.lineTotal);
    }
  }
  const lineTotal = (item: Record<string, unknown>): number | undefined => {
    const quantity = Number(item.quantity ?? 1);
    const each = amountOf(item.value) ?? amountOf(details.get(String(item.id))?.value);
    if (each !== undefined && Number.isFinite(quantity)) return each * quantity;
    return counted.get(String(item.id));
  };
  const unitsOf = (items: Array<Record<string, unknown>>) =>
    items.find((item) => typeof item.units === 'string' && item.units !== '')?.units ?? items.map((item) => details.get(String(item.id))?.units).find((units) => typeof units === 'string' && units !== '');
  const shown = (amount: number | undefined, units: unknown) => (amount === undefined ? 'an amount Siren left out' : money(amount, units));

  if (transactions.length > 0) {
    const items = transactions.flatMap((transaction) => list(transaction.lineItems));
    const units = unitsOf(items);
    const totals = items.map(lineTotal);
    const known = totals.every((total) => total !== undefined);
    const total = totals.reduce<number>((sum, one) => sum + (one ?? 0), 0);
    const amount = known ? money(total, units) : 'transaction';
    const transaction = transactions.length === 1 ? (known ? `A ${amount} transaction` : 'A transaction') : `${transactions.length} transactions${known ? ` of ${amount} in all` : ''}`;
    const made = and([plural(transactions.length, 'transaction'), plural(conversions.length, 'conversion'), plural(obligations.length, 'obligation')]);
    lines.push(...wrapped(`${transaction} in ${org}, would make ${made}.`, ''));
  } else if (distributions.length === 0) {
    lines.push(...wrapped(`The scenario would make nothing in ${org}.`, ''));
  }

  for (const transaction of transactions) {
    // Siren undoes the run, so this id names a transaction that no longer exists.
    lines.push('', `Transaction ${clean(String(transaction.id ?? ''))} (simulated, not kept)`);
    const units = unitsOf(list(transaction.lineItems));
    lines.push(
      ...aligned(
        list(transaction.lineItems).map((item) => {
          const quantity = Number(item.quantity ?? 1);
          const whole = lineTotal(item);
          const each = whole === undefined || !Number.isFinite(quantity) || quantity === 0 ? undefined : whole / quantity;
          const itemUnits = typeof item.units === 'string' && item.units !== '' ? item.units : units;
          return [clean(String(item.name ?? 'Item')), `${Number.isFinite(quantity) ? quantity : 1} x ${shown(each, itemUnits)}`, shown(whole, itemUnits)];
        }),
      ),
    );
    for (const program of list(transaction.programs)) {
      const rate = program.percent === null || program.percent === undefined ? '' : `, at ${clean(String(program.percent))}%`;
      const base = typeof program.baseAmount === 'number' ? program.baseAmount : Number(program.baseAmount);
      lines.push(...wrapped(`${named(program.programName ?? 'A program', 'program', program.programId)} counted ${shown(Number.isFinite(base) ? base : undefined, units)} of it${rate}.`));
      for (const line of list(program.lines)) {
        if (line.counted === true) continue;
        lines.push(...wrapped(`${clean(String(line.name ?? 'A line'))}: ${clean(String(line.message ?? words(line.reason)))}`, '    '));
      }
    }
  }

  // Each row leads with the record's id and names each person and program with theirs (review round 2, C2-3).
  if (conversions.length > 0) {
    lines.push('', 'Conversions');
    lines.push(...aligned(conversions.map((conversion) => [clean(String(conversion.id ?? '')), conversion.collaboratorId == null && conversion.collaboratorName == null ? 'Nobody' : named(conversion.collaboratorName, 'collaborator', conversion.collaboratorId), named(conversion.programName, 'program', conversion.programId), capital(words(conversion.status))])));
  }
  if (obligations.length > 0) {
    lines.push('', 'Obligations');
    lines.push(
      ...aligned(
        obligations.map((obligation) => {
          const state = capital(words(obligation.status));
          const hold = obligation.holdReason ? `, held: ${words(obligation.holdReason)}` : '';
          // Only an approved obligation is owed. A draft is an obligation for someone, not yet owed (review round 2, C2-7).
          const whom = named(obligation.collaboratorName ?? 'nobody', 'collaborator', obligation.collaboratorId);
          return [clean(String(obligation.id ?? '')), money(obligation.value, obligation.awardType ?? obligation.units), obligation.status === 'approved' ? `owed to ${whom}` : `for ${whom}`, `${state}${hold}`];
        }),
      ),
    );
    // Review round 2, C2-7: Siren holds an obligation whose program pays another currency than the transaction, and doesn't convert.
    const transactionUnits = unitsOf(transactions.flatMap((transaction) => list(transaction.lineItems)));
    for (const obligation of obligations.filter((one) => one.holdReason === 'foreign_currency')) {
      const pays = String(obligation.units ?? obligation.awardType ?? '');
      const transaction = typeof transactionUnits === 'string' && transactionUnits !== '' ? `the transaction is in ${clean(transactionUnits)}` : 'the transaction is in another currency';
      lines.push(...wrapped(`Siren holds the obligation for ${named(obligation.collaboratorName, 'collaborator', obligation.collaboratorId)}, because ${transaction} and ${named(obligation.programName, 'program', obligation.programId)} pays ${clean(pays)}, and Siren doesn't convert currencies. Add currency=${clean(pays)} to each --line to simulate a transaction in ${clean(pays)}.`));
    }
  }

  for (const distribution of distributions) {
    const name = named(distribution.distributorName, 'distributor', distribution.distributorId);
    const pot = (distribution.pot ?? {}) as Record<string, unknown>;
    const units = distribution.units;
    lines.push('');
    if (distribution.closed === true) {
      lines.push(...wrapped(`Closing ${name} would pay out ${money(distribution.allocated ?? 0, units)} of a ${money(pot.value ?? 0, units)} pot.`, ''));
    } else {
      lines.push(...wrapped(`${name}'s open period, as it stands with this scenario's activity:`, ''));
    }
    lines.push(
      ...aligned(
        list(distribution.recipients).map((recipient) => {
          const outcome = recipient.outcome === 'nothing' ? `nothing: ${clean(String(recipient.message ?? words(recipient.reason)))}` : clean(String(recipient.outcome ?? ''));
          const who = named(recipient.collaboratorName, 'collaborator', recipient.collaboratorId);
          return recipient.outcome === 'nothing' ? [who, outcome] : [who, money(recipient.amount, units), outcome];
        }),
      ).flatMap((line) => (width === undefined || [...line].length <= width ? [line] : wrapWords(line.trim(), Math.max(20, width - 4)).map((part, at) => (at === 0 ? `  ${part}` : `      ${part}`)))),
    );
    const left = Number(distribution.unallocated ?? 0);
    if (distribution.closed === true && left > 0) lines.push(...wrapped(`${money(left, units)} stays in the pot.`));
  }

  const why = list(result.why);
  if (why.length > 0) lines.push('', 'Why', ...why.flatMap((entry) => wrapped(userWords(entry.message ?? ''))));
  const skipped = list(result.skipped);
  if (skipped.length > 0) lines.push('', 'Skipped', ...skipped.flatMap((entry) => wrapped(userWords(entry.message ?? ''))));

  const failures = list(result.actions)
    .map((action, at) => ({ action, at }))
    .filter(({ action }) => typeof action.error === 'string');
  if (failures.length > 0) {
    lines.push('', 'Actions Siren refused');
    for (const { action, at } of failures) lines.push(...wrapped(`Action ${at + 1}, ${clean(String(action.label ?? ''))} (${clean(String(action.type ?? ''))}): ${clean(String(action.error))}`));
  }
  const errors = ((result.validation ?? {}) as { errors?: unknown }).errors;
  if (Array.isArray(errors) && errors.length > 0) {
    const row = (problem: unknown) => {
      if (typeof problem === 'string') return problem;
      const { path, message } = (problem ?? {}) as { path?: unknown; message?: unknown };
      return typeof message === 'string' ? `${typeof path === 'string' && path !== '' ? `${path}: ` : ''}${message}` : JSON.stringify(problem);
    };
    lines.push('', 'Recipe problems', ...errors.flatMap((problem) => wrapped(row(problem))));
  }

  lines.push('', 'Nothing was written.');
  return lines;
}
