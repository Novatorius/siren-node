import { describe, expect, it } from 'vitest';
import { SANDBOX_BASE_URL } from '../src/http';
import { harness, membershipAcme, membershipTwo, session } from './cli-fakes';
import { reply } from './http-fakes';

/*
 * Every-command run against the PR previews, 2026-12-01: what the record,
 * recipe and developer-tool commands got wrong on a real Siren.
 */

const envelope = (items: unknown[]) => ({ items, total: items.length, page: 1, perPage: 10, totalPages: 1 });
const queryOf = (h: ReturnType<typeof harness>, at = 0) => Object.fromEntries(new URL(h.http.requests[at]!.url).searchParams);
const signedIn = (replies: Parameters<typeof harness>[0], options: Parameters<typeof harness>[1] = {}) => {
  const h = harness(replies, { env: { TZ: 'UTC' }, ...options });
  h.signedIn();
  return h;
};
const flat = (text: string) => text.replace(/\s+/g, ' ');

describe('B9: newest first only where Siren orders by id', () => {
  it('sends no orderBy=id to a list whose orderBy takes other values', async () => {
    for (const name of ['collaborator-aliases', 'collaborator-programs', 'configs', 'mappings']) {
      const h = signedIn([reply(200, envelope([]))]);
      expect(await h.run([name, 'list']), name).toBe(0);
      expect(queryOf(h).orderBy, name).toBeUndefined();
      expect(queryOf(h).order, name).toBeUndefined();
    }
  });

  it('says newest first in help only where it is', async () => {
    const h = signedIn([]);
    expect(await h.run(['collaborator-aliases', 'list', '--help'])).toBe(0);
    expect(h.out()).not.toContain('newest first');
  });
});

describe('B8 and B10: resource names in words', () => {
  it('names one collaborator alias without a stray e', async () => {
    const h = signedIn([]);
    expect(await h.run(['collaborator-aliases', 'create', '--help'])).toBe(0);
    expect(h.out()).not.toMatch(/aliase\b/);
    expect(h.out()).toContain('collaborator alias');
  });

  it('counts a list in words, with no dash', async () => {
    const h = signedIn([reply(200, envelope([{ id: 1, name: 'One' }, { id: 2, name: 'Two' }]))]);
    expect(await h.run(['collaborator-groups', 'list']), h.err()).toBe(0);
    expect(h.err()).toContain('2 collaborator groups');
  });
});

describe('B15: a create missing several required fields', () => {
  it('names them all with and', async () => {
    const h = signedIn([]);
    expect(await h.run(['collaborators', 'create'])).toBe(2);
    expect(h.err()).toMatch(/needs [\w, ]+ and \w+, since Siren requires them/);
  });
});

describe('B21: a delete Siren answers with a cancelled or revoked record', () => {
  it('says an obligation was cancelled, not deleted, and that a second delete removes it', async () => {
    const h = signedIn([reply(200, { id: 5339, status: 'cancelled', collaboratorId: 4 })]);
    expect(await h.run(['obligations', 'delete', '5339', '--yes']), h.err()).toBe(0);
    expect(h.out()).toContain('Cancelled obligation 5339');
    expect(h.out()).not.toContain('Deleted obligation');
    expect(h.err()).toContain('again deletes it for good');
  });

  it('says a personal token was revoked', async () => {
    const h = signedIn([reply(200, { id: 2, name: 'cli-every-token-2', status: 'revoked' })]);
    expect(await h.run(['personal-tokens', 'delete', '2', '--yes']), h.err()).toBe(0);
    expect(h.out()).toContain('Revoked personal token 2 · cli-every-token-2.');
  });
});

describe('B6: a raw delete of a route under a record', () => {
  it("prints what Siren answered, not that the record itself was deleted", async () => {
    const h = signedIn([reply(200, { id: 4, key: 'cli-every-app', name: 'cli-every app', hasKey: false })]);
    expect(await h.run(['delete', '/apps/cli-every-app/key', '--yes']), h.err()).toBe(0);
    expect(h.out()).not.toContain('Deleted app');
    expect(h.out()).toContain('DELETE /apps/cli-every-app/key answered 200');
  });
});

describe('B13: an unknown long option', () => {
  it('never offers a one-letter option as a long one', async () => {
    const h = signedIn([]);
    expect(await h.run(['programs', 'get', '1', '--ids'])).toBe(2);
    expect(h.err()).not.toContain('--d?');
  });
});

describe('B4, B27 and B37: help that runs as printed', () => {
  it('apps test help says a live Siren needs --live', async () => {
    const h = signedIn([]);
    expect(await h.run(['apps', 'test', '--help'])).toBe(0);
    expect(h.out()).toContain('--live');
  });

  it('recipes status help gives a whole import id', async () => {
    const h = signedIn([]);
    expect(await h.run(['recipes', 'status', '--help'])).toBe(0);
    expect(h.out()).toMatch(/siren recipes status [0-9a-f]{32}\b/);
  });

  it('trigger help names a custom event by its slug, not the word event', async () => {
    const h = signedIn([]);
    expect(await h.run(['trigger', '--help'])).toBe(0);
    expect(h.out()).not.toContain('|event>');
  });
});

describe('B26: recipes export with a section that is none', () => {
  // UAT round 2 changed this: the bundled schema lags Siren, so a section it doesn't know is sent, and refused only when Siren's
  // export, which sends every section it has, leaves it out. It used to be refused before sending, with the bundled list.
  it('refuses a section Siren leaves out, prints no recipe, and names how to list the sections', async () => {
    const h = signedIn([reply(200, { success: true, recipe: { version: 1, name: 'Acme', description: '', programs: {} }, skipped: {} })]);
    expect(await h.run(['recipes', 'export', '--include', 'programs,nope'])).toBe(1);
    expect(flat(h.err())).toContain("nope isn't a section of a recipe on this Siren");
    expect(flat(h.err())).toContain('siren recipes export --sizes');
    expect(h.out()).toBe('');
    expect(h.paths()).toEqual(['GET /recipes/export']);
  });
});

describe('B25: recipes fetch refused', () => {
  it("ends Siren's words with a period before the tool's", async () => {
    const h = signedIn([reply(422, { error: { message: 'Invalid JWT signature', code: 'invalid_token' } })]);
    expect(await h.run(['recipes', 'fetch', 'eyJhbGciOiJIUzI1NiJ9.eyJ4IjoxfQ.c2ln'])).toBe(1);
    expect(flat(h.err())).toContain('Invalid JWT signature. Ask Beacon');
  });
});

describe('B31: sandbox list with several organizations', () => {
  it('lists them all without --org', async () => {
    const both = [
      { orgId: 3, orgName: 'Acme', orgSlug: 'acme', role: 'admin' },
      { orgId: 4, orgName: 'Acme Two', orgSlug: 'acme-two', role: 'admin' },
    ];
    const h = harness([reply(200, { memberships: [membershipAcme, membershipTwo] })]);
    h.signedIn({ [SANDBOX_BASE_URL]: session({ orgSlug: 'acme', memberships: both }) });
    expect(await h.run(['sandbox', 'list']), h.err()).toBe(0);
    expect(h.out()).toContain('acme-two');
  });
});
