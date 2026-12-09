import { describe, expect, it } from 'vitest';
import { DEFAULT_BASE_URL, SANDBOX_BASE_URL } from '../src/http';
import { AuthAnswers, EMAIL, PASSWORD, harness } from './cli-fakes';

/*
 * Alex, 2026-12-09: a bare `siren login` signed in to the public sandbox,
 * so someone who typed it to reach their Siren Cloud account landed on
 * sandbox.sirenaffiliates.com. With nothing naming a Siren, login now goes
 * to Siren Cloud. --sandbox and a Siren used before still win, and signup,
 * which makes an organization, still needs --live there.
 */
const hostOf = (url: string) => new URL(url).host;

describe('a bare siren login goes to Siren Cloud', () => {
  it('sends the password to api.sirenaffiliates.com and remembers it', async () => {
    const h = harness([AuthAnswers.oneOrg()], { stdin: PASSWORD });
    expect(await h.run(['login', '--email', EMAIL, '--password-stdin']), h.err()).toBe(0);
    const hosts = h.http.requests.map((request) => hostOf(request.url));
    expect(hosts.length).toBeGreaterThan(0);
    expect(new Set(hosts)).toEqual(new Set([hostOf(DEFAULT_BASE_URL)]));
    expect(h.credentials().current).toBe(DEFAULT_BASE_URL);
  });

  it('still reaches the sandbox with --sandbox', async () => {
    const h = harness([AuthAnswers.oneOrg()], { stdin: PASSWORD });
    expect(await h.run(['login', '--sandbox', '--email', EMAIL, '--password-stdin']), h.err()).toBe(0);
    expect(new Set(h.http.requests.map((request) => hostOf(request.url)))).toEqual(new Set([hostOf(SANDBOX_BASE_URL)]));
  });
});
