import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { firstSentence, importKeyOf, handoffToken, madeRows, namesEntry, progressLine } from '../src/cli/commands/recipes';
import { runCli } from '../src/cli/run';
import type { RecipePreview } from '../src/resources/recipes';
import { harness } from './cli-fakes';
import { reply } from './http-fakes';
import { PREVIEW, RECIPE, importDetail } from './recipes-fixtures';

/*
 * `siren recipes` (review/cli-dx/lean-output.md in the run folder, "siren
 * recipes"), against Siren's answers from feat/apps 76d5bbdf83.
 */

const strip = (text: string) => text.replace(/\u001b\[[\d;?]*[A-Za-z]/g, '');
const tty = (h: ReturnType<typeof harness>) => ({ ...h.io, stdoutTty: true, stderrTty: true, env: { ...h.io.env, TERM: 'xterm-256color' } });
const FILE = 'launch.recipe.json';
const previewed = reply(200, { success: true, preview: PREVIEW });
// The copy check reads the organization's programs, since the recipe makes one. None here have its name.
const noPrograms = reply(200, { items: [], total: 0, page: 1, perPage: 200, totalPages: 1 });
const recipeRequests = (h: ReturnType<typeof harness>) => h.http.requests.filter((request) => new URL(request.url).pathname.includes('/recipes'));
const bodyAt = (h: ReturnType<typeof harness>, at: number) => JSON.parse(recipeRequests(h)[at]!.body!) as Record<string, unknown>;
const withFile = (replies: Parameters<typeof harness>[0], options: Parameters<typeof harness>[1] = {}) => {
  const h = harness(replies, options);
  h.signedIn();
  h.write(FILE, JSON.stringify({ $schema: 'https://unpkg.com/@novatorius/siren/siren.recipe.schema.json', ...RECIPE }));
  return h;
};

describe('siren recipe check', () => {
  it('accepts inline JSON as well as a file and standard input', async () => {
    const h = harness([previewed, noPrograms]);
    h.signedIn();
    expect(await h.run(['recipe', 'check', JSON.stringify(RECIPE)])).toBe(0);
    expect(bodyAt(h, 0)).toEqual(RECIPE);
  });
  it("says what the recipe makes, sends it to POST /recipes/preview without its $schema, and writes nothing", async () => {
    const h = withFile([previewed, noPrograms]);
    expect(await h.run(['recipe', 'check', FILE]), h.err()).toBe(0);
    expect(h.paths()).toEqual(['POST /recipes/preview', 'GET /programs']);
    expect(bodyAt(h, 0)).toEqual(RECIPE);
    expect(h.out()).toContain(`${FILE} would make these in Acme (3), sandbox.`);
    expect(h.out()).toContain('Programs');
    expect(h.out()).toContain('1: Gold partners');
    // Review round 2, C2-17 (Source 16956): through a pipe the Next block goes to standard error, as the lists' does.
    expect(h.out()).not.toContain('Next');
    // Review round 4, C4-6: with no terminal to ask in, the step carries --yes, so it runs as printed.
    expect(h.err()).toBe(`\nNext\n  siren recipe apply ${FILE} --yes   apply it\n`);
  });

  it('keeps Next under the report in a terminal', async () => {
    const h = withFile([previewed, noPrograms]);
    expect(await runCli(['recipe', 'check', FILE], tty(h)), h.err()).toBe(0);
    expect(strip(h.out())).toContain(`Next\n  siren recipe apply ${FILE}`);
  });

  /*
   * Review round 2, C2-16 (Source 16956): Siren's words for a wrong value,
   * "The data should match one item from enum", named the field but not the
   * values it takes. The bundled schema lists them.
   */
  it('names the values a field takes when the recipe gives another', async () => {
    const draft = { ...RECIPE, programs: { gold: { ...(RECIPE.programs as Record<string, Record<string, unknown>>).gold, status: 'draft' } } };
    const h = harness([reply(422, { error: { message: 'Recipe validation failed.', context: { type: 'RECIPE_VALIDATION_FAILED', errors: [{ path: 'programs.gold.status', message: 'The data should match one item from enum', code: 'SCHEMA' }] } } })]);
    h.signedIn();
    h.write(FILE, JSON.stringify(draft));
    expect(await h.run(['recipe', 'check', FILE])).toBe(1);
    expect(h.err()).toContain('status takes active or inactive, and "draft" isn\'t one.');
    expect(h.err()).not.toContain('one item from enum');
  });

  // Review round 3 (Source 17073), C3-6: the six problems the review's recipe met, as Siren's validator words them.
  it('says what is missing, what a field takes and which key is unknown, and drops the problems that only repeat one', async () => {
    const bad = { version: 1, name: 'CLI review r3', programs: { 'cli-review-r3': { name: 'CLI review r3', status: 'draft', units: 'USD', incentiveType: 'saleTransactionPercentage', incentiveTypeArgs: { transactionPercent: 10 }, incentiveResolverType: 'newestBindingWins', engagementTypes: { transaction: 1 } } } };
    const program = ['name', 'status', 'units', 'incentiveType', 'incentiveTypeArgs', 'incentiveResolverType', 'engagementTypes'];
    const errors = [
      { path: '', message: 'The required properties (["description"]) are missing' },
      { path: 'programs.cli-review-r3', message: 'The required properties (["description"]) are missing' },
      { path: 'programs.cli-review-r3.status', message: 'The data should match one item from enum' },
      { path: 'programs.cli-review-r3.engagementTypes', message: 'The data (object) must match the type: array' },
      { path: 'programs.cli-review-r3', message: `Additional object properties are not allowed: ${JSON.stringify(program)}` },
      { path: '', message: 'Additional object properties are not allowed: ["version","name","programs"]' },
    ];
    const h = harness([reply(422, { error: { message: 'Recipe validation failed.', context: { type: 'RECIPE_VALIDATION_FAILED', errors } } })]);
    h.signedIn();
    h.write(FILE, JSON.stringify(bad));
    expect(await h.run(['recipe', 'check', FILE])).toBe(1);
    expect(h.err().split('\n').filter((line) => /: /.test(line) && !line.startsWith('siren:'))).toEqual([
      'recipe: The recipe needs description.',
      'programs.cli-review-r3: cli-review-r3 needs description.',
      'programs.cli-review-r3.status: status takes active or inactive, and "draft" isn\'t one.',
      'programs.cli-review-r3.engagementTypes: engagementTypes takes a list, such as [{"type":"sale"}], and this is an object.',
      'programs.cli-review-r3: incentiveTypeArgs is incentiveArgs in a recipe.',
    ]);
    expect(h.err()).toMatch(/^siren: launch\.recipe\.json has 5 problems\./);
    expect(h.err()).not.toContain('not allowed');
  });

  // UAT round 2 on PR 1300, verbatim: Siren refused the members a group reference held, and the tool named targetId,
  // from the bundled schema, which had no references.
  it("names the keys Siren refused, not the ones the bundled schema doesn't know", async () => {
    const recipe = { version: 1, name: 'ref check', description: 'x', collaborators: { lena: { email: 'lena@stockists.example', fullName: 'Lena Ortiz' } }, collaboratorGroups: { wholesale: { targetId: 1, members: [{ collaboratorKey: 'lena' }] } } };
    const errors = [
      { path: 'collaboratorGroups.wholesale', message: 'Additional object properties are not allowed: ["members"]' },
      { path: 'collaborators.lena', message: 'The required properties (["status"]) are missing' },
    ];
    const h = harness([reply(422, { error: { message: 'Recipe validation failed.', context: { type: 'RECIPE_VALIDATION_FAILED', errors } } })]);
    h.signedIn();
    h.write(FILE, JSON.stringify(recipe));
    expect(await h.run(['recipes', 'preview', FILE])).toBe(1);
    expect(h.err()).toContain('collaboratorGroups.wholesale: wholesale takes no members.');
    expect(h.err()).not.toContain('targetId');
    expect(h.err()).toContain('collaborators.lena: lena needs status.');
  });

  it('keeps a lone unknown-key problem the bundled schema thinks is fine, in Siren\'s words', async () => {
    const errors = [{ path: 'programs.gold', message: 'Additional object properties are not allowed: ["name"]' }];
    const h = harness([reply(422, { error: { message: 'Recipe validation failed.', context: { type: 'RECIPE_VALIDATION_FAILED', errors } } })]);
    h.signedIn();
    h.write(FILE, JSON.stringify(RECIPE));
    expect(await h.run(['recipes', 'preview', FILE])).toBe(1);
    expect(h.err()).toContain('programs.gold: gold takes no name.');
  });

  it('reads the recipe from standard input with -', async () => {
    const h = harness([previewed, noPrograms], { stdin: JSON.stringify(RECIPE) });
    h.signedIn();
    expect(await h.run(['recipe', 'check', '-']), h.err()).toBe(0);
    expect(bodyAt(h, 0)).toEqual(RECIPE);
    expect(h.out()).toContain('The recipe would make these');
  });

  it("prints each of Siren's problems at its path, in three parts, using the plain words for a plan or integration", async () => {
    const h = withFile([
      reply(422, {
        error: {
          message: 'Recipe validation failed.',
          context: {
            type: 'RECIPE_VALIDATION_FAILED',
            errors: [
              { path: 'programs.gold.status', message: 'Invalid status.', code: 'INVALID_VALUE' },
              { path: 'programs.gold.incentiveType', message: 'PLAN_UPGRADE_REQUIRED', code: 'PLAN_UPGRADE_REQUIRED', humanMessage: 'Tiered rates need the Plus plan.', plan: 'plus' },
            ],
          },
        },
      }),
    ]);
    expect(await runCli(['recipe', 'check', FILE], tty(h))).toBe(1);
    const lines = strip(h.err()).trimEnd().split('\n');
    expect(lines[0]).toBe(`✗ ${FILE} has 2 problems.`);
    expect(lines[1]).toBe('  Siren checks a recipe before it makes anything, so nothing was made.');
    expect(strip(h.err())).toContain('programs.gold.status');
    expect(strip(h.err())).toContain('Tiered rates need the Plus plan.');
    expect(strip(h.err())).toContain(`› Fix them in ${FILE}, then run this again:\n  siren recipe check ${FILE}\n`);
  });

  it('refuses a file that is not a recipe, and sends nothing', async () => {
    const h = harness([]);
    h.signedIn();
    h.write('list.json', '[]');
    expect(await h.run(['recipe', 'check', 'list.json'])).toBe(1);
    expect(h.err()).toContain("list.json isn't a recipe.");
    expect(recipeRequests(h)).toHaveLength(0);
  });
});

describe('siren recipe apply', () => {
  it('uses the full check for --dry-run and never writes', async () => {
    const h = withFile([previewed, noPrograms]);
    expect(await h.run(['recipe', 'apply', FILE, '--dry-run'])).toBe(0);
    expect(h.paths()).toEqual(['POST /recipes/preview', 'GET /programs']);
    expect(h.paths()).not.toContain('POST /recipes/apply');
  });
  it('previews, then sends nothing with no terminal to ask in, and names --yes', async () => {
    const h = withFile([previewed, noPrograms]);
    expect(await h.run(['recipe', 'apply', FILE])).toBe(1);
    expect(h.paths()).toEqual(['POST /recipes/preview', 'GET /programs']);
    expect(h.err()).toContain(`Run siren recipe apply ${FILE} --yes to apply it without asking.`);
  });

  it('asks in a terminal, naming the organization, and sends nothing on no', async () => {
    const h = withFile([previewed, noPrograms], { interactive: true, typed: ['n'] });
    expect(await h.run(['recipe', 'apply', FILE])).toBe(1);
    expect(h.prompts).toEqual(['Apply it to Acme (3), sandbox? [y/N] ']);
    expect(h.paths()).toEqual(['POST /recipes/preview', 'GET /programs']);
  });

  it('applies with an import key from its content and the file as its source, then follows the job to the end', async () => {
    const pending = importDetail({ status: 'processing', processedItems: 1, perStanzaProcessed: { programs: 1, collaborators: 0 } });
    const h = withFile([previewed, noPrograms, reply(202, { success: true, ...pending }), reply(200, { success: true, ...importDetail() })]);
    expect(await h.run(['recipe', 'apply', FILE, '--yes']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['POST /recipes/preview', 'GET /programs', 'POST /recipes/apply', 'GET /recipes/imports/job7f3a']);
    expect(bodyAt(h, 1)).toEqual({ ...RECIPE, importKey: importKeyOf(RECIPE), source: { kind: 'cli', fileName: FILE } });
    expect(h.out()).toContain(`Applied ${FILE}.`);
    expect(h.out()).toMatch(/People +1 added, 0 updated, 0 skipped, 0 failed/);
  });

  it('makes the same import key whatever order the keys are in, and another for another recipe', () => {
    const shuffled = { collaborators: RECIPE.collaborators, programs: RECIPE.programs, name: RECIPE.name, version: RECIPE.version };
    expect(importKeyOf(shuffled)).toBe(importKeyOf(RECIPE));
    expect(importKeyOf({ ...RECIPE, name: 'Other' })).not.toBe(importKeyOf(RECIPE));
    expect(importKeyOf(RECIPE)).toMatch(/^cli-[0-9a-f]{64}$/);
    expect(importKeyOf(RECIPE).length).toBeLessThanOrEqual(191);
    // The answers and options are part of what is applied, so they are part of the key (review of PR 94, must-fix 1).
    expect(importKeyOf(RECIPE, { variableAnswers: { partnerProgram: 4 } })).not.toBe(importKeyOf(RECIPE, { variableAnswers: { partnerProgram: 5 } }));
    expect(importKeyOf(RECIPE, { variableAnswers: { a: 1, b: 2 } })).toBe(importKeyOf(RECIPE, { variableAnswers: { b: 2, a: 1 } }));
    expect(importKeyOf(RECIPE, { configurationOnly: true })).not.toBe(importKeyOf(RECIPE));
    expect(importKeyOf(RECIPE, { paused: true })).not.toBe(importKeyOf(RECIPE));
    expect(importKeyOf(RECIPE, {})).toBe(importKeyOf(RECIPE));
    expect(createHash('sha256').update('x').digest('hex')).toHaveLength(64);
  });

  it('sends no import key with --again when nothing here shares a name, so Siren applies it again', async () => {
    const h = withFile([previewed, noPrograms, reply(202, { success: true, ...importDetail() })]);
    expect(await h.run(['recipe', 'apply', FILE, '--yes', '--again']), h.err()).toBe(0);
    expect(bodyAt(h, 1)).not.toHaveProperty('importKey');
  });

  // Review round 1, C9: Siren makes a recipe's programs anew on each apply, so --again would copy them.
  it('stops --again before it copies a program here, naming its id and the command that changes it', async () => {
    const gold = reply(200, { items: [{ id: 41, name: 'Gold partners' }], total: 1, page: 1, perPage: 200, totalPages: 1 });
    const h = withFile([previewed, gold]);
    expect(await h.run(['recipe', 'apply', FILE, '--yes', '--again'])).toBe(1);
    expect(recipeRequests(h).map((request) => new URL(request.url).pathname)).toEqual([expect.stringMatching(/\/recipes\/preview$/)]);
    const flat = h.err().replace(/\s+/g, ' ');
    expect(flat).toContain(`Applying ${FILE} again would copy 1 program (41) this organization has.`);
    expect(flat).toContain('Nothing was sent.');
    // Review round 3, C3-5: no placeholder that can't run as printed.
    expect(flat).not.toContain('<field>');
    expect(flat).toContain(`Rename it in the recipe, or run siren recipe apply ${FILE} --again --copy --yes to make the copies anyway`);
  });

  it('makes the copies with --again --copy, and lists each record the import made by id', async () => {
    const gold = reply(200, { items: [{ id: 41, name: 'Gold partners' }], total: 1, page: 1, perPage: 200, totalPages: 1 });
    const made = importDetail({ created: { programs: [{ key: 'gold', id: 52, name: 'Gold partners' }], collaborators: [{ key: 'ana', id: 9, name: 'ana@example.com' }] } });
    const h = withFile([previewed, gold, reply(202, { success: true, ...made })]);
    expect(await h.run(['recipe', 'apply', FILE, '--yes', '--again', '--copy']), h.err()).toBe(0);
    expect(bodyAt(h, 1)).not.toHaveProperty('importKey');
    expect(h.out()).toMatch(/Made +program 52 · Gold partners/);
    expect(h.out()).toMatch(/person 9 · ana@example\.com/);
  });

  it('madeRows reads a list or a map of ids, and counts people past the first five', () => {
    expect(madeRows({ created: { programs: { gold: 41 } } })).toEqual([['Made', 'program 41 · gold']]);
    const people = Array.from({ length: 7 }, (_, at) => ({ key: `p${at}`, id: at + 1, name: `p${at}@example.com` }));
    const rows = madeRows({ created: { collaborators: people } });
    expect(rows).toHaveLength(6);
    expect(rows.at(-1)).toEqual(['', 'and 2 more people']);
    expect(madeRows({ created: {} })).toEqual([]);
  });

  it('names the earlier import and --again when Siren applied this recipe already', async () => {
    const h = withFile([previewed, noPrograms, reply(409, { error: { message: 'This recipe has already been applied here.', context: { type: 'RECIPE_ALREADY_APPLIED', jobId: 'job11', status: 'complete' } } })]);
    expect(await h.run(['recipe', 'apply', FILE, '--yes'])).toBe(1);
    expect(h.err()).toContain(`${FILE} is applied in Acme (3), sandbox already.`);
    // Review round 2, C2-10 (Source 16956): it named --again "as an update", which then refused to copy. No record here shares a name, so --again alone applies it.
    expect(h.err()).toContain('siren recipe status job11 shows that import.');
    expect(h.err()).toContain(`Run siren recipe apply ${FILE} --again --yes to apply it again, which makes its records anew.`);
    expect(h.err()).not.toContain('update');
  });

  it('names changing the record here, or --again --copy, when the recipe applied already made it (review round 2, C2-10)', async () => {
    const program = { id: 26, name: (RECIPE.programs as Record<string, { name: string }>).gold!.name };
    const h = withFile([previewed, reply(200, { items: [program], total: 1, page: 1, perPage: 200, totalPages: 1 }), reply(409, { error: { message: 'This recipe has already been applied here.', context: { type: 'RECIPE_ALREADY_APPLIED', jobId: 'job11', status: 'complete' } } })]);
    expect(await h.run(['recipe', 'apply', FILE, '--yes', '--copy'])).toBe(1);
    expect(h.err().replace(/\s+/g, ' ')).toContain(`siren programs get 26 shows what it made. To make it again, run siren recipe apply ${FILE} --again --copy --yes to make its records again as copies.`);
  });

  it('says there was no terminal to ask in when it sends nothing through a pipe (review round 2, C2-17)', async () => {
    const h = withFile([previewed, noPrograms]);
    expect(await h.run(['recipe', 'apply', FILE])).toBe(1);
    expect(h.err()).toContain(`siren: Nothing was sent: there's no terminal to ask in. Run siren recipe apply ${FILE} --yes to apply it without asking.`);
  });

  it('refuses with no terminal when a variable has no --var, and sends each answer it is given', async () => {
    const needs = reply(200, { success: true, preview: { ...PREVIEW, variables: [{ key: 'partnerProgram', type: 'program', name: 'Partner program', help: null }] } });
    const missing = withFile([needs, noPrograms]);
    expect(await missing.run(['recipe', 'apply', FILE, '--yes'])).toBe(1);
    expect(missing.err()).toContain(`Run siren recipe apply ${FILE} --var partnerProgram=<id>.`);

    const given = withFile([needs, noPrograms, reply(202, { success: true, ...importDetail() })]);
    expect(await given.run(['recipe', 'apply', FILE, '--yes', '--var', 'partnerProgram=4']), given.err()).toBe(0);
    expect(bodyAt(given, 1).variableAnswers).toEqual({ partnerProgram: 4 });
  });

  it('prints the import id and stops with --no-wait', async () => {
    const h = withFile([previewed, noPrograms, reply(202, { success: true, ...importDetail({ status: 'pending' }) })]);
    expect(await h.run(['recipe', 'apply', FILE, '--yes', '--no-wait']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['POST /recipes/preview', 'GET /programs', 'POST /recipes/apply']);
    expect(h.out()).toContain('Started importing launch.recipe.json as job7f3a.');
    expect(h.out()).toContain('siren recipe status job7f3a');
  });

  it('stops watching on Ctrl-C with 130, and says the import goes on', async () => {
    const h = withFile([previewed, noPrograms, reply(202, { success: true, ...importDetail({ status: 'processing' }) })], { onSleep: (_count, abort) => abort() });
    expect(await h.run(['recipe', 'apply', FILE, '--yes'])).toBe(130);
    expect(h.err()).toContain('The import goes on.');
    expect(h.err()).toContain('siren recipe status job7f3a');
  });

  it('lists each person who failed, and exits 1', async () => {
    const failed = importDetail({ failedItems: 1, collaboratorResults: [{ key: 'ana', email: 'ana@example.com', outcome: 'failed', reason: 'The email address is not valid.' }], collaboratorSummary: { added: 0, updated: 0, skipped: 0, failed: 1, emailed: 0 } });
    const h = withFile([previewed, noPrograms, reply(202, { success: true, ...failed })]);
    expect(await h.run(['recipe', 'apply', FILE, '--yes'])).toBe(1);
    expect(h.out()).toContain(`Applied ${FILE}, with 1 failed.`);
    expect(h.out()).toContain('ana@example.com: The email address is not valid.');
  });
});

describe('siren recipe status, imports, export, catalog, show and fetch', () => {
  it('status shows the progress line of an import still running', async () => {
    const h = harness([reply(200, { success: true, ...importDetail({ status: 'processing', processedItems: 1, perStanzaProcessed: { programs: 1, collaborators: 0 } }) })]);
    h.signedIn();
    expect(await h.run(['recipe', 'status', 'job7f3a']), h.err()).toBe(0);
    expect(h.out()).toContain('Import job7f3a is processing.');
    expect(h.out()).toContain('Programs 1/1 · People 0/1');
  });

  it('runs recipes status as recipe status, since recipes is the family\'s other spelling', async () => {
    // The plans line spelled the family `siren recipes` before it joined the singular nouns, so docs and agents that learned
    // that spelling still reach the same command. Help lists only `recipe`.
    const h = harness([reply(200, { success: true, ...importDetail({ status: 'processing', processedItems: 1, perStanzaProcessed: { programs: 1, collaborators: 0 } }) })]);
    h.signedIn();
    expect(await h.run(['recipes', 'status', 'job7f3a']), h.err()).toBe(0);
    expect(h.out()).toContain('Import job7f3a is processing.');
    expect(h.paths()).toEqual(['GET /recipes/imports/job7f3a']);
    const help = harness([]);
    expect(await help.run(['--help'])).toBe(0);
    expect(help.out()).not.toMatch(/^ {2}recipes /m);
  });

  it('imports lists the newest first, with --limit sent to Siren', async () => {
    const h = harness([reply(200, { success: true, items: [importDetail()] })]);
    h.signedIn();
    expect(await h.run(['recipe', 'imports', '--limit', '5']), h.err()).toBe(0);
    expect(new URL(recipeRequests(h)[0]!.url).searchParams.get('limit')).toBe('5');
    expect(h.out()).toContain('job7f3a');
    expect(h.out()).toContain(FILE);
    // Review round 2, C2-11 (Source 16956): through a pipe the start is ISO 8601 with its offset.
    expect(h.out().split('\n')[1]).toContain('\t2026-11-25T18:00:00+00:00\t');
    // Through a pipe, standard output holds the table alone, and the hint goes to standard error (review of PR 94).
    expect(h.out().split('\n')[0]).toMatch(/^ID\tSTARTED/);
    expect(h.out()).not.toContain('shows one');
    expect(h.err()).toContain('siren recipe status job7f3a shows one.');
  });

  it('export names on standard error what it changed to fit a recipe, such as a sorter Siren lacks', async () => {
    // Live check of b48c77fdb6 (2026-12-08): Siren sent notices and the CLI dropped them.
    const message = "This group sorts by 'random', which isn't a sorter Siren has, so Siren ran its programs in the order it read them. The recipe names oldestBindingWins, which runs the oldest binding first.";
    const h = harness([reply(200, { success: true, recipe: RECIPE, skipped: {}, notices: { programGroups: [{ id: 1, name: 'Seasonal', message }], programs: 'not a list' } })]);
    h.signedIn();
    expect(await h.run(['recipes', 'export']), h.err()).toBe(0);
    expect(JSON.parse(h.out())).toEqual(RECIPE);
    expect(h.err()).toContain(`Changed in the recipe, program group "Seasonal" (1): ${message}\n`);
    expect(h.err()).not.toContain('not a list');
  });

  it('export says why it left each record out, in the sentence Siren gives, and keeps the code from an older Siren', async () => {
    // Round 4 (Source 18169): the left-out list read `1 enroller (settings_name_records)`. Siren now sends `why` beside the code (b6c04e4bb4).
    const skipped = {
      enrollers: [{ id: 12, name: 'Win back', reason: 'condition_set_left_out', why: 'The condition set it starts from is left out of this export, or no longer exists.' }],
      programs: [{ id: 9, name: 'Draft', reason: 'draft' }],
    };
    const h = harness([reply(200, { success: true, recipe: RECIPE, skipped })]);
    h.signedIn();
    expect(await h.run(['recipes', 'export']), h.err()).toBe(0);
    expect(JSON.parse(h.out())).toEqual(RECIPE);
    expect(h.err()).toContain('Left out of the recipe: 1 enroller and 1 program (draft).\n  enroller "Win back" (12): The condition set it starts from is left out of this export, or no longer exists.\n');
    expect(h.err()).not.toContain('condition_set_left_out');
  });

  it('export prints the recipe alone on standard output, and what it left out on standard error', async () => {
    const h = harness([reply(200, { success: true, recipe: RECIPE, skipped: { programs: [{ id: 9, name: 'Draft', reason: 'draft' }] } })]);
    h.signedIn();
    expect(await h.run(['recipe', 'export', '--include', 'programs,collaborators']), h.err()).toBe(0);
    expect(JSON.parse(h.out())).toEqual(RECIPE);
    expect(new URL(recipeRequests(h)[0]!.url).searchParams.get('include')).toBe('programs,collaborators');
    // Review round 2, C2-33 (Source 16956): a note, not a siren: error, with the right plural.
    expect(h.err()).toContain('Left out of the recipe: 1 program (draft).\n');
    expect(h.err()).not.toContain('siren:');
    // Review round 2, C2-13: standard error says what it is reading before Siren answers.
    expect(h.err().indexOf('Reading the setup of Acme (3), sandbox (programs, collaborators)...')).toBe(0);
  });

  it('sends a section the bundled schema lacks, and refuses it only when Siren leaves it out too', async () => {
    const h = harness([reply(200, { success: true, recipe: { ...RECIPE, conditionSets: {} }, skipped: {} })]);
    h.signedIn();
    expect(await h.run(['recipes', 'export', '--include', 'programs,conditionSets']), h.err()).toBe(0);
    expect(JSON.parse(h.out())).toHaveProperty('conditionSets');
    const missing = harness([reply(200, { success: true, recipe: RECIPE, skipped: {} })]);
    missing.signedIn();
    expect(await missing.run(['recipes', 'export', '--include', 'programs,enrolments'])).toBe(1);
    expect(missing.out()).toBe('');
    expect(missing.err()).toContain("enrolments isn't a section of a recipe on this Siren");
    expect(missing.err()).toContain('siren recipe export --sizes');
  });

  it('imports names the zone in a terminal, and --json gives each time with its offset (review round 2, C2-11)', async () => {
    const zoneless = { ...importDetail(), dateCreated: '2026-11-28 17:08:17' };
    const h = harness([reply(200, { success: true, items: [zoneless] })], { env: { TZ: 'America/New_York' } });
    h.signedIn();
    expect(await runCli(['recipe', 'imports'], tty(h)), h.err()).toBe(0);
    expect(strip(h.out())).toContain('STARTED (EST)');
    expect(strip(h.out())).toMatch(/Nov 28 12:08|Today 12:08/);
    const json = harness([reply(200, { success: true, items: [zoneless] })]);
    json.signedIn();
    expect(await json.run(['recipes', 'imports', '--json']), json.err()).toBe(0);
    expect(JSON.parse(json.out()).items[0].dateCreated).toBe('2026-11-28T17:08:17+00:00');
  });

  it('export draws a spinner on standard error in a terminal while Siren reads (review round 2, C2-13)', async () => {
    const h = harness([reply(200, { success: true, recipe: RECIPE, skipped: {} })]);
    h.signedIn();
    expect(await runCli(['recipe', 'export'], tty(h)), h.err()).toBe(0);
    expect(strip(h.err())).toContain('Reading the setup of Acme (3), sandbox');
    expect(JSON.parse(h.out())).toEqual(RECIPE);
  });

  // Review round 1, C5: today's catalog names a recipe by `title`, with a number for its id and a slug.
  it("catalog reads Beacon's title, slug and description, and leaves FITS out when every recipe fits", async () => {
    const catalog = {
      success: true,
      recipes: [
        { id: 542, title: 'Introduce and close', slug: 'introduce-and-close', description: 'Pays a partner for an introduction. It also pays the closer.', fits: true, payload: JSON.stringify(RECIPE) },
        { id: 543, title: 'Store credit', slug: 'store-credit', description: 'Obligations in store credit', fits: true, payload: JSON.stringify(RECIPE) },
      ],
      store: { integrations: [], capabilities: [] },
    };
    const h = harness([reply(200, catalog), reply(200, catalog), reply(200, catalog)]);
    h.signedIn();
    expect(await h.run(['recipe', 'catalog']), h.err()).toBe(0);
    expect(h.out()).toContain('Introduce and close');
    expect(h.out()).toContain('Pays a partner for an introduction.');
    expect(h.out()).not.toContain('It also pays the closer.');
    expect(h.out()).toContain('introduce-and-close');
    expect(h.out()).not.toContain('FITS');
    expect(h.out()).not.toContain('undefined');
    expect(h.err()).toContain('siren recipe show introduce-and-close > recipe.json');
    let before = h.out().length;
    expect(await h.run(['recipe', 'catalog', '542']), h.err()).toBe(0);
    expect(JSON.parse(h.out().slice(before))).toEqual(RECIPE);
    before = h.out().length;
    expect(await h.run(['recipe', 'catalog', 'store-credit']), h.err()).toBe(0);
    expect(JSON.parse(h.out().slice(before))).toEqual(RECIPE);
  });

  it('prints each recipe as its key over its name and description when 80 columns leave no room for the table (review round 1, C8)', async () => {
    const catalog = {
      success: true,
      recipes: [
        { id: 542, title: 'Introduce and Close Affiliate Program', slug: 'introduce-and-close-affiliate-program', description: 'A dual-attribution affiliate program that pays two stacking commissions on one transaction.', fits: true, payload: '{}' },
        { id: 543, title: 'Transactions Override Commission Program', slug: 'tiered-transactions-override-program', description: 'Launch a transactions commission plan that pays each rep a percentage on the deals they close.', fits: true, payload: '{}' },
      ],
      store: { integrations: [], capabilities: [] },
    };
    const h = harness([reply(200, catalog)]);
    h.signedIn();
    expect(await runCli(['recipe', 'catalog'], tty(h))).toBe(0);
    const lines = h.out().replace(/\u001b\[[\d;]*m/g, '').split('\n');
    expect(lines.slice(0, 7)).toEqual([
      'introduce-and-close-affiliate-program',
      '  Introduce and Close Affiliate Program. A dual-attribution affiliate program',
      '  that pays two stacking commissions on one transaction.',
      '',
      'tiered-transactions-override-program',
      '  Transactions Override Commission Program. Launch a transactions commission',
      '  plan that pays each rep a percentage on the deals they close.',
    ]);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(80);
  });

  it('namesEntry matches an id as text or a number, or a slug, and firstSentence keeps one sentence', () => {
    expect(namesEntry({ id: 542, fits: true }, '542')).toBe(true);
    expect(namesEntry({ id: 'gold', fits: true }, 'GOLD')).toBe(true);
    expect(namesEntry({ id: 1, slug: 'store-credit', fits: true }, 'store-credit')).toBe(true);
    expect(namesEntry({ id: 1, fits: true }, '2')).toBe(false);
    expect(firstSentence('One thing.  Two  things.')).toBe('One thing.');
    expect(firstSentence('Version 1.5 works')).toBe('Version 1.5 works');
    expect(firstSentence(undefined)).toBe('');
  });

  it("catalog lists the recipes with whether each fits, and show prints one's recipe", async () => {
    const catalog = { success: true, recipes: [{ id: 'gold-partners', name: 'Gold partners', fits: true, payload: JSON.stringify(RECIPE) }, { id: 'tiers', name: 'Tiers', fits: false, requiredPlan: 'plus', payload: '{}' }], store: { integrations: [], capabilities: [] } };
    const h = harness([reply(200, catalog), reply(200, catalog)]);
    h.signedIn();
    expect(await h.run(['recipe', 'catalog', '--search', 'gold']), h.err()).toBe(0);
    expect(new URL(recipeRequests(h)[0]!.url).searchParams.get('q')).toBe('gold');
    expect(h.out()).toMatch(/gold-partners\tGold partners\t[^\n]*yes/);
    expect(h.out()).toMatch(/tiers\tTiers\t[^\n]*needs plus/);
    expect(h.out()).not.toContain('saves one to edit');
    expect(h.err()).toContain('saves one to edit and apply.');
    const before = h.out().length;
    expect(await h.run(['recipe', 'catalog', 'gold-partners']), h.err()).toBe(0);
    expect(JSON.parse(h.out().slice(before))).toEqual(RECIPE);
  });

  it('reads the handoff token from a Beacon link', () => {
    expect(handoffToken('https://beacon.example/handoff?token=eyJ.a.b')).toBe('eyJ.a.b');
    expect(handoffToken('https://beacon.example/recipes/handoff/eyJ.a.b')).toBe('eyJ.a.b');
    expect(handoffToken(' eyJ.a.b ')).toBe('eyJ.a.b');
  });

  it('progressLine names each section with work, in plain words', () => {
    expect(progressLine({ perStanzaTotals: { programs: 3, collaboratorGroups: 2, collaborators: 40, products: 0 }, perStanzaProcessed: { programs: 3, collaboratorGroups: 2, collaborators: 18 }, processedItems: 23, totalItems: 45 })).toBe('Programs 3/3 · Groups 2/2 · People 18/40');
  });
});

describe('siren recipes: export, then preview of the same file', () => {
  // Recorded from the PR 1250 preview: the export of its programs, and Siren's preview of that recipe.
  const recorded = JSON.parse(readFileSync(new URL('./fixtures/recipes/programs-round-trip.json', import.meta.url), 'utf8')) as { exported: Record<string, unknown>; preview: RecipePreview };

  it("previews what export wrote, with Siren's samples as objects, and names a few by name", async () => {
    const h = harness([reply(200, { success: true, recipe: recorded.exported, skipped: {} }), reply(200, { success: true, preview: recorded.preview }), noPrograms]);
    h.signedIn();
    expect(await h.run(['recipe', 'export', '--include', 'programs']), h.err()).toBe(0);
    h.write('export.json', h.out());
    const before = h.out().length;
    expect(await h.run(['recipe', 'check', 'export.json']), h.err()).toBe(0);
    expect(bodyAt(h, 1)).toEqual(recorded.exported);
    const shown = h.out().slice(before);
    expect(shown).toContain('export.json would make these');
    expect(shown).toMatch(/Programs +19: Referral Program, Creator Program, Influencer Program, …/);
  });
});

describe('an error inside the tool', () => {
  it('prints its stack with --verbose, and keeps it out without', async () => {
    // A preview whose sections are no list fails inside the tool, which is the case --verbose is for.
    const broken = () => harness([reply(200, { success: true, preview: { ...PREVIEW, sections: 7 } }), noPrograms]);
    const quiet = broken();
    quiet.signedIn();
    quiet.write(FILE, JSON.stringify(RECIPE));
    expect(await quiet.run(['recipe', 'check', FILE])).toBe(1);
    expect(quiet.err()).toContain('Something went wrong inside the tool.');
    expect(quiet.err()).not.toMatch(/\n\s+at /);

    const loud = broken();
    loud.signedIn();
    loud.write(FILE, JSON.stringify(RECIPE));
    expect(await loud.run(['recipe', 'check', FILE, '--verbose'])).toBe(1);
    expect(loud.err()).toMatch(/\n\s*at .+recipes/);
  });
});

describe('siren recipe catalog when Siren cannot reach Beacon', () => {
  it("says Siren couldn't reach Beacon and that only the catalog needs it, for catalog and show", async () => {
    for (const words of [['recipe', 'catalog'], ['recipe', 'catalog', 'gold-partners']]) {
      const h = harness([reply(502, { error: { message: 'Could not load recipes from Beacon.', context: { type: 'BEACON_UNAVAILABLE' } } })]);
      h.signedIn();
      expect(await h.run(words)).toBe(1);
      expect(h.err()).toContain("Siren couldn't reach Beacon, which serves the ready-made recipes.");
      expect(h.err()).toContain('Only the catalog needs Beacon.');
    }
  });
});

describe('siren recipe check of a recipe whose records this organization already has', () => {
  const recorded = JSON.parse(readFileSync(new URL('./fixtures/recipes/programs-round-trip.json', import.meta.url), 'utf8')) as { exported: { programs: Record<string, { name: string }> }; preview: RecipePreview };
  const names = Object.values(recorded.exported.programs).map((program) => program.name);
  const listed = (items: Array<{ id: number; name: string }>) => reply(200, { items, total: items.length, page: 1, perPage: 200, totalPages: 1 });

  // Review round 2, C2-10 (Source 16956): preview's Next named a plain apply, which Siren refuses for a recipe applied before.
  it('warns that applying makes copies, and offers the list, then --again --copy', async () => {
    const h = harness([reply(200, { success: true, preview: recorded.preview }), listed(names.map((name, at) => ({ id: at + 1, name })))]);
    h.signedIn();
    h.write('setup.json', JSON.stringify(recorded.exported));
    expect(await h.run(['recipe', 'check', 'setup.json']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['POST /recipes/preview', 'GET /programs']);
    expect(new URL(h.http.requests.at(-1)!.url).searchParams.get('number')).toBe('200');
    expect(h.out()).toContain('19 programs here already have these names. Applying makes copies, so apply needs --copy.');
    const next = h.err().slice(h.err().indexOf('Next'));
    expect(next.indexOf('siren programs list')).toBeGreaterThan(-1);
    expect(next.indexOf('siren programs list')).toBeLessThan(next.indexOf('siren recipe apply setup.json --again --copy'));
    // Review round 5, C5-n8: the step says what --again is for.
    expect(next).toContain('make copies, applying it again if Siren applied it before');
  });

  it('offers to change the one program here when only one shares a name (review round 2, C2-10)', async () => {
    const h = harness([reply(200, { success: true, preview: recorded.preview }), listed([{ id: 26, name: names[0]! }])]);
    h.signedIn();
    h.write('setup.json', JSON.stringify(recorded.exported));
    expect(await h.run(['recipe', 'check', 'setup.json']), h.err()).toBe(0);
    // Review round 3, C3-5: the step runs as printed.
    expect(h.err()).toContain('siren programs get 26');
    expect(h.err()).not.toContain('<field>');
    expect(h.err()).toContain('siren recipe apply setup.json --again --copy');
    expect(h.err()).not.toMatch(/siren recipe apply setup\.json +apply/);
  });

  // Source 18167: an export's forms were refused at their own addresses, so it couldn't go back into its own organization.
  it('counts a form whose address this organization has as a copy, as it counts a program', async () => {
    const recipe = { ...recorded.exported, applicationForms: { applicationForm_1: { name: 'Partner application', slug: 'partner-application', programs: [] }, applicationForm_2: { name: 'Fresh', slug: 'fresh' } } };
    const forms = reply(200, { items: [{ id: 3, name: 'Partner application', slug: 'partner-application' }, { id: 4, name: 'Other', slug: 'other' }], total: 2 });
    const h = harness([reply(200, { success: true, preview: recorded.preview }), listed([{ id: 1, name: 'Something else' }]), forms]);
    h.signedIn();
    h.write('setup.json', JSON.stringify(recipe));
    expect(await h.run(['recipes', 'preview', 'setup.json']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['POST /recipes/preview', 'GET /programs', 'GET /application-forms']);
    expect(h.out()).toContain('1 application form here already has this address. Applying makes a copy, so apply needs --copy.');
    expect(h.out()).not.toContain('programs here');
    expect(h.err()).toContain('siren application-forms get 3');
    expect(h.err()).toContain('siren recipe apply setup.json --again --copy');

    const apply = harness([reply(200, { success: true, preview: recorded.preview }), listed([{ id: 1, name: 'Something else' }]), forms], { interactive: true, typed: ['n'] });
    apply.signedIn();
    apply.write('setup.json', JSON.stringify(recipe));
    expect(await apply.run(['recipes', 'apply', 'setup.json'])).toBe(1);
    expect(apply.err().replace(/\s+/g, ' ')).toContain('Applying setup.json would copy 1 application form (3) this organization has.');
  });

  it('says nothing of copies when no name matches, and offers apply first', async () => {
    const h = harness([reply(200, { success: true, preview: recorded.preview }), listed([{ id: 1, name: 'Something else' }])]);
    h.signedIn();
    h.write('setup.json', JSON.stringify(recorded.exported));
    expect(await h.run(['recipe', 'check', 'setup.json']), h.err()).toBe(0);
    expect(h.out()).not.toContain('copies');
    expect(h.err()).toMatch(/Next\n {2}siren recipe apply setup\.json/);
  });

  // Review round 3 (Source 17073), C3-5: a plain apply that would copy stops as --again does, so the check never rests on the import key.
  it('stops a plain apply that would copy, and warns before it asks with --copy', async () => {
    const h = harness([reply(200, { success: true, preview: recorded.preview }), listed([{ id: 1, name: names[0]! }])], { interactive: true, typed: ['n'] });
    h.signedIn();
    h.write('setup.json', JSON.stringify(recorded.exported));
    expect(await h.run(['recipe', 'apply', 'setup.json'])).toBe(1);
    expect(h.err().replace(/\s+/g, ' ')).toContain('Applying setup.json would copy 1 program (1) this organization has.');
    expect(h.err().replace(/\s+/g, ' ')).toContain('run siren recipe apply setup.json --copy to make the copies anyway');
    expect(h.prompts).toEqual([]);
    const copy = harness([reply(200, { success: true, preview: recorded.preview }), listed([{ id: 1, name: names[0]! }, { id: 7, name: ` ${names[0]!.toUpperCase()} ` }])], { interactive: true, typed: ['n'] });
    copy.signedIn();
    copy.write('setup.json', JSON.stringify(recorded.exported));
    expect(await copy.run(['recipe', 'apply', 'setup.json', '--copy'])).toBe(1);
    // Two programs here share the one name, and both count.
    // Review round 4, C4-7: --copy was typed, so the line says what it does.
    expect(copy.out()).toContain('2 programs here already have this name. --copy makes copies.');
    expect(copy.prompts).toHaveLength(1);
  });
});
