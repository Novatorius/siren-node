import { NeedsInputError, NotFoundError, PlanChangedError, SirenError, ValidationError } from '../../errors';
import type { PlanQuestion } from '../../errors';
import type { Plan, PlanChanges, PlanUndo } from '../../resources/plans';
import type { Recipe } from '../../resources/recipes';
import { contextOf } from '../context';
import type { CommandContext, CommandInput } from '../context';
import { stamp } from '../record-view';
import { clean, styleFor } from '../style';
import type { Style } from '../style';
import { CliRefusal, CliUsageError } from '../targets';
import { withIsoTimes } from '../times';
import { orgNamed } from './apply';
import { catalogOf, follow, namesEntry, readRecipe, refusalOf, titleOf } from './recipes';
import type { ReadRecipe } from './recipes';
import { SCENARIO_FLAGS, scenarioFor } from './simulate';

/*
 * `siren plan`: save a setup change as a plan, merge recipes into it, read
 * what launching it would change, simulate a transaction against it, and launch it
 * as one recipe import. Nothing in the organization changes until launch.
 * The commands mirror `wp siren plan` in the WordPress plugin, on Siren's
 * /plans routes.
 */

/** How many times merge sends the recipe again with new answers before it gives up, as `wp siren plan merge` does. */
const MAX_ROUNDS = 12;

/** The exit code of a merge that needs answers it couldn't ask for, as `wp siren plan merge` answers. */
export const NEEDS_INPUT = 2;

export function say(value: unknown): string {
  return clean(typeof value === 'string' ? value : value === null || value === undefined ? '' : typeof value === 'number' || typeof value === 'boolean' ? String(value) : JSON.stringify(value));
}

/** The plan id the command names: a whole number of 1 or more. */
export function planIdOf(given: string | undefined): number {
  if (given === undefined || !/^\d+$/.test(given) || Number(given) < 1) throw new CliUsageError(`A plan's id is a whole number, such as 3, and ${JSON.stringify(given ?? '')} isn't one. siren plan list shows each plan's id.`);
  return Number(given);
}

/** `--version`, the plan version the person read, or undefined when left out. */
function versionOf(value: string | boolean | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^\d+$/.test(value) || Number(value) < 1) throw new CliUsageError(`--version takes the plan's version from siren plan get, a whole number such as 2, and got ${JSON.stringify(value)}.`);
  return Number(value);
}

/**
 * Siren's refusal of a plan route in words that name the fix: a plan that
 * doesn't exist, a version someone else moved on, a plan that can't launch,
 * or a recipe Siren refused. Any other error comes back as it was.
 */
function planRefusal(run: CommandContext, error: unknown, id: number | undefined, retry: string, read?: ReadRecipe): unknown {
  if (error instanceof NotFoundError && id !== undefined) {
    return new CliRefusal(`There is no plan ${id}.`, { why: 'This organization has no saved plan with that id, and a launched plan is deleted.', fix: run.command('plan list'), fixWords: 'to list the plans' });
  }
  if (error instanceof PlanChangedError) {
    return new CliRefusal(`${id === undefined ? 'The plan' : `Plan ${id}`} changed since you read it.`, {
      why: 'Someone saved it after the version you named, so Siren kept their change and saved nothing of yours.',
      fixLead: 'Run',
      fix: run.command(`plan get ${id ?? '<id>'}`),
      fixWords: `for its version now, then run ${retry} with <version> replaced by it`,
    });
  }
  if (error instanceof ValidationError && error.code === 'plan_invalid') {
    const data = typeof error.data === 'object' && error.data !== null ? (error.data as { problems?: unknown }) : {};
    // Siren sends the problems as a map of field to message (PlanRejected), and a list is read as one too.
    const problems = Array.isArray(data.problems)
      ? (data.problems as unknown[])
      : typeof data.problems === 'object' && data.problems !== null
        ? Object.entries(data.problems as Record<string, unknown>).map(([path, message]) => ({ path, message }))
        : [];
    const lines = problems.map((problem) =>
      typeof problem === 'object' && problem !== null
        ? { at: say((problem as { path?: unknown; key?: unknown }).path ?? (problem as { key?: unknown }).key ?? 'plan') || 'plan', message: say((problem as { message?: unknown }).message ?? problem) }
        : { at: 'plan', message: say(problem) },
    );
    const plan = id === undefined ? 'The plan' : `Plan ${id}`;
    return new CliRefusal(lines.length > 0 ? `${plan} has ${lines.length === 1 ? 'a problem' : `${lines.length} problems`}.` : sentence(say(error.message.replace(/^Siren: /, ''))), {
      why: 'Siren checked the plan and changed nothing.',
      ...(lines.length > 0 ? { problems: lines } : {}),
      fixLead: 'Fix the plan, then run',
      fix: retry,
      fixWords: 'again',
    });
  }
  if (read !== undefined) return refusalOf(error, read, retry);
  return error;
}

/**
 * The refusal of a write Siren turned down. A write at a version someone
 * moved on reads the plan's version now and puts it in the line that sends
 * the write again, so the line works as printed. `retryAt` gives that line
 * for a version, or with `<version>` in its place when Siren can't say.
 * Any other error is {@link planRefusal}'s.
 */
async function writeRefusal(run: CommandContext, error: unknown, id: number, retryAt: (version: number | undefined) => string, read?: ReadRecipe): Promise<unknown> {
  if (!(error instanceof PlanChangedError)) return planRefusal(run, error, id, retryAt(undefined), read);
  let now: number | undefined;
  try {
    now = (await run.siren().plans.get(id)).version;
  } catch {
    now = undefined;
  }
  if (now === undefined) return planRefusal(run, error, id, retryAt(undefined), read);
  return new CliRefusal(`Plan ${id} changed since you read it. It is at version ${now} now.`, {
    why: 'Someone saved it after the version you named, so Siren kept their change and saved nothing of yours.',
    fixLead: `Check what it holds with ${run.command(`plan changes ${id}`)}, then run`,
    fix: retryAt(now),
  });
}

function sentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** The sections of a plan's recipe that hold records, with how many each holds, such as ["Programs", "2"]. */
function recipeRows(document: Recipe): Array<[string, string]> {
  return Object.entries(document)
    .filter(([, section]) => typeof section === 'object' && section !== null)
    .map(([key, section]) => [key, Array.isArray(section) ? section.length : Object.keys(section as object).length] as const)
    .filter(([, count]) => count > 0)
    .map(([key, count]) => [`  ${key}`, String(count)]);
}

/** A plan as a few labelled rows. */
function planRows(plan: Plan): Array<[string, string]> {
  return [
    ['Name', say(plan.name)],
    ...(plan.description ? [['Description', say(plan.description)] as [string, string]] : []),
    ['Version', String(plan.version)],
    ['Saved', say(plan.modified)],
    ...(plan.document !== undefined && recipeRows(plan.document).length > 0 ? [['Recipe', ''] as [string, string], ...recipeRows(plan.document)] : []),
  ];
}

/** `siren plan list`: the organization's saved plans, newest change last as Siren sends them. */
export async function planList(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  await run.signedIn();
  const plans = await run.siren().plans.list();
  if (input.values.json === true) {
    // Every list's --json puts its rows under items, as the record lists do (test agents, round 4).
    run.print(JSON.stringify({ items: plans }, null, 2));
    return 0;
  }
  const out = styleFor(input.io, 'stdout', input.values);
  if (plans.length === 0) {
    run.aside(out, `No plans in ${orgNamed(run.current())} yet.`);
    run.hint(out, `${out.command(run.command('plan create --name "Spring partners"'))} saves an empty one to build up.`);
    return 0;
  }
  const zone = input.io.env.TZ;
  const rows = plans.map((plan) => [String(plan.id), say(plan.name), String(plan.version), out.rich ? stamp(plan.modified, zone, input.io.now()) : say(plan.modified)]);
  for (const line of out.table(['ID', 'NAME', 'VERSION', 'SAVED'], rows, out.rich ? out.width : Number.POSITIVE_INFINITY)) run.print(line);
  run.hint(out, `${out.command(run.command(`plan changes ${plans[0]!.id}`))} shows what launching a plan would change.`);
  return 0;
}

/** `siren plan get <id>`: one plan, its version and what its recipe holds. --json prints the recipe too. */
export async function planGet(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  const id = planIdOf(input.args[0]);
  await run.signedIn();
  let plan: Plan;
  try {
    plan = await run.siren().plans.get(id);
  } catch (error) {
    throw planRefusal(run, error, id, run.command(`plan get ${id}`));
  }
  if (input.values.json === true) {
    run.print(JSON.stringify(plan, null, 2));
    return 0;
  }
  const out = styleFor(input.io, 'stdout', input.values);
  run.report(out, {
    headline: `Plan ${plan.id}: ${out.bold(say(plan.name))}`,
    mark: false,
    rows: planRows(plan),
    next: [
      { text: out.command(run.command(`plan changes ${plan.id}`)), aside: 'what launching it would change' },
      { text: out.command(run.command(`plan get ${plan.id} --json`)), aside: 'the plan with its recipe' },
    ],
  });
  return 0;
}

/** The recipe a plan command names: a file, `-`, or a catalog entry by --catalog, or undefined when it names none. */
async function recipeNamed(run: CommandContext, input: CommandInput, given: string | undefined): Promise<ReadRecipe | undefined> {
  const slug = typeof input.values.catalog === 'string' ? input.values.catalog.trim() : undefined;
  if (given !== undefined && slug !== undefined) throw new CliUsageError('Give the recipe as a file, as - for standard input, or with --catalog <slug>. Use one of the three.');
  if (given !== undefined) return readRecipe(input, given);
  if (slug === undefined) return undefined;
  if (slug === '') throw new CliUsageError('--catalog takes a ready-made recipe by its slug, such as basic-affiliate-program. siren recipe catalog lists them.');
  await run.signedIn();
  const catalog = await catalogOf(run);
  const entry = catalog.recipes.find((candidate) => namesEntry(candidate, slug));
  if (entry === undefined) {
    throw new CliRefusal(`The catalog has no recipe ${say(slug)}.`, { why: "Beacon's catalog, as Siren serves it, names no recipe with that slug or id.", fix: run.command('recipe catalog'), fixWords: 'to list them' });
  }
  if (entry.recipe === undefined) {
    throw new CliRefusal(`The catalog lists ${say(titleOf(entry) || slug)}, but carries no recipe for it.`, { why: 'Beacon sent its description without the recipe itself.', fix: run.command('recipe catalog'), fixWords: 'to pick another' });
  }
  const { $schema: _schema, ...recipe } = entry.recipe;
  return { recipe, shown: say(titleOf(entry) || slug) };
}

/**
 * `siren plan create [<file|->] [--name <name>]`: saves a new plan, empty or
 * holding a recipe. Changes nothing else. The recipe's own name and
 * description name the plan when --name and --description don't, so only a
 * plan with neither is refused (sample plan build, 2026-12-07).
 */
export async function planCreate(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  const given = typeof input.values.name === 'string' ? input.values.name.trim() : '';
  const fromCatalog = typeof input.values.catalog === 'string';
  const read = await recipeNamed(run, input, input.args[0]);
  const recipeName = typeof read?.recipe.name === 'string' ? read.recipe.name.trim() : '';
  const name = given || recipeName || (fromCatalog ? (read?.shown ?? '') : '');
  if (name === '') {
    throw new CliUsageError(
      read === undefined
        ? 'siren plan create needs --name, such as --name "Spring partners".'
        : `siren plan create needs --name, such as --name "Spring partners", since the recipe has no "name" of its own.`,
    );
  }
  await run.signedIn();
  let plan: Plan;
  try {
    plan = await run.siren().plans.create({
      name,
      // The recipe's own description describes the plan when --description doesn't.
      ...(typeof input.values.description === 'string' ? { description: input.values.description } : typeof read?.recipe.description === 'string' ? { description: read.recipe.description } : {}),
      ...(read === undefined ? {} : { document: read.recipe }),
    });
  } catch (error) {
    throw planRefusal(run, error, undefined, run.command(`plan create${input.args[0] === undefined ? '' : ` ${input.args[0]}`}${given === '' ? '' : ` --name ${quoted(given)}`}`), read);
  }
  if (input.values.json === true) {
    run.print(JSON.stringify(plan, null, 2));
    return 0;
  }
  const out = styleFor(input.io, 'stdout', input.values);
  run.report(out, {
    headline: `Saved plan ${plan.id}, ${out.bold(say(plan.name))}, at version ${plan.version}. Nothing else changes until you launch it.${launchWord(plan)}`,
    rows: problemRows(plan),
    next: savedNext(run, out, plan),
  });
  return 0;
}

/** True when a plan's recipe holds a record in any section, so a ready-made recipe is no longer the first thing it needs. */
function holdsRecords(document: Record<string, unknown>): boolean {
  return Object.entries(document).some(([section, value]) => !['version', 'name', 'description'].includes(section) && typeof value === 'object' && value !== null && Object.keys(value).length > 0);
}

/**
 * What to run after a plan saves. An empty plan starts from a ready-made recipe. A plan with records leads with its
 * changes, then a sale against it, referred by the first person it makes (round 10: plan 94 held a program and was
 * still offered the catalog first).
 */
function savedNext(run: CommandContext, out: { command(text: string): string }, plan: Plan): Array<{ text: string; aside: string }> {
  const changes = { text: out.command(run.command(`plan changes ${plan.id}`)), aside: 'shows what launching it would change' };
  if (!holdsRecords(plan.document)) return [{ text: out.command(run.command(`plan merge ${plan.id} --catalog basic-affiliate-program`)), aside: 'adds a ready-made recipe' }, changes];
  const people = plan.document.collaborators;
  const person = typeof people === 'object' && people !== null && !Array.isArray(people) ? Object.keys(people)[0] : undefined;
  const sale = person === undefined || !paysAnyone(plan.document) ? [] : [{ text: out.command(run.command(`plan simulate ${plan.id} --referred-by ${quoted(person)} --line "sku=TEE qty=1 price=8000"`)), aside: 'runs an $80.00 transaction against it' }];
  return [changes, ...sale];
}

/**
 * A row for each thing launch would refuse in a plan as Siren saved it, from the `problems` a save, update or merge
 * answers with. The plan is saved either way, so these say what to fix before launch, not that the save failed.
 */
function problemRows(plan: Plan): Array<[string, string]> {
  const problems = (Array.isArray(plan.problems) ? plan.problems : []).filter((one) => typeof one === 'object' && one !== null && say(one.message ?? '') !== '');
  return problems.map((one, at) => [at === 0 ? "Can't launch" : '', say(one.path ?? '') === '' ? say(one.message) : `${say(one.path)}: ${say(one.message)}`]);
}

/** A headline's last sentence for a saved plan: that launch would refuse it yet, when Siren names problems. */
function launchWord(plan: Plan): string {
  const count = Array.isArray(plan.problems) ? plan.problems.length : 0;
  return count === 0 ? '' : ` Launch would refuse it until ${count === 1 ? 'the problem below is' : `the ${count} problems below are`} fixed.`;
}

/** A word for a shell line, quoted when it holds anything but plain characters. */
function quoted(text: string): string {
  return /^[\w.,:/@=-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`;
}

/** The version a write names: --version, or the plan's version now, read from Siren. */
async function versionFor(run: CommandContext, input: CommandInput, id: number): Promise<number> {
  const given = versionOf(input.values.version);
  if (given !== undefined) return given;
  try {
    return (await run.siren().plans.get(id)).version;
  } catch (error) {
    throw planRefusal(run, error, id, run.command(`plan get ${id}`));
  }
}

/** `siren plan update <id> [<file|->]`: renames a plan, changes its description, or replaces its recipe. */
export async function planUpdate(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  const id = planIdOf(input.args[0]);
  const read = input.args[1] === undefined ? undefined : await readRecipe(input, input.args[1]);
  const name = typeof input.values.name === 'string' ? input.values.name.trim() : undefined;
  const description = typeof input.values.description === 'string' ? input.values.description : undefined;
  if (read === undefined && name === undefined && description === undefined) {
    throw new CliUsageError('siren plan update needs a recipe file, --name or --description, to know what to change.');
  }
  if (name === '') throw new CliUsageError('--name takes the plan\'s new name, and got nothing.');
  await run.signedIn();
  const version = await versionFor(run, input, id);
  let plan: Plan;
  try {
    plan = await run.siren().plans.update(id, { version, ...(name === undefined ? {} : { name }), ...(description === undefined ? {} : { description }), ...(read === undefined ? {} : { document: read.recipe }) });
  } catch (error) {
    const flags = `${input.args[1] === undefined ? '' : ` ${input.args[1]}`}${name === undefined ? '' : ` --name ${quoted(name)}`}${description === undefined ? '' : ` --description ${quoted(description)}`}`;
    throw await writeRefusal(run, error, id, (at) => run.command(`plan update ${id}${flags} --version ${at ?? '<version>'}`), read);
  }
  if (input.values.json === true) {
    run.print(JSON.stringify(plan, null, 2));
    return 0;
  }
  const out = styleFor(input.io, 'stdout', input.values);
  run.report(out, { headline: `Saved plan ${plan.id}, ${out.bold(say(plan.name))}. It is now at version ${plan.version}.${launchWord(plan)}`, rows: problemRows(plan), next: savedNext(run, out, plan) });
  return 0;
}

/** `--answer key=value`, repeatable, as typed, by question key. */
function givenAnswers(value: unknown): Record<string, string> {
  const given: Record<string, string> = {};
  for (const one of Array.isArray(value) ? value : typeof value === 'string' ? [value] : []) {
    const text = String(one).trim();
    if (text === '') continue;
    const at = text.indexOf('=');
    if (at <= 0) throw new CliUsageError(`--answer takes a question key and its value, such as --answer clash.programs.standard=keep, and ${JSON.stringify(text)} has no value.`);
    given[text.slice(0, at)] = text.slice(at + 1);
  }
  return given;
}

function numberOf(text: string): number | undefined {
  if (/^-?\d+$/.test(text)) return Number(text);
  return text.trim() !== '' && Number.isFinite(Number(text)) ? Number(text) : undefined;
}

function optionsOf(question: PlanQuestion): Array<{ value: string | number; label?: string }> {
  return (Array.isArray(question.options) ? question.options : []).filter((option) => typeof option?.value === 'string' || typeof option?.value === 'number');
}

/**
 * One typed answer as Siren takes it, by what the question asks: a record's
 * id as a number, a number as a number, text as typed, and a choice as the
 * option's own value, comma-split when it takes several. An answer to a
 * question Siren hasn't asked yet is a number when it looks like one.
 */
export function typedAnswer(question: PlanQuestion | undefined, value: string): unknown {
  if (question === undefined) return numberOf(value) ?? value;
  if (question.kind === 'record') return /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
  if (question.kind === 'number') return numberOf(value) ?? value;
  if (question.kind === 'text') return value;
  const options = optionsOf(question);
  const match = (item: string) => options.find((option) => String(option.value) === item)?.value ?? item;
  if (question.multiple === true) return value.split(',').map((item) => item.trim()).filter((item) => item !== '').map(match);
  return match(value.trim());
}

/** The default a question carries, as text, or undefined. */
function fallbackOf(question: PlanQuestion): string | undefined {
  const value = question.default;
  return (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') && String(value) !== '' ? String(value) : undefined;
}

/** What a question says to a person: its words, what it takes, and each choice with the value that answers it. */
export function questionLines(question: PlanQuestion, number: number, total: number): string[] {
  const lines = [`Question ${number} of ${total}: ${say(question.label ?? question.key)}`];
  if (typeof question.help === 'string' && question.help !== '') lines.push(`  ${say(question.help)}`);
  if (typeof question.error === 'string' && question.error !== '') lines.push(`  The last answer did not work. ${say(question.error)}`);
  const options = optionsOf(question);
  if (options.length > 0) {
    lines.push(question.multiple === true ? '  Choices, one or more separated by commas:' : '  Choices:');
    const wide = Math.max(...options.map((option) => say(option.value).length));
    for (const option of options) lines.push(`    ${say(option.value).padEnd(wide)}  ${say(option.label ?? '')}`.trimEnd());
  } else if (question.kind === 'record') {
    lines.push(`  Answer with the id of a ${say(question.recordType ?? 'record')}, a whole number.`);
  } else if (question.kind === 'number') {
    const range = [...(typeof question.min === 'number' ? [`at least ${question.min}`] : []), ...(typeof question.max === 'number' ? [`at most ${question.max}`] : [])];
    lines.push(`  Answer with a number${range.length > 0 ? `, ${range.join(' and ')}` : ''}.`);
  } else if (typeof question.maxLength === 'number') {
    lines.push(`  Answer with text of at most ${question.maxLength} characters.`);
  }
  const fallback = fallbackOf(question);
  if (fallback !== undefined) lines.push(`  Default: ${say(fallback)}`);
  return lines;
}

/** The `--answer` flags that answer a question: one per choice, or one with the value left to fill in. */
export function answerFlags(question: PlanQuestion): string[] {
  const flag = (value: string) => `--answer ${quoted(`${question.key}=${value}`)}`;
  const options = optionsOf(question);
  return options.length === 0 ? [flag('<value>')] : options.map((option) => flag(String(option.value)));
}

/**
 * `siren plan merge <id> [<file|->] [--catalog <slug>]`: merges a recipe into
 * the plan. When Siren needs answers first, a terminal asks each question in
 * turn and sends the merge again. With no terminal it prints the questions
 * and the --answer flags that answer them, and exits 2 with nothing merged.
 */
export async function planMerge(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  const { io, values } = input;
  const id = planIdOf(input.args[0]);
  const read = await recipeNamed(run, input, input.args[1]);
  if (read === undefined) throw new CliUsageError('siren plan merge needs a recipe: a file, - for standard input, or --catalog <slug>.');
  const given = givenAnswers(values.answer);
  await run.signedIn();
  const version = await versionFor(run, input, id);
  const source = input.args[1] === undefined ? ` --catalog ${quoted(String(values.catalog))}` : ` ${input.args[1]}`;
  const againAt = (at: number | string, extra = '') => run.command(`plan merge ${id}${source} --version ${at}${Object.entries(given).map(([key, value]) => ` --answer ${quoted(`${key}=${value}`)}`).join('')}${extra}`);
  const again = (extra = '') => againAt(version, extra);
  const plans = run.siren().plans;

  let asked: PlanQuestion[] = [];
  let answers: Record<string, unknown> = Object.fromEntries(Object.entries(given).map(([key, value]) => [key, typedAnswer(undefined, value)]));
  for (let round = 0; round < MAX_ROUNDS; round++) {
    let plan: Plan;
    try {
      plan = await plans.merge(id, read.recipe, { version, answers });
    } catch (error) {
      if (!(error instanceof NeedsInputError) || error.questions.length === 0) throw await writeRefusal(run, error, id, (at) => againAt(at ?? '<version>'), read);
      asked = error.questions;
      // The answers go to Siren typed by what each question takes, once Siren has said what it asks.
      const byKey = new Map(asked.map((question) => [question.key, question]));
      const typed = { ...answers, ...Object.fromEntries(Object.entries(given).map(([key, value]) => [key, typedAnswer(byKey.get(key), value)])) };
      if (JSON.stringify(typed) !== JSON.stringify(answers)) {
        answers = typed;
        continue;
      }
      if (!io.interactive || values.json === true) return printQuestions(run, input, asked, again);
      await ask(input, asked, given);
      answers = { ...answers, ...Object.fromEntries(asked.filter((question) => given[question.key] !== undefined).map((question) => [question.key, typedAnswer(question, given[question.key]!)])) };
      continue;
    }
    if (values.json === true) {
      run.print(JSON.stringify(plan, null, 2));
      return 0;
    }
    const out = styleFor(io, 'stdout', values);
    run.report(out, {
      headline: `Merged ${out.bold(read.shown)} into plan ${id}. It is now at version ${plan.version}.${launchWord(plan)}`,
      // A clash answered "rename" gives the recipe's record a new key and keeps its name, so the plan can hold two of a name.
      rows: [...sameNamesIn(plan.document).map((line) => ['Same name', line] as [string, string]), ...problemRows(plan)],
      next: savedNext(run, out, plan),
    });
    return 0;
  }
  throw new CliRefusal('Siren kept asking questions it could not settle. Nothing was merged.', { why: `It asked again after ${MAX_ROUNDS} rounds of answers.`, fixLead: 'Check the answers, then run', fix: again(), fixWords: 'again' });
}

/** A line for each name two records in one section of a recipe share, such as `programs affiliate and affiliate-2 are both named "Partners".` */
export function sameNamesIn(document: Recipe): string[] {
  const lines: string[] = [];
  for (const [section, records] of Object.entries(document)) {
    if (typeof records !== 'object' || records === null || Array.isArray(records)) continue;
    const byName = new Map<string, string[]>();
    for (const [key, record] of Object.entries(records as Record<string, unknown>)) {
      if (typeof record !== 'object' || record === null) continue;
      const fields = record as { name?: unknown; fullName?: unknown };
      const name = typeof fields.name === 'string' ? fields.name : typeof fields.fullName === 'string' ? fields.fullName : '';
      if (name.trim() === '') continue;
      byName.set(name, [...(byName.get(name) ?? []), key]);
    }
    for (const [name, keys] of byName) {
      if (keys.length < 2) continue;
      const listed = keys.length === 2 ? `${say(keys[0])} and ${say(keys[1])}` : `${keys.slice(0, -1).map(say).join(', ')} and ${say(keys.at(-1))}`;
      lines.push(`${say(section)} ${listed} are ${keys.length === 2 ? 'both' : 'all'} named "${say(name)}". Rename one in the plan's recipe so people can tell them apart.`);
    }
  }
  return lines;
}

/** Asks each question at the terminal, one at a time, and keeps each answer as typed in `given`. */
async function ask(input: CommandInput, questions: readonly PlanQuestion[], given: Record<string, string>): Promise<void> {
  const err = styleFor(input.io, 'stderr', input.values);
  for (const [at, question] of questions.entries()) {
    input.io.stderr(`\n${questionLines(question, at + 1, questions.length).map((line, index) => (index === 0 ? err.bold(line) : line)).join('\n')}\n`);
    const fallback = fallbackOf(question);
    for (;;) {
      const typed = (await input.io.prompt(fallback === undefined ? 'Your answer: ' : `Your answer [${say(fallback)}]: `)).trim();
      const answer = typed === '' ? fallback : typed;
      if (answer !== undefined && answer !== '') {
        given[question.key] = answer;
        break;
      }
      input.io.stderr('Type an answer, or press Control-C to stop.\n');
    }
  }
}

/** Prints what Siren asks and the flags that answer it, and answers the exit code that means the merge needs input. */
function printQuestions(run: CommandContext, input: CommandInput, questions: readonly PlanQuestion[], again: (extra?: string) => string): number {
  const flags = Object.fromEntries(questions.map((question) => [question.key, answerFlags(question)]));
  if (input.values.json === true) {
    run.print(JSON.stringify({ needsInput: true, questions, answerFlags: flags }, null, 2));
    return NEEDS_INPUT;
  }
  const lines = [`Siren needs ${questions.length} ${questions.length === 1 ? 'answer' : 'answers'} before it can merge this recipe. Nothing was merged.`];
  for (const [at, question] of questions.entries()) {
    lines.push('', ...questionLines(question, at + 1, questions.length), '  Answer with one of:', ...flags[question.key]!.map((flag) => `    ${flag}`));
  }
  const example = questions.map((question) => ` ${flags[question.key]![0]!}`).join('');
  lines.push('', 'Run it again with one --answer for each question, such as:', `  ${again(example)}`);
  run.print(lines.join('\n'));
  return NEEDS_INPUT;
}

// A record the plan names by id that the organization lacks. Plan 12's notification rule on a site without notifications printed as "Uses" and "already there" (2026-12-08).
const VERBS: Readonly<Record<string, string>> = { new: 'Makes', changed: 'Changes', removed: 'Removes', existing: 'Uses', missing: 'Names a missing', trashed: 'Names the' };

/** A list of objects from a report field, or none. */
export function rows(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter((row): row is Record<string, unknown> => typeof row === 'object' && row !== null && !Array.isArray(row)) : [];
}

/** A change report's counts in words, such as `Records: 2 new, 1 on a date.`, or undefined when it sends none. */
export function countsLine(report: PlanChanges): string | undefined {
  const counts = typeof report.counts === 'object' && report.counts !== null ? report.counts : {};
  if (Object.keys(counts).length === 0) return undefined;
  const parts = (
    [
      ['new', 'new'],
      ['changed', 'changed'],
      ['removed', 'removed'],
      ['existing', 'already there'],
      ['missing', 'not in Siren'],
      // A record in the org's trash is there to restore, so it counts apart from missing (af1791c144, Source 18157).
      ['trashed', 'in the trash'],
      ['dated', 'on a date'],
    ] as const
  )
    .filter(([key]) => Number(counts[key] ?? 0) > 0)
    .map(([key, words]) => `${Number(counts[key])} ${words}`);
  return parts.length === 0 ? 'Nothing to change.' : `Records: ${parts.join(', ')}.`;
}

/**
 * A plan's change report as lines a person reads: each record and what
 * launching does to it, with the detail under it, then the dates, how the
 * records connect, and what stops a launch. The words follow `wp siren plan
 * changes`.
 */
/**
 * A notification's email as the person would read it, from the sample Siren
 * draws into its change record (`email`: subject, preview line, text and the
 * merge tags it filled with sample values), indented by `indent`, then one
 * line naming those sample tags: Siren's `sampleNote`, or the tool's own
 * sentence from `sampleTags` when an older Siren sends none. A test agent asked to show every email as
 * each person gets it found no way to (UAT round 5). Empty when the record
 * carries no sample.
 */
export function emailLines(email: unknown, indent: string): string[] {
  if (typeof email !== 'object' || email === null || Array.isArray(email)) return [];
  const sample = email as Record<string, unknown>;
  const lines = [`${indent}The email, as it would arrive:`];
  const inner = `${indent}  `;
  if (typeof sample.subject === 'string') lines.push(`${inner}Subject: ${say(sample.subject)}`);
  if (typeof sample.previewLine === 'string' && sample.previewLine !== '') lines.push(`${inner}Preview: ${say(sample.previewLine)}`);
  if (typeof sample.text === 'string' && sample.text !== '') {
    lines.push('', ...sample.text.split(/\r?\n/).map((line) => (say(line).trim() === '' ? '' : `${inner}${say(line)}`)), '');
  }
  // Siren words which merge tags hold sample values, and why, such as "since Jun Park has none until the plan launches".
  // A Siren older than sampleNote gets the tool's own sentence.
  if (typeof sample.sampleNote === 'string' && sample.sampleNote.trim() !== '') {
    lines.push(`${indent}${say(sample.sampleNote.trim())}`);
    return lines;
  }
  const tags = Array.isArray(sample.sampleTags) ? sample.sampleTags.filter((tag): tag is string => typeof tag === 'string' && tag !== '') : [];
  lines.push(
    tags.length === 0
      ? `${indent}Every merge tag in it shows this organization's own value.`
      : `${indent}Sample values fill ${tags.map((tag) => `{${say(tag)}}`).join(', ')}, since nobody is named yet. Every other merge tag shows this organization's own value.`,
  );
  return lines;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/**
 * When a dated entry happens, in words: Siren's `when`, worded in the organization's zone, where it sends one. Otherwise
 * the time `at` names, such as 2027-07-25T09:00:00-04:00, as "July 25, 2027, 9:00 a.m. UTC-4". The offset Siren writes
 * is the organization's at that date, so the clock time is the one the organization set. A time in UTC says UTC, and
 * anything else prints as sent.
 */
export function datedWhen(entry: Record<string, unknown>): string {
  if (typeof entry.when === 'string' && entry.when.trim() !== '') return entry.when.trim();
  const at = say(entry.at);
  const match = /^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(?::\d\d(?:\.\d+)?)?(Z|[+-]\d\d:?\d\d)?$/.exec(at);
  if (match === null) return at;
  const [, year, month, day, hours, minutes, offset] = match;
  const hour = Number(hours);
  const clock = `${hour % 12 === 0 ? 12 : hour % 12}:${minutes} ${hour < 12 ? 'a.m.' : 'p.m.'}`;
  return `${MONTHS[Number(month) - 1]} ${Number(day)}, ${year}, ${clock} ${zoneOf(offset)}`;
}

/** An offset as a zone name: UTC for none, Z or zero, else such as UTC-4 or UTC+5:30. */
function zoneOf(offset: string | undefined): string {
  const parts = offset === undefined || offset === 'Z' ? null : /^([+-])(\d\d):?(\d\d)$/.exec(offset);
  if (parts === null || (parts[2] === '00' && parts[3] === '00')) return 'UTC';
  return `UTC${parts[1]}${Number(parts[2])}${parts[3] === '00' ? '' : `:${parts[3]}`}`;
}

/**
 * Lines of a change report wrapped to a terminal's width, each under its own indent with `hang` more for the lines
 * it wraps onto, so a long line such as "Nobody this plan moves gets this email: ..." reads whole. Through a pipe
 * nothing wraps.
 */
export function wrapped(out: { wrap(lead: string, text: string, indent?: string): string }, lines: string[], hang = '  '): string[] {
  return lines.map((line) => {
    const [, lead = '', text = ''] = /^(\s*)(.*)$/.exec(line) ?? [];
    return text === '' ? line : out.wrap(lead, text, `${lead}${hang}`);
  });
}

/** A record's name in quotes, unless Siren already quotes part of it, as in: The "Welcome" email. */
function nameInQuotes(name: string): string {
  return name.includes('"') ? name : `"${name}"`;
}

/**
 * A record's line from the change report, under its record. An email two joins send names who gets it twice, then up
 * to three ways to send it once ("To send it once, …", "Or …"), and each way goes on its own dashed line under the
 * warning so it reads as a choice (round 9).
 */
function metaLines(meta: string): string[] {
  if (!/ this email twice: /.test(meta)) return [`    ${meta}`];
  const [warning = meta, ...fixes] = meta.split(/(?<=\.) (?=To send it once, |Or )/);
  // A dash marks each way, so its wrapped lines, two spaces further in, never read as more of the warning.
  return [`    ${warning}`, ...fixes.map((fix) => `      - ${fix}`)];
}

/** A field change as `Full name: R11 Tess Waiting → R14 Tess Renamed`, for a line that holds several. */
export function fieldChange(field: Record<string, unknown>): string {
  return `${say(field.label)}: ${say(field.was)} → ${say(field.now)}`;
}

/**
 * A record's field changes, one a line, with the values lined up after the labels, such as
 * `Full name   R11 Tess Waiting → R14 Tess Renamed` over `Status      in the trash → active` (round 14).
 */
export function fieldLines(fields: unknown, indent: string): string[] {
  const list = rows(fields);
  const width = Math.max(0, ...list.map((field) => say(field.label).length)) + 3;
  return list.map((field) => `${indent}${say(field.label).padEnd(width)}${say(field.was)} → ${say(field.now)}`);
}

/**
 * Every email launching would send, from the report's forecast, as lines: how many and to how many people, then each
 * email once, with where it comes from, when it sends and whom it goes to. Round 4's agent read a plan that showed one
 * email and launched six (Source 18169). None from a Siren older than the forecast.
 */
export function emailForecastLines(report: PlanChanges): string[] {
  const forecast = report.emails;
  if (typeof forecast !== 'object' || forecast === null || typeof forecast.summary !== 'string') return [];
  const items = rows(forecast.items);
  if (items.length === 0) return ['Emails: none. Launching this plan emails nobody.'];
  const count = Number(forecast.count ?? 0);
  const people = Number(forecast.people ?? 0);
  const inboxes = items.some((item) => item.to !== null && item.inbox === true);
  const head = `Emails: ${count}, ${inboxes ? 'about' : 'to'} ${people} ${people === 1 ? 'person' : 'people'}.`;
  // The sentences after the count say what waits on a condition and what only a run can say.
  const rest = forecast.summary.replace(/^Launching this plan sends [^.]*\.\s*/, '');
  const lines = [rest === '' ? head : `${head} ${rest}`];
  const fromWords: Record<string, string> = { plan: 'this plan', 'built-in': 'built in', organization: "the organization's", invitation: 'account invitation' };
  for (const group of rows(forecast.byEmail)) {
    const from = fromWords[say(group.from)] ?? say(group.from);
    const rule = typeof group.ruleId === 'number' ? `, rule ${group.ruleId}` : '';
    const when = say(group.when) !== '' && say(group.when) !== 'at launch' ? `, ${say(group.when)}` : '';
    const condition = say(group.if) !== '' ? `, ${say(group.if)}` : '';
    lines.push(`  ${nameInQuotes(say(group.name))} (${from}${rule}), when ${say(group.because)}${when}${condition}:`);
    const to = Array.isArray(group.to) ? group.to.filter((one): one is string => typeof one === 'string') : [];
    for (const one of to) lines.push(`    ${one}`);
    if (say(group.also) !== '') lines.push(`    ${say(group.also)}, whom only the run picks`);
  }
  return lines;
}

export function changeLines(report: PlanChanges): string[] {
  const lines = [`Plan${typeof report.planId === 'number' ? ` ${report.planId}` : ''}: ${say(report.name) || 'Untitled'}`];
  const counted = countsLine(report);
  if (counted !== undefined) lines.push(counted);
  // Emails come right after the counts, since they are what a launch can't take back.
  lines.push(...emailForecastLines(report));
  const records = rows(report.records);
  if (records.length === 0) lines.push('The plan changes no records.');
  // Two records of a kind with one name can't be told apart by name, so each names its key too.
  const shared = sharedNames(records);
  for (const record of records) {
    const name = say(record.name);
    // A record Siren has goes by the name Siren holds, as the plan card names it. `name` is what the plan calls it: for a
    // person, the full name launch gives them. Plan 124 renamed person 569 and read "Changes collaborator "R14 Tess
    // Renamed", now named "R11 Tess Waiting"", backwards (round 14).
    // A person's new full name is one of their fields, so only another record says what the plan calls it.
    const live = typeof record.liveName === 'string' && record.liveName !== '' && record.liveName !== name ? say(record.liveName) : undefined;
    const person = say(record.kind) === 'collaborator';
    let line = `${VERBS[say(record.change)] ?? 'Uses'} ${kindOf(record)} ${nameInQuotes(live ?? name)}`;
    if (say(record.change) === 'trashed') line += ' in the trash';
    // A missing or trashed record has no url, so the id the plan named shows unless its name already says it.
    const named = typeof record.id === 'number' ? String(record.id) : '';
    if (named !== '' && ['missing', 'trashed'].includes(say(record.change)) && !(live ?? name).includes(named)) line += `, id ${named}`;
    if (shared.has(nameKey(record)) && say(record.key) !== '') line += `, key ${say(record.key)}`;
    if (live !== undefined && !person) line += `, called "${name}" in the plan`;
    if (typeof record.url === 'string' && record.url !== '') line += ` (${say(record.url)})`;
    lines.push(line);
    lines.push(...fieldLines(record.fields, '    '));
    for (const meta of Array.isArray(record.meta) ? record.meta : []) if (typeof meta === 'string' && meta !== '') lines.push(...metaLines(say(meta)));
    if (typeof record.removes === 'string' && record.removes !== '') lines.push(`    ${say(record.removes)}`);
    lines.push(...emailLines(record.email, '    '));
  }
  // Links and dates name records by key, and a person knows them by name. A key two records share keeps the key, and a
  // name two records share carries the key beside it.
  const names = new Map<string, Record<string, unknown>>();
  const sharedKeys = new Set<string>();
  for (const record of records) {
    const key = say(record.key);
    if (key === '' || say(record.name) === '') continue;
    if (names.has(key)) sharedKeys.add(key);
    names.set(key, record);
  }
  const named = (key: unknown) => {
    const record = names.get(say(key));
    if (record === undefined || sharedKeys.has(say(key))) return say(key);
    return shared.has(nameKey(record)) ? `${nameInQuotes(say(record.name))} (${say(key)})` : nameInQuotes(say(record.name));
  };
  // In time order, as plan preview lists them. A time that isn't one keeps its place at the end.
  const timeOf = (entry: Record<string, unknown>) => (Number.isNaN(Date.parse(say(entry.at))) ? Number.POSITIVE_INFINITY : Date.parse(say(entry.at)));
  const dated = rows(report.dated)
    .map((entry, at) => ({ entry, at }))
    .sort((one, two) => timeOf(one.entry) - timeOf(two.entry) || one.at - two.at)
    .map(({ entry }) => entry);
  if (dated.length > 0) lines.push('Happens on a date:', ...dated.map((entry) => `  ${datedWhen(entry)}, ${named(entry.key)}: ${say(entry.text)}`));
  const links = rows(report.links);
  // Siren words each link whole, names and all. An older Siren sends only the keys, so those fall back to the records' names.
  const end = (key: unknown, name: unknown) => (say(name) !== '' ? nameInQuotes(say(name)) : named(key));
  const linkText = (link: Record<string, unknown>) => (say(link.text) !== '' ? say(link.text) : `${end(link.from, link.fromName)} ${say(link.label)} ${end(link.to, link.toName)}`);
  if (links.length > 0) lines.push('How the records connect:', ...links.map((link) => `  ${linkText(link)}`));
  for (const [section, heading] of [
    ['stale', 'Changed since the plan was saved:'],
    ['problems', 'Problems that stop a launch:'],
    ['warnings', 'Notices:'],
  ] as const) {
    const entries = [...rows(report[section]), ...(section === 'warnings' ? sameNameNotices(records) : [])];
    if (entries.length === 0) continue;
    lines.push(heading);
    for (const entry of entries) {
      // A stale record's message names the record, so its key adds nothing. Problems and notices keep the path they point at.
      const where = typeof entry.path === 'string' && entry.path !== '' ? entry.path : section !== 'stale' && typeof entry.key === 'string' ? entry.key : '';
      lines.push(`  ${where === '' ? '' : `${say(where)}: `}${say(entry.message)}`);
    }
  }
  return lines;
}

export function kindOf(record: Record<string, unknown>): string {
  return say(record.kind).replace(/_/g, ' ');
}

/** A record's kind and name together, which two records sharing makes them hard to tell apart. */
export function nameKey(record: Record<string, unknown>): string {
  return `${say(record.kind)}\u0000${say(record.name)}`;
}

/** The kind-and-name pairs that more than one record in a report holds. */
export function sharedNames(records: ReadonlyArray<Record<string, unknown>>): Set<string> {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const record of records) {
    if (say(record.name) === '') continue;
    const at = nameKey(record);
    if (seen.has(at)) shared.add(at);
    seen.add(at);
  }
  return shared;
}

/**
 * A notice for each name two records of a kind share, naming their keys, as
 * a merge answered "rename" leaves them: Siren renames the key and keeps the
 * name. It reads as one of Siren's notices.
 */
export function sameNameNotices(records: ReadonlyArray<Record<string, unknown>>): Array<Record<string, unknown>> {
  const shared = sharedNames(records);
  return [...shared].map((at) => {
    const same = records.filter((record) => nameKey(record) === at);
    const keys = same.map((record) => say(record.key)).filter((key) => key !== '');
    const listed = keys.length === 2 ? `${keys[0]} and ${keys[1]}` : `${keys.slice(0, -1).join(', ')} and ${keys.at(-1)}`;
    return { message: `${same.length} ${kindOf(same[0]!)}s are named "${say(same[0]!.name)}": ${listed}. Rename one in the plan's recipe so people can tell them apart.` };
  });
}

export async function changesOf(run: CommandContext, id: number): Promise<PlanChanges> {
  try {
    return await run.siren().plans.changes(id);
  } catch (error) {
    throw planRefusal(run, error, id, run.command(`plan changes ${id}`));
  }
}

/** A notice Siren sent with an undo plan, as one line: its text, or its message. */
function noticeText(notice: unknown): string {
  if (typeof notice === 'string') return say(notice);
  if (typeof notice === 'object' && notice !== null) {
    const record = notice as Record<string, unknown>;
    return say(record.text ?? record.message ?? record.humanMessage ?? JSON.stringify(notice));
  }
  return say(notice);
}

/**
 * `siren plan undo <id>`: saves a new draft plan that takes away what
 * launching plan `id` made and changed, with POST /plans/{id}/undo, which
 * works after the launch deleted the plan. It prints the new plan, Siren's
 * notices, what launching it would change, and the launch line. Nothing in
 * the organization changes until that launch, so it needs no --live.
 */
export async function planUndo(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  const id = planIdOf(input.args[0]);
  await run.signedIn();
  let undo: PlanUndo;
  try {
    undo = await run.siren().plans.undo(id);
  } catch (error) {
    if (error instanceof NotFoundError) {
      throw new CliRefusal(sentence(say(error.message.replace(/^Siren: /, ''))), {
        why: 'Undo takes the id of a launched plan, which launching deleted, so plan list no longer shows it. recipe imports lists the launches.',
        fix: run.command('recipe imports'),
        fixWords: 'to find the launch',
      });
    }
    throw planRefusal(run, error, id, run.command(`plan undo ${id}`));
  }
  return printUndo(run, input, undo, `launching plan ${id}`);
}

/**
 * `siren recipe undo <importId>`: saves a draft plan that undoes what one
 * recipe import made and changed, a launched plan's or a recipe's applied
 * straight, then prints it as plan undo does (test agents, round 7).
 */
export async function importUndo(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  const jobId = input.args[0]!;
  if (!/^[a-zA-Z0-9]+$/.test(jobId)) throw new CliUsageError(`${JSON.stringify(jobId)} isn't an import id. Import ids are letters and digits, as siren recipe imports lists them.`);
  await run.signedIn();
  let undo: PlanUndo;
  try {
    undo = await run.siren().plans.undoImport(jobId);
  } catch (error) {
    if (error instanceof NotFoundError) {
      throw new CliRefusal(sentence(say(error.message.replace(/^Siren: /, ''))), {
        why: 'Undo takes the id of a finished import, as recipe imports lists them.',
        fix: run.command('recipe imports'),
        fixWords: 'to find the import',
      });
    }
    throw planRefusal(run, error, undefined, run.command(`recipe undo ${jobId}`));
  }
  return printUndo(run, input, undo, `import ${jobId}`);
}

/** An undo plan Siren saved: the saved line, its notices, what launching it would change, and the launch line. */
async function printUndo(run: CommandContext, input: CommandInput, undo: PlanUndo, from: string): Promise<number> {
  if (input.values.json === true) {
    run.print(JSON.stringify(withIsoTimes(undo), null, 2));
    return 0;
  }
  const out = styleFor(input.io, 'stdout', input.values);
  run.print(out.success(`Saved plan ${undo.id}, ${out.bold(say(undo.name))}, at version ${undo.version}. It undoes what ${from} made and changed, and nothing changes until you launch it.`));
  if (undo.notices.length > 0) {
    run.print(['', out.bold(`Notices (${undo.notices.length})`), ...undo.notices.map((notice) => out.wrap('  ', noticeText(notice), '  '))].join('\n'));
  }
  const report = await changesOf(run, undo.id);
  const lines = changeLines(report);
  run.print(['', out.bold(lines[0]!), ...wrapped(out, lines.slice(1))].join('\n'));
  if (rows(report.problems).length === 0 && changesNothing(report)) nothingToLaunch(run, out, report, undo.id, true);
  else if (rows(report.problems).length === 0) run.hint(out, `${out.command(run.command(`plan launch ${undo.id} --version ${undo.version}`))} makes these changes, after asking.`);
  return 0;
}

/** `siren plan changes <id>`: what launching the plan would do to each record, in words. Writes nothing. */
export async function planChanges(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  const id = planIdOf(input.args[0]);
  await run.signedIn();
  const report = await changesOf(run, id);
  if (input.values.json === true) {
    run.print(JSON.stringify(report, null, 2));
    return 0;
  }
  const out = styleFor(input.io, 'stdout', input.values);
  const lines = changeLines(report);
  run.print([out.bold(lines[0]!), ...wrapped(out, lines.slice(1))].join('\n'));
  const problems = rows(report.problems);
  if (problems.length === 0 && changesNothing(report)) nothingToLaunch(run, out, report, id);
  else if (problems.length === 0) run.hint(out, `${out.command(run.command(`plan launch ${id}`))} makes these changes, after asking.`);
  return 0;
}

/**
 * `siren plan simulate <id>`: runs a sale, or the scenario in a file,
 * against the plan's recipe, keeps nothing, and says what it would pay.
 * --referred-by takes a person by their key in the plan's recipe, or one
 * the organization has.
 */
export async function planSimulate(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  const id = planIdOf(input.args[0]);
  await run.signedIn();
  let plan: Plan;
  try {
    plan = await run.siren().plans.get(id);
  } catch (error) {
    throw planRefusal(run, error, id, run.command(`plan simulate ${id}`));
  }
  const people = typeof plan.document.collaborators === 'object' && plan.document.collaborators !== null && !Array.isArray(plan.document.collaborators) ? (plan.document.collaborators as Record<string, unknown>) : {};
  const keyOf = (given: string) => (Object.prototype.hasOwnProperty.call(people, given) ? given : undefined);
  if (input.args[1] === undefined && !SCENARIO_FLAGS.some((flag) => input.values[flag] !== undefined)) {
    // A plan with no program it keeps, such as an undo plan, pays no one, so a sale has nothing to show (round 8).
    if (!paysAnyone(plan.document)) {
      const said = `Plan ${id} pays no one: its recipe makes or keeps no program, so there's nothing to simulate.`;
      if (input.values.json === true) run.print(JSON.stringify({ planId: id, simulated: false, reason: said }, null, 2));
      else {
        const out = styleFor(input.io, 'stdout', input.values);
        run.print(said);
        run.hint(out, `${out.command(run.command(`plan changes ${id}`))} shows what launching it would change.`);
      }
      return 0;
    }
    const first = Object.keys(people)[0];
    throw new CliUsageError(`Give a scenario file, or describe a transaction with --referred-by and --line, such as --referred-by ${first ?? '<id>'} --line "sku=TEE qty=1 price=8000".`);
  }
  const { document } = await scenarioFor(input, run, input.args[1], keyOf);
  if (input.values['print-scenario'] === true) {
    run.print(JSON.stringify(document, null, 2));
    return 0;
  }
  const at = typeof input.values.at === 'string' ? input.values.at.trim() : undefined;
  if (at === '') throw new CliUsageError('--at takes now, or a date-time with a time zone, such as 2027-03-01T00:00:00Z.');
  let answer: Record<string, unknown>;
  try {
    answer = await run.siren().plans.simulate(id, document as { actions: Array<Record<string, unknown>> }, at === undefined ? {} : { at });
  } catch (error) {
    if (error instanceof SirenError && error.statusCode === 501) {
      throw new CliRefusal("This Siren can't simulate a plan.", { why: say(error.message.replace(/^Siren: /, '')), fixText: 'Simulate on Siren Cloud, which undoes the run.' });
    }
    // Siren judges --at, not the tool, so a moment Siren reads is never refused here.
    if (error instanceof SirenError && error.statusCode === 400 && at !== undefined && /^(Siren: )?at must/.test(error.message)) {
      throw new CliRefusal(`Siren can't read --at ${say(at)}.`, { why: sentence(say(error.message.replace(/^Siren: /, ''))), fixText: 'Give --at now, or a date-time with a time zone, such as 2027-03-01T00:00:00Z.' });
    }
    if (error instanceof SirenError && error.statusCode === 400) {
      throw new CliRefusal('Siren refused the scenario.', { why: sentence(say(error.message.replace(/^Siren: /, ''))), fixText: 'Fix the scenario, then run it again. --print-scenario shows what the flags write.' });
    }
    throw planRefusal(run, error, id, run.command(`plan simulate ${id}`), { recipe: plan.document, shown: `Plan ${id}` });
  }
  if (input.values.json === true) {
    run.print(JSON.stringify(answer, null, 2));
    return 0;
  }
  const out = styleFor(input.io, 'stdout', input.values);
  const simulation = typeof answer.simulation === 'object' && answer.simulation !== null ? (answer.simulation as Record<string, unknown>) : {};
  const lines = [out.bold(say(simulation.summary) || 'The simulation ran.')];
  // Siren echoes the moment it judged the schedules at, in UTC, or null when the run named none. Its steps
  // already say each schedule's date in the org's time zone ("switched off on 2026-12-07"), so the text
  // leaves the UTC moment to --json (UAT round 3). A null echo after --at means a Siren older than the field.
  if (at !== undefined && (typeof simulation.at !== 'string' || simulation.at === '')) lines.push(out.dim(`This Siren judged no schedules, so every program counted as switched on. It may be older than --at.`));
  const steps = rows(simulation.steps);
  if (steps.length > 0) lines.push('', ...steps.map((step) => out.wrap('  ', say(step.text), '  ')));
  const notes = Array.isArray(simulation.notes) ? simulation.notes.filter((note): note is string => typeof note === 'string' && note !== '') : [];
  if (notes.length > 0) lines.push('', ...notes.map((note) => out.dim(out.wrap('', say(note), ''))));
  run.print(lines.join('\n'));
  return 0;
}

/** True when a plan's recipe makes a program, or names one the organization has without removing it. Only a program pays. */
function paysAnyone(document: Record<string, unknown>): boolean {
  const programs = document.programs;
  if (typeof programs !== 'object' || programs === null) return false;
  return Object.values(programs as Record<string, unknown>).some((entry) => typeof entry === 'object' && entry !== null && (entry as Record<string, unknown>).remove !== true);
}

/** True when a change report makes, changes and removes no record, and dates and links none. */
/**
 * The closing line for a plan whose launch would change nothing, in place of the launch line. A plan
 * that names no records yet is a draft to build up, so it offers a ready-made recipe as well as the
 * delete. An undo, or a plan whose records all stay as they are, has nothing left to do, so it offers
 * the delete alone. Plan 150, an undo of a launch that changed nothing, closed with "siren plan launch
 * 150 ... makes these changes" (live check of 55f791ad52, Source 18161).
 */
export function nothingToLaunch(run: CommandContext, out: Style, report: PlanChanges, id: number, undo = false): void {
  const remove = `${out.command(run.command(`plan delete ${id}`))}`;
  if (!undo && rows(report.records).length === 0) {
    run.hint(out, `Nothing to launch yet. ${out.command(run.command(`plan merge ${id} --catalog basic-affiliate-program`))} adds a ready-made recipe to it, or ${remove} removes it.`);
    return;
  }
  run.hint(out, `Nothing to launch, since launching it changes nothing. ${remove} removes the plan.`);
}

export function changesNothing(report: PlanChanges): boolean {
  const changing = rows(report.records).filter((record) => ['new', 'changed', 'removed'].includes(say(record.change)));
  // A link to or from a record the org lacks, or one in its trash, is one launch skips, so it changes nothing either.
  return changing.length === 0 && rows(report.dated).length === 0 && rows(report.links).filter((link) => link.missing !== true && link.trashed !== true).length === 0;
}

/** The refusal for a launch or delete with no terminal to ask in and no --yes: nothing sent, and the line that runs it. */
function noTerminal(input: CommandInput, line: string, verb: 'launch' | 'delete'): number {
  const err = styleFor(input.io, 'stderr', input.values);
  input.io.stderr(
    err.rich
      ? `${err.warning("Nothing sent: there's no terminal to ask in.")}\n${err.next(`${err.command(line)} ${verb}s it without asking.`)}\n`
      : `siren: Nothing was sent: there's no terminal to ask in. Run ${line} to ${verb} it without asking.\n`,
  );
  return 1;
}

/**
 * `siren plan launch <id>`: shows what launching would change, asks, and
 * launches the plan at the version shown. Siren applies its recipe as one
 * import and deletes the plan, and the command follows the import to its
 * end. With --yes it needs --version, so it launches the plan the caller
 * checked. --dry-run shows the changes and launches nothing.
 */
export async function planLaunch(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  const { io, values } = input;
  const id = planIdOf(input.args[0]);
  let version = versionOf(values.version);
  await run.signedIn();
  if (values.yes === true && version === undefined && values['dry-run'] !== true) {
    let now: number | undefined;
    try {
      now = (await run.siren().plans.get(id)).version;
    } catch (error) {
      throw planRefusal(run, error, id, run.command(`plan get ${id}`));
    }
    throw new CliRefusal(`Name the version of plan ${id} you checked.`, {
      why: '--yes launches without showing the changes, so Siren needs the version you read, to launch nothing someone changed since.',
      fixLead: `Run ${run.command(`plan changes ${id}`)}, then`,
      fix: run.command(`plan launch ${id} --version ${now} --yes`),
    });
  }
  const report = await changesOf(run, id);
  const out = styleFor(io, 'stdout', values);
  const problems = rows(report.problems);
  if (problems.length > 0) {
    throw new CliRefusal(`Plan ${id} can't launch yet.`, {
      why: 'Siren found problems that stop it, so nothing was sent.',
      problems: problems.map((problem) => ({ at: say(problem.path ?? problem.key ?? 'plan') || 'plan', message: say(problem.message) })),
      fixLead: 'Fix them, then run',
      fix: run.command(`plan launch ${id}`),
      fixWords: 'again',
    });
  }
  // A plan that makes, changes and removes nothing would launch an empty import and delete itself, so it stops here.
  if (changesNothing(report) && values['dry-run'] !== true) {
    throw new CliRefusal(`Plan ${id} changes nothing, so there is nothing to launch.`, {
      why: 'Its recipe makes, changes and removes no records, so Siren was sent nothing.',
      fixLead: 'Add a recipe with',
      fix: run.command(`plan merge ${id} --catalog basic-affiliate-program`),
      fixWords: `or delete the plan with ${run.command(`plan delete ${id}`)}`,
    });
  }
  if (version === undefined) version = (await run.siren().plans.get(id)).version;
  if (values.json !== true) {
    const lines = changeLines(report);
    run.print([out.bold(lines[0]!), ...wrapped(out, lines.slice(1))].join('\n'));
  }
  if (values['dry-run'] === true) {
    if (values.json === true) run.print(JSON.stringify({ launched: false, version, changes: report }, null, 2));
    else run.hint(out, `${out.command(run.command(`plan launch ${id} --version ${version}${io.interactive ? '' : ' --yes'}`))} launches it${io.interactive ? ', after asking' : ''}.`);
    return 0;
  }
  if (values.yes !== true) {
    if (!io.interactive) return noTerminal(input, run.command(`plan launch ${id} --version ${version} --yes`), 'launch');
    const typed = (await io.prompt(`Launch plan ${id} in ${orgNamed(run.current())}? It makes these changes and deletes the plan. [y/N] `)).trim().toLowerCase();
    if (typed !== 'y' && typed !== 'yes') {
      io.stderr('siren: Nothing was sent.\n');
      return 1;
    }
  }
  let launch;
  try {
    launch = await run.siren().plans.launch(id, { version });
  } catch (error) {
    throw await writeRefusal(run, error, id, (at) => run.command(`plan launch ${id}${at === undefined ? '' : ` --version ${at}`}${values.yes === true ? ' --yes' : ''}`));
  }
  if (values['no-wait'] === true) {
    if (values.json === true) run.print(JSON.stringify(launch, null, 2));
    else {
      run.print(out.success(`Launched plan ${id} and deleted it. The import is job ${launch.jobId}.`));
      if (!run.quiet) run.print(out.next(`${out.command(run.command(`recipe status ${launch.jobId}`))} shows how far it got.`));
    }
    return 0;
  }
  if (values.json !== true) run.print(out.success(`Launched plan ${id} and deleted it. The import is job ${launch.jobId}.`));
  const code = await follow(run, input, await run.siren().recipes.import(launch.jobId), `plan ${id}`);
  // A launch is undone as one reviewable change, by a new plan Siren writes for it.
  if (code === 0 && values.json !== true) run.hint(out, `${out.command(run.command(`plan undo ${id}`))} saves a plan that undoes this launch.`);
  return code;
}

/** `siren plan delete <id>`: deletes a saved plan, after asking. Nothing else in the organization changes. */
export async function planDelete(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  const { io, values } = input;
  const id = planIdOf(input.args[0]);
  await run.signedIn();
  let plan: Plan;
  try {
    plan = await run.siren().plans.get(id);
  } catch (error) {
    throw planRefusal(run, error, id, run.command(`plan delete ${id}`));
  }
  const out = styleFor(io, 'stdout', values);
  if (values['dry-run'] === true) {
    if (values.json === true) run.print(JSON.stringify({ deleted: false, plan: withIsoTimes([plan])[0] }, null, 2));
    else run.print(`Would delete plan ${id}, ${out.bold(say(plan.name))}, at version ${plan.version}. Nothing else changes.`);
    return 0;
  }
  // Every delete reads the same: --yes, or --confirm <id> as the record deletes take it (test agents, 2026-12-07).
  if (typeof values.confirm === 'string' && values.confirm.trim() !== String(id)) {
    throw new CliRefusal('Nothing was deleted.', { why: `--confirm names ${JSON.stringify(say(values.confirm))}, and the plan is ${id}.`, fix: run.command(`plan delete ${id} --yes`) });
  }
  if (values.yes !== true && typeof values.confirm !== 'string') {
    if (!io.interactive) return noTerminal(input, run.command(`plan delete ${id} --yes`), 'delete');
    const typed = (await io.prompt(`Delete plan ${id}, "${say(plan.name)}"? It can't be undone. [y/N] `)).trim().toLowerCase();
    if (typed !== 'y' && typed !== 'yes') {
      io.stderr('siren: Nothing was sent.\n');
      return 1;
    }
  }
  try {
    await run.siren().plans.delete(id);
  } catch (error) {
    throw planRefusal(run, error, id, run.command(`plan delete ${id}`));
  }
  if (values.json === true) run.print(JSON.stringify({ deleted: true, id }, null, 2));
  else run.print(out.success(`Deleted plan ${id}, ${out.bold(say(plan.name))}. Nothing else changed.`));
  return 0;
}
