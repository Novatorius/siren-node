import { describe, expect, it } from 'vitest';
import { LIVE_BASE_URL, SANDBOX_BASE_URL, assertTokenTarget } from '../src/cli/targets';
import { appRecord } from './apps-siren-answers';
import { EMAIL, harness } from './cli-fakes';
import { reply } from './http-fakes';

/*
 * Navigator problem 11684 (https://navigator.novatori.us/r/conversation/11684):
 * an eval agent ran the CLI with SIREN_TOKEN made by a preview Siren and
 * SIREN_BASE_URL naming that preview, then followed the tool's own hint,
 * `siren sandbox list --sandbox`. The tool sent the preview's token to
 * sandbox.sirenaffiliates.com, because the token went to whatever Siren the
 * command named. A personal access token now goes only to the Siren
 * SIREN_BASE_URL names when that is set, and with it unset only to Siren
 * Cloud's own hosts or to the address typed in --base-url. Every refusal
 * here sends nothing at all, not even the edition check.
 */

const TOKEN = `siren_pat_${'7'.repeat(44)}1a2b`;
const PREVIEW = 'https://siren-pr-1254-cloud.tunnel.novatori.us/siren/v1';

const tokenSelf = () =>
  reply(200, {
    id: 12,
    name: 'CI deploy',
    scopes: ['apps:manage'],
    lastFour: '1a2b',
    createdAt: '2026-11-24T16:40:00+00:00',
    lastUsedAt: null,
    expiresAt: null,
    user: { id: 7, email: EMAIL, role: 'admin' },
    organization: { orgId: 3, orgName: 'Acme', orgSlug: 'acme' },
  });

const withToken = (replies: Parameters<typeof harness>[0], env: Record<string, string> = {}) => harness(replies, { env: { SIREN_TOKEN: TOKEN, ...env } });

describe('problem 11684: SIREN_TOKEN goes only to the Siren it was paired with', () => {
  it('refuses --sandbox while SIREN_BASE_URL names another Siren, and sends nothing', async () => {
    const h = withToken([], { SIREN_BASE_URL: PREVIEW });
    expect(await h.run(['apps', 'list', '--sandbox'])).toBe(1);
    expect(h.http.requests).toHaveLength(0);
    expect(h.err()).toContain('SIREN_TOKEN is for siren-pr-1254-cloud.tunnel.novatori.us, the Siren SIREN_BASE_URL names, and this command is for sandbox.sirenaffiliates.com.');
    expect(h.err()).toContain('Unset SIREN_TOKEN');
    expect(h.printed()).not.toContain(TOKEN);
  });

  it('refuses a --base-url that differs from SIREN_BASE_URL, and whoami too', async () => {
    for (const command of [
      ['apps', 'list', '--base-url', 'https://other.example.com'],
      ['whoami', '--base-url', 'https://other.example.com'],
    ]) {
      const h = withToken([], { SIREN_BASE_URL: PREVIEW });
      expect(await h.run(command)).toBe(1);
      expect(h.http.requests).toHaveLength(0);
      expect(h.err()).toContain('this command is for other.example.com');
    }
  });

  it('sends the token to the Siren SIREN_BASE_URL names, bare host or full address alike', async () => {
    for (const named of [PREVIEW, 'siren-pr-1254-cloud.tunnel.novatori.us']) {
      const h = withToken([tokenSelf(), reply(200, [appRecord()])], { SIREN_BASE_URL: named });
      expect(await h.run(['apps', 'list']), h.err()).toBe(0);
      expect(h.http.requests.every((request) => request.url.startsWith(PREVIEW))).toBe(true);
      expect(h.http.requests[0]?.headers?.Authorization).toBe(`Bearer ${TOKEN}`);
    }
  });

  it("sends the token to Siren Cloud's own hosts, and to an address typed in --base-url, when SIREN_BASE_URL is unset", async () => {
    const sandbox = withToken([tokenSelf(), reply(200, [appRecord()])]);
    expect(await sandbox.run(['apps', 'list', '--sandbox']), sandbox.err()).toBe(0);
    expect(sandbox.http.requests[0]?.url.startsWith(SANDBOX_BASE_URL)).toBe(true);

    // The live deployment, as --live with SIREN_BASE_URL unset names it.
    expect(() => assertTokenTarget({ baseUrl: LIVE_BASE_URL, live: true, addressFlag: '' }, {})).not.toThrow();
    // An address no flag or variable named, such as one a past sign-in remembered, gets no token.
    expect(() => assertTokenTarget({ baseUrl: PREVIEW, live: false, addressFlag: '' }, {})).toThrow('SIREN_TOKEN goes only to a Siren you name');

    const typed = withToken([tokenSelf(), reply(200, [appRecord()])]);
    expect(await typed.run(['apps', 'list', '--base-url', PREVIEW]), typed.err()).toBe(0);
    expect(typed.http.requests[0]?.url.startsWith(PREVIEW)).toBe(true);
  });

  it('uses no token for a command that takes only a session, so it needs no pairing', async () => {
    const h = withToken([], { SIREN_BASE_URL: PREVIEW });
    expect(await h.run(['apps', 'answer', 'apr_9f2c4e0b7a1d4c3e8b6f5a2d1c0e9b8a', '--body', '{"outcome":"paid"}', '--sandbox'])).toBe(1);
    expect(h.http.requests).toHaveLength(0);
    expect(h.err()).not.toContain('SIREN_TOKEN is for');
  });
});
