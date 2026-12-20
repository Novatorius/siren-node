import { describe, expect, it } from 'vitest';
import { harness } from './cli-fakes';
import { reply } from './http-fakes';
import { summary } from './plans-fixtures';

/*
 * What UAT round 3 on PR 1300 asked of the CLI: -q keeps the result and
 * drops only the hints, `plans` names the plan group, `recipe schema`
 * describes the parts Siren leaves bare and prints a part's fields whole,
 * and `docs get <slug>` replaces the `docs list` that sent no slug.
 */

const signedIn = (replies: Parameters<typeof harness>[0]) => {
  const h = harness(replies, { env: { TZ: 'UTC' } });
  h.signedIn();
  return h;
};

describe('siren plans', () => {
  it('is another name for siren plan, wherever the group comes among the flags', async () => {
    const h = signedIn([reply(200, [summary()]), reply(200, [summary()])]);
    expect(await h.run(['plans', 'list']), h.err()).toBe(0);
    expect(await h.run(['--json', 'plans', 'list']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['GET /plans', 'GET /plans']);
    expect(h.out()).toContain('Spring partners');
  });
});

describe('siren recipe schema, where Siren says little', () => {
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
