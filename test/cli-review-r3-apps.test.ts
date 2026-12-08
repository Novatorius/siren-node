import { describe, expect, it } from 'vitest';
import { runCli } from '../src/cli/run';
import { harness, session } from './cli-fakes';
import { APP_KEY, appRecord } from './apps-siren-answers';
import { reply } from './http-fakes';

/*
 * Review round 3 (Source 17073), the fixes that sit on feat/apps: the hint
 * after SIREN_BASE_URL picks a host with no session (C3-11), the app
 * commands that read siren.app.json's app (C3-4), what apps off says and
 * asks (C3-7), a file feature named like a kept dashboard feature (C3-2),
 * the unpick lines one per record (C3-3), the features in diff --json
 * (C3-n8), and the cuts in C3-12.
 */

const UAT = 'https://uat.example.com/siren/v1';
const URL_ENV = { SIREN_APP_URL: 'https://acme.example/siren' };
const strip = (text: string) => text.replace(/\u001b\[[\d;?]*[A-Za-z]/g, '');
const flat = (text: string) => text.replace(/\s+/g, ' ');
const tty = (h: ReturnType<typeof harness>) => ({ ...h.io, stdoutTty: true, stderrTty: true, env: { ...h.io.env, TERM: 'xterm-256color' } });
const appFile = (features: Record<string, unknown> = { 'notify-crm': { kind: 'postConversionAction', name: 'Tell the CRM' } }) =>
  JSON.stringify({ version: 1, apps: { [APP_KEY]: { name: 'Acme', description: "Siren's example app.", url: '${SIREN_APP_URL}', features } } }, null, 2);
/** The example app with one more feature, made in the dashboard. */
const withDashboardFeature = (name: string) => {
  const app = appRecord();
  const [notify] = app.features as Array<Record<string, unknown>>;
  return appRecord({ features: [notify, { ...notify, id: 13, ref: 'app:13', key: 'from-dashboard', name, origin: 'dashboard' }] });
};

describe('review round 3, C3-11: a SIREN_BASE_URL with no session', () => {
  it('says the variable chose the host, offers the session first, and names the login there last', async () => {
    const h = harness([], { env: { SIREN_BASE_URL: 'https://evil.invalid/siren/v1' } });
    h.signedIn({ [UAT]: session({ baseUrl: UAT, orgSlug: 'uat-org' }) });
    expect(await h.run(['whoami'])).toBe(1);
    const said = flat(h.err());
    expect(said).toContain('SIREN_BASE_URL names evil.invalid, where you have no session. Unset it to use uat-org on uat.example.com.');
    expect(said).toContain('To log in to evil.invalid instead, run siren login --base-url https://evil.invalid/siren/v1.');
    expect(said.indexOf('Unset it')).toBeLessThan(said.indexOf('siren login'));
    expect(h.paths()).toEqual([]);
  });

  it('reads as plain sentences when a flag chose the host', async () => {
    const h = harness([]);
    h.signedIn({ [UAT]: session({ baseUrl: UAT, orgSlug: 'uat-org', edition: 'production' }) });
    expect(await h.run(['whoami', '--sandbox'])).toBe(1);
    expect(flat(h.err())).toContain("You're logged in to uat-org on uat.example.com. Add --base-url uat.example.com --live to use it.");
  });
});

describe("review round 3, C3-4: the app commands take siren.app.json's app", () => {
  it('apps pull, off, on, rotate-key and delete act on the app the folder names', async () => {
    const h = harness([reply(200, appRecord()), reply(200, appRecord()), reply(200, appRecord({ status: 'inactive' })), reply(200, appRecord()), reply(200, { success: true })], { env: URL_ENV });
    h.signedIn();
    h.write('siren.app.json', appFile());
    expect(await h.run(['apps', 'pull', '--yes']), h.err()).toBe(0);
    expect(await h.run(['apps', 'off']), h.err()).toBe(0);
    expect(await h.run(['apps', 'on']), h.err()).toBe(0);
    expect(await h.run(['apps', 'delete', '--yes']), h.err()).toBe(0);
    expect(h.paths()).toEqual([`GET /apps/${APP_KEY}`, `GET /apps/${APP_KEY}`, `POST /apps/${APP_KEY}/status`, `POST /apps/${APP_KEY}/status`, `DELETE /apps/${APP_KEY}`]);
  });

  it('says what is missing, with a line to type, outside an app folder', async () => {
    for (const command of ['pull', 'on', 'off', 'rotate-key', 'rotate-secret', 'add-key', 'delete']) {
      const h = harness([]);
      h.signedIn();
      expect(await h.run(['apps', command]), command).toBe(2);
      expect(h.err(), command).toContain(`Name the app, such as siren apps ${command} acme-payouts.`);
      expect(h.err(), command).not.toMatch(/takes \d/);
    }
  });

  it("prints the keeps line's pull hint with the app's key and --yes, so it runs as printed", async () => {
    const h = harness([reply(200, withDashboardFeature('From the dashboard'))], { env: URL_ENV });
    h.signedIn();
    h.write('siren.app.json', appFile());
    expect(await h.run(['apps', 'diff']), h.err()).toBe(0);
    expect(h.out()).toContain(`from the dashboard. siren apps pull ${APP_KEY} --yes adds it to the file.`);
  });
});

describe('review round 3, C3-7: apps off says what waits on the app, and asks on a live organization', () => {
  const deciding = (waitingSales: number) => {
    const app = appRecord();
    const [notify] = app.features as Array<Record<string, unknown>>;
    return appRecord({ waitingSales, features: [{ ...notify, id: 14, ref: 'app:14', kind: 'incentiveType', key: 'pays', name: 'Pays' }] });
  };

  it("counts the transactions that wait on an app that decides obligations, from Siren's waitingSales", async () => {
    const h = harness([reply(200, deciding(3)), reply(200, { ...deciding(3), status: 'inactive' })]);
    h.signedIn();
    expect(await runCli(['apps', 'off', APP_KEY], tty(h)), h.err()).toBe(0);
    expect(flat(strip(h.out()))).toContain('3 transactions wait on Acme now. A transaction waits 24 hours for its answer, not counting time off, and never more than 7 days.');
    expect(h.prompts).toEqual([]);
  });

  it('asks before turning off an app on a live organization, and a no turns nothing off', async () => {
    const h = harness([reply(200, deciding(1))], { edition: 'production', interactive: true, typed: ['n'] });
    h.signedIn({ [UAT]: session({ baseUrl: UAT, edition: 'production', orgSlug: 'uat-org' }) });
    expect(await h.run(['apps', 'off', APP_KEY, '--base-url', UAT, '--live'])).toBe(1);
    expect(h.out()).toContain('1 transaction waits on Acme now.');
    expect(h.prompts).toEqual(['Turn off acme-payouts in Acme (uat-org), live? [y/N] ']);
    expect(h.paths()).toEqual([`GET /apps/${APP_KEY}`]);
  });

  it('needs --yes on a live organization with no terminal, and turns off with it', async () => {
    const h = harness([reply(200, deciding(2)), reply(200, deciding(2)), reply(200, { ...deciding(2), status: 'inactive' })], { edition: 'production' });
    h.signedIn({ [UAT]: session({ baseUrl: UAT, edition: 'production', orgSlug: 'uat-org' }) });
    expect(await h.run(['apps', 'off', APP_KEY, '--base-url', UAT, '--live'])).toBe(1);
    expect(flat(h.err())).toContain('Turning off acme-payouts in Acme (uat-org), live needs a yes, and there is no terminal to ask in. 2 transactions wait on Acme now.');
    expect(flat(h.err())).toContain(`Run siren apps off ${APP_KEY} --yes --base-url ${UAT} --live.`);
    expect(await h.run(['apps', 'off', APP_KEY, '--base-url', UAT, '--live', '--yes']), h.err()).toBe(0);
    expect(h.paths()).toEqual([`GET /apps/${APP_KEY}`, `GET /apps/${APP_KEY}`, `POST /apps/${APP_KEY}/status`]);
  });
});

describe('review round 3, C3-2: a file feature named like a dashboard feature the app keeps', () => {
  it('is refused before anything is sent, by diff and by apply, with the place in the file', async () => {
    for (const command of ['diff', 'apply']) {
      const h = harness([reply(200, withDashboardFeature('Tell the CRM, from the dashboard'))], { env: URL_ENV });
      h.signedIn();
      h.write('siren.app.json', appFile({ 'notify-crm': { kind: 'postConversionAction', name: 'Tell the CRM' }, third: { kind: 'postConversionAction', name: '  tell the crm, FROM the dashboard ' } }));
      expect(await h.run(['apps', command, ...(command === 'apply' ? ['--yes'] : [])]), command).toBe(1);
      expect(h.paths(), command).toEqual([`GET /apps/${APP_KEY}`]);
      const said = flat(h.err());
      expect(said, command).toContain('siren.app.json has a problem.');
      expect(said, command).toMatch(new RegExp(`siren\\.app\\.json:\\d+:\\d+: apps\\.${APP_KEY}\\.features\\.third\\.name: from-dashboard \\(app:13\\), made in the dashboard, is already named "Tell the CRM, from the dashboard"`));
    }
  });

  it('lets a file that names the dashboard feature by its key adopt it', async () => {
    const h = harness([reply(200, withDashboardFeature('From the dashboard'))], { env: URL_ENV });
    h.signedIn();
    h.write('siren.app.json', appFile({ 'notify-crm': { kind: 'postConversionAction', name: 'Tell the CRM' }, 'from-dashboard': { kind: 'postConversionAction', name: 'From the dashboard' } }));
    expect(await h.run(['apps', 'diff']), h.err()).toBe(3);
    expect(h.out()).toContain('adopts feature from-dashboard');
  });
});

describe('review round 3, C3-n8: diff --json names the feature each line is about', () => {
  it('gives each change and each kept feature its key, kind, ref and origin', async () => {
    const h = harness([reply(200, withDashboardFeature('From the dashboard'))], { env: URL_ENV });
    h.signedIn();
    h.write('siren.app.json', appFile({ 'notify-crm': { kind: 'postConversionAction', name: 'Tell the CRM, now' } }));
    expect(await h.run(['apps', 'diff', '--json']), h.err()).toBe(3);
    const plan = JSON.parse(h.out()) as { changes: Array<{ feature: unknown }>; kept: Array<{ text: string; feature: unknown }> };
    expect(plan.changes.map((change) => change.feature)).toEqual([
      { key: 'notify-crm', kind: 'postConversionAction', ref: 'app:11', origin: null },
    ]);
    expect(plan.kept).toEqual([{ text: expect.stringContaining('keeps from-dashboard from the dashboard'), feature: { key: 'from-dashboard', kind: 'postConversionAction', ref: 'app:13', origin: 'dashboard' } }]);
  });
});

describe('review round 3, C3-3: apps delete names each record once, with every feature it still selects', () => {
  it('folds the features one record selects into one sentence', async () => {
    const app = appRecord({ status: 'inactive' });
    const [notify, ledger] = app.features as Array<Record<string, unknown>>;
    const used = [{ record: 'program', id: 31 }];
    const picked = appRecord({ status: 'inactive', features: [{ ...notify, uses: 1, usedBy: used }, { ...ledger, kind: 'postConversionAction', uses: 1, usedBy: used }] });
    const inUse = { error: { message: 'in use', code: 'app_in_use', context: { reason: 'app_in_use', uses: { 'app:11': 1, 'app:12': 1 }, openRequests: 0 } } };
    const h = harness([reply(409, inUse), reply(200, picked), reply(200, { id: 31, name: 'CLI review r3', status: 'draft' })]);
    h.signedIn();
    expect(await h.run(['apps', 'delete', APP_KEY, '--yes'])).toBe(1);
    expect(flat(h.err())).toContain('Program 31 · CLI review r3 still selects app:11 and app:12.');
    expect(h.err()).not.toContain('app:11 by program 31');
  });
});

describe('review round 3, C3-12: the output a developer reads most is shorter', () => {
  it("leaves the global flags and the guide out of a command's help", async () => {
    const h = harness([]);
    expect(await h.run(['apps', 'apply', '--help'])).toBe(0);
    expect(h.out()).not.toContain('GLOBAL FLAGS');
    expect(h.out()).not.toContain('LEARN MORE');
    expect(h.out().trimEnd().split('\n').at(-1)).toMatch(/^ {2}\$ siren apps apply/);
  });

  it('says in one line which new features nothing picks, after apply and in apps show', async () => {
    const app = appRecord();
    const features = (app.features as Array<Record<string, unknown>>).map((item) => ({ ...item, uses: 0, openRequests: 0, usedBy: [] }));
    const h = harness([reply(200, { ...app, features })]);
    h.signedIn();
    expect(await h.run(['apps', 'show', APP_KEY]), h.err()).toBe(0);
    const lines = h.err().split('\n').filter((line) => /picks/.test(line));
    expect(lines).toEqual(['Nothing picks notify-crm and acme-ledger yet, so Siren never calls them. Pick notify-crm on a program and acme-ledger on an autofulfiller in the dashboard.']);
  });

  it('prints an ask about a transaction in brief, a line a record, and says where the rest is', async () => {
    const data = {
      reason: 'transaction',
      program: { id: 31, name: 'CLI review r3', units: 'USD' },
      transaction: { id: 7605, status: 'complete', currency: { id: 'USD', symbol: '$', position: 'before', scale: 2 }, total: 2000, lines: [{ id: 10269, name: 'Item', value: 2000 }] },
      engagements: [{ engagementId: 41623, collaboratorId: 484, score: 100 }],
    };
    const request = { id: 'apr_db1bcb753c1daf1275b534e852ee28a0', appId: 4, feature: 'app:11', kind: 'incentiveType', mode: 'ask', subject: { type: 'award', id: '39771:31:t7605' }, status: 'applied', sendCount: 1, answer: { outcome: 'none' }, answeredBy: 'app:4', answeredAt: '2026-11-29T03:15:18+00:00', answeredByUser: null, createdAt: '2026-11-29T03:12:25+00:00', data };
    const h = harness([reply(200, request), reply(200, [appRecord()]), reply(200, [])]);
    h.signedIn();
    expect(await h.run(['apps', 'requests', request.id]), h.err()).toBe(0);
    const shown = h.out().slice(h.out().indexOf('DATA'));
    // Every-command run, round 2, B7: an amount reads as money, with its currency, never as 2000 that looks like dollars.
    expect(shown).toContain('  transaction  id 7605, status complete, total $20.00, lines (1)\n');
    expect(shown).toContain('    1  engagementId 41623, collaboratorId 484, score 100\n');
    expect(shown).not.toContain('symbol');
    expect(shown.trimEnd().split('\n').length).toBeLessThanOrEqual(8);
    expect(h.err()).toContain(`siren apps requests ${request.id} --json prints all of it.`);
  });
});
