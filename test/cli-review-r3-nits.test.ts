import { describe, expect, it } from 'vitest';
import { harness } from './cli-fakes';
import { APP_KEY, appRecord } from './apps-siren-answers';
import { reply } from './http-fakes';
import { FetchHttpClient, HttpClientError, SANDBOX_BASE_URL } from '../src/http';
import { CommandContext } from '../src/cli/context';
import { resolveTarget } from '../src/cli/targets';
import { keyProblem } from '../src/cli/commands/apply';

/* Review round 3 (Source 17073), the small findings fixed on feat/apps. */

const URL_ENV = { SIREN_APP_URL: 'https://acme.example/siren' };
const flat = (text: string) => text.replace(/\s+/g, ' ');
const appFile = (url = '${SIREN_APP_URL}', features: Record<string, unknown> = { 'notify-crm': { kind: 'postConversionAction', name: 'Tell the CRM' } }) =>
  JSON.stringify({ version: 1, apps: { [APP_KEY]: { name: 'Acme', description: "Siren's example app.", url, features } } }, null, 2);

describe('review round 3, the small findings on feat/apps', () => {
  it('C3-n4: a refused key names the rule it breaks, and a folder name is not called --key', () => {
    expect(keyProblem('attention', true)).toBe(`--key attention won't do: "attention" names one of Siren's own routes, so no app can take it.`);
    expect(keyProblem('Acme_Payouts', true)).toBe("--key Acme_Payouts won't do: an app key is lowercase letters and digits, joined by single dashes, such as acme-payouts.");
    expect(keyProblem('a'.repeat(65), true)).toContain('an app key has at most 64 characters');
    expect(keyProblem('attention', false)).toBe(
      `This folder's name, attention, won't do as the app key: "attention" names one of Siren's own routes, so no app can take it. Pass --key with another, such as --key acme-payouts.`,
    );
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
});
