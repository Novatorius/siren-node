import { describe, expect, it } from 'vitest';
import { harness, session } from './cli-fakes';
import { runCli } from '../src/cli/run';
import { fakeScreen } from './cli-screen-fake';
import { APP_KEY, appRecord } from './apps-siren-answers';
import { reply } from './http-fakes';
import { ConnectionError } from '../src/errors';
import { PREVIEW } from './recipes-fixtures';

/*
 * Review round 4 (Source 17082), the fixes that sit on pkt/cli-lean: a
 * program paid by an app's incentive structure names the conversion types
 * it pays (C4-1), apps delete never picks a way to pay (C4-5), the recipe
 * hints keep what was typed (C4-6), the cuts in C4-7 that need the record
 * commands, and the small findings C4-n1, n5, n11, n12, n18 and C3-n26.
 */

const flat = (text: string) => text.replace(/\s+/g, ' ');
const UAT = 'https://uat.example.com/siren/v1';
const IN_USE = { error: { message: 'Records still select items of "Acme".', code: 'app_in_use', context: { reason: 'app_in_use', uses: { 'app:60': 1, 'app:61': 1 }, openRequests: 0 } } };

/** Acme with an incentive structure, app:61, whose settings name `types`, or none when left out. */
function paying(types?: string[]) {
  const [notify] = appRecord().features as Array<Record<string, unknown>>;
  return appRecord({ features: [{ ...notify, id: 61, ref: 'app:61', kind: 'incentiveType', key: 'pays', name: 'CLI fix r4 pays', settings: types === undefined ? {} : { conversionTypes: types } }] });
}

const sentBody = (h: ReturnType<typeof harness>, method: string) => JSON.parse(String(h.http.requests.find((request) => request.method === method)!.body)) as Record<string, unknown>;

describe('review round 4, C4-1: a program paid by an app names the conversion types it pays', () => {
  const create = ['programs', 'create', '-d', 'name=CLI fix r4', '-d', 'status=active', '-d', 'units=USD', '-d', 'incentiveType=app:61', '-d', 'incentiveResolverType=newestBindingWins'];

  it("programs create fills activeConversionTypes from the feature's, and says so in one line", async () => {
    const made = { id: 37, name: 'CLI fix r4', status: 'active', description: '', incentiveType: 'app:61', incentiveTypeArgs: { activeConversionTypes: ['sale'] } };
    const h = harness([reply(200, [paying(['sale'])]), reply(201, made), reply(200, { postConversionActions: [] })]);
    h.signedIn();
    expect(await h.run(create), h.err()).toBe(0);
    expect(h.paths()).toEqual(['GET /apps', 'POST /programs', 'GET /programs/37']);
    expect(sentBody(h, 'POST').incentiveTypeArgs).toEqual({ activeConversionTypes: ['sale'] });
    const said = h.err().trim().split('\n');
    expect(said).toHaveLength(1);
    // Review round 5, C5-6: one short line, printed after the create.
    expect(said[0]).toBe('Filled activeConversionTypes with ["sale"] from pays (app:61).');
    // The view names the app's feature, as it names the post-conversion actions, and drops the empty description.
    expect(h.out()).toContain('Acme: CLI fix r4 pays (app:61)');
    expect(h.out()).not.toMatch(/^\s*description\s*$/m);
  });

  it("fills every type for a feature whose settings name none, as Siren's AppIncentiveType reads it", async () => {
    const h = harness([reply(200, [paying()]), reply(201, { id: 37, name: 'CLI fix r4', status: 'active', incentiveType: 'app:61', incentiveTypeArgs: { activeConversionTypes: ['sale', 'lead', 'renewal'] } }), reply(200, { postConversionActions: [] })]);
    h.signedIn();
    expect(await h.run(create), h.err()).toBe(0);
    expect(sentBody(h, 'POST').incentiveTypeArgs).toEqual({ activeConversionTypes: ['sale', 'lead', 'renewal'] });
  });

  it('refuses before sending when the feature names no conversion type, with the line that sets them', async () => {
    const h = harness([reply(200, [paying([])])]);
    h.signedIn();
    expect(await h.run(create)).toBe(1);
    expect(h.paths()).toEqual(['GET /apps']);
    const said = flat(h.err());
    expect(said).toContain('app:61, CLI fix r4 pays, names no conversion types to pay.');
    expect(said).toContain('A program paid by it would never ask Acme, so nothing was sent.');
    expect(said).toContain(`-d 'incentiveTypeArgs[activeConversionTypes]=["sale"]'`);
    expect(said).toContain('siren programs create -d');
  });

  it('keeps the types typed, and an update keeps the ones the program has', async () => {
    const typed = harness([reply(201, { id: 37, name: 'CLI fix r4', status: 'active' }), reply(200, { postConversionActions: [] })]);
    typed.signedIn();
    expect(await typed.run([...create, '-d', 'incentiveTypeArgs[activeConversionTypes]=["lead"]']), typed.err()).toBe(0);
    expect(typed.paths()).toEqual(['POST /programs', 'GET /programs/37']);
    expect(sentBody(typed, 'POST').incentiveTypeArgs).toEqual({ activeConversionTypes: ['lead'] });

    const held = harness([reply(200, { incentiveTypeArgs: { activeConversionTypes: ['sale'] } }), reply(200, { id: 37, name: 'CLI fix r4' }), reply(200, { postConversionActions: [] })]);
    held.signedIn();
    expect(await held.run(['programs', 'update', '37', '-d', 'incentiveType=app:61']), held.err()).toBe(0);
    expect(held.paths()).toEqual(['GET /programs/37', 'PUT /programs/37', 'GET /programs/37']);
    expect(sentBody(held, 'PUT')).toEqual({ incentiveType: 'app:61' });
    // UpdateProgram applies an incentive type, so the update names it as a field it takes (C4-5).
    expect(held.err()).not.toContain("isn't a field");
  });

  it('programs get says a program that names no conversion type pays nothing, and names the app', async () => {
    const program = { id: 37, name: 'CLI review r4', status: 'active', description: '', units: 'USD', incentiveType: 'Your apps (app:61)', incentiveTypeArgs: [], postConversionActions: [] };
    const h = harness([reply(200, program), reply(200, [paying(['sale'])])]);
    h.signedIn();
    expect(await h.run(['programs', 'get', '37']), h.err()).toBe(0);
    expect(h.out()).toMatch(/incentiveType\s+Acme: CLI fix r4 pays \(app:61\)/);
    expect(h.out()).toMatch(/conversion types\s+none, so it pays nothing/);
    expect(h.out()).not.toContain('incentiveTypeArgs');
    expect(h.out()).not.toMatch(/^\s*description\s*$/m);
  });

  it("reads Siren's own shapes: the incentive type as an object and the conversion types as JSON text", async () => {
    // As POST /programs answered on PR 1188's preview in the live walk (program 40).
    const made = { id: 40, name: 'CLI fix r4', status: 'active', incentiveType: { id: 'app:61', name: 'Your apps' }, incentiveTypeArgs: { activeConversionTypes: '["sale"]' } };
    const h = harness([reply(200, [paying(['sale'])]), reply(201, made), reply(200, { postConversionActions: [] })]);
    h.signedIn();
    expect(await h.run(create), h.err()).toBe(0);
    expect(h.err()).not.toContain('pays no conversion type');
    expect(h.out()).not.toContain('pays nothing');
    expect(h.out()).toContain('Acme: CLI fix r4 pays (app:61)');

    const held = harness([reply(200, { incentiveTypeArgs: { activeConversionTypes: '["sale"]' } }), reply(200, { id: 40, name: 'CLI fix r4' }), reply(200, { postConversionActions: [] })]);
    held.signedIn();
    expect(await held.run(['programs', 'update', '40', '-d', 'incentiveType=app:61']), held.err()).toBe(0);
    expect(sentBody(held, 'PUT')).toEqual({ incentiveType: 'app:61' });

    const none = harness([reply(200, { id: 40, name: 'CLI fix r4', status: 'active', incentiveType: { id: 'app:61', name: 'Your apps' }, incentiveTypeArgs: [] }), reply(200, [paying(['sale'])])]);
    none.signedIn();
    expect(await none.run(['programs', 'get', '40']), none.err()).toBe(0);
    expect(none.out()).toMatch(/conversion types\s+none, so it pays nothing/);
  });

  it('a write that leaves a program paying nothing says so, with the line that sets the types', async () => {
    const h = harness([reply(200, { id: 37, name: 'CLI fix r4', incentiveType: 'app:61', incentiveTypeArgs: {} }), reply(200, { postConversionActions: [] }), reply(200, [paying(['sale'])])]);
    h.signedIn();
    expect(await h.run(['programs', 'update', '37', '-d', 'incentiveTypeArgs[activeConversionTypes]=[]']), h.err()).toBe(0);
    expect(flat(h.err())).toContain(`Program 37 pays no conversion type yet, so Siren never asks Acme. siren programs update 37 -d 'incentiveTypeArgs[activeConversionTypes]=["sale"]' sets it.`);
  });

  it('programs create --help names the field an app incentive needs', async () => {
    const h = harness([]);
    expect(await h.run(['programs', 'create', '--help'])).toBe(0);
    expect(flat(h.out())).toContain("An app's, such as app:61, needs incentiveTypeArgs[activeConversionTypes], which the tool fills from the app's feature.");
  });
});

describe('review round 4, C4-5: apps delete never picks a way to pay for the person', () => {
  it('pauses an active program, drops the actions, and names where the choices are, every line under 100 columns', async () => {
    const [notify] = appRecord().features as Array<Record<string, unknown>>;
    const used = [{ record: 'program', id: 37 }];
    const app = appRecord({
      status: 'inactive',
      features: [
        { ...notify, id: 60, ref: 'app:60', key: 'notify', uses: 1, usedBy: used },
        { ...notify, id: 61, ref: 'app:61', key: 'pays', kind: 'incentiveType', uses: 1, usedBy: used },
      ],
    });
    const h = harness([reply(409, IN_USE), reply(200, app), reply(200, { id: 37, name: 'CLI review r4', status: 'active' }), reply(200, { postConversionActions: [{ type: 'app:60' }, { type: 'app:62' }] })], { edition: 'production', env: { SIREN_BASE_URL: UAT } });
    h.signedIn({ [UAT]: session({ baseUrl: UAT, edition: 'production', orgSlug: 'uat-org' }) });
    expect(await h.run(['apps', 'delete', APP_KEY, '--yes', '--live'])).toBe(1);
    const said = h.err();
    expect(said).not.toContain('transactionPercent');
    expect(said).not.toContain('saleTransactionPercentage');
    expect(said).not.toMatch(/--live,/);
    expect(flat(said)).toContain(`To take app:60 off program 37 and pause it, run siren programs update 37 -d status=inactive -d 'postConversionActions=[{"type":"app:62"}]' --live`);
    expect(flat(said)).toContain('Program 37 still pays through app:61. Give it another incentiveType from siren get /incentives/types Once program 37 pays another way, run siren apps delete acme-payouts --yes --live.');
    // In a 120-column terminal, for the review's program, whose actions were all this app's, the command sits
    // whole on its own line, under 100 columns. Prose wraps to the terminal.
    const tty = harness([reply(409, IN_USE), reply(200, app), reply(200, { id: 37, name: 'CLI review r4', status: 'active' }), reply(200, { postConversionActions: [{ type: 'app:60' }] })], { edition: 'production', env: { SIREN_BASE_URL: UAT, TERM: 'xterm-256color' } });
    tty.signedIn({ [UAT]: session({ baseUrl: UAT, edition: 'production', orgSlug: 'uat-org' }) });
    expect(await runCli(['apps', 'delete', APP_KEY, '--yes', '--live'], { ...tty.io, stderrTty: true, screen: fakeScreen({ columns: 120, rows: 40 }).screen } as never)).toBe(1);
    const lines = tty.err().replace(/\u001b\[[\d;?]*[A-Za-z]/g, '').split('\n');
    expect(lines.some((line) => line.trim() === `siren programs update 37 -d status=inactive -d 'postConversionActions=[]' --live`), lines.join('\n')).toBe(true);
    for (const line of lines.filter((one) => one.includes('programs update 37'))) expect(line.length, line).toBeLessThan(100);
  });

  it("programs update --help lists incentiveType and incentiveResolverType, which UpdateProgram applies", async () => {
    const h = harness([]);
    expect(await h.run(['programs', 'update', '--help'])).toBe(0);
    expect(h.out()).toMatch(/^\s+incentiveType=/m);
    expect(h.out()).toMatch(/^\s+incentiveResolverType=/m);
  });
});

describe('review round 4, C4-6: the recipe hints run as printed', () => {
  const RECIPE = { programs: { 'cli-fix-r4': { name: 'CLI fix r4', status: 'draft' } } };
  const preview = { success: true, preview: PREVIEW };
  const here = reply(200, { items: [{ id: 37, name: 'CLI fix r4' }], total: 1, page: 1, perPage: 200, totalPages: 1 });
  const none = reply(200, { items: [], total: 0, page: 1, perPage: 200, totalPages: 1 });

  it('through a pipe the copy refusal and the no-terminal refusal keep --again and --copy, and add --yes', async () => {
    const copy = harness([reply(200, preview), here, none, none]);
    copy.signedIn();
    copy.write('dup.json', JSON.stringify(RECIPE));
    expect(await copy.run(['recipe', 'apply', 'dup.json', '--again'])).toBe(1);
    expect(flat(copy.err())).toContain('siren recipe apply dup.json --again --copy --yes');

    const ask = harness([reply(200, preview), here, none, none]);
    ask.signedIn();
    ask.write('dup.json', JSON.stringify(RECIPE));
    expect(await ask.run(['recipe', 'apply', 'dup.json', '--again', '--copy'])).toBe(1);
    expect(flat(ask.err())).toContain('Run siren recipe apply dup.json --again --copy --yes to apply it without asking.');
    // Review round 4, C4-7: --copy was typed, so the warning says what it does.
    expect(ask.out()).toContain('1 program here already has this name. --copy makes a copy.');
    expect(ask.out()).not.toContain('apply needs --copy');
  });

  it("through a pipe the preview's Next steps carry --yes", async () => {
    const h = harness([reply(200, preview), here, none, none]);
    h.signedIn();
    h.write('dup.json', JSON.stringify(RECIPE));
    expect(await h.run(['recipe', 'check', 'dup.json'])).toBe(0);
    expect(h.err()).toContain('siren recipe apply dup.json --again --copy --yes');
  });
});

describe('review round 4, C4-7: the record commands print less', () => {
  it('programs list leaves deleted programs out unless --status asks, and names no Next step', async () => {
    const h = harness([reply(200, { items: [{ id: 2, name: 'Partner program', status: 'active' }], total: 1 }), reply(200, { items: [], total: 0 })]);
    h.signedIn();
    expect(await h.run(['programs', 'list'])).toBe(0);
    expect(new URL(h.http.requests[0]!.url).searchParams.get('status')).toBe('active,inactive,draft');
    expect(h.err()).not.toContain('Next');
    expect(h.err()).not.toContain('programs get 2');
    expect(await h.run(['programs', 'list', '--status', 'deleted'])).toBe(0);
    expect(new URL(h.http.requests[1]!.url).searchParams.get('status')).toBe('deleted');
  });

  it('a raw post to a route with no record command says what it sent in a few rows, and names no app (C4-n5)', async () => {
    const closed = { id: 'apr_96536d2200000000000000000000000a', status: 'closed', appId: 25, kind: 'ask', data: { transactionId: 7625 }, answer: null, dateCreated: '2026-11-29 04:40:00' };
    const h = harness([reply(200, closed)]);
    h.signedIn();
    expect(await h.run(['post', '/apps/requests/apr_96536d2200000000000000000000000a/close'])).toBe(0);
    const lines = h.out().trim().split('\n');
    expect(lines[0]).toMatch(/^POST \/apps\/requests\/apr_96536d2200000000000000000000000a\/close answered 200 in /);
    expect(h.out()).toMatch(/status\s+closed/);
    expect(h.out()).not.toMatch(/\bapp apr_/);
    expect(h.out()).not.toContain('transactionId');
    expect(lines.length).toBeLessThanOrEqual(5);
  });

  it("a raw transaction keeps the ids and Siren's words a person reads next, as the live walk needed", async () => {
    // As POST /event/sale answered on PR 1188's preview for transaction 7632.
    const transaction = { status: 'recorded', created: true, transactionId: 7632, conversions: [], message: 'The transaction was recorded. CLI fix r4 decides its obligation. Siren asked it and waits for its answer.', reason: 'app_deciding' };
    const h = harness([reply(200, transaction)]);
    h.signedIn();
    expect(await h.run(['post', '/event/sale', '--data', '{"total":20}'])).toBe(0);
    expect(h.out()).toMatch(/transactionId\s+7632/);
    expect(h.out()).toMatch(/reason\s+app_deciding/);
    expect(h.out()).toContain('Siren asked it and waits for its answer.');
    expect(h.out()).not.toContain('created');
  });

  it("apply's unpicked line names the record command beside the dashboard", async () => {
    const { unpickedSummary } = await import('../src/cli/feature-picks');
    const [notify] = appRecord().features as Array<Record<string, unknown>>;
    expect(unpickedSummary([notify as never])).toBe('Nothing picks notify-crm yet, so Siren never calls it. Pick it on a program in the dashboard or with siren programs update.');
  });
});

describe('review round 4, nits on pkt/cli-lean', () => {
  it('C4-n1: apps diff with SIREN_APP_URL unset and Siren out of reach names the variable, not the address', async () => {
    const h = harness([], { edition: new ConnectionError('connect ECONNREFUSED 127.0.0.1:38441'), env: { SIREN_BASE_URL: 'http://127.0.0.1:38441/siren/v1' } });
    h.write('siren.app.json', JSON.stringify({ version: 1, apps: { [APP_KEY]: { name: 'Acme', url: '${SIREN_APP_URL}', features: {} } } }));
    expect(await h.run(['apps', 'diff'])).toBe(1);
    expect(h.err(), h.err()).toContain('needs the environment variable SIREN_APP_URL');
    expect(h.err()).toContain('siren.app.json has a problem.');
    expect(h.err()).not.toContain("Can't reach");
  });

  it('C4-n11: an empty incentiveArgs says Siren reads {} as a list, never that the file holds a list', async () => {
    const { schemaProblem } = await import('../src/cli/recipe-schema');
    const recipe = { programs: { a: { incentiveArgs: {} } } };
    const said = schemaProblem(recipe, 'programs.a.incentiveArgs', 'The data (array) must match the type: object');
    expect(said).toBe('incentiveArgs is empty, and Siren reads an empty {} as a list. Leave incentiveArgs out, or give it a setting.');
  });

  it('C4-n12: simulate on a Siren with no scenario route sends no one to --referred-by or another Siren', async () => {
    const h = harness([reply(404, { error: { message: 'Not found.' } })]);
    h.signedIn();
    h.write('flow.json', JSON.stringify({ actions: [] }));
    expect(await h.run(['simulate', 'flow.json'])).toBe(1);
    const said = flat(h.err());
    expect(said).toContain("This Siren can't simulate transactions.");
    expect(said).toContain("siren simulate needs Siren's developer tools. They come in a later Siren release.");
    expect(said).not.toContain('--referred-by');
    expect(said).not.toContain('--base-url');
  });

  it('C3-n26: a registry prints as a table, a row an entry, with no bare record word', async () => {
    const currencies = { USD: { code: 'USD', symbol: '$', decimalPlaces: 2 }, EUR: { code: 'EUR', symbol: '€', decimalPlaces: 2 } };
    const h = harness([reply(200, currencies)]);
    h.signedIn();
    expect(await h.run(['get', '/programs/currency-types'])).toBe(0);
    expect(h.out()).not.toContain('USD.decimalPlaces');
    expect(h.out().split('\n')[1]).toMatch(/^USD\tUSD\t\$\t2$/);
    expect(h.err()).toContain('2 currency types');
  });
});
