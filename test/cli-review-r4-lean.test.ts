import { describe, expect, it } from 'vitest';
import { harness } from './cli-fakes';
import { appRecord } from './apps-siren-answers';
import { reply } from './http-fakes';
import { PREVIEW } from './recipes-fixtures';

/*
 * Review round 4 (Source 17082), the fixes that sit on pkt/cli-lean: a
 * program paid by an app's incentive structure names the conversion types
 * it pays (C4-1), apps delete never picks a way to pay (C4-5), the recipe
 * hints keep what was typed (C4-6), the cuts in C4-7 that need the record
 * commands, and the small findings C4-n1, n5, n11, n12, n18 and C3-n26.
 */

const flat = (text: string) => text.replace(/\s+/g, ' ');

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
});

describe('review round 4, nits on pkt/cli-lean', () => {
  it('C4-n11: an empty incentiveArgs says Siren reads {} as a list, never that the file holds a list', async () => {
    const { schemaProblem } = await import('../src/cli/recipe-schema');
    const recipe = { programs: { a: { incentiveArgs: {} } } };
    const said = schemaProblem(recipe, 'programs.a.incentiveArgs', 'The data (array) must match the type: object');
    expect(said).toBe('incentiveArgs is empty, and Siren reads an empty {} as a list. Leave incentiveArgs out, or give it a setting.');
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
