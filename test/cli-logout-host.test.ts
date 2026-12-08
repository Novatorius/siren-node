import { describe, expect, it } from 'vitest';
import { SANDBOX_BASE_URL } from '../src/http';
import { AuthAnswers, EMAIL, PASSWORD, harness } from './cli-fakes';

/*
 * Review round 2, C2-9 (Source 16956): after `siren logout` from a preview,
 * the tool forgot which Siren the person used. Its hint said "Run siren
 * login", which went to sandbox.sirenaffiliates.com, and the reviewer typed
 * the preview's email and password into the public sandbox. After a logout
 * the tool now keeps that Siren's address, never a token, and every hint and
 * a bare login go back to it.
 */
const PREVIEW = 'https://siren-pr-1254.example.com/siren/v1';
const hostOf = (url: string) => new URL(url).host;

describe('after a logout, every hint names the Siren the person was signed in to', () => {
  it('names siren login --base-url <that Siren>, and the hint runs against it', async () => {
    const h = harness([AuthAnswers.oneOrg(), AuthAnswers.loggedOut(), AuthAnswers.oneOrg()], { stdin: PASSWORD });
    expect(await h.run(['login', '--base-url', PREVIEW, '--email', EMAIL, '--password-stdin']), h.err()).toBe(0);
    expect(await h.run(['logout']), h.err()).toBe(0);
    // The file keeps the address and edition only.
    expect(h.credentials()).toEqual({ version: 1, last: { baseUrl: PREVIEW, edition: 'sandbox' }, sessions: {} });

    const before = h.err().length;
    expect(await h.run(['apps', 'list'])).toBe(1);
    const refusal = h.err().slice(before);
    expect(refusal).toContain(`You logged out of ${hostOf(PREVIEW)}, the Siren you last used.`);
    expect(refusal).toContain(`Run siren login --base-url ${PREVIEW} to log in there again.`);
    expect(refusal).not.toContain(hostOf(SANDBOX_BASE_URL));

    // The hint, run as printed, sends the password to the same Siren.
    const sent = h.http.requests.length;
    expect(await h.run(['login', '--base-url', PREVIEW, '--email', EMAIL, '--password-stdin']), h.err()).toBe(0);
    expect(h.http.requests.slice(sent).map((request) => hostOf(request.url))).toEqual([hostOf(PREVIEW)]);
  });

  it('sends a bare siren login to that Siren, says so first, and names --sandbox for the sandbox', async () => {
    const h = harness([AuthAnswers.oneOrg(), AuthAnswers.loggedOut(), AuthAnswers.oneOrg()], { stdin: PASSWORD });
    expect(await h.run(['login', '--base-url', PREVIEW, '--email', EMAIL, '--password-stdin']), h.err()).toBe(0);
    expect(await h.run(['logout']), h.err()).toBe(0);
    const sent = h.http.requests.length;
    const before = h.err().length;
    expect(await h.run(['login', '--email', EMAIL, '--password-stdin']), h.err()).toBe(0);
    expect(h.http.requests.slice(sent).map((request) => hostOf(request.url))).toEqual([hostOf(PREVIEW)]);
    expect(h.err().slice(before)).toContain(`Logging in to ${hostOf(PREVIEW)}, the Siren you last used. siren login --sandbox logs in to the sandbox instead.`);
    // Signed in again, the address is the Siren in use, and the logged-out note is gone.
    expect(h.credentials().current).toBe(PREVIEW);
    expect(h.credentials()).not.toHaveProperty('last');
  });

  it('goes to the sandbox when the person names it, whatever they last used', async () => {
    const h = harness([AuthAnswers.oneOrg(), AuthAnswers.loggedOut(), AuthAnswers.oneOrg()], { stdin: PASSWORD });
    expect(await h.run(['login', '--base-url', PREVIEW, '--email', EMAIL, '--password-stdin']), h.err()).toBe(0);
    expect(await h.run(['logout']), h.err()).toBe(0);
    const sent = h.http.requests.length;
    expect(await h.run(['login', '--sandbox', '--email', EMAIL, '--password-stdin']), h.err()).toBe(0);
    expect(h.http.requests.slice(sent).map((request) => hostOf(request.url))).toEqual([hostOf(SANDBOX_BASE_URL)]);
  });

  it('names that Siren on the bare screen too', async () => {
    const h = harness([AuthAnswers.oneOrg(), AuthAnswers.loggedOut()], { stdin: PASSWORD });
    expect(await h.run(['login', '--base-url', PREVIEW, '--email', EMAIL, '--password-stdin']), h.err()).toBe(0);
    expect(await h.run(['logout']), h.err()).toBe(0);
    const before = h.out().length;
    expect(await h.run([])).toBe(0);
    const screen = h.out().slice(before);
    expect(screen).toContain(`Not logged in. You logged out of ${hostOf(PREVIEW)}. Run siren login --base-url ${PREVIEW} to log in there again.`);
    expect(screen).toMatch(new RegExp(`siren login --base-url ${PREVIEW.replace(/[./]/g, '\\$&')} +log in`));
  });

  it('says the default sandbox needs no --base-url', async () => {
    const h = harness([]);
    expect(await h.run(['apps', 'list'])).toBe(1);
    expect(h.err()).toContain('Run siren login to log in.');
  });
});

/*
 * Review round 2, C2-31 (Source 16956): after login --base-url, the Next
 * line repeated --base-url https://..., though the session remembers the
 * Siren. It leaves the flag out, and the line it prints reaches the same Siren.
 */
describe('after login --base-url, the Next line leaves out the address the session remembers', () => {
  it('prints siren apps init alone, and a later command finds the same Siren', async () => {
    const h = harness([AuthAnswers.oneOrg(), AuthAnswers.memberships()], { stdin: PASSWORD });
    expect(await h.run(['login', '--base-url', PREVIEW, '--email', EMAIL, '--password-stdin']), h.err()).toBe(0);
    expect(h.err()).toMatch(/^Next\n {2}siren apps init +write siren\.app\.json in this folder\n/);
    const sent = h.http.requests.length;
    expect(await h.run(['orgs']), h.err()).toBe(0);
    expect(h.http.requests.slice(sent).map((request) => hostOf(request.url))).toEqual([hostOf(PREVIEW)]);
  });

  it('keeps --base-url when SIREN_BASE_URL names another Siren, which a later command would reach instead', async () => {
    const h = harness([AuthAnswers.oneOrg()], { stdin: PASSWORD, env: { SIREN_BASE_URL: 'https://other.example/siren/v1' } });
    expect(await h.run(['login', '--base-url', PREVIEW, '--email', EMAIL, '--password-stdin']), h.err()).toBe(0);
    expect(h.err()).toContain(`siren apps init --base-url ${PREVIEW}`);
  });
});
