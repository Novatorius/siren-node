import { describe, expect, it } from 'vitest';
import { commandLine } from '../src/cli/targets';
import { AuthAnswers, EMAIL, PASSWORD, harness } from './cli-fakes';
import { APP_KEY, appRecord } from './apps-siren-answers';
import { reply } from './http-fakes';

/*
 * CLI pass 2, smaller findings 7 to 11 (review/cli-dx/pass-2-review.md in
 * the run folder).
 */

const KEY = APP_KEY;
const UAT = 'https://uat.example.com/siren/v1';
const URL_ENV = { SIREN_APP_URL: 'https://acme.example/siren' };
const fileWith = (app: Record<string, unknown>) => JSON.stringify({ version: 1, apps: { [KEY]: { name: 'Acme', description: "Siren's example app.", ...app } } });
const features = {
  'notify-crm': { kind: 'postConversionAction', name: 'Tell the CRM' },
  'acme-ledger': { kind: 'payoutMethod', name: 'Acme ledger', currencies: ['USD'], answerWindowMinutes: 1 },
};

describe('finding 8: --live only on a command that changes a live organization', () => {
  it('adds --live to a hint for a record write on a live organization (review of PR 94)', () => {
    expect(commandLine({ addressFlag: '', live: true }, 'programs delete 4')).toBe('siren programs delete 4 --live');
    expect(commandLine({ addressFlag: '', live: true }, 'conversions bulk approve --stdin --yes')).toBe('siren conversions bulk approve --stdin --yes --live');
    expect(commandLine({ addressFlag: '', live: true }, 'collaborator-groups add 5 --stdin --yes')).toBe('siren collaborator-groups add 5 --stdin --yes --live');
  });

  it('shows an unset url variable on a live Siren before asking anyone to sign in (review of PR 94)', async () => {
    const h = harness([], { edition: 'production' });
    h.write('siren.app.json', fileWith({ url: '${SIREN_APP_URL}', features }));
    expect(await h.run(['apps', 'apply', '--base-url', UAT, '--live'])).toBe(1);
    expect(h.err()).toContain('needs the environment variable SIREN_APP_URL');
    expect(h.err()).not.toMatch(/sign in|siren login/i);
  });

  it('says siren apps init, with no --live, when a live apply finds no file', async () => {
    const h = harness([AuthAnswers.oneOrg()], { edition: 'production', stdin: PASSWORD });
    expect(await h.run(['login', '--base-url', UAT, '--live', '--email', EMAIL, '--password-stdin']), h.err()).toBe(0);
    expect(await h.run(['apps', 'apply', '--live'])).toBe(1);
    expect(h.err()).toContain('Run siren apps init to write siren.app.json.');
  });

  it('keeps --live on a hint to a write, and leaves it off a hint to a read', async () => {
    const off = appRecord({ status: 'inactive' });
    const h = harness([AuthAnswers.oneOrg(), reply(200, appRecord({ needsAttention: 2 })), reply(200, off)], { edition: 'production', stdin: PASSWORD, env: URL_ENV });
    expect(await h.run(['login', '--base-url', UAT, '--live', '--email', EMAIL, '--password-stdin']), h.err()).toBe(0);
    expect(await h.run(['apps', 'show', KEY]), h.err()).toBe(0);
    expect(h.err()).toContain(`siren apps requests --app ${KEY} --attention lists the 2`);

    h.write('siren.app.json', fileWith({ url: '${SIREN_APP_URL}', features }));
    expect(await h.run(['apps', 'diff']), h.err()).toBe(0);
    expect(h.out()).toContain(`until siren apps on ${KEY} --live.`);
  });
});

