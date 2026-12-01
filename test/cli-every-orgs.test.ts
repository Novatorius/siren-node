import { describe, expect, it } from 'vitest';
import { SANDBOX_BASE_URL } from '../src/http';
import { harness, membershipAcme, membershipTwo, session } from './cli-fakes';
import { reply } from './http-fakes';

/*
 * Every-command run against the PR previews, 2026-12-01. whoami named the
 * session's organization while --org, SIREN_ORG or several organizations
 * sent every other command elsewhere or made it refuse (B1). The
 * not-a-member hint repeated the bad --org (B2), and `siren orgs --org
 * nope` exited 0 without a word (B3).
 */

const both = [
  { orgId: 3, orgName: 'Acme', orgSlug: 'acme', role: 'admin' },
  { orgId: 4, orgName: 'Acme Two', orgSlug: 'acme-two', role: 'member' },
];

describe('whoami names the organization commands act in', () => {
  it('with --org, the one it names', async () => {
    const h = harness([]);
    h.signedIn({ [SANDBOX_BASE_URL]: session({ orgSlug: 'acme', memberships: both }) });
    expect(await h.run(['whoami', '--org', 'acme-two']), h.err()).toBe(0);
    expect(h.out()).toContain('  Org       Acme Two (acme-two) · member');
    expect(h.out()).toContain('  Also in   acme\n');
    expect(h.sent()).toEqual([]);
  });

  it('with SIREN_ORG, the one it names, in JSON too', async () => {
    const h = harness([], { env: { SIREN_ORG: 'acme-two' } });
    h.signedIn({ [SANDBOX_BASE_URL]: session({ orgSlug: 'acme', memberships: both }) });
    expect(await h.run(['whoami', '--json']), h.err()).toBe(0);
    const shown = JSON.parse(h.out()) as { org: unknown; role: string };
    expect(shown.org).toEqual({ id: 4, name: 'Acme Two', slug: 'acme-two' });
    expect(shown.role).toBe('member');
  });

  it('refuses an organization the person is not in, as other commands do, and the hint lists them without the bad --org', async () => {
    const h = harness([]);
    h.signedIn({ [SANDBOX_BASE_URL]: session({ orgSlug: 'acme', memberships: both }) });
    expect(await h.run(['whoami', '--org', 'nope-org'])).toBe(1);
    expect(h.err()).toContain("You're not in an organization named nope-org.");
    expect(h.err()).toContain('Run siren orgs to list them');
    expect(h.err()).not.toContain('orgs --org');
  });

  it('with several and nothing naming one, says none is picked instead of naming the session one', async () => {
    const h = harness([]);
    h.signedIn({ [SANDBOX_BASE_URL]: session({ orgSlug: 'acme', memberships: both }) });
    expect(await h.run(['whoami']), h.err()).toBe(0);
    expect(h.out()).toContain('  Org       none named');
    expect(h.out()).toContain('  Yours     acme, acme-two');
    expect(h.out()).not.toContain('Acme (acme) · admin');
    expect(h.err()).toContain('--org <slug>');
  });
});

describe('a command refused for an organization the person is not in', () => {
  it('hints at siren orgs without the bad --org', async () => {
    const h = harness([reply(200, { memberships: [membershipAcme, membershipTwo] })]);
    h.signedIn({ [SANDBOX_BASE_URL]: session({ orgSlug: 'acme', memberships: both }) });
    expect(await h.run(['apps', 'list', '--org', 'nope-org']), h.err()).toBe(1);
    expect(h.err()).toContain('Run siren orgs to list them');
    expect(h.err()).not.toContain('orgs --org');
  });
});

describe('siren orgs with a name the person is not in', () => {
  it('lists them, says the name is not one, and exits 1', async () => {
    const h = harness([reply(200, { memberships: [membershipAcme, membershipTwo] })]);
    h.signedIn({ [SANDBOX_BASE_URL]: session({ orgSlug: 'acme', memberships: both }) });
    expect(await h.run(['orgs', '--org', 'nope-org'])).toBe(1);
    expect(h.out()).toContain('acme-two');
    expect(h.err()).toContain('--org names nope-org, and you are not in it.');
  });
});
