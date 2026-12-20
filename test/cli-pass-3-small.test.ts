import { describe, expect, it } from 'vitest';
import { SANDBOX_BASE_URL } from '../src/http';
import { AuthAnswers, EMAIL, PASSWORD, harness, session } from './cli-fakes';
import { APP_KEY, appRecord } from './apps-siren-answers';
import { reply } from './http-fakes';

/*
 * CLI pass 3, should-fixes 9, 11, 12 and 14 (review/cli-dx/pass-3-review.md
 * in the run folder).
 */

const UAT = 'https://uat.example.com/siren/v1';
const URL_ENV = { SIREN_APP_URL: 'https://acme.example/siren' };
const appFile = JSON.stringify({ version: 1, apps: { [APP_KEY]: { name: 'Acme', url: '${SIREN_APP_URL}' } } });

describe('should-fix 11: tips keep --live on a live Siren', () => {
  it('diff and init name siren apps apply --live after a live login', async () => {
    const h = harness([AuthAnswers.oneOrg(), reply(200, appRecord({ name: 'Old name' }))], { edition: 'production', stdin: PASSWORD, env: URL_ENV });
    expect(await h.run(['login', '--base-url', UAT, '--live', '--email', EMAIL, '--password-stdin']), h.err()).toBe(0);
    h.write('siren.app.json', appFile);
    expect(await h.run(['apps', 'diff'])).toBe(3);
    expect(h.err()).toContain('siren apps apply --live makes these changes.');

    const fresh = harness([AuthAnswers.oneOrg()], { edition: 'production', stdin: PASSWORD });
    expect(await fresh.run(['login', '--base-url', UAT, '--live', '--email', EMAIL, '--password-stdin']), fresh.err()).toBe(0);
    // Through a pipe init's Next block is on standard error (review round 2, C2-17).
    const before = fresh.err().length;
    expect(await fresh.run(['apps', 'init', '--key', 'acme-payouts']), fresh.err()).toBe(0);
    expect(fresh.err().slice(before)).toContain('siren apps apply --live');
  });
});

describe('should-fix 12: the delete question names the organization and fits 80 columns', () => {
  it('warns, then asks for the key with the organization named', async () => {
    const h = harness([reply(200, { success: true })], { interactive: true, typed: [APP_KEY] });
    h.signedIn({ [SANDBOX_BASE_URL]: session({ orgSlug: 'acme' }) });
    expect(await h.run(['apps', 'delete', APP_KEY]), h.err()).toBe(0);
    expect(h.out()).toContain(`Deleting ${APP_KEY} from Acme (acme), sandbox can't be undone.\nIt revokes the key. Type ${APP_KEY} to delete it.`);
    expect(h.prompts).toEqual(['App key: ']);
    for (const line of [...h.out().split('\n'), ...h.prompts]) expect([...line].length, line).toBeLessThanOrEqual(80);
  });
});

describe('should-fix 14: login ends with what to do next', () => {
  it('names siren apps init, or siren apps apply when the folder has siren.app.json', async () => {
    const h = harness([AuthAnswers.oneOrg(), AuthAnswers.oneOrg()], { stdin: PASSWORD });
    expect(await h.run(['login', '--email', EMAIL, '--password-stdin']), h.err()).toBe(0);
    // Review round 2, C2-17 (Source 16956): through a pipe the Next block and tips go to standard error, so standard output holds the result alone.
    expect(h.err()).toMatch(/^Next\n {2}siren apps init +write siren\.app\.json in this folder\n/);

    h.write('siren.app.json', appFile);
    const before = h.err().length;
    expect(await h.run(['login', '--email', EMAIL, '--password-stdin']), h.err()).toBe(0);
    expect(h.err().slice(before)).toMatch(/^Next\n {2}siren apps apply +declare the app on Siren and save its key\n/);
  });
});

