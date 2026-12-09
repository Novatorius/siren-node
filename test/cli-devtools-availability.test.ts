import { describe, expect, it } from 'vitest';
import { LIVE_BASE_URL, SANDBOX_BASE_URL } from '../src/cli/targets';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';

/*
 * Review round 2, C2-2 (Source 16956, facts in Source 16964): on a live
 * Siren, listen, trigger, seed and the sandbox commands said "Run siren login
 * --sandbox and try it there", though sandbox.sirenaffiliates.com answers 404
 * for those routes, so the fix line led to a Siren where the command fails
 * too. The tool now checks the sandbox's route with one GET that carries no
 * credential, and names the sandbox only when it serves the command. A
 * Siren that lacks a route answers 404, and one that has it answers
 * something else, such as 401, or 405 for a POST-only route.
 */
const lacks = () => reply(404, { error: { message: 'Not found.' } });
const has = (status = 401) => reply(status, { error: { message: 'Authentication required.' } });
const live = (replies: Parameters<typeof harness>[0]) => {
  const h = harness(replies, { edition: 'production' });
  h.signedIn({ [LIVE_BASE_URL]: session({ edition: 'production' }) });
  return h;
};
const flat = (h: ReturnType<typeof harness>) => h.err().replace(/\s+/g, ' ');

describe('a developer tool refused on a live Siren', () => {
  const cases = [
    { argv: ['listen', '--app', 'acme-payouts', '--forward-to', 'localhost:8787/siren'], probe: '/listen-sessions', headline: 'siren listen runs on a sandbox only.' },
    { argv: ['trigger', 'transaction', '--collaborator', '42', '--program', '3', '--amount', '4999', '--currency', 'USD'], probe: '/test-activity/sales/1', headline: 'siren trigger transaction runs on a sandbox only.' },
    { argv: ['seed'], probe: '/sandbox/seed', headline: 'siren seed runs only on a sandbox Siren' },
    { argv: ['sandbox', 'reset', '--confirm', 'acme'], probe: '/sandbox/reset', headline: 'siren sandbox reset runs only on a sandbox Siren' },
  ];

  for (const { argv, probe, headline } of cases) {
    it(`siren ${argv.slice(0, 2).join(' ')} says no sandbox serves it yet when the sandbox answers 404, and names no command that fails`, async () => {
      const h = live([lacks()]);
      expect(await h.run(argv)).toBe(1);
      expect(h.http.requests.map((request) => request.url)).toEqual([`${SANDBOX_BASE_URL}${probe}`]);
      expect(h.http.requests[0]!.headers.authorization).toBeUndefined();
      expect(flat(h)).toContain(headline);
      expect(flat(h)).toContain("No sandbox serves it yet: sandbox.sirenaffiliates.com doesn't have Siren's developer tools. They come in a later Siren release.");
      expect(h.err()).not.toContain('--sandbox');
      expect(h.out()).toBe('');
    });

    it(`siren ${argv.slice(0, 2).join(' ')} names the sandbox when it serves the route`, async () => {
      const h = live([has(probe === '/listen-sessions' ? 405 : 401)]);
      expect(await h.run(argv)).toBe(1);
      expect(flat(h)).toContain(headline);
      expect(h.err()).toContain('--sandbox');
      expect(h.err()).not.toContain('No sandbox serves it yet');
    });
  }

  it('names no sandbox when it cannot be reached', async () => {
    const h = live([new Error('getaddrinfo ENOTFOUND sandbox.sirenaffiliates.com')]);
    expect(await h.run(['seed'])).toBe(1);
    expect(flat(h)).toContain('It needs a sandbox Siren.');
    expect(h.err()).not.toContain('--sandbox');
  });

  // Review round 5, C5-4: simulate needs the developer tools too, so trigger points at a real transaction, which runs here.
  it('points trigger at a real transaction through siren post, never at simulate, which needs the same tools', async () => {
    const h = live([lacks()]);
    expect(await h.run(['trigger', 'transaction', '--collaborator', '42', '--program', '3', '--amount', '4999', '--currency', 'USD'])).toBe(1);
    expect(flat(h)).toContain('siren post --help shows how to send a real transaction here, which asks your apps.');
    expect(flat(h)).not.toContain('simulate');
  });
});

describe('siren --help on the developer tools', () => {
  it('says which commands need the developer tools, so the groups never read as working everywhere', async () => {
    const h = harness([]);
    expect(await h.run(['--help'])).toBe(0);
    const text = h.out().replace(/\s+/g, ' ');
    expect(text).toContain("listen, trigger, fixtures, logs tail and simulate need Siren's developer tools, which come in a later Siren release.");
    expect(text).toContain('sandbox create, sandbox reset and seed need them too.');
  });
});
