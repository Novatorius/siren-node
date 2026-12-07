import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { firstSentence } from '../src/cli/commands/recipes';
import { harness } from './cli-fakes';
import { reply } from './http-fakes';
import { PLAN_2_CHANGES } from './plan-preview-fixtures';
import { CHANGES, plan, summary } from './plans-fixtures';
import { PREVIEW, RECIPE } from './recipes-fixtures';

/*
 * What UAT round 3 on PR 1300 asked of the CLI: -q keeps the result and
 * drops only the hints, `plans` names the plan group, `recipes schema`
 * describes the parts Siren leaves bare and prints a part's fields whole,
 * and `docs get <slug>` replaces the `docs list` that sent no slug.
 */

const signedIn = (replies: Parameters<typeof harness>[0]) => {
  const h = harness(replies, { env: { TZ: 'UTC' } });
  h.signedIn();
  return h;
};

describe('siren -q', () => {
  const FILE = 'launch.recipe.json';
  const noPrograms = reply(200, { items: [], total: 0, page: 1, perPage: 200, totalPages: 1 });

  it('prints what recipes preview found, and no Next steps', async () => {
    const h = signedIn([reply(200, { success: true, preview: PREVIEW }), noPrograms]);
    h.write(FILE, JSON.stringify(RECIPE));
    expect(await h.run(['recipes', 'preview', FILE, '-q']), h.err()).toBe(0);
    expect(h.out()).toContain(`${FILE} would make these in Acme (3), sandbox.`);
    expect(h.out()).toContain('1: Gold partners');
    expect(h.out() + h.err()).not.toContain('Next');
  });

  it.each([
    ['plan list', ['plan', 'list'], [reply(200, [summary()])], 'Spring partners'],
    ['plan get', ['plan', 'get', '7'], [reply(200, plan())], 'Spring partners'],
    ['plan changes', ['plan', 'changes', '7'], [reply(200, CHANGES)], 'Makes program "Partners"'],
    ['plan preview', ['plan', 'preview', '2'], [reply(200, PLAN_2_CHANGES), reply(200, plan({ id: 2, version: 7 }))], 'Connections'],
  ])('prints the result of %s, and no Next steps', async (_name, argv, replies, shown) => {
    const loud = signedIn([...replies]);
    expect(await loud.run(argv), loud.err()).toBe(0);
    const quiet = signedIn([...replies]);
    expect(await quiet.run([...argv, '-q']), quiet.err()).toBe(0);
    expect(quiet.out()).toContain(shown);
    expect(quiet.out()).toBe(loud.out());
    expect(quiet.out() + quiet.err()).not.toContain('Next');
    expect(quiet.err().trim()).toBe('');
  });
  it('keeps a record list and its count, and drops the page hint and Next steps', async () => {
    const page = { items: [{ id: 1, name: 'Gold' }], total: 3, page: 1, perPage: 1, totalPages: 3 };
    const loud = signedIn([reply(200, page)]);
    expect(await loud.run(['programs', 'list']), loud.err()).toBe(0);
    expect(loud.err()).toContain('--all reads every page.');
    const quiet = signedIn([reply(200, page)]);
    expect(await quiet.run(['programs', 'list', '-q']), quiet.err()).toBe(0);
    expect(quiet.out()).toBe(loud.out());
    expect(quiet.err()).toContain('1 of 3 programs');
    expect(quiet.err()).not.toContain('--all');

    const recorded = JSON.parse(readFileSync(new URL('./fixtures/audiences/condition-sets-and-enrollers.json', import.meta.url), 'utf8')) as Record<string, unknown>;
    const sets = signedIn([reply(200, recorded.sets)]);
    expect(await sets.run(['condition-sets', 'list', '-q']), sets.err()).toBe(0);
    expect(sets.out()).toContain('Example: in the Creator Circle group');
    expect(sets.err()).not.toContain('Next');
  });
});

describe('siren plans', () => {
  it('is another name for siren plan, wherever the group comes among the flags', async () => {
    const h = signedIn([reply(200, [summary()]), reply(200, [summary()])]);
    expect(await h.run(['plans', 'list']), h.err()).toBe(0);
    expect(await h.run(['--json', 'plans', 'list']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['GET /plans', 'GET /plans']);
    expect(h.out()).toContain('Spring partners');
  });

  it('leaves a word after the group alone', async () => {
    const h = signedIn([]);
    expect(await h.run(['plan', 'plans'])).toBe(2);
    expect(h.paths()).toEqual([]);
  });
});

describe('siren recipes schema, where Siren says little', () => {
  it('describes name and description in its own words when Siren gives none', async () => {
    const guide = {
      parts: [
        { name: 'name', required: false, type: 'string', description: '' },
        { name: 'description', required: false, type: 'string' },
      ],
      allowed: {},
      planLimits: [],
    };
    const h = signedIn([reply(200, guide)]);
    expect(await h.run(['recipes', 'schema']), h.err()).toBe(0);
    expect(h.out()).toMatch(/\nname\tstring\t\t\S.*\n/);
    expect(h.out()).toMatch(/\ndescription\tstring\t\t\S.*\n/);
  });

  it("prints a part's field descriptions whole, so the values a distributor's pool takes show", async () => {
    const pool = 'Pool source key. Two are recognized. revenueSinceLastDistribution pays out of the revenue counted since the last distribution. scoreTotal pays out of the scores added up at close.';
    const guide = {
      parts: [
        {
          name: 'distributors',
          required: false,
          type: 'object',
          description: 'Distributors keyed by recipe-local identifier. More words.',
          entryFields: ['distributionPoolResolver'],
          entryRequired: ['distributionPoolResolver'],
          fields: [{ name: 'distributionPoolResolver', required: true, type: 'string', description: pool }],
        },
      ],
      allowed: {},
      planLimits: [],
    };
    const h = signedIn([reply(200, guide)]);
    expect(await h.run(['recipes', 'schema', 'distributors']), h.err()).toBe(0);
    expect(h.out()).toContain(`distributionPoolResolver\tstring\tyes\t${pool}\n`);
    expect(h.out()).toContain('distributors: Distributors keyed by recipe-local identifier.\n');
  });

  it('ends a first sentence at a full stop outside brackets, and not after e.g. or i.e.', () => {
    expect(firstSentence('Registered distribution resolver key (e.g. newestBindingWins, evenlySharedPool). Resolved at apply time.')).toBe('Registered distribution resolver key (e.g. newestBindingWins, evenlySharedPool).');
    expect(firstSentence('Some keys, i.e. the old ones, stay. Others go.')).toBe('Some keys, i.e. the old ones, stay.');
    expect(firstSentence('Version 1.0 [see notes. here] holds. Then more.')).toBe('Version 1.0 [see notes. here] holds.');
    expect(firstSentence('No stop at all')).toBe('No stop at all');
  });
});

describe('siren docs', () => {
  const PAGE = { slug: 'general/what-is-a-collaborator', title: 'What is a collaborator?', markdown: '# What is a collaborator?\n\nA person you pay.\n' };

  it('reads one page by its slug, or by its full address', async () => {
    const h = signedIn([reply(200, PAGE), reply(200, PAGE)]);
    expect(await h.run(['docs', 'get', 'general/what-is-a-collaborator']), h.err()).toBe(0);
    expect(await h.run(['docs', 'get', 'https://www.sirenaffiliates.com/documentation/general/what-is-a-collaborator/']), h.err()).toBe(0);
    expect(h.http.requests.map((request) => new URL(request.url).searchParams.get('slug'))).toEqual(['general/what-is-a-collaborator', 'general/what-is-a-collaborator']);
    expect(h.out()).toContain('What is a collaborator?\n\n# What is a collaborator?\n\nA person you pay.');
  });

  it("prints Siren's whole answer with --json", async () => {
    const h = signedIn([reply(200, PAGE)]);
    expect(await h.run(['docs', 'get', 'general/what-is-a-collaborator', '--json']), h.err()).toBe(0);
    expect(JSON.parse(h.out())).toEqual(PAGE);
  });

  it('says where to find a slug when there is no such page', async () => {
    const h = signedIn([reply(404, { error: { message: 'Not found.' } })]);
    expect(await h.run(['docs', 'get', 'general/nope'])).toBe(1);
    expect(h.err()).toContain('There is no documentation page general/nope.');
    expect(h.err()).toContain('https://www.sirenaffiliates.com/documentation/');
  });

  it('refuses a slug with spaces before it asks Siren', async () => {
    const h = signedIn([]);
    expect(await h.run(['docs', 'get', 'what is it'])).toBe(2);
    expect(h.paths()).toEqual([]);
  });

  it('has no docs list, since Siren lists no pages, and says how to find a slug without asking Siren', async () => {
    const h = signedIn([]);
    expect(await h.run(['docs', 'list', '--json'])).toBe(2);
    expect(h.paths()).toEqual([]);
    expect(h.err()).toContain('Did you mean "docs get"?');
    expect(h.err()).toContain("A slug is the part of a page's address after https://www.sirenaffiliates.com/documentation/");
  });
});
