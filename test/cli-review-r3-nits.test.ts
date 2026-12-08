import { describe, expect, it } from 'vitest';
import { harness } from './cli-fakes';
import { APP_KEY, appMissing, appRecord, requestRow } from './apps-siren-answers';
import { reply } from './http-fakes';
import { FetchHttpClient, HttpClientError, SANDBOX_BASE_URL } from '../src/http';
import { CommandContext } from '../src/cli/context';
import { resolveTarget } from '../src/cli/targets';
import { keyProblem } from '../src/cli/commands/apply';
import { awardTransaction, subjectWords } from '../src/cli/commands/requests';

/* Review round 3 (Source 17073), the small findings fixed on feat/apps. */

const URL_ENV = { SIREN_APP_URL: 'https://acme.example/siren' };
const flat = (text: string) => text.replace(/\s+/g, ' ');
const appFile = (url = '${SIREN_APP_URL}', features: Record<string, unknown> = { 'notify-crm': { kind: 'postConversionAction', name: 'Tell the CRM' } }) =>
  JSON.stringify({ version: 1, apps: { [APP_KEY]: { name: 'Acme', description: "Siren's example app.", url, features } } }, null, 2);

describe('review round 3, the small findings on feat/apps', () => {
  it('C3-n2: a bad address in .env makes .env the file with the problem, in everyday words', async () => {
    const h = harness([]);
    h.signedIn();
    h.write('siren.app.json', appFile());
    h.write('.env', 'SIREN_APP_URL=http://acme.example/siren\n');
    expect(await h.run(['apps', 'diff'])).toBe(1);
    expect(h.err()).toMatch(/^siren: \.env has a problem\. Nothing was sent\./);
    expect(h.err()).toContain('an https address, or http to localhost, 127.0.0.1 or host.docker.internal.');
    expect(h.err()).not.toContain('local Cloud');
  });

  it('C3-n3: a new app whose address has a query says the query is left out', async () => {
    const h = harness([appMissing()], { env: { SIREN_APP_URL: 'https://acme.example/siren?token=abc123' } });
    h.signedIn();
    h.write('siren.app.json', appFile());
    expect(await h.run(['apps', 'diff']), h.err()).toBe(3);
    expect(h.out()).toContain('sends its requests to https://acme.example/siren (query left out)');
    expect(h.printed()).not.toContain('abc123');
  });

  it('C3-n4: a refused key names the rule it breaks, and a folder name is not called --key', () => {
    expect(keyProblem('attention', true)).toBe(`--key attention won't do: "attention" names one of Siren's own routes, so no app can take it.`);
    expect(keyProblem('Acme_Payouts', true)).toBe("--key Acme_Payouts won't do: an app key is lowercase letters and digits, joined by single dashes, such as acme-payouts.");
    expect(keyProblem('a'.repeat(65), true)).toContain('an app key has at most 64 characters');
    expect(keyProblem('attention', false)).toBe(
      `This folder's name, attention, won't do as the app key: "attention" names one of Siren's own routes, so no app can take it. Pass --key with another, such as --key acme-payouts.`,
    );
  });

  it('C3-n5 and C3-n6: apply with no terminal says why it sent nothing, and the warning names what apply replaces', async () => {
    const h = harness([reply(200, appRecord({ name: 'Acme, before' }))], { env: URL_ENV });
    h.signedIn();
    h.write('siren.app.json', appFile());
    expect(await h.run(['apps', 'apply'])).toBe(1);
    expect(h.err()).toContain("siren: Nothing was sent, since there's no terminal to ask in. Run siren apps apply --yes to apply the plan without asking.");
    const asked = harness([reply(200, appRecord({ name: 'Acme, before' }))], { env: URL_ENV, interactive: true, typed: ['n'] });
    asked.signedIn();
    asked.write('siren.app.json', appFile());
    expect(await asked.run(['apps', 'apply'])).toBe(1);
    expect(asked.printed()).toContain("This replaces any dashboard change to the names and settings of the file's features.");
    expect(asked.printed()).not.toContain('The last write wins');
  });

  it('C3-n7: a feature that records still select is archived, and the verb says so', async () => {
    const app = appRecord();
    const [notify, ledger] = app.features as Array<Record<string, unknown>>;
    const h = harness([reply(200, appRecord({ features: [notify, { ...ledger, uses: 1, usedBy: [{ record: 'program', id: 31 }] }] })), reply(200, { id: 31, name: 'Spring', status: 'active' })], { env: URL_ENV });
    h.signedIn();
    h.write('siren.app.json', appFile());
    expect(await h.run(['apps', 'diff']), h.err()).toBe(3);
    expect(h.out()).toMatch(/- archives feature acme-ledger \(payoutMethod\): 1 record selects it\./);
    expect(h.out()).not.toContain('removes feature acme-ledger');
  });

  it("C3-n9: through a pipe, apps show gives a feature's state a column of its own", async () => {
    const app = appRecord();
    const [notify, ledger] = app.features as Array<Record<string, unknown>>;
    const h = harness([reply(200, appRecord({ features: [{ ...notify, status: 'archived' }, ledger] }))]);
    h.signedIn();
    expect(await h.run(['apps', 'show', APP_KEY]), h.err()).toBe(0);
    expect(h.out()).toContain('ID\tKEY\tKIND\tSTATE\tNAME\n');
    expect(h.out()).toContain('\tarchived\tTell the CRM\n');
  });

  it('C3-n10: the request list names the feature by its key, and an ask about an obligation by its transaction', async () => {
    const award = requestRow({ id: 'apr_0123456789abcdef0123456789abcdef', feature: 'app:11', kind: 'incentiveType', subject: { type: 'award', id: '39771:31:t7605' } });
    const h = harness([reply(200, [appRecord()]), reply(200, { requests: [award, requestRow()] })]);
    h.signedIn();
    expect(await h.run(['apps', 'requests']), h.err()).toBe(0);
    expect(h.out()).toContain('\tacme-payouts\tnotify-crm\ttransaction 7605\t');
    expect(h.out()).toContain('\tacme-payouts\tacme-ledger\tpayout 88\t');
    expect(subjectWords({ type: 'award', id: '39771:31:t7605' })).toBe('transaction 7605');
    expect(awardTransaction({ type: 'award', id: '39771:31:t7605' })).toEqual({ opportunity: 39771, program: 31, transaction: 7605 });
    expect(awardTransaction({ type: 'payout', id: '88' })).toBeUndefined();
  });

  it('C3-n16: pull asks for SIREN_APP_URL only when neither the shell nor .env sets it', async () => {
    for (const set of [false, true]) {
      const h = harness([reply(200, appRecord())]);
      h.signedIn();
      if (set) h.write('.env', 'SIREN_APP_URL=https://acme.example/siren\n');
      expect(await h.run(['apps', 'pull', APP_KEY, '--url-env']), h.err()).toBe(0);
      expect(h.printed().includes('Set SIREN_APP_URL'), String(set)).toBe(!set);
    }
  });

  it('C3-n17: a token of the wrong form is told the form a token takes', async () => {
    const h = harness([], { env: { SIREN_TOKEN: `siren_pat_${'0'.repeat(12)}` } });
    expect(await h.run(['whoami'])).toBe(1);
    expect(flat(h.err())).toContain('A personal access token is siren_pat_ and 48 characters from 0 to 9 and a to f.');
  });

  it('C3-n19: an answer that names nothing to fix is not told to fix what it names', async () => {
    const h = harness([reply(404, { error: { message: 'Not found.', context: [] } })]);
    h.signedIn();
    expect(await h.run(['apps', 'requests'])).toBe(1);
    // Every-command run, round 2, B40: a 404 says what to check.
    expect(h.err()).toContain('Check the id and the organization it is in.');
    expect(h.err()).not.toContain('Fix what it names');
  });

  it('C3-n20: a timeout says the Siren gave no answer in time, not that the connection was lost', async () => {
    const hanging: typeof fetch = (_url, init) => new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError'))));
    await expect(new FetchHttpClient(hanging).send({ method: 'GET', url: 'https://acme.example/', headers: {}, timeout: 2000 })).rejects.toThrow('No answer within 2 seconds');
    const h = harness([new HttpClientError('No answer within 90 seconds')]);
    h.signedIn();
    expect(await h.run(['apps', 'delete', APP_KEY, '--yes'])).toBe(1);
    expect(h.err()).toContain("siren: sandbox.sirenaffiliates.com didn't answer within 90 seconds. The tool stopped waiting, so Siren may still finish the work.");
    expect(h.err()).not.toContain('Lost the connection');
    const lost = harness([new HttpClientError('Request failed: fetch failed')]);
    lost.signedIn();
    expect(await lost.run(['apps', 'delete', APP_KEY, '--yes'])).toBe(1);
    expect(lost.err()).toMatch(/failed: fetch failed\. Try again/);
    expect(lost.err()).not.toContain('Request failed: fetch');
  });

  it('C3-n18: a token paired with another Siren is refused before the edition read, so nothing goes to the sandbox', async () => {
    const env = { SIREN_TOKEN: `siren_pat_${'a'.repeat(48)}`, SIREN_BASE_URL: 'http://127.0.0.1:39999/siren/v1' };
    const h = harness([], { env });
    const run = new CommandContext({ ...h.io, env }, resolveTarget({ sandbox: true }, env), true, undefined, 'sandbox list');
    await expect(run.targetEdition()).rejects.toThrow('SIREN_TOKEN is for 127.0.0.1:39999, the Siren SIREN_BASE_URL names, and this command is for sandbox.sirenaffiliates.com.');
    expect(h.editionReads).toHaveLength(0);
    expect(h.http.requests).toHaveLength(0);
    expect(run.target.baseUrl).toBe(SANDBOX_BASE_URL);
  });

  it('C3-n21: init says where SIREN_APP_URL goes in a sentence, and Next holds the command', async () => {
    const h = harness([]);
    expect(await h.run(['apps', 'init', '--key', APP_KEY]), h.err()).toBe(0);
    expect(h.err()).toContain(`Next\n  siren apps apply   once SIREN_APP_URL in .env names your https handler\n`);
    expect(h.err().match(/https/g)).toHaveLength(1);
  });

  it('C3-n23: an app the organization lacks names the organization and the host', async () => {
    const h = harness([appMissing()]);
    h.signedIn();
    expect(await h.run(['apps', 'pull', 'nope-app'])).toBe(1);
    expect(h.err()).toContain('Acme (3) on sandbox.sirenaffiliates.com has no app nope-app.');
  });
});
