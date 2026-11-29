import { describe, expect, it } from 'vitest';
import { SANDBOX_BASE_URL } from '../src/http';
import { LIVE_BASE_URL } from '../src/cli/targets';
import { RESERVED_APP_KEYS } from '../src/resources/apps';
import { appChanges } from '../src/cli/app-changes';
import { appFileTemplate, parseAppFile } from '../src/cli/app-file';
import { recordLink } from '../src/cli/links';
import { reply } from './http-fakes';
import { harness, session } from './cli-fakes';
import { APP_KEY, appRecord } from './apps-siren-answers';

/*
 * The CLI's side of the hands-on Apps screen review. Round 1 ("Notes: fixes
 * for the hands-on Apps screen review, round 1", Source 16995) asked for the
 * reserved keys Siren added and a local check for two features of one name.
 * Round 2 (Source 17022) asked for the plan to keep a feature made in the
 * dashboard, to name what archiving costs each record, a shorter starter
 * name, and an address problem that names where the value came from. The
 * server side is Siren's PR 1188, at 3d4c5ed4ab.
 */

const KEY = APP_KEY;
const URL_ENV = { SIREN_APP_URL: 'https://acme.example/siren' };

function fileWith(features: Record<string, unknown>, url = '${SIREN_APP_URL}'): string {
  return JSON.stringify({ version: 1, apps: { [KEY]: { name: 'Acme', description: "Siren's example app.", url, features } } }, null, 2);
}

describe('Apps screen review, round 1: what Siren refuses, refused before the upload', () => {
  it('keeps new, award-waits and attention out of app keys, as Siren does, in the file, in init and on the command line', async () => {
    expect(RESERVED_APP_KEYS).toEqual(['requests', 'events', 'scopes', 'kinds', 'new', 'award-waits', 'attention']);
    for (const reserved of ['new', 'award-waits', 'attention']) {
      const parsed = parseAppFile(appFileTemplate(reserved, 'Acme'), URL_ENV);
      expect(parsed.file).toBeNull();
      expect(parsed.problems[0]?.message).toBe(
        `apps.${reserved}: an app key is lowercase letters and digits joined by single dashes, at most 64 characters, and never requests, events, scopes, kinds, new, award-waits or attention.`,
      );
      const h = harness([]);
      h.signedIn();
      expect(await h.run(['apps', 'init', '--key', reserved])).toBe(2);
      // Review round 3, C3-n4: init names the rule the key breaks.
      expect(h.err()).toContain(`--key ${reserved} won't do: "${reserved}" names one of Siren's own routes, so no app can take it.`);
      expect(() => h.file('siren.app.json')).toThrow();
      expect(h.http.requests).toHaveLength(0);
    }
  });

  it('refuses two features of one app with the same name, case and spaces aside, and sends nothing', async () => {
    const text = fileWith({
      'notify-crm': { kind: 'postConversionAction', name: 'Tell the CRM' },
      'notify-crm-2': { kind: 'postConversionAction', name: '  tell the crm ' },
    });
    const parsed = parseAppFile(text, URL_ENV);
    expect(parsed.file).toBeNull();
    expect(parsed.problems.map((problem) => problem.message)).toEqual([
      `apps.${KEY}.features.notify-crm-2.name: the feature notify-crm is already named "Tell the CRM", and Siren compares names without case or surrounding spaces. Give this feature a name of its own, so the pickers can tell them apart.`,
    ]);
    const h = harness([], { env: URL_ENV });
    h.signedIn();
    h.write('siren.app.json', text);
    expect(await h.run(['apps', 'apply', '--yes'])).toBe(1);
    expect(h.err()).toContain('the feature notify-crm is already named "Tell the CRM"');
    expect(h.http.requests).toHaveLength(0);
  });
});

describe('Apps screen review, round 2: the plan and the file', () => {
  const dashboardFeature = { ...appRecord().features[0], id: 13, ref: 'app:13', key: 'from-dashboard', name: 'Made by an admin', origin: 'dashboard', uses: 1, openRequests: 0, usedBy: [{ record: 'program', id: 26, name: 'Spring partners' }] };

  it('item 1: keeps a feature made in the dashboard that the file leaves out, and the file still matches', async () => {
    const have = appRecord({ features: [...appRecord().features.map((item) => ({ ...item, origin: 'file' })), dashboardFeature] });
    const file = fileWith({ 'notify-crm': { kind: 'postConversionAction', name: 'Tell the CRM' }, 'acme-ledger': { kind: 'payoutMethod', name: 'Acme ledger', currencies: ['USD'], answerWindowMinutes: 1 } });
    const changes = appChanges(have as never, {
      name: 'Acme',
      description: "Siren's example app.",
      url: URL_ENV.SIREN_APP_URL,
      features: [
        { kind: 'postConversionAction', key: 'notify-crm', name: 'Tell the CRM' },
        { kind: 'payoutMethod', key: 'acme-ledger', name: 'Acme ledger', currencies: ['USD'], answerWindowMinutes: 1 },
      ],
    } as never);
    expect(changes.dropped.map(({ item }) => item.key)).not.toContain('from-dashboard');
    expect(changes.kept).toEqual([`keeps from-dashboard from the dashboard. siren apps pull ${KEY} --yes adds it to the file.`]);

    const h = harness([reply(200, have)], { env: URL_ENV });
    h.signedIn();
    h.write('siren.app.json', file);
    expect(await h.run(['apps', 'diff']), h.err()).toBe(0);
    expect(h.out()).toBe(
      `${KEY} already matches siren.app.json. Nothing to send.\n  = keeps from-dashboard from the dashboard. siren apps pull ${KEY} --yes adds it to the file.\n`,
    );
  });

  it('item 1: says a file that names a feature made in the dashboard adopts it, even with nothing else to change', async () => {
    const have = appRecord({ features: [...appRecord().features.map((item) => ({ ...item, origin: 'file' })), { ...dashboardFeature, kind: 'postConversionAction' }] });
    const file = fileWith({
      'notify-crm': { kind: 'postConversionAction', name: 'Tell the CRM' },
      'acme-ledger': { kind: 'payoutMethod', name: 'Acme ledger', currencies: ['USD'], answerWindowMinutes: 1 },
      'from-dashboard': { kind: 'postConversionAction', name: 'Made by an admin' },
    });
    const h = harness([reply(200, have)], { env: URL_ENV });
    h.signedIn();
    h.write('siren.app.json', file);
    expect(await h.run(['apps', 'diff']), h.err()).toBe(3);
    expect(h.out()).toContain('  ~ adopts feature from-dashboard (postConversionAction), made in the dashboard\n');
    expect(h.out()).not.toContain('keeps feature');
  });

  it('item 2: names each record that selects a dropped feature, links it, and says what it loses, before the question and with --yes', async () => {
    const pays = {
      ...appRecord().features[0],
      id: 15,
      ref: 'app:15',
      kind: 'incentiveType',
      key: 'acme-pay',
      name: 'Acme pay',
      origin: 'file',
      uses: 3,
      openRequests: 0,
      usedBy: [
        { record: 'program', id: 26, name: 'Spring partners' },
        { record: 'program', id: 27, name: 'Old partners', trashed: true },
      ],
    };
    const have = appRecord({ features: [...appRecord().features.map((item) => ({ ...item, origin: 'file' })), pays] });
    const file = fileWith({ 'notify-crm': { kind: 'postConversionAction', name: 'Tell the CRM' }, 'acme-ledger': { kind: 'payoutMethod', name: 'Acme ledger', currencies: ['USD'], answerWindowMinutes: 1 } });
    const link = (id: number) => recordLink(SANDBOX_BASE_URL, {}, 'acme', 'program', id);
    const expected = [
      // Review round 9, C9-1 and C9-n5: a program in the trash still selects it and pays no one, so it is counted apart.
      '  - archives feature acme-pay (incentiveType): 2 records select it, and 1 in the trash does too. Siren stops asking Acme. These programs earn no reward from it until you pick another way to pay on each:',
      `      program 26 · Spring partners ${link(26)}`,
      `      program 27 · Old partners, in the trash ${link(27)}`,
      '      and 1 more',
      // Review round 10, C10-2: from PR 1188's 4ceacdc60d a restore brings a trashed program back, so the line claims nothing it earns.
      '    Program 27 is in the trash, and keeps acme-pay archived until you purge it or give it another incentiveType.',
    ];

    const asked = harness([reply(200, have)], { env: URL_ENV, interactive: true, typed: ['no'] });
    asked.signedIn({ [SANDBOX_BASE_URL]: session({ orgSlug: 'acme' }) });
    asked.write('siren.app.json', file);
    expect(await asked.run(['apps', 'apply']), asked.err()).toBe(1);
    expect(asked.out()).toContain(`${expected.join('\n')}\n`);
    expect(asked.prompts).toHaveLength(1);

    const yes = harness([reply(200, have), reply(200, appRecord())], { env: URL_ENV });
    yes.signedIn({ [SANDBOX_BASE_URL]: session({ orgSlug: 'acme' }) });
    yes.write('siren.app.json', file);
    expect(await yes.run(['apps', 'apply', '--yes']), yes.err()).toBe(0);
    expect(yes.out()).toContain(`${expected.join('\n')}\n`);

    const json = harness([reply(200, have)], { env: URL_ENV });
    json.signedIn({ [SANDBOX_BASE_URL]: session({ orgSlug: 'acme' }) });
    json.write('siren.app.json', file);
    expect(await json.run(['apps', 'diff', '--json'])).toBe(3);
    const plan = JSON.parse(json.out()) as { changes: Array<{ op: string; records?: unknown[]; moreRecords?: number }> };
    expect(plan.changes.find((change) => change.op === 'remove')).toMatchObject({
      records: [
        { record: 'program', id: 26, name: 'Spring partners', url: link(26) },
        { record: 'program', id: 27, name: 'Old partners', trashed: true, url: link(27) },
      ],
      moreRecords: 1,
    });
  });

  it('item 3: apps init names its starter feature Approved conversions', () => {
    const file = JSON.parse(appFileTemplate('acme-crm', 'Acme CRM')) as { apps: Record<string, { features: Record<string, { name: string }> }> };
    expect(file.apps['acme-crm']!.features.notify!.name).toBe('Approved conversions');
  });

  it('item 5: an http address from .env is fixed in .env, from the shell in the shell, and its value never prints', async () => {
    const fromFile = harness([]);
    fromFile.signedIn();
    fromFile.write('.env', 'SIREN_APP_URL=http://acme.example/siren\n');
    fromFile.write('siren.app.json', fileWith({ 'notify-crm': { kind: 'postConversionAction', name: 'Tell the CRM' } }));
    expect(await fromFile.run(['apps', 'apply', '--yes'])).toBe(1);
    expect(fromFile.err()).toContain(`apps.${KEY}.url is filled from SIREN_APP_URL, and the address must be an https address`);
    expect(fromFile.err()).toContain('Fix SIREN_APP_URL in .env, then run siren apps apply again');
    expect(fromFile.err()).not.toContain('Fix it in siren.app.json');
    expect(fromFile.printed()).not.toContain('http://acme.example');
    expect(fromFile.http.requests).toHaveLength(0);

    const fromShell = harness([], { env: { SIREN_APP_URL: 'http://acme.example/siren' } });
    fromShell.signedIn();
    fromShell.write('siren.app.json', fileWith({ 'notify-crm': { kind: 'postConversionAction', name: 'Tell the CRM' } }));
    expect(await fromShell.run(['apps', 'apply', '--yes'])).toBe(1);
    expect(fromShell.err()).toContain('Fix SIREN_APP_URL in your shell, then run siren apps apply again');

    const inFile = harness([]);
    inFile.signedIn();
    inFile.write('siren.app.json', fileWith({ 'notify-crm': { kind: 'postConversionAction', name: 'Tell the CRM' } }, 'http://acme.example/siren'));
    expect(await inFile.run(['apps', 'apply', '--yes'])).toBe(1);
    expect(inFile.err()).toContain('Fix it in siren.app.json, then run siren apps apply again');
  });

  it('item 5: a bad value from .env points at its line in .env, and one only in .env.live says apply reads .env', async () => {
    const bad = harness([]);
    bad.signedIn();
    bad.write('.env', '# the app\nSIREN_APP_URL=http://acme.example/siren\n');
    bad.write('siren.app.json', fileWith({ 'notify-crm': { kind: 'postConversionAction', name: 'Tell the CRM' } }));
    expect(await bad.run(['apps', 'apply', '--yes'])).toBe(1);
    expect(bad.err()).toContain('.env:2');
    expect(bad.err()).not.toMatch(/siren\.app\.json:\d/);
    expect(bad.printed()).not.toContain('http://acme.example');

    // A live organization, which needs an address, as every Siren Cloud organization is.
    const misplaced = harness([], { edition: 'production' });
    misplaced.signedIn({ [LIVE_BASE_URL]: session({ edition: 'production' }) });
    misplaced.write('.env.live', 'SIREN_API_KEY=x\nSIREN_APP_URL=https://acme.example/siren\n');
    misplaced.write('siren.app.json', fileWith({ 'notify-crm': { kind: 'postConversionAction', name: 'Tell the CRM' } }));
    expect(await misplaced.run(['apps', 'apply', '--yes', '--live'])).toBe(1);
    expect(misplaced.err().replace(/\s+/g, ' ')).toContain(
      "SIREN_APP_URL is in .env.live, which holds the key and secret, and apply reads the app file's variables only from your shell and .env. Set SIREN_APP_URL in .env, then run siren apps apply --live again.",
    );
    expect(misplaced.http.requests).toHaveLength(0);
  });
});

/*
 * Apps screen review, round 3 (Source 17028, response "what the CLI must
 * change"): Siren's PR 1188 keeps a dashboard feature a file leaves out,
 * adopts one the file names, and brings back every archived feature the file
 * names. The dashboard prints `apps pull <key> --yes --url-env`, which used
 * to write one machine's address over the file's ${SIREN_APP_URL}.
 */
describe('Apps screen review, round 3: keeps, adopts and the dashboard pull command', () => {
  const ledger = { kind: 'payoutMethod', name: 'Acme ledger', currencies: ['USD'], answerWindowMinutes: 1 };
  const fromFile = () => appRecord().features.map((item) => ({ ...item, origin: 'file' }));
  const dashboard = { ...appRecord().features[0], id: 13, ref: 'app:13', key: 'from-dashboard', name: 'Made by an admin', origin: 'dashboard', uses: 0, openRequests: 0, usedBy: [] };

  it('names no keeps line for an archived dashboard feature, which stays archived', () => {
    const changes = appChanges(appRecord({ features: [...fromFile(), { ...dashboard, status: 'archived' }] }) as never, {
      name: 'Acme',
      description: "Siren's example app.",
      url: URL_ENV.SIREN_APP_URL,
      features: [
        { kind: 'postConversionAction', key: 'notify-crm', name: 'Tell the CRM' },
        { kind: 'payoutMethod', key: 'acme-ledger', name: 'Acme ledger', currencies: ['USD'], answerWindowMinutes: 1 },
      ],
    } as never);
    expect(changes.kept).toEqual([]);
    expect(changes.dropped).toEqual([]);
    expect(changes.lines).toEqual([]);
  });

  it('brings back every archived feature the file names, and says it adopts one made in the dashboard', async () => {
    const archived = fromFile().map((item) => (item.key === 'notify-crm' ? { ...item, status: 'archived' } : item));
    for (const [have, line] of [
      [appRecord({ features: archived }), '  + brings back the archived feature notify-crm (postConversionAction)\n'],
      [
        appRecord({ features: archived.map((item) => (item.key === 'notify-crm' ? { ...item, origin: 'dashboard' } : item)) }),
        '  + brings back the archived feature notify-crm (postConversionAction), made in the dashboard, and adopts it\n',
      ],
    ] as const) {
      const h = harness([reply(200, have)], { env: URL_ENV });
      h.signedIn();
      h.write('siren.app.json', fileWith({ 'notify-crm': { kind: 'postConversionAction', name: 'Tell the CRM' }, 'acme-ledger': ledger }));
      expect(await h.run(['apps', 'diff']), h.err()).toBe(3);
      expect(h.out().replace(/[~+]/g, '+')).toContain(line);
    }
  });

  it('runs the pull command the dashboard prints, and keeps the file\'s ${SIREN_APP_URL}', async () => {
    const have = appRecord({ features: [...fromFile(), dashboard] });
    const h = harness([reply(200, have), reply(200, have)], { env: URL_ENV });
    h.signedIn();
    h.write('siren.app.json', fileWith({ 'notify-crm': { kind: 'postConversionAction', name: 'Tell the CRM' }, 'acme-ledger': ledger }));
    // The command on the app page, `npx @novatorius/siren@0.5.0 apps pull {key} --yes --url-env`, after its package words.
    expect(await h.run(['apps', 'pull', KEY, '--yes', '--url-env']), h.err()).toBe(0);
    const written = JSON.parse(h.file('siren.app.json')) as { apps: Record<string, { url: string; features: Record<string, unknown> }> };
    expect(written.apps[KEY]!.url).toBe('${SIREN_APP_URL}');
    expect(Object.keys(written.apps[KEY]!.features)).toContain('from-dashboard');
    // The pulled file names the dashboard feature, so apply adopts it.
    expect(await h.run(['apps', 'diff']), h.err()).toBe(3);
    expect(h.out()).toContain('adopts feature from-dashboard');
  });

  it('keeps any ${...} url the file holds when pulling without --url-env, and says when the variable no longer fills Siren\'s url', async () => {
    for (const url of ['${SIREN_APP_URL}', '${SIREN_APP_HOST}/siren']) {
      const h = harness([reply(200, appRecord())], { env: { SIREN_APP_URL: 'https://acme.example/siren', SIREN_APP_HOST: 'https://acme.example' } });
      h.signedIn();
      h.write('siren.app.json', fileWith({ 'notify-crm': { kind: 'postConversionAction', name: 'Tell the CRM' } }, url));
      expect(await h.run(['apps', 'pull', KEY, '--yes']), h.err()).toBe(0);
      expect((JSON.parse(h.file('siren.app.json')) as { apps: Record<string, { url: string }> }).apps[KEY]!.url).toBe(url);
      expect(h.out()).toContain('kept from the file');
      expect(h.printed()).not.toContain("doesn't fill in the url");
    }
    const moved = harness([reply(200, appRecord())], { env: { SIREN_APP_URL: 'https://elsewhere.example/siren' } });
    moved.signedIn();
    moved.write('siren.app.json', fileWith({ 'notify-crm': { kind: 'postConversionAction', name: 'Tell the CRM' } }));
    expect(await moved.run(['apps', 'pull', KEY, '--yes']), moved.err()).toBe(0);
    expect(moved.printed().replace(/\s+/g, ' ')).toContain("${SIREN_APP_URL} here doesn't fill in the url Siren holds, so siren apps diff shows the address change.");
    expect(moved.printed()).not.toContain('elsewhere.example');
  });
});
