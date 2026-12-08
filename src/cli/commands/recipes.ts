import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { CallbackAccessTokenSource } from '../../auth/callback-access-token-source';
import { createHttpTransport } from '../../client';
import { ConflictError, SirenError } from '../../errors';
import { parseJsonBody } from '../../http';
import { RecipesResource, recipeProblems } from '../../resources/recipes';
import type { Recipe, RecipeCatalogEntry, RecipeCatalogFilters, RecipeImport, RecipeImportSummary, RecipePreview, RecipeProblem } from '../../resources/recipes';
import { contextOf } from '../context';
import type { CommandContext, CommandInput } from '../context';
import { enumProblem, recipeSections, schemaProblem, valueMessage } from '../recipe-schema';
import { stamp, zoneName } from '../record-view';
import { REPORT_WIDTH, clean, hanging, styleFor } from '../style';
import type { NextStep, Style } from '../style';
import { CliRefusal, CliUsageError, hostName } from '../targets';
import { isoTime, withIsoTimes } from '../times';
import { orgNamed } from './apply';

/*
 * `siren recipe`: check and apply a recipe, follow its import, export
 * the organization's setup as one, and read Beacon's ready-made recipes.
 * The design is review/cli-dx/lean-output.md in the run folder, "siren
 * recipe". Siren serves these routes to a signed-in session only.
 */

/**
 * Siren's text, cleaned for a terminal. Any value is taken, since a field a
 * type calls text can come back as a number or a list from another Siren,
 * and a recipe command must never fail on how it prints an answer.
 */
/** `text` ending in a stop, so the tool's next words start a sentence of their own (every-command run, B25). */
function sentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

function say(value: unknown): string {
  return clean(typeof value === 'string' ? value : value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value));
}

/** How often apply asks after its import, in milliseconds. */
export const IMPORT_POLL_MS = 2000;

/** The sections of a recipe in the order Siren applies them, with the word a progress line uses. Every section RecipeStanzaCounter counts is here. */
const SECTION_WORDS: Readonly<Record<string, string>> = {
  customEvents: 'Custom events',
  currencies: 'Currencies',
  autofulfillers: 'Autofulfillers',
  programs: 'Programs',
  programGroups: 'Program groups',
  distributors: 'Distributors',
  collaborators: 'People',
  collaboratorGroups: 'Groups',
  collaboratorGroupMembers: 'Group members',
  mappings: 'Mappings',
  notifications: 'Notifications',
  products: 'Products',
  conditionSets: 'Condition sets',
  enrollers: 'Enrollers',
  applicationForms: 'Forms',
  // Changes and removals to records the organization already has, named by targetId.
  recordChanges: 'Existing records',
  tracking: 'Tracking',
  commerce: 'Commerce',
};

/** A section Siren names that this tool has no word for yet, in words: applicationForms as "Application forms". */
function sectionWords(section: string): string {
  const words = section.replace(/([a-z\d])([A-Z])/g, '$1 $2').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** A recipe read from a file or standard input, with the name a message calls it. */
export interface ReadRecipe {
  recipe: Recipe;
  /** The file's name, or "The recipe" when it came on standard input. */
  shown: string;
  /** The file's name for Siren's imports list, or undefined for standard input. */
  fileName?: string;
}

/**
 * The recipe in `given`, a file, or standard input when it is `-`. Its
 * `$schema`, which an editor uses, is taken out, since Siren takes no other
 * key at a recipe's top.
 */
export async function readRecipe(input: CommandInput, given: string): Promise<ReadRecipe> {
  const fromStdin = given === '-';
  const inline = !fromStdin && given.trimStart().startsWith('{');
  const shown = fromStdin ? 'The recipe' : inline ? 'The inline recipe' : basename(given);
  let text: string;
  try {
    text = fromStdin ? await input.io.readStdin() : inline ? given : await readFile(resolve(input.io.cwd, given), 'utf8');
  } catch {
    throw new CliRefusal(`There is no file ${given}.`, { why: 'The tool reads the recipe from the file named, or from standard input with -.', fixText: 'Name a recipe file, or pipe one in with -.' });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new CliRefusal(`${shown} isn't JSON.`, {
      why: `${error instanceof Error ? error.message : 'It does not parse'}. A recipe is one JSON object.`,
      fixText: fromStdin ? 'Pipe in a recipe as JSON.' : `Fix ${shown}, then run the command again.`,
    });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new CliRefusal(`${shown} isn't a recipe.`, { why: 'A recipe is one JSON object, with sections such as programs and collaborators.', fix: input.command('recipe export'), fixWords: "prints this organization's setup as one" });
  }
  const { $schema: _schema, ...recipe } = parsed as Record<string, unknown>;
  return { recipe, shown, ...(fromStdin || inline ? {} : { fileName: basename(given) }) };
}

/** The key that names this recipe's import: the SHA-256 of its JSON with every object's keys in order. */
export function importKeyOf(recipe: Recipe, settings: { variableAnswers?: Record<string, number>; configurationOnly?: boolean; paused?: boolean } = {}): string {
  const canonical = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(canonical)
      : typeof value === 'object' && value !== null
        ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical((value as Record<string, unknown>)[key])]))
        : value;
  // The answers and options change what an apply makes, so they are hashed with the recipe. A plain apply hashes the recipe alone.
  const applied = Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined && value !== false && !(typeof value === 'object' && Object.keys(value).length === 0)));
  const hashed = Object.keys(applied).length === 0 ? recipe : { recipe, settings: applied };
  return `cli-${createHash('sha256').update(JSON.stringify(canonical(hashed))).digest('hex')}`;
}

/** Siren's refusal of a recipe as three parts, each problem at its path, or the error as it came when it is another. */
export function refusalOf(error: unknown, read: ReadRecipe, again: string): unknown {
  const found = recipeProblems(error);
  if (found.length === 0) return error;
  // A wrong value names the values the field takes, from the bundled schema (review round 2, C2-16). A missing field, a wrong
  // type and an unknown key are put in everyday words, and a problem that only repeats another is dropped (review round 3, C3-6).
  // The bundled schema only words what Siren refused. It never refuses on its own, and Siren's words win where they differ.
  const paths = found.map((problem) => (typeof problem.path === 'string' ? problem.path : ''));
  const worded = found.map((problem, at) => {
    const path = paths[at]!;
    const message = typeof problem.message === 'string' ? problem.message : '';
    const own = schemaProblem(read.recipe, path, message, paths.filter((_, other) => other !== at));
    const values = path !== '' && valueMessage(message) ? enumProblem(read.recipe, path) : undefined;
    return own === null ? undefined : { at: path === '' ? 'recipe' : say(path), message: values ?? own ?? problemMessage(problem) };
  });
  const kept = worded.filter((problem): problem is { at: string; message: string } => problem !== undefined);
  const problems = kept.length > 0 ? kept : found.map((problem) => ({ at: say(problem.path || 'recipe'), message: problemMessage(problem) }));
  return new CliRefusal(`${read.shown} has ${problems.length === 1 ? 'a problem' : `${problems.length} problems`}.`, {
    why: 'Siren checks a recipe before it makes anything, so nothing was made.',
    problems,
    fixLead: fixLeadOf(problems, read),
    fix: again,
    fixWords: 'again',
  });
}

/**
 * What to do before the command runs again. A missing field is named, with
 * where it goes, since rerunning with other flags fixes nothing: a recipe
 * with no description was told to run plan create again with --name (test
 * agents, round 4).
 */
function fixLeadOf(problems: ReadonlyArray<{ at: string; message: string }>, read: ReadRecipe): string {
  const where = read.fileName === undefined ? 'the recipe' : read.shown;
  const adds = problems.flatMap((problem) => {
    const fields = /\bneeds (.+?)\.?$/.exec(problem.message)?.[1];
    return fields === undefined ? [] : [`${fields} to ${problem.at === 'recipe' ? 'the recipe' : problem.at}`];
  });
  if (adds.length === 0) return read.fileName === undefined ? 'Fix the recipe, then run' : `Fix ${problems.length === 1 ? 'it' : 'them'} in ${read.shown}, then run`;
  const rest = adds.length < problems.length ? ` and fix the ${problems.length - adds.length === 1 ? 'other problem' : 'other problems'}` : '';
  return `Add ${adds.join(', and ')}${rest} in ${where}, then run`;
}

/** A problem's words: Siren's plain message for a missing integration or plan, else its message. */
function problemMessage(problem: RecipeProblem): string {
  const words = typeof problem.humanMessage === 'string' && problem.humanMessage !== '' ? problem.humanMessage : (problem.message ?? 'Siren refused it.');
  return say(words);
}

/** The preview flags Siren reads as import options. */
function optionsOf(values: CommandInput['values']): { configurationOnly?: boolean; paused?: boolean } {
  return { ...(values['configuration-only'] === true ? { configurationOnly: true } : {}), ...(values.paused === true ? { paused: true } : {}) };
}

/** The preview's sections as report rows, such as ["Programs", "3: Gold, Silver, Bronze"]. */
function sectionRows(preview: RecipePreview): Array<[string, string]> {
  return preview.sections
    .filter((section) => section.count > 0)
    .map((section) => {
      // Siren names each example as {key, name, meta}. A plain string is read as a name, so an older Siren still prints.
      const samples = (Array.isArray(section.samples) ? section.samples : [])
        .slice(0, 3)
        .map((sample: unknown) => (typeof sample === 'string' ? sample : typeof sample === 'object' && sample !== null ? String((sample as { name?: unknown; key?: unknown }).name ?? (sample as { key?: unknown }).key ?? '') : String(sample)))
        .filter((name) => name !== '')
        .map(clean);
      const more = section.count > samples.length ? ', …' : '';
      return [say(String(section.label)), `${section.count}${samples.length > 0 ? `: ${samples.join(', ')}${more}` : ''}`];
    });
}

/**
 * The sections Siren creates again on every apply, with the list command
 * for each and its words. People upsert by email, so they are not here.
 */
const COPIED_SECTIONS: ReadonlyArray<{ section: string; list: string; one: string; many: string; by: 'name' | 'slug'; read: (run: CommandContext, page: number) => Promise<unknown> }> = [
  { section: 'programs', list: 'programs', one: 'program', many: 'programs', by: 'name', read: (run, page) => run.siren().programs.list({ number: 200, page }) },
  { section: 'programGroups', list: 'program-groups', one: 'program group', many: 'program groups', by: 'name', read: (run, page) => run.siren().programGroups.list({ number: 200, page }) },
  { section: 'collaboratorGroups', list: 'collaborator-groups', one: 'group', many: 'groups', by: 'name', read: (run, page) => run.siren().collaboratorGroups.list({ number: 200, page }) },
  { section: 'distributors', list: 'distributors', one: 'distributor', many: 'distributors', by: 'name', read: (run, page) => run.siren().distributors.list({ number: 200, page }) },
  // A form's address is unique in an organization, so Siren makes the copy at the next free one, such as partner-application-2 (Source 18167).
  { section: 'applicationForms', list: 'application-forms', one: 'application form', many: 'application forms', by: 'slug', read: (run, page) => (page === 1 ? formsOf(run) : Promise.resolve([])) },
];

/** The organization's application forms. Their route answers every form at once. */
async function formsOf(run: CommandContext): Promise<unknown[]> {
  const http = createHttpTransport({ accessToken: new CallbackAccessTokenSource(() => run.accessToken(), () => run.refresh()), httpClient: run.io.httpClient, baseUrl: run.target.baseUrl });
  const body = await parseJsonBody(await http.request({ method: 'GET', path: '/application-forms', retriable: true }));
  const items = typeof body === 'object' && body !== null ? (body as { items?: unknown }).items : undefined;
  return Array.isArray(items) ? items : [];
}

/** The most pages of 200 the copy check reads in one section, so a huge organization costs at most this many requests. */
const COPY_CHECK_PAGES = 5;

/** One section whose records the organization already has by name, or a form by address, such as 19 programs. */
interface Copies {
  count: number;
  line: string;
  list: string;
  /** The section's word for one record, such as `program`. */
  one: string;
  /** The section's word for more than one, such as `programs`. */
  many: string;
  /** The ids of the records here that share a name with the recipe's, in the order found. */
  ids: number[];
}

/**
 * The records the recipe would make again, by name, in each section Siren
 * creates on every apply, and the forms it would make again at an address
 * one here has. Applying an export to the organization it came from copies
 * every program and form in it, so preview and apply warn first. Names and
 * addresses match without regard to case or space at the ends.
 */
async function copiesOf(run: CommandContext, recipe: Recipe): Promise<Copies[]> {
  const found: Copies[] = [];
  for (const kind of COPIED_SECTIONS) {
    const entries = recipe[kind.section];
    if (typeof entries !== 'object' || entries === null) continue;
    const wanted = (Array.isArray(entries) ? entries : Object.values(entries))
      .map((entry: unknown) => (typeof entry === 'object' && entry !== null && !('targetId' in entry) ? (entry as Record<string, unknown>)[kind.by] : undefined))
      .filter((name): name is string => typeof name === 'string' && name.trim() !== '')
      .map((name) => name.trim().toLowerCase());
    if (wanted.length === 0) continue;
    const here = new Map<string, number[]>();
    for (let page = 1; page <= COPY_CHECK_PAGES; page++) {
      const rows = (await kind.read(run, page)) as Array<Record<string, unknown>>;
      for (const row of rows) {
        const value = row[kind.by];
        if (typeof value !== 'string') continue;
        const name = value.trim().toLowerCase();
        here.set(name, [...(here.get(name) ?? []), ...(typeof row.id === 'number' ? [row.id] : [])]);
      }
      if (rows.length < 200) break;
    }
    // Review round 3, C3-5: every record that shares a name counts, so three programs named alike read as three.
    const matched = [...new Set(wanted.filter((name) => here.has(name)))];
    const ids = matched.flatMap((name) => here.get(name) ?? []);
    const count = Math.max(ids.length, matched.length);
    if (count === 0) continue;
    found.push({
      count,
      one: kind.one,
      many: kind.many,
      ids,
      list: kind.list,
      line: kind.by === 'slug'
        ? (count === 1 ? `1 ${kind.one} here already has this address.` : `${count} ${kind.many} here already have ${matched.length === 1 ? 'this address' : 'these addresses'}.`)
        : (count === 1 ? `1 ${kind.one} here already has this name.` : `${count} ${kind.many} here already have ${matched.length === 1 ? 'this name' : 'these names'}.`),
    });
  }
  return found;
}

/**
 * The Next steps for a recipe whose records this organization has already:
 * change the one here, or apply it again making copies. A plain apply of a
 * recipe applied before is refused, so neither step names it (review round
 * 2, C2-10).
 */
function copySteps(run: CommandContext, out: Style, given: string, copies: readonly Copies[], yes = ''): NextStep[] {
  return [
    ...copies.map((copy) =>
      copy.count === 1 && copy.ids.length > 0
        ? { text: out.command(run.command(`${copy.list} get ${copy.ids[0]}`)), aside: `see the ${copy.one} here` }
        : { text: out.command(run.command(`${copy.list} list`)), aside: `see the ${copy.many} here` },
    ),
    // Review round 5, C5-n8: --again is there for a recipe Siren applied before, which a name here hints at, so the step says what it is for.
    { text: out.command(run.command(`recipe apply ${given} --again --copy${yes}`)), aside: 'make copies, applying it again if Siren applied it before' },
  ];
}

/**
 * A report's Next block: under the report in a terminal, and on standard
 * error through a pipe, so standard output holds the report alone, as the
 * lists do (review round 1, C12, and round 2, C2-17).
 */
function printReport(run: CommandContext, input: CommandInput, out: Style, report: Parameters<Style['report']>[0]): void {
  // --quiet prints the result without its Next steps (UAT round 3). It used to print nothing from recipe preview.
  const next = run.quiet ? [] : (report.next ?? []);
  if (run.quiet) report = { ...report, next: [] };
  if (out.rich || next.length === 0) {
    run.print(out.report(report).replace(/\n$/, ''));
    return;
  }
  run.print(out.report({ ...report, next: [] }).replace(/\n$/, ''));
  const err = styleFor(input.io, 'stderr', input.values);
  input.io.stderr(err.report({ headline: '', mark: false, next }).replace(/^\n/, ''));
}

/** `siren recipe check <json|file|->`: what applying it would make. Writes nothing. */
export async function recipesPreview(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  const given = input.args[0]!;
  const read = await readRecipe(input, given);
  await run.signedIn();
  let preview: RecipePreview;
  try {
    preview = await run.siren().recipes.preview(read.recipe, optionsOf(input.values));
  } catch (error) {
    throw refusalOf(error, read, run.command(`recipe check ${given}`));
  }
  if (input.values.json === true) {
    run.print(JSON.stringify(preview, null, 2));
    return 0;
  }
  const out = styleFor(input.io, 'stdout', input.values);
  const copies = await copiesOf(run, read.recipe);
  // Review round 4, C4-6: with no terminal to ask in, the step carries --yes, so it runs as printed.
  const yes = input.io.interactive ? '' : ' --yes';
  const apply = { text: out.command(run.command(`recipe apply ${given}${yes}`)), aside: yes === '' ? 'apply it, after asking' : 'apply it' };
  // The warning comes first, where it can't be missed under the sections and Next.
  for (const copy of copies) run.print(out.warning(`${copy.line} Applying makes ${copy.count === 1 ? 'a copy' : 'copies'}, so apply needs --copy.`));
  printReport(run, input, out, {
    headline: `${out.bold(read.shown)} would make ${preview.sections.some((section) => section.count > 0) ? 'these' : 'nothing'} in ${orgNamed(run.current())}.`,
    mark: false,
    rows: [...sectionRows(preview), ...preview.variables.map((variable) => [`Needs`, `${say(variable.name)} (a ${say(variable.type)}, --var ${say(variable.key)}=<id>)`] as [string, string])],
    // A recipe that copies records leads with changing the one here, then making copies on purpose.
    next: copies.length > 0 ? copySteps(run, out, given, copies, yes) : [apply],
  });
  return 0;
}

/** `--var key=id,key=id` as Siren's variableAnswers. */
function variableAnswersOf(value: string | boolean | undefined): Record<string, number> {
  if (typeof value !== 'string' || value === '') return {};
  const answers: Record<string, number> = {};
  for (const pair of value.split(',')) {
    const match = /^\s*([A-Za-z][A-Za-z0-9_-]{0,63})=(\d+)\s*$/.exec(pair);
    if (match === null || Number(match[2]) < 1) throw new CliUsageError(`--var takes key=<id> pairs joined by commas, such as --var partnerProgram=4, and got ${JSON.stringify(pair.trim())}.`);
    answers[match[1]!] = Number(match[2]);
  }
  return answers;
}

/**
 * `siren recipe apply <json|file|->`: previews the recipe, asks for each record
 * it uses that --var did not name, asks before applying, applies it under an
 * import key made from its content, and follows the import to its end.
 */
export async function recipesApply(input: CommandInput): Promise<number> {
  if (input.values['dry-run'] === true) return recipesPreview(input);
  const run = contextOf(input);
  const { io, values } = input;
  const given = input.args[0]!;
  const json = values.json === true;
  const read = await readRecipe(input, given);
  const session = await run.signedIn();
  const recipes = run.siren().recipes;
  const options = optionsOf(values);
  const again = run.command(`recipe apply ${given}`);
  let preview: RecipePreview;
  try {
    preview = await recipes.preview(read.recipe, options);
  } catch (error) {
    throw refusalOf(error, read, again);
  }

  // The records the recipe uses but does not make: --var names them, or a terminal asks.
  const answers = variableAnswersOf(values.var);
  const unanswered = preview.variables.filter((variable) => answers[variable.key] === undefined);
  if (unanswered.length > 0 && !io.interactive) {
    throw new CliRefusal(`${read.shown} uses ${unanswered.length === 1 ? 'a record' : `${unanswered.length} records`} it doesn't make.`, {
      why: `Name ${unanswered.length === 1 ? 'it' : 'each'} by id: ${unanswered.map((variable) => `${say(variable.key)} (a ${say(variable.type)})`).join(', ')}.`,
      fix: run.command(`recipe apply ${given} --var ${unanswered.map((variable) => `${say(variable.key)}=<id>`).join(',')}`),
    });
  }
  for (const variable of unanswered) {
    const typed = (await io.prompt(`${say(variable.name)}, the id of a ${say(variable.type)}: `)).trim();
    if (!/^\d+$/.test(typed) || Number(typed) < 1) {
      throw new CliRefusal('Nothing applied.', { why: `${say(variable.name)} needs the id of a ${say(variable.type)}, a whole number.`, fix: again, fixWords: 'to be asked again' });
    }
    answers[variable.key] = Number(typed);
  }

  const out = styleFor(io, 'stdout', values);
  const err = styleFor(io, 'stderr', values);
  const org = orgNamed(session);
  if (json && values.yes !== true) {
    // A script gets the preview, and nothing is sent without --yes, as with no terminal.
    run.print(JSON.stringify({ preview, applied: false }, null, 2));
    return 1;
  }
  const copies = await copiesOf(run, read.recipe);
  // Siren makes a recipe's programs, groups and distributors anew on each apply, so it can't update them in place. Any apply that would copy
  // one stops, with --again or without, so following a step that copied once never disarms the check (review round 1, C9, and round 3, C3-5).
  if (values.copy !== true && copies.length > 0) {
    const first = copies[0]!;
    const named = copies.map((copy) => `${copy.count} ${copy.count === 1 ? copy.one : copy.many}${copy.ids.length > 0 ? ` (${copy.ids.join(', ')})` : ''}`).join(' and ');
    throw new CliRefusal(`Applying ${read.shown}${values.again === true ? ' again' : ''} would copy ${named} this organization has.`, {
      why: "Siren makes a recipe's programs, groups and distributors anew on every apply, so it can't update them in place. Nothing was sent.",
      fixLead: 'Rename it in the recipe, or run',
      fix: run.command(`recipe apply ${given}${values.again === true ? ' --again' : ''} --copy${values.yes === true || !io.interactive ? ' --yes' : ''}`),
      fixWords: 'to make the copies anyway',
    });
  }
  if (!json) {
    // Review round 4, C4-7: --copy was asked for, so the line says what it does, not that it's needed.
    for (const copy of copies) run.print(out.warning(`${copy.line} --copy makes ${copy.count === 1 ? 'a copy' : 'copies'}.`));
    run.print(out.report({ headline: `${out.bold(read.shown)} would make ${preview.sections.some((section) => section.count > 0) ? 'these' : 'nothing'}.`, mark: false, rows: sectionRows(preview) }).replace(/\n$/, ''));
  }
  if (values.yes !== true) {
    if (!io.interactive) {
      // Review round 4, C4-6: the line keeps --again and --copy, which the person typed.
      const yes = run.command(`recipe apply ${given}${values.again === true ? ' --again' : ''}${values.copy === true ? ' --copy' : ''} --yes`);
      io.stderr(
        err.rich
          ? `${err.warning("Nothing sent: there's no terminal to ask in.")}\n${err.next(`${err.command(yes)} applies it without asking.`)}\n`
          : `siren: Nothing was sent: there's no terminal to ask in. Run ${yes} to apply it without asking.\n`,
      );
      return 1;
    }
    const typed = (await io.prompt(`Apply it to ${org}? [y/N] `)).trim().toLowerCase();
    if (typed !== 'y' && typed !== 'yes') {
      io.stderr(err.rich ? `${err.dim('Nothing sent.')}\n` : 'siren: Nothing was sent.\n');
      return 1;
    }
  }

  let job: RecipeImport;
  try {
    job = await recipes.apply(read.recipe, {
      ...options,
      ...(values.again === true ? {} : { importKey: importKeyOf(read.recipe, { ...options, variableAnswers: answers }) }),
      source: { kind: 'cli', ...(read.fileName === undefined ? {} : { fileName: read.fileName }) },
      ...(Object.keys(answers).length > 0 ? { variableAnswers: answers } : {}),
    });
  } catch (error) {
    const earlier = RecipesResource.earlierImport(error);
    if (error instanceof ConflictError && earlier !== undefined) {
      // Applying again makes the records anew, so the way out names changing the one here, or copies on purpose (review round 2, C2-10).
      const found = copies.length > 0 ? copies : await copiesOf(run, read.recipe).catch(() => [] as Copies[]);
      const first = found.find((copy) => copy.ids.length > 0);
      throw new CliRefusal(`${read.shown} is applied in ${org} already.`, {
        why: `Siren applies the same recipe once under its import key, so it made nothing new. ${run.command(`recipe status ${earlier.jobId}`)} shows that import.`,
        fixLead: first === undefined ? 'Run' : `${run.command(`${first.list} get ${first.ids[0]}`)} shows what it made. To make it again, run`,
        fix: run.command(`recipe apply ${given} --again${found.length > 0 ? ' --copy' : ''}${values.yes === true ? ' --yes' : ''}`),
        fixWords: found.length > 0 ? 'to make its records again as copies' : 'to apply it again, which makes its records anew',
      });
    }
    throw refusalOf(error, read, again);
  }

  if (values['no-wait'] === true) {
    if (json) run.print(JSON.stringify(job, null, 2));
    else {
      run.print(out.success(`Started importing ${out.bold(read.shown)} as ${job.jobId}.`));
      if (!run.quiet) run.print(out.next(`${out.command(run.command(`recipe status ${job.jobId}`))} shows how far it got.`));
    }
    return 0;
  }
  return follow(run, input, job, read.shown);
}

/** The progress line, such as "Programs 3/3 · Groups 2/2 · People 18/40". */
export function progressLine(job: Pick<RecipeImport, 'perStanzaTotals' | 'perStanzaProcessed' | 'processedItems' | 'totalItems'>): string {
  const sections = Object.entries(job.perStanzaTotals).filter(([, total]) => total > 0);
  if (sections.length === 0) return `${job.processedItems}/${job.totalItems}`;
  return sections.map(([section, total]) => `${SECTION_WORDS[section] ?? sectionWords(say(section))} ${job.perStanzaProcessed[section] ?? 0}/${total}`).join(' · ');
}

/** Asks after the import every {@link IMPORT_POLL_MS} until it ends, with a progress line, then prints its report. Ctrl-C stops the watching, not the import. */
export async function follow(run: CommandContext, input: CommandInput, started: RecipeImport, shown: string): Promise<number> {
  const { io, values } = input;
  const err = styleFor(io, 'stderr', values);
  const json = values.json === true;
  const spinner = json ? undefined : err.spinner(`Importing ${shown}: ${progressLine(started)}`, (text) => io.stderr(text));
  const watching = () => undefined;
  io.signal?.addEventListener('abort', watching);
  let job = started;
  try {
    while (job.status !== 'complete' && job.status !== 'failed') {
      await io.sleep(IMPORT_POLL_MS);
      if (io.signal?.aborted) {
        spinner?.cancel();
        io.stderr(`${err.rich ? err.next(`${err.command(run.command(`recipe status ${job.jobId}`))} shows how far it got. The import goes on.`) : `siren: Stopped watching. The import goes on. Run ${run.command(`recipe status ${job.jobId}`)} to see how far it got.`}\n`);
        return 130;
      }
      job = await run.siren().recipes.import(job.jobId);
      spinner?.update(`Importing ${shown}: ${progressLine(job)}`);
    }
  } finally {
    io.signal?.removeEventListener('abort', watching);
  }
  if (json) {
    run.print(JSON.stringify(job, null, 2));
    // The same exit code as the text form: a complete import with failures still exits 1 (review of PR 94).
    return job.status === 'complete' && job.failedItems === 0 ? 0 : 1;
  }
  spinner?.cancel();
  await printImport(run, input, job, shown);
  return job.status === 'complete' && job.failedItems === 0 ? 0 : 1;
}

/** Siren's count of the records an import made, changed and removed, as "Made 5 · Changed 6 · Removed 0", when it gives one. */
export function tallyRows(job: Pick<RecipeImport, 'tally'>): Array<[string, string]> {
  const tally = job.tally;
  if (typeof tally !== 'object' || tally === null) return [];
  const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
  return [['Records', `Made ${count(tally.made)} · Changed ${count(tally.changed)} · Removed ${count(tally.removed)}`]];
}

/**
 * The emails an import set going, a row for each thing that sent them, such as
 * `"Welcome" 2 now · "Week one" 2 in 3 days, all by this plan's launch`, then Siren's notes about email as it words
 * them, then the enroller runs the launch started.
 */
export function emailRows(job: Pick<RecipeImport, 'emails' | 'emailNotes' | 'emailRuns'>): Array<[string, string]> {
  const emails = (Array.isArray(job.emails) ? job.emails : []).filter((row) => typeof row === 'object' && row !== null && say(row.email ?? '') !== '');
  const number = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
  const groups = new Map<string, typeof emails>();
  for (const row of emails) {
    const by = say(row.by ?? '') || 'this import';
    groups.set(by, [...(groups.get(by) ?? []), row]);
  }
  // Siren's reason ends in a period, which would sit before the row's " · " or ", by".
  const reasonOf = (row: (typeof emails)[number]) => say(row.failedReason ?? '').replace(/\.+$/, '');
  const troubled = emails.filter((row) => number(row.retrying) + number(row.failed) > 0);
  const reasons = new Set(troubled.map(reasonOf));
  // When every refused send has one reason, the rows give the counts and one line below them gives the reason (round 9).
  const shared = reasons.size === 1 ? [...reasons][0]! : undefined;
  const lines: string[] = [];
  for (const [by, group] of groups) {
    // An email that goes to two audiences in one group names each, since the subject alone can't tell them apart.
    const twice = new Set(group.map((row) => say(row.email)).filter((email, at, all) => all.indexOf(email) !== at));
    const parts = group.map((row) => {
      const now = number(row.now);
      const later = number(row.later);
      const all = now + later > 0 ? now + later : number(row.count);
      const waits = say(row.waits ?? '');
      const laterText = waits === '' ? `${later} later` : /^\d+ (?:minute|hour|day|week|month)s?$/.test(waits) ? `${later} in ${waits}` : `${later} later, ${waits}`;
      const counts = now + later === 0 ? `${all}` : [now > 0 ? `${now} now` : '', later > 0 ? laterText : ''].filter((text) => text !== '').join(' and ');
      const audience = twice.has(say(row.email)) && say(row.audience ?? '') !== '' ? ` (${say(row.audience)})` : '';
      // Sends the mail engine refused, still being tried or given up on, each with Siren's reason (round 9).
      const reason = shared === undefined ? reasonOf(row) : '';
      const trouble = [
        [number(row.retrying), 'retrying'],
        [number(row.failed), 'failed'],
      ]
        .filter(([many]) => (many as number) > 0)
        .map(([many, word]) => `${many} ${word}${reason === '' ? '' : `: ${reason}`}`);
      return [`"${say(row.email)}"${audience} ${counts}`, ...trouble].join(', ');
    });
    lines.push(`${parts.join(' · ')}, ${parts.length > 1 ? 'all ' : ''}by ${by}`);
  }
  if (shared !== undefined) {
    for (const [field, word] of [
      ['retrying', 'retrying'],
      ['failed', 'failed'],
    ] as const) {
      const many = troubled.reduce((sum, row) => sum + number(row[field]), 0);
      if (many > 0) lines.push(`${many} ${many === 1 ? 'email' : 'emails'} ${word}${shared === '' ? '' : `: ${shared}`}`);
    }
  }
  for (const note of Array.isArray(job.emailNotes) ? job.emailNotes : []) if (typeof note === 'string' && note.trim() !== '') lines.push(say(note.trim()));
  // The runs the launch started send their own emails, which a later read of the import counts under the same words.
  const runs = (Array.isArray(job.emailRuns) ? job.emailRuns : []).filter((one) => typeof one === 'object' && one !== null && say(one.by ?? '') !== '').map((one) => `${say(one.by)}, job ${say(one.jobId)}`);
  return [...lines.map((line, at): [string, string] => [at === 0 ? 'Emails' : '', line]), ...runs.map((line, at): [string, string] => [at === 0 ? 'Runs' : '', line])];
}

/** How many of the import's emails the mail engine refused for good, which the report's headline warns of. */
export function emailsFailed(job: Pick<RecipeImport, 'emails'>): number {
  return (Array.isArray(job.emails) ? job.emails : []).reduce((sum, row) => sum + (typeof row?.failed === 'number' && Number.isFinite(row.failed) ? row.failed : 0), 0);
}

/** An import as a report: what it made, the people, and each failure. */
async function printImport(run: CommandContext, input: CommandInput, job: RecipeImport, shown: string, undoRows: Array<[string, string]> = []): Promise<void> {
  const out = styleFor(input.io, 'stdout', input.values);
  const people = job.collaboratorSummary;
  // An import that only removes records counts nothing, so 0/0 says nothing and the Removed rows say it all.
  const counted = job.totalItems > 0 || Object.values(job.perStanzaTotals ?? {}).some((total) => total > 0);
  const rows: Array<[string, string]> = [['Import', job.jobId], ...undoRows, ...(counted ? [['Progress', progressLine(job)] as [string, string]] : []), ...tallyRows(job), ...madeRows(job), ...updatedRows(job), ...(await joinedRows(run, job)), ...removedRows(job), ...removedNotes(job), ...emailRows(job)];
  if (people.added + people.updated + people.skipped + people.failed > 0) {
    // Siren marks a person the launch wrote nothing to `changed: false` (e597b8e175), and still counts them updated.
    const same = unchangedCount(job);
    rows.push(['People', `${people.added} added, ${people.updated - same} updated, ${same > 0 ? `${same} unchanged, ` : ''}${people.skipped} skipped, ${people.failed} failed${people.emailed > 0 ? `, ${people.emailed} emailed` : ''}`]);
  }
  const failures = [
    ...job.collaboratorResults.filter((row) => row.outcome === 'failed').map((row) => `${say(String(row.email ?? row.key ?? 'someone'))}: ${say(String(row.reason ?? row.message ?? 'failed'))}`),
    ...job.programResults.filter((row) => row.outcome === 'failed' || row.outcome === 'drafted').map((row) => `${say(String(row.key ?? 'a program'))}: ${say(String(row.reason ?? row.message ?? row.outcome))}`),
  ];
  const ended = job.status === 'complete';
  const bounced = emailsFailed(job);
  const headline = ended
    ? `Applied ${out.bold(shown)}${job.failedItems === 0 ? '' : `, with ${job.failedItems} failed`}${bounced === 0 ? '' : `${job.failedItems === 0 ? ', but' : ', and'} ${bounced} ${bounced === 1 ? 'email' : 'emails'} failed to send`}.`
    : `Importing ${out.bold(shown)} failed.`;
  const text = out.report({ headline, mark: ended && job.failedItems === 0 && bounced === 0, rows, tips: failures.length > 0 ? failures.slice(0, 10) : undefined }).replace(/\n$/, '');
  run.print(text);
  if (job.errorMessage) run.print(out.warning(say(job.errorMessage)));
  if (failures.length > 10) run.print(out.dim(`${failures.length - 10} more failed. ${run.command(`recipe status ${job.jobId} --json`)} lists them all.`));
}

/** The words a made record's row uses, by the recipe section Siren names it under, in the order the rows print. */
const MADE_WORDS: Readonly<Record<string, string>> = {
  programs: 'Program',
  programGroups: 'Program group',
  distributors: 'Distributor',
  collaboratorGroups: 'Group',
  collaborators: 'Person',
  notifications: 'Notification',
  applicationForms: 'Form',
  conditionSets: 'Condition set',
  enrollers: 'Enroller',
  currencies: 'Currency',
  autofulfillers: 'Autofulfiller',
  customEvents: 'Custom event',
  products: 'Product',
  mappings: 'Mapping',
};

/** The words a removed record's row uses, by its recipe section or kind. */
const REMOVED_WORDS: Readonly<Record<string, string>> = {
  ...MADE_WORDS,
  program: 'Program',
  programGroup: 'Program group',
  distributor: 'Distributor',
  collaboratorGroup: 'Group',
  conditionSet: 'Condition set',
  enroller: 'Enroller',
  notification: 'Notification',
  applicationForm: 'Form',
  collaborator: 'Person',
};

/**
 * A row for each record the import removed, such as ["Removed", "group 64 ·
 * Undo check group"], from the import's `removed`: a list of {kind, id,
 * name}, or a map of section to such a list or to key and id, as `created`
 * is read. An undo plan's launch removes what an earlier one made.
 */
export function removedRows(job: Pick<RecipeImport, 'removed'>): Array<[string, string]> {
  const removed = job.removed;
  const entries: Array<{ word: string; record: Record<string, unknown> }> = [];
  const wordOf = (kind: unknown) => (typeof kind === 'string' ? (REMOVED_WORDS[kind] ?? kind.replace(/([a-z])([A-Z])/g, '$1 $2')) : 'record').toLowerCase();
  const add = (kind: unknown, value: unknown) => {
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) entries.push({ word: wordOf((value as Record<string, unknown>).kind ?? (value as Record<string, unknown>).type ?? (value as Record<string, unknown>).section ?? kind), record: value as Record<string, unknown> });
    else if (typeof value === 'number' || typeof value === 'string') entries.push({ word: wordOf(kind), record: { id: value } });
  };
  if (Array.isArray(removed)) for (const value of removed) add(undefined, value);
  else if (typeof removed === 'object' && removed !== null) {
    for (const [section, value] of Object.entries(removed)) {
      if (Array.isArray(value)) for (const one of value) add(section, one);
      else if (typeof value === 'object' && value !== null) for (const [key, id] of Object.entries(value)) add(section, typeof id === 'object' && id !== null ? id : { key, id });
    }
  }
  return entries.map(({ word, record }, at) => {
    const name = say(record.name ?? record.key ?? '');
    return [at === 0 ? 'Removed' : '', `${word} ${say(record.id ?? '?')}${name === '' ? '' : ` · ${name}`}`];
  });
}

/**
 * A row for each record the import made, with its id and name, such as
 * ["Made", "program 7 · CLI review program"], from the import's `created`
 * map (review round 1, C9 and C18). People are left out past the first
 * five, since a recipe may add hundreds, and the People row counts them.
 */
export function madeRows(job: Pick<RecipeImport, 'created'>): Array<[string, string]> {
  const created = (job.created ?? {}) as Record<string, unknown>;
  const lines: string[] = [];
  // Every section Siren lists, in the order above, then any this tool has no word for yet.
  const sections = [...Object.keys(MADE_WORDS).filter((section) => section in created), ...Object.keys(created).filter((section) => !(section in MADE_WORDS))];
  for (const section of sections) {
    const word = (MADE_WORDS[section] ?? sectionWords(section).replace(/s$/, '')).toLowerCase();
    // Siren lists each as {key, id, name}, a currency by its code, and an autofulfiller by currency and method. A map of
    // key to id or to such a record is read too.
    const value = created[section];
    const entries = Array.isArray(value) ? (value as unknown[]) : typeof value === 'object' && value !== null ? Object.entries(value).map(([key, id]) => (typeof id === 'object' && id !== null ? { key, ...id } : { key, id })) : [];
    const records = entries.filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null);
    const shown = section === 'collaborators' ? records.slice(0, 5) : records;
    for (const record of shown) {
      const id = say(record.id ?? record.code ?? '');
      const name = say(record.name ?? (record.method !== undefined ? [record.currency, record.method].filter((part) => part !== undefined).map(say).join(', ') : (record.key ?? '')));
      lines.push(`${word}${id === '' ? '' : ` ${id}`}${name === '' ? '' : id === '' ? ` ${name}` : ` · ${name}`}`);
    }
    if (shown.length < records.length) lines.push(`and ${records.length - shown.length} more ${records.length - shown.length === 1 ? 'person' : 'people'}`);
  }
  return lines.map((line, at) => [at === 0 ? 'Made' : '', line]);
}

/** The plan whose launch ran an import: Siren's planId, its undo object's, or the import's source when that names a plan. */
export function launchedBy(job: Pick<RecipeImportSummary, 'plan' | 'planId' | 'undo' | 'source'>): number | undefined {
  const source = (job.source ?? {}) as Record<string, unknown>;
  for (const value of [job.plan?.id, job.planId, job.undo?.planId, source.planId, source.kind === 'plan' ? source.id : undefined]) {
    const id = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
    if (typeof id === 'number' && Number.isInteger(id) && id > 0) return id;
  }
  return undefined;
}

/** Siren's word that an import can't be undone, when it gives one. */
function undoRefused(job: Pick<RecipeImportSummary, 'undo'>): string | undefined {
  const undo = job.undo;
  if (typeof undo !== 'object' || undo === null || undo.available !== false) return undefined;
  return typeof undo.reason === 'string' && undo.reason !== '' ? undo.reason : "Siren says this launch can't be undone.";
}

/**
 * The command that undoes an import: recipe undo when Siren gives the import's own undo route, else plan undo for the
 * plan that launched it, or nothing when Siren says it can't be undone or the import runs yet.
 */
function undoCommand(run: CommandContext, job: RecipeImportSummary): string | undefined {
  if (undoRefused(job) !== undefined) return undefined;
  if (typeof job.undo?.path === 'string' && job.undo.path !== '') return run.command(`recipe undo ${job.jobId}`);
  const planId = launchedBy(job);
  return planId === undefined || job.status !== 'complete' ? undefined : run.command(`plan undo ${planId}`);
}

/**
 * An import as JSON with `undo` filled in: the plan that launched it, and the command that undoes, rolls back or
 * reverses it (test agents, round 7). Siren's own undo fields are kept.
 */
export function withUndo<T extends RecipeImportSummary>(run: CommandContext, job: T): T {
  const planId = launchedBy(job);
  const command = undoCommand(run, job);
  if (planId === undefined && command === undefined && (job.undo ?? null) === null) return job;
  return { ...job, undo: { ...(job.undo ?? {}), ...(planId === undefined || job.undo?.planId !== undefined ? {} : { planId }), ...(command === undefined ? {} : { command }) } };
}

/** The rows that say which plan launched an import, and how to undo it and what that does. */
function undoRowsOf(run: CommandContext, out: { command(text: string): string }, job: RecipeImport): Array<[string, string]> {
  const planId = launchedBy(job);
  const rows: Array<[string, string]> = [];
  if (planId !== undefined) rows.push(['Plan', `${planId}${say(job.plan?.name ?? '') === '' ? '' : ` · ${say(job.plan?.name)}`}, which launched this import`]);
  const refused = undoRefused(job);
  const command = undoCommand(run, job);
  if (refused !== undefined) rows.push(['Undo', refused]);
  else if (command !== undefined) {
    const does = say(job.undo?.does ?? '');
    rows.push(['Undo', does === '' ? `${out.command(command)} saves a plan that rolls it back` : out.command(command)]);
    if (does !== '') rows.push(['', does]);
  }
  return rows;
}

/**
 * A row for each person the import put in a record the organization already had, such as "Dana Reyes joined Creator
 * Circle", from the import's `bindings` link results (round 7). Siren names the people by recipe key and the record by
 * id, so the person's name comes from what the import made, and the record's from Siren. Each place someone left comes
 * the same way from a `removeBindings` row, as "Rhea Vance left Standard Affiliate" under its own Left row.
 */
async function joinedRows(run: CommandContext, job: RecipeImport): Promise<Array<[string, string]>> {
  const bindings = (Array.isArray(job.linkResults) ? job.linkResults : []).filter((row) => (row.field === 'bindings' || row.field === 'removeBindings') && row.outcome !== 'failed' && Array.isArray(row.added) && row.added.length > 0);
  if (bindings.length === 0) return [];
  const people = new Map<string, string>();
  for (const result of Array.isArray(job.collaboratorResults) ? job.collaboratorResults : []) if (typeof result.key === 'string') people.set(result.key, say(result.name ?? result.email ?? result.key));
  const made = (job.created ?? {}).collaborators;
  for (const person of Array.isArray(made) ? made : []) {
    if (typeof person === 'object' && person !== null && typeof (person as Record<string, unknown>).key === 'string' && say((person as Record<string, unknown>).name ?? '') !== '') people.set(String((person as Record<string, unknown>).key), say((person as Record<string, unknown>).name));
  }
  const siren = run.siren();
  const readers: Record<string, ((id: number) => Promise<unknown>) | undefined> = {
    collaboratorGroups: (id) => siren.collaboratorGroups.retrieve(id),
    programs: (id) => siren.programs.retrieve(id),
    distributors: (id) => siren.distributors.retrieve(id),
  };
  const words: Record<string, string> = { collaboratorGroups: 'group', programs: 'program', distributors: 'distributor' };
  const lines: string[] = [];
  const leaves: string[] = [];
  for (const row of bindings) {
    const stanza = say(row.stanza);
    const id = typeof row.id === 'number' ? row.id : Number(row.id ?? row.targetId);
    let place = say(row.name ?? '');
    if (place === '' && Number.isInteger(id) && id > 0) {
      try {
        const record = (await readers[stanza]?.(id)) as Record<string, unknown> | undefined;
        place = say(record?.name ?? '');
      } catch {
        // A record Siren won't read is named by its kind and id below.
      }
    }
    // A record the import made has a key and `made: true` in place of an id, so its name comes from what the import made.
    if (place === '' && say(row.key ?? '') !== '' && (row.made === true || !(Number.isInteger(id) && id > 0))) {
      const made = ((job.created ?? {}) as Record<string, unknown>)[stanza];
      const entry = (Array.isArray(made) ? made : []).find((one) => typeof one === 'object' && one !== null && (one as Record<string, unknown>).key === row.key) as Record<string, unknown> | undefined;
      place = say(entry?.name ?? '');
      if (place === '') place = `${words[stanza] ?? sectionWords(stanza).toLowerCase()} ${say(entry?.id ?? row.key)}`;
    }
    if (place === '') place = `${words[stanza] ?? sectionWords(stanza).toLowerCase()} ${say(row.id)}`;
    // Siren names each person who joined in addedRecords, which a name from the results only backs up.
    const named = new Map((Array.isArray(row.addedRecords) ? row.addedRecords : []).filter((one): one is Record<string, unknown> => typeof one === 'object' && one !== null).map((one) => [say(one.key ?? ''), say(one.name ?? '')]));
    const left = row.field === 'removeBindings';
    for (const key of row.added as unknown[]) (left ? leaves : lines).push(`${named.get(say(key)) || people.get(say(key)) || say(key)} ${left ? 'left' : 'joined'} ${place}`);
  }
  return [...lines.map((line, at): [string, string] => [at === 0 ? 'Joined' : '', line]), ...leaves.map((line, at): [string, string] => [at === 0 ? 'Left' : '', line])];
}

/**
 * A row for each person already in Siren whom the import updated, such as ["Updated", "person 545 · Mira Lane, out of
 * the trash"], since Made lists only the people it added (round 11). Siren gives each result its id and name, and the
 * status a launch moved someone from as `gained.statusBefore`.
 */
export function updatedRows(job: Pick<RecipeImport, 'collaboratorResults'>): Array<[string, string]> {
  const results = Array.isArray(job.collaboratorResults) ? job.collaboratorResults : [];
  const rows = results.filter((row) => row.outcome === 'updated' && row.changed !== false);
  // Someone the launch wrote nothing to reads apart, so "Updated" holds only real changes (e597b8e175).
  const same = results
    .filter((row) => row.outcome === 'updated' && row.changed === false)
    .map((row, at): [string, string] => [at === 0 ? 'Unchanged' : '', `${row.id === undefined || row.id === null ? 'person' : `person ${say(row.id)}`} · ${say(row.name ?? '') || say(row.email ?? '') || say(row.key ?? '')}, already as the import has them`]);
  return [...rows.map((row, at): [string, string] => {
    const gained = typeof row.gained === 'object' && row.gained !== null ? (row.gained as Record<string, unknown>) : {};
    const before = say(gained.statusBefore ?? '');
    // Siren gives the status the import left them with as `status` (round 14). A merge leaves someone in the trash, and
    // the places it gave them earn nothing there, as plan 128 did to person 570.
    const after = say(row.status ?? '');
    const places = ['programIds', 'distributorIds', 'groupIds', 'coupons'].some((key) => Array.isArray(gained[key]) && (gained[key] as unknown[]).length > 0);
    const status =
      after === 'deleted' && (before === '' || before === 'deleted')
        ? `, stays in the trash${places ? ", so what this gave them won't earn" : ''}`
        : after === 'deleted'
          ? `, was ${before}, now in the trash`
          : before === ''
            ? ''
            : before === 'deleted'
              ? `, out of the trash${after !== '' && after !== 'active' ? `, now ${after}` : ''}`
              : `, was ${before}${after !== '' && after !== before ? `, now ${after}` : ''}`;
    const who = say(row.name ?? '') || say(row.email ?? '') || say(row.key ?? '');
    return [at === 0 ? 'Updated' : '', `${row.id === undefined || row.id === null ? 'person' : `person ${say(row.id)}`} · ${who}${status}`];
  }), ...same];
}

/** How many people the import counted as updated but wrote nothing to, which Siren marks `changed: false`. */
export function unchangedCount(job: Pick<RecipeImport, 'collaboratorResults'>): number {
  return (Array.isArray(job.collaboratorResults) ? job.collaboratorResults : []).filter((row) => row.outcome === 'updated' && row.changed === false).length;
}

/** The notes Siren gives a person it removed, such as places it took them out of before the trash, one line each. */
function removedNotes(job: Pick<RecipeImport, 'collaboratorResults' | 'linkResults'>): Array<[string, string]> {
  // A person named in a removeBindings row already has a Left line, so their "Left the program …" note would say it twice.
  const leavers = new Set((Array.isArray(job.linkResults) ? job.linkResults : []).filter((row) => row.field === 'removeBindings' && Array.isArray(row.added)).flatMap((row) => (row.added as unknown[]).map((key) => say(key))));
  const lines: string[] = [];
  for (const row of Array.isArray(job.collaboratorResults) ? job.collaboratorResults : []) {
    if (row.outcome !== 'removed' || !Array.isArray(row.notes)) continue;
    const who = say(row.name ?? '') || say(row.email ?? '') || say(row.key ?? '');
    const left = leavers.has(say(row.key ?? ''));
    for (const note of row.notes) if (typeof note === 'string' && note.trim() !== '' && !(left && /^Left the /.test(note.trim()))) lines.push(`${who}: ${say(note.trim())}`);
  }
  return lines.map((line) => ['', line]);
}

/** `siren recipe status <jobId>`: one import, its progress per section and how the people went. */
export async function recipesStatus(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  await run.signedIn();
  const jobId = input.args[0]!;
  if (!/^[a-zA-Z0-9]+$/.test(jobId)) throw new CliUsageError(`${JSON.stringify(jobId)} isn't an import id. Import ids are letters and digits, as siren recipe imports lists them.`);
  const job = await run.siren().recipes.import(jobId);
  if (input.values.json === true) {
    run.print(JSON.stringify(withUndo(run, job), null, 2));
    return 0;
  }
  const out = styleFor(input.io, 'stdout', input.values);
  const undoRows = undoRowsOf(run, out, job);
  if (job.status !== 'complete' && job.status !== 'failed') {
    run.print(out.report({ headline: `Import ${job.jobId} is ${say(job.status)}.`, mark: false, rows: [['Progress', progressLine(job)], ...undoRows.slice(0, 1)] }).replace(/\n$/, ''));
    return 0;
  }
  await printImport(run, input, job, job.source?.fileName ? say(job.source.fileName) : `import ${job.jobId}`, undoRows);
  // Source 18116: an import is undone as one reviewable change, by a plan that names what it made by targetId.
  if (job.status === 'complete' && undoRows.length === 0) {
    run.hint(out, `To undo it, run ${out.command(run.command('plan undo <plan id>'))} when a plan launched it. Otherwise save a plan whose entries name what it made by targetId, with remove: true or changes back to what was there, and launch it. ${out.command(run.command('plan --help'))} shows an example.`);
  }
  return 0;
}

/** A whole number from 1 to `most` from a flag, or undefined when the flag is not given. */
function countOf(flag: string, value: string | boolean | undefined, most: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^\d+$/.test(value) || Number(value) < 1 || Number(value) > most) throw new CliUsageError(`${flag} takes a whole number from 1 to ${most}, and got ${JSON.stringify(value)}.`);
  return Number(value);
}

/** `siren recipe imports`: the organization's recent imports, newest first. */
export async function recipesImports(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  const limit = countOf('--limit', input.values.limit, 100);
  await run.signedIn();
  const items = await run.siren().recipes.imports(limit === undefined ? {} : { limit });
  if (input.values.json === true) {
    // Times in ISO 8601 with their offset, so a script can sort them (review round 2, C2-11).
    // Every list's --json puts its rows under items, as the record lists do (test agents, round 4).
    run.print(JSON.stringify({ items: withIsoTimes(items.map((item) => withUndo(run, item))) }, null, 2));
    return 0;
  }
  const out = styleFor(input.io, 'stdout', input.values);
  if (items.length === 0) {
    run.print(`No recipe imports in ${orgNamed(run.current())} yet.`);
    if (!run.quiet) run.print(out.next(`${out.command(run.command('recipe apply <file>'))} applies one.`));
    return 0;
  }
  const width = out.rich ? Math.min(input.io.screen?.size?.columns ?? REPORT_WIDTH, REPORT_WIDTH) : Number.POSITIVE_INFINITY;
  // Review round 2, C2-11: Siren writes the start in UTC with no zone. A terminal shows it in the reader's zone and names
  // the zone, and a pipe gets ISO 8601 with its offset, which sorts and compares.
  const zone = input.io.env.TZ;
  const started = (value: unknown) => (out.rich ? (typeof value === 'string' ? stamp(value, zone, input.io.now()) : say(value)) : (isoTime(value) ?? say(value)));
  // An import that only removes records counts nothing, so 0/0 would read as one that did nothing (round 8).
  const rows = items.map((item) => [item.jobId, started(item.dateCreated), say(item.status), item.totalItems === 0 && item.status === 'complete' ? '-' : `${item.processedItems}/${item.totalItems}`, launchedBy(item) !== undefined ? `plan ${launchedBy(item)}` : say(item.source?.fileName ?? item.source?.kind ?? '')]);
  for (const line of out.table(['ID', out.rich ? `STARTED (${zoneName(zone)})` : 'STARTED', 'STATUS', 'DONE', 'FROM'], rows, width)) run.print(line);
  // Through a pipe, standard output holds the table alone (review of PR 94).
  run.hint(out, `${out.command(run.command(`recipe status ${items[0]!.jobId}`))} shows one.`);
  // A reader who wants to roll an import back looks here first (test agents, round 7).
  const launched = items.find((item) => item.status === 'complete' && launchedBy(item) !== undefined && undoRefused(item) === undefined);
  if (launched !== undefined) run.hint(out, `${out.command(run.command(`plan undo ${launchedBy(launched)}`))} undoes, rolls back or reverses the launch of plan ${launchedBy(launched)}.`);
  else {
    const newest = items.find((item) => item.status === 'complete');
    run.hint(out, newest === undefined ? `${out.command(run.command('recipe undo <import id>'))} undoes, rolls back or reverses a finished import.` : `${out.command(run.command(`recipe undo ${newest.jobId}`))} undoes, rolls back or reverses the newest finished one.`);
  }
  return 0;
}

/** A line that isn't data: under the table in a terminal, on standard error through a pipe. */
function hint(input: CommandInput, out: { rich: boolean }, text: string): void {
  if (out.rich) input.io.stdout(`${text}\n`);
  else input.io.stderr(`${text}\n`);
}

/** `siren recipe export [--include a,b]`: the organization's setup as a recipe, on standard output. */
export async function recipesExport(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  await run.signedIn();
  const recipes = run.siren().recipes;
  if (input.values.sizes === true) {
    const sizes = await recipes.exportSizes();
    if (input.values.json === true) run.print(JSON.stringify(sizes, null, 2));
    else for (const [section, count] of Object.entries(sizes)) run.print(`${say(section)}  ${count}`);
    return 0;
  }
  const include = typeof input.values.include === 'string' ? input.values.include.split(',').map((part) => part.trim()).filter((part) => part !== '') : [];
  const err = styleFor(input.io, 'stderr', input.values);
  // Siren can take most of a minute to export, so standard error says what it is reading, with a spinner in a terminal (review round 2, C2-13).
  const spinner = input.values.quiet === true ? undefined : err.spinner(`Reading the setup of ${orgNamed(run.current())}${include.length > 0 ? ` (${include.join(', ')})` : ''}`, (text) => input.io.stderr(text));
  let exported: Awaited<ReturnType<typeof recipes.export>>;
  try {
    const ids: Record<string, string> = {};
    const selectors: Readonly<Record<string, string>> = { program: 'programs', 'program-group': 'programGroups', collaborator: 'collaborators', 'collaborator-group': 'collaboratorGroups', distributor: 'distributors' };
    for (const [flag, section] of Object.entries(selectors)) {
      const value = input.values[flag];
      if (value === undefined) continue;
      if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) throw new CliUsageError(`--${flag} takes one record id.`);
      ids[section] = value;
    }
    exported = await recipes.export({ include, ids });
  } finally {
    spinner?.cancel();
  }
  // Every-command run, B26: Siren leaves out a section it lacks without a word. UAT round 2: the bundled schema lags Siren, so a
  // name it doesn't know is sent, and refused only when Siren's export, which sends every section it has, left it out.
  const known = recipeSections();
  const unknown = include.filter((part) => !known.includes(part) && !(part in exported.recipe));
  if (unknown.length > 0) {
    throw new CliRefusal(`${unknown.map(say).join(', ')} ${unknown.length === 1 ? "isn't a section" : "aren't sections"} of a recipe on this Siren, so nothing was printed.`, {
      why: `Siren sends every section it has, empty ones too, and its export left ${unknown.length === 1 ? 'it' : 'them'} out.`,
      fix: run.command('recipe export --sizes'),
      fixWords: 'to list the sections Siren has',
    });
  }
  run.print(JSON.stringify(exported.recipe, null, 2));
  // What the export left out goes to standard error as a note, so the recipe on standard output stays whole (review round 2, C2-33).
  const left = Object.entries(exported.skipped).filter(([, rows]) => Array.isArray(rows) && rows.length > 0);
  if (left.length > 0) {
    const line = `Left out of the recipe: ${andList(left.map(([section, rows]) => leftOutWords(section, rows as unknown[])))}.`;
    input.io.stderr(`${err.rich ? err.dim(line) : line}\n`);
    // Each row Siren explains says why in its own sentence, under the count (b6c04e4bb4). Its code stays in the export's JSON.
    for (const [section, rows] of left) {
      for (const row of rows as unknown[]) {
        const why = leftOutWhy(row);
        if (why === null) continue;
        const { id, name } = row as { id?: unknown; name?: unknown };
        const noun = RECORD_WORDS[section]?.[0] ?? say(section);
        const named = typeof name === 'string' && name !== '' ? `${noun} "${say(name)}"${typeof id === 'number' || typeof id === 'string' ? ` (${say(id)})` : ''}` : noun;
        const each = `  ${named}: ${why}`;
        input.io.stderr(`${err.rich ? err.dim(each) : each}\n`);
      }
    }
  }
  // What the export wrote in place of what the org holds, such as a sorter Siren doesn't have. The CLI dropped these
  // until the live check of b48c77fdb6 (2026-12-08), so a group's sorter changed in the file without a word.
  for (const [section, rows] of Object.entries(exported.notices)) {
    const noun = RECORD_WORDS[section]?.[0] ?? section;
    for (const row of rows) {
      const named = row.name === undefined ? noun : `${noun} "${row.name}"${row.id === undefined ? '' : ` (${row.id})`}`;
      const line = `Changed in the recipe, ${named}: ${row.message}`;
      input.io.stderr(`${err.rich ? err.dim(line) : line}\n`);
    }
  }
  return 0;
}

/** Each section's words for one record and for more, such as enroller and enrollers. */
const RECORD_WORDS: Readonly<Record<string, readonly [string, string]>> = {
  programs: ['program', 'programs'],
  programGroups: ['program group', 'program groups'],
  distributors: ['distributor', 'distributors'],
  collaborators: ['person', 'people'],
  collaboratorGroups: ['group', 'groups'],
  products: ['product', 'products'],
  mappings: ['mapping', 'mappings'],
  currencies: ['currency', 'currencies'],
  autofulfillers: ['autofulfiller', 'autofulfillers'],
  notifications: ['notification', 'notifications'],
  customEvents: ['custom event', 'custom events'],
  enrollers: ['enroller', 'enrollers'],
  conditionSets: ['condition set', 'condition sets'],
  coupons: ['coupon', 'coupons'],
};

/** The sentence Siren gives for one left-out row, such as "It is in the trash.", or null from a Siren that sends only the code. */
function leftOutWhy(row: unknown): string | null {
  const why = typeof row === 'object' && row !== null ? (row as { why?: unknown }).why : undefined;
  return typeof why === 'string' && why.trim() !== '' ? say(why.trim()) : null;
}

/**
 * One section the export left out, such as `1 enroller`. A row Siren explains is said under the count in its own
 * words, and a row from an older Siren keeps its code, such as `1 enroller (draft)`.
 */
function leftOutWords(section: string, rows: readonly unknown[]): string {
  const [one, many] = RECORD_WORDS[section] ?? [say(section).replace(/s$/, ''), say(section)];
  const coded = rows.filter((row) => leftOutWhy(row) === null);
  const reasons = [...new Set(coded.map((row) => (typeof row === 'object' && row !== null && typeof (row as { reason?: unknown }).reason === 'string' ? say((row as { reason: string }).reason) : '')).filter((reason) => reason !== ''))];
  return `${rows.length} ${rows.length === 1 ? one : many}${reasons.length > 0 ? ` (${reasons.join(', ')})` : ''}`;
}

/** `["a", "b", "c"]` as `a, b and c`. */
function andList(words: readonly string[]): string {
  return words.length <= 1 ? (words[0] ?? '') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
}

/** The catalog filters from their flags: --type, --goal, --tier, --integrations, --features, --search and --limit. */
function catalogFilters(values: CommandInput['values']): RecipeCatalogFilters {
  const text = (name: string) => (typeof values[name] === 'string' && values[name] !== '' ? (values[name] as string) : undefined);
  const filters: RecipeCatalogFilters = {};
  if (text('type')) filters.type = text('type');
  if (text('goal')) filters.goal = text('goal');
  if (text('tier')) filters.tier = text('tier');
  if (text('integrations')) filters.integrations = text('integrations');
  if (text('features')) filters.requiredFeatures = text('features');
  if (text('search')) filters.q = text('search');
  const limit = countOf('--limit', values.limit, 100);
  if (limit !== undefined) filters.limit = limit;
  return filters;
}

/**
 * Siren's catalog, or a refusal that says what a 502 means there: Siren
 * reads the catalog from Beacon, and Beacon didn't answer. Nothing else in
 * `siren recipe` needs Beacon, so the refusal says so.
 */
export async function catalogOf(run: CommandContext, filters: RecipeCatalogFilters = {}) {
  try {
    return await run.siren().recipes.catalog(filters);
  } catch (error) {
    if (error instanceof SirenError && error.statusCode === 502) {
      throw new CliRefusal("Siren couldn't reach Beacon, which serves the ready-made recipes.", {
        // Review round 3, C3-12: the two sentences that carry it. --verbose shows what Siren said.
        why: 'Only the catalog needs Beacon.',
        fixText: 'Try the catalog again in a few minutes.',
        detail: [`HTTP status: 502`, `${hostName(run.target.baseUrl)} said: ${say(error.message.replace(/^Siren: /, ''))}`],
      });
    }
    throw error;
  }
}

/** `siren recipe catalog`: Beacon's ready-made recipes, with whether each fits this organization. */
export async function recipeCatalog(input: CommandInput): Promise<number> {
  if (input.args[0] !== undefined) return recipesShow(input);
  const run = contextOf(input);
  const filters = catalogFilters(input.values);
  await run.signedIn();
  const catalog = await catalogOf(run, filters);
  if (input.values.json === true) {
    // Every list's --json puts its rows under items, as the record lists do (test agents, round 4).
    run.print(JSON.stringify({ items: catalog.recipes.map(({ recipe: _recipe, ...entry }) => entry) }, null, 2));
    return 0;
  }
  const out = styleFor(input.io, 'stdout', input.values);
  if (catalog.recipes.length === 0) {
    hint(input, out, 'No ready-made recipes match.');
    return 0;
  }
  // A FITS column only when some recipe doesn't fit, since a column of yes tells the reader nothing (review round 1, C5).
  const someDontFit = catalog.recipes.some((entry) => !entry.fits);
  const rows = catalog.recipes.map((entry) => [
    say(String(entry.slug ?? entry.id ?? '')),
    say(String(titleOf(entry))),
    say(firstSentence(entry.description)),
    ...(someDontFit ? [entry.fits ? 'yes' : entry.requiredPlan ? `needs ${say(entry.requiredPlan)}` : 'no'] : []),
  ]);
  const width = out.rich ? out.width : Number.POSITIVE_INFINITY;
  // A terminal too narrow to give the description a readable column prints each recipe as its key over its
  // name and description, so no column wraps a word to a line (review round 1, C8).
  const room = width - Math.max(6, ...rows.map((row) => row[0]!.length)) - Math.max(4, ...rows.map((row) => row[1]!.length)) - 4 - (someDontFit ? 12 : 0);
  if (out.rich && room < 36) {
    rows.forEach((row, at) => {
      if (at > 0) run.print('');
      run.print(out.bold(row[0]!));
      const fits = someDontFit ? ` Fits this organization: ${row[3]}.` : '';
      run.print(hanging('  ', `${row[1]}${/[.!?]$/.test(row[1]!) ? '' : '.'} ${row[2]}${fits}`, '  ', width));
    });
  } else {
    for (const line of out.table(['RECIPE', 'NAME', 'WHAT IT DOES', ...(someDontFit ? ['FITS'] : [])], rows, width)) run.print(line);
  }
  const first = catalog.recipes.find((entry) => entry.slug !== undefined || entry.id !== undefined);
  if (first !== undefined) run.hint(out, `${out.command(run.command(`recipe show ${say(String(first.slug ?? first.id))} > recipe.json`))} saves one to edit and apply.`);
  return 0;
}

/** A catalog entry's name: Beacon's `title`, or `name` from an older catalog. */
export function titleOf(entry: RecipeCatalogEntry): string {
  return typeof entry.title === 'string' && entry.title !== '' ? entry.title : typeof entry.name === 'string' ? entry.name : '';
}

/** The first sentence of a description, for a catalog row. The table wraps it, and never cuts it. */
export function firstSentence(text: unknown): string {
  if (typeof text !== 'string') return '';
  const flat = text.replace(/\s+/g, ' ').trim();
  // A stop inside brackets, or after e.g., i.e. or etc., ends no sentence (UAT round 3: "resolver key (e.g." was cut there).
  let depth = 0;
  for (let at = 0; at < flat.length; at++) {
    const char = flat[at]!;
    if (char === '(' || char === '[') depth++;
    else if ((char === ')' || char === ']') && depth > 0) depth--;
    else if (depth === 0 && /[.!?]/.test(char) && (at === flat.length - 1 || flat[at + 1] === ' ') && !/\b(?:e\.g|i\.e|etc|vs)$/i.test(flat.slice(0, at))) return flat.slice(0, at + 1);
  }
  return flat;
}

/** True when `given` names the entry: its id, as text or a number, or its slug. */
export function namesEntry(entry: RecipeCatalogEntry, given: string): boolean {
  const wanted = given.trim().toLowerCase();
  return (entry.id !== undefined && String(entry.id).toLowerCase() === wanted) || (typeof entry.slug === 'string' && entry.slug.toLowerCase() === wanted);
}

/** `siren recipe catalog <catalogId>`: one ready-made recipe, on standard output. */
export async function recipesShow(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  const id = input.args[0]!;
  await run.signedIn();
  const catalog = await catalogOf(run);
  // Beacon's ids are numbers and the argument is text, so they compare as text, and a slug names one too (review round 1, C5).
  const entry = catalog.recipes.find((candidate) => namesEntry(candidate, id));
  if (entry === undefined) {
    throw new CliRefusal(`The catalog has no recipe ${say(id)}.`, { why: "Beacon's catalog, as Siren serves it, names no recipe with that id or slug.", fix: run.command('recipe catalog'), fixWords: 'to list them' });
  }
  if (entry.recipe === undefined) {
    throw new CliRefusal(`The catalog lists ${say(titleOf(entry) || id)}, but carries no recipe for it.`, { why: 'Beacon sent its description without the recipe itself.', fix: run.command('recipe catalog'), fixWords: 'to pick another' });
  }
  run.print(JSON.stringify(entry.recipe, null, 2));
  return 0;
}

/** The token in a Beacon handoff: the token itself, or the `token` in a link, else the link's last part. */
export function handoffToken(given: string): string {
  if (!/^https?:\/\//.test(given)) return given.trim();
  const url = new URL(given);
  return url.searchParams.get('token') ?? url.pathname.split('/').filter((part) => part !== '').at(-1) ?? '';
}

/** `siren recipe fetch <token|link>`: the recipe a Beacon handoff carries, on standard output. */
export async function recipesFetch(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  const token = handoffToken(input.args[0]!);
  if (token === '') throw new CliUsageError('siren recipe fetch takes a Beacon handoff token, or the link Beacon gave.');
  await run.signedIn();
  try {
    run.print(JSON.stringify(await run.siren().recipes.fetch(token), null, 2));
  } catch (error) {
    if (error instanceof SirenError && error.statusCode === 422) {
      throw new CliRefusal("Siren couldn't read that handoff.", { why: sentence(say(error.message.replace(/^Siren: /, ''))), fixText: 'Ask Beacon for a new handoff link, since each one expires.' });
    }
    throw error;
  }
  return 0;
}
