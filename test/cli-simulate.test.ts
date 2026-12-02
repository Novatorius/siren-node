import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';
import { SANDBOX_BASE_URL } from '../src/http';
import { runCli } from '../src/cli/run';
import { fakeScreen } from './cli-screen-fake';

/*
 * `siren simulate` on Siren's POST /simulations/scenario (Siren PR 1253,
 * pkt/simulate-scenario), per review/cli-dx/simulate-redesign.md. It takes
 * Beacon's scenario document, `{recipe?, actions}`, from a file or from
 * flags, and never picks a participant. No preview runs that branch, so the
 * answers here are built from the PR's result shape and its integration
 * test's values (test/fixtures/simulations/scenario-sale.json says which).
 */
const result = JSON.parse(readFileSync(new URL('./fixtures/simulations/scenario-sale.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const USD = { code: 'USD', symbol: '$', symbolPosition: 'before', scale: 2, decimalPlaces: 2, type: 'monetary', isDefault: true };
const registry = () => reply(200, [USD]);
const live = () => {
  const h = harness([], { edition: 'production' });
  return h;
};
const signedIn = (replies: Parameters<typeof harness>[0], options: Parameters<typeof harness>[1] = {}) => {
  const h = harness(replies, { edition: 'production', env: { TZ: 'UTC' }, ...options });
  h.signedIn({ [SANDBOX_BASE_URL]: session({ edition: 'production', baseUrl: SANDBOX_BASE_URL }) });
  return h;
};
/** GET /collaborator-programs for a referrer in no program, so a line takes the organization's currency (review round 2, C2-7). */
const notEnrolled = () => reply(200, { items: [], total: 0, page: 1, perPage: 100, totalPages: 0 });
const bodyAt = (h: ReturnType<typeof harness>, at: number) => JSON.parse(h.http.requests[at]!.body!) as Record<string, unknown>;
const posts = (h: ReturnType<typeof harness>) => h.http.requests.filter((request) => request.method === 'POST');

describe('siren simulate, from flags', () => {
  it('writes the scenario from --referred-by and --line, runs it on a live organization without --live, and prints what it would make', async () => {
    const h = signedIn([notEnrolled(), registry(), reply(200, result)]);
    expect(
      await h.run(['simulate', '--referred-by', '39', '--line', 'sku=TEE name="Tee shirt" qty=2 price=5000', '--line', 'type=shipping name=Shipping price=2500']),
      h.err(),
    ).toBe(0);
    expect(h.paths()).toEqual(['GET /collaborator-programs', 'GET /registries/currencies', 'POST /simulations/scenario']);
    expect(bodyAt(h, 2)).toEqual({
      actions: [
        { type: 'site_visited', as: 'visit', payload: { collaborator: 'collaborator_39' } },
        {
          type: 'sale_triggered',
          as: 'sale',
          payload: {
            opportunity: '@visit',
            source: 'simulation',
            lineItems: [
              { name: 'Tee shirt', description: 'Tee shirt', type: 'product', quantity: 2, value: 5000, units: 'USD', attributes: { sku: 'TEE' } },
              { name: 'Shipping', description: 'Shipping', type: 'shipping', quantity: 1, value: 2500, units: 'USD' },
            ],
          },
        },
      ],
    });
    const out = h.out();
    const flat = out.replace(/\s+/g, ' ');
    expect(flat).toContain('A $140.00 transaction in Acme (3), live, would make 1 transaction, 1 conversion and 1 obligation.');
    expect(out).toMatch(/Tee shirt +2 x \$50\.00 +\$100\.00/);
    expect(out).toMatch(/Shipping +1 x \$25\.00 +\$25\.00/);
    // Review round 2, C2-3 (Source 16956): every person, program and record carries its id, since piped output is what an agent reads.
    expect(out).toContain('Affiliate (program 1) counted $100.00 of it, at 20%.');
    expect(out).toContain('Shipping: The program does not count shipping.');
    expect(out).toMatch(/5701 +Sam Referrer \(collaborator 39\) +Affiliate \(program 1\) +Pending/);
    // Review round 2, C2-7: a draft obligation is for someone, not owed to them.
    expect(out).toMatch(/6001 +\$20\.00 +for Sam Referrer \(collaborator 39\) +Draft, held: awaiting conversion approval/);
    expect(out).not.toContain('owed to');
    expect(flat).toContain('Sam Referrer earned in Affiliate on this transaction because the scenario credits their referral link (action "visit").');
    expect(out).toContain('Influencer counts coupon uses only. This transaction used none.');
    expect(out.trimEnd().endsWith('Nothing was written.')).toBe(true);
    // Review round 2, C2-8: through a pipe no sentence is broken across lines.
    expect(out).toContain('A $140.00 transaction in Acme (3), live, would make 1 transaction, 1 conversion and 1 obligation.\n');
  });

  // Review round 2, C2-8 (Source 16956): simulate wrapped at a fixed 80 columns, even in a 120-column terminal.
  it('wraps at the width of the terminal it prints to', async () => {
    const at = async (columns: number) => {
      const h = signedIn([notEnrolled(), registry(), reply(200, result)]);
      const io = { ...h.io, stdoutTty: true, screen: fakeScreen({ columns }).screen };
      expect(await runCli(['simulate', '--referred-by', '39', '--line', 'sku=TEE name="Tee shirt" qty=2 price=5000', '--line', 'type=shipping name=Shipping price=2500'], io), h.err()).toBe(0);
      return h.out().split('\n');
    };
    const narrow = await at(60);
    // Sentences wrap at 60. Table rows stay whole, so their columns line up.
    const prose = narrow.filter((line) => !/^ {2}\S+ {2,}/.test(line));
    for (const line of prose) expect([...line].length, line).toBeLessThanOrEqual(60);
    expect(narrow[0]).not.toContain('would make 1 transaction, 1 conversion and 1 obligation.');
    const wide = await at(120);
    expect(wide[0]).toBe('A $140.00 transaction in Acme (3), live, would make 1 transaction, 1 conversion and 1 obligation.');
  });

  it('prints the scenario with --print-scenario and sends nothing', async () => {
    const h = live();
    // A line that names its currency needs no registry read, so --print-scenario sends nothing.
    expect(await h.run(['simulate', '--referred-by', 'collaborator_39', '--coupon', 'SAVE10', '--line', 'name=Mug price=1500 currency=usd', '--print-scenario'])).toBe(0);
    expect(h.http.requests).toHaveLength(0);
    expect(JSON.parse(h.out())).toEqual({
      actions: [
        { type: 'site_visited', as: 'visit', payload: { collaborator: 'collaborator_39' } },
        { type: 'coupon_used', as: 'coupon', payload: { code: 'SAVE10', opportunity: '@visit' } },
        { type: 'sale_triggered', as: 'sale', payload: { opportunity: '@visit', source: 'simulation', lineItems: [{ name: 'Mug', description: 'Mug', type: 'product', quantity: 1, value: 1500, units: 'USD' }] } },
      ],
    });
  });

  it('refuses a transaction nobody referred, since the tool never picks a participant', async () => {
    const h = live();
    expect(await h.run(['simulate', '--line', 'name=Mug price=1500'])).toBe(1);
    expect(h.http.requests).toHaveLength(0);
    expect(h.err()).toContain("Can't simulate a transaction nobody referred.");
    expect(h.err()).toContain('--referred-by');
    expect(h.err()).toContain('--direct');
  });

  it('writes a visit nobody referred with --direct, and a coupon alone credits whoever owns it', async () => {
    const h = live();
    expect(await h.run(['simulate', '--direct', '--line', 'name=Mug price=1500 currency=USD', '--print-scenario'])).toBe(0);
    expect((JSON.parse(h.out()) as { actions: unknown[] }).actions[0]).toEqual({ type: 'site_visited', as: 'visit', payload: {} });
    const coupon = live();
    expect(await coupon.run(['simulate', '--coupon', 'SAVE10', '--line', 'name=Mug price=1500 currency=USD', '--print-scenario'])).toBe(0);
    expect((JSON.parse(coupon.out()) as { actions: Array<{ type: string }> }).actions.map((action) => action.type)).toEqual(['site_visited', 'coupon_used', 'sale_triggered']);
  });

  it('turns an email given to --referred-by into the export key, and refuses one that names nobody', async () => {
    const h = signedIn([reply(200, { items: [{ id: 39, email: 'sam@example.com', fullName: 'Sam Referrer' }], total: 1 })]);
    expect(await h.run(['simulate', '--referred-by', 'sam@example.com', '--line', 'name=Mug price=1500 currency=USD', '--print-scenario']), h.err()).toBe(0);
    expect(new URL(h.http.requests[0]!.url).searchParams.get('s')).toBe('sam@example.com');
    expect((JSON.parse(h.out()) as { actions: Array<{ payload: unknown }> }).actions[0]!.payload).toEqual({ collaborator: 'collaborator_39' });

    const none = signedIn([reply(200, { items: [], total: 0 })]);
    expect(await none.run(['simulate', '--referred-by', 'nobody@example.com', '--line', 'name=Mug price=1500'])).toBe(1);
    expect(none.err()).toContain('No collaborator matches nobody@example.com.');
  });

  it('closes a distributor with --close, and prints each share of the pot', async () => {
    const closed = {
      ...result,
      actions: [{ type: 'distribution_completed', label: 'close', event: 'distribution_completed', created: { distribution: 77 }, error: null }],
      ledgers: { opportunities: [], engagements: [], conversions: [], obligations: [], transactions: [] },
      why: [],
      skipped: [],
      distributions: [
        {
          distributionId: 77,
          distributorId: 5,
          distributorName: 'Team pool',
          status: 'complete',
          closed: true,
          closedBy: { index: 0, type: 'distribution_completed', label: 'close' },
          units: 'USD',
          pot: { value: 10000, source: 'revenue', revenuePercentage: 10, revenue: 100000 },
          recipients: [
            { collaboratorId: 39, collaboratorName: 'Sam Referrer', rank: 1, score: 6, share: 0.6, amount: 6000, outcome: 'paid', reason: null, message: null },
            { collaboratorId: 41, collaboratorName: 'Kim Lane', rank: 2, score: 0, share: 0, amount: 0, outcome: 'nothing', reason: 'not_qualified', message: 'Kim Lane scored no transactions this period.' },
          ],
          allocated: 6000,
          unallocated: 4000,
        },
      ],
    };
    const h = signedIn([reply(200, closed), registry()]);
    expect(await h.run(['simulate', '--close', '5']), h.err()).toBe(0);
    expect(bodyAt(h, 0)).toEqual({ actions: [{ type: 'distribution_completed', as: 'close', payload: { distributorKey: 'distributor_5' } }] });
    expect(h.out()).toContain('Closing Team pool (distributor 5) would pay out $60.00 of a $100.00 pot.');
    expect(h.out()).toMatch(/Sam Referrer \(collaborator 39\) +\$60\.00 +paid/);
    expect(h.out()).toMatch(/Kim Lane \(collaborator 41\) +nothing: Kim Lane scored no transactions this period\./);
    expect(h.out()).toContain('$40.00 stays in the pot.');
  });

  it('refuses a line it cannot read, and asks for --line when a referrer is given alone', async () => {
    const h = live();
    expect(await h.run(['simulate', '--referred-by', '39', '--line', 'qty=two price=1500'])).toBe(2);
    expect(h.err()).toContain('qty takes a whole number');
    expect(await h.run(['simulate', '--referred-by', '39'])).toBe(2);
    expect(h.err()).toContain('--line');
    // Every amount the tool takes is a whole number in the currency's smallest unit, so 25.00 is refused.
    expect(await h.run(['simulate', '--referred-by', '39', '--line', 'name=Mug price=25.00 currency=USD'])).toBe(2);
    expect(h.err()).toContain("price takes a whole number in the currency's smallest unit, such as 2500 for $25.00");
    expect(await h.run(['simulate', '--referred-by', '39', '--line', 'name=Mug value=2500 currency=USD'])).toBe(2);
    expect(h.http.requests).toHaveLength(0);
  });
});


/** The answer without formatted money objects, to compare with Siren's body. */
function unformatted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unformatted);
  if (value === null || typeof value !== 'object') return value;
  if ('amount' in value && 'currency' in value && 'display' in value && typeof value.amount === 'number') return value.amount;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !key.endsWith('Formatted')).map(([key, member]) => [key, unformatted(member)]));
}

describe('siren simulate <scenario.json|->', () => {
  const document = { actions: [{ type: 'site_visited', as: 'visit', payload: { collaborator: 'collaborator_39' } }] };

  it('sends a file unchanged, and prints the whole result with --json', async () => {
    const h = signedIn([reply(200, result)]);
    h.write('flow.json', JSON.stringify(document));
    expect(await h.run(['simulate', 'flow.json', '--json']), h.err()).toBe(0);
    expect(bodyAt(h, 0)).toEqual(document);
    // Formatted JSON keeps the stored integer with its currency and display text.
    expect(h.out()).toContain('"display": "$50.00"');
    expect(unformatted(JSON.parse(h.out()))).toMatchObject(unformatted(result) as Record<string, unknown>);
  });

  it('reads the document from standard input with -', async () => {
    const h = signedIn([reply(200, result)], { stdin: JSON.stringify(document) });
    expect(await h.run(['simulate', '-', '--json']), h.err()).toBe(0);
    expect(bodyAt(h, 0)).toEqual(document);
  });

  it("names an action Siren refused, by its number and label, and exits 1", async () => {
    const failed = { ...result, actions: [{ type: 'site_visited', label: 'visit', event: null, created: {}, error: "No collaborator with key 'collaborator_999999' exists in this organization." }], ledgers: { opportunities: [], engagements: [], conversions: [], obligations: [], transactions: [] }, why: [], skipped: [] };
    const h = signedIn([reply(200, failed)]);
    h.write('flow.json', JSON.stringify(document));
    expect(await h.run(['simulate', 'flow.json'])).toBe(1);
    expect(h.out().replace(/\s+/g, ' ')).toContain("Action 1, visit (site_visited): No collaborator with key 'collaborator_999999' exists in this organization.");
    expect(h.out()).toContain('Nothing was written.');
  });
});

describe('siren simulate, when Siren refuses the recipe or the tool cannot read amounts', () => {
  const document = { recipe: { programs: {} }, actions: [] };
  const invalid = {
    ...result,
    validation: { valid: false, errors: [{ path: 'programs.a.engagementTypes.0.type', message: 'Invalid engagementType' }] },
    actions: [],
    ledgers: { opportunities: [], engagements: [], conversions: [], obligations: [], transactions: [] },
    why: [],
    skipped: [],
  };

  it("prints each recipe problem from Siren's 422, and its whole body with --json", async () => {
    const h = signedIn([reply(422, invalid)]);
    h.write('flow.json', JSON.stringify(document));
    expect(await h.run(['simulate', 'flow.json'])).toBe(1);
    expect(h.out()).toContain('Recipe problems');
    expect(h.out()).toContain('programs.a.engagementTypes.0.type: Invalid engagementType');
    expect(h.out()).toContain('Nothing was written.');
    const json = signedIn([reply(422, invalid)]);
    json.write('flow.json', JSON.stringify(document));
    expect(await json.run(['simulate', 'flow.json', '--json'])).toBe(1);
    expect(JSON.parse(json.out())).toEqual(invalid);
  });

  it("refuses a line with no currency when the organization's currencies can't be read, rather than guess its currency", async () => {
    const h = signedIn([reply(404, { error: { message: 'Not found.' } })]);
    expect(await h.run(['simulate', '--referred-by', '39', '--line', 'name=Mug price=2500'])).toBe(1);
    expect(h.err()).toContain("can't read this organization's currencies");
    expect(h.err()).toContain('currency=USD price=2500');
    expect(posts(h)).toHaveLength(0);
  });

  it("sends price= in the smallest unit on the older transaction route, read in the organization's own currency", async () => {
    const PTS = { code: 'PTS', symbol: 'pts', symbolPosition: 'after', scale: 0, decimalPlaces: 0, type: 'internal', isDefault: true };
    const transaction = { event: 'transaction', simulated: true, status: 'created', message: null, opportunityId: null, transactionId: null, total: '500', currency: 'PTS', collaborator: { id: 39, name: 'Sam Referrer' }, conversions: [], obligations: [], waits: [] };
    const h = signedIn([notEnrolled(), reply(200, [PTS]), reply(404, { error: { message: 'Not found.' } }), reply(200, transaction)]);
    expect(await h.run(['simulate', '--referred-by', '39', '--line', 'name=Mug price=500']), h.err()).toBe(0);
    expect(bodyAt(h, 3)).toEqual({ collaboratorId: 39, amount: '500' });

    const blind = signedIn([notEnrolled(), reply(404, { error: { message: 'Not found.' } }), reply(404, { error: { message: 'Not found.' } })]);
    expect(await blind.run(['simulate', '--referred-by', '39', '--line', 'name=Mug price=500'])).toBe(1);
    expect(blind.err()).toContain("can't read this organization's currencies");
    // Without the currency, Siren would store the line with no amount it can read, so nothing is sent (review round 1, C6).
    expect(posts(blind)).toHaveLength(0);
  });

  it('refuses a name that matches more than one person, or a full page of search results, and asks for an email or id', async () => {
    const people = (count: number, name: string) => Array.from({ length: count }, (_, at) => ({ id: at + 1, email: `p${at}@example.com`, fullName: at === 0 ? name : `Person ${at}` }));
    const full = signedIn([reply(200, { items: people(25, 'Sam Lee'), total: 40 })]);
    expect(await full.run(['simulate', '--referred-by', 'Sam Lee', '--line', 'name=Mug price=1500 currency=USD', '--print-scenario'])).toBe(1);
    expect(full.err()).toContain('email or id');
    const two = signedIn([reply(200, { items: [{ id: 1, fullName: 'Sam Lee' }, { id: 2, fullName: 'Sam Lee' }], total: 2 })]);
    expect(await two.run(['simulate', '--referred-by', 'Sam Lee', '--line', 'name=Mug price=1500 currency=USD', '--print-scenario'])).toBe(1);
    expect(two.err()).toContain('email or id');
  });
});

describe('siren simulate on a Siren without scenario simulation', () => {
  it('falls back to the transaction route for a referred transaction from flags, and says so', async () => {
    const transaction = { event: 'transaction', simulated: true, status: 'created', message: null, opportunityId: null, transactionId: null, total: '125.00', currency: 'USD', collaborator: { id: 39, name: 'Sam Referrer' }, conversions: [], obligations: [], waits: [] };
    const h = signedIn([notEnrolled(), registry(), reply(404, { error: { message: 'Not found.' } }), reply(200, transaction)]);
    expect(await h.run(['simulate', '--referred-by', '39', '--line', 'name=Mug qty=5 price=2500']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['GET /collaborator-programs', 'GET /registries/currencies', 'POST /simulations/scenario', 'POST /simulations/sale']);
    expect(bodyAt(h, 3)).toEqual({ collaboratorId: 39, amount: '125.00' });
    expect(h.err()).toContain("This Siren has no scenario simulation, so this is its older transaction simulation: one total, with no line items.");
  });

  it('refuses a scenario file, a coupon or a close there, naming what is missing', async () => {
    const h = signedIn([reply(404, { error: { message: 'Not found.' } })]);
    h.write('flow.json', JSON.stringify({ actions: [] }));
    expect(await h.run(['simulate', 'flow.json'])).toBe(1);
    expect(h.err()).toContain("This Siren can't simulate transactions. It answers no /simulations/scenario route, so nothing ran.");
    // Review round 4, C4-n12: it sends no one to --referred-by, which the older route already tried.
    expect(h.err()).not.toContain('--referred-by');
    // Review round 3, C3-8: it names no newer Siren it can't point to.
    expect(h.err()).not.toContain('newer Siren');
    expect(posts(h)).toHaveLength(1);
  });

  // Review round 3 (Source 17073), C3-8: Siren PR 1188's preview answers 404 on both routes, since both live on open pull requests.
  it('says in one line that this Siren cannot simulate transactions when the older route is missing too', async () => {
    const h = signedIn([notEnrolled(), registry(), reply(404, { error: { message: 'Not found.' } }), reply(404, { error: { message: 'Not found.' } })]);
    expect(await h.run(['simulate', '--referred-by', '39', '--line', 'name=Mug qty=5 price=2500'])).toBe(1);
    expect(h.err()).toMatch(/^siren: This Siren can't simulate transactions\. It answers neither \/simulations\/scenario nor the older \/simulations\/sale, so nothing ran\./);
    expect(h.err()).not.toContain('older transaction simulation: one total');
    expect(h.err()).not.toContain('Fix what it names');
  });

  it("says where Siren can't undo writes, in Siren's words", async () => {
    const h = signedIn([reply(501, { error: { code: 'simulation_unavailable', message: "Siren can't undo writes on this platform, so it can't simulate here." } })]);
    h.write('flow.json', JSON.stringify({ actions: [] }));
    expect(await h.run(['simulate', 'flow.json'])).toBe(1);
    expect(h.err()).toContain("Siren can't undo writes on this platform, so it can't simulate here.");
  });
});

// Review round 1, C6: a line sent without its currency came back as value {} and units "", and the report printed NaN and [object Object].
describe('siren simulate, the amounts', () => {
  const noUnits = JSON.parse(readFileSync(new URL('./fixtures/simulations/scenario-sale-no-units.json', import.meta.url), 'utf8')) as Record<string, unknown>;
  const EUR = { code: 'EUR', symbol: '€', symbolPosition: 'before', scale: 2, decimalPlaces: 2, type: 'monetary', isDefault: true };

  it("sends each line in the organization's currency, and prints Siren's own line totals with no NaN", async () => {
    const h = signedIn([notEnrolled(), reply(200, [EUR]), reply(200, noUnits)]);
    expect(await h.run(['simulate', '--referred-by', '208', '--line', 'sku=STEIN qty=1 price=10900']), h.err()).toBe(0);
    const sent = (bodyAt(h, 2).actions as Array<{ payload: { lineItems?: unknown[] } }>)[1]!.payload.lineItems;
    expect(sent).toEqual([{ name: 'STEIN', description: 'STEIN', type: 'product', quantity: 1, value: 10900, units: 'EUR', attributes: { sku: 'STEIN' } }]);
    const out = h.out();
    expect(out).not.toMatch(/NaN|\[object Object\]|undefined/);
    expect(out.replace(/\s+/g, ' ')).toContain('A €109.00 transaction in Acme (3), live, would make 1 transaction, 1 conversion and 1 obligation.');
    expect(out).toMatch(/STEIN +1 x €109\.00 +€109\.00/);
    expect(out).toContain('Transaction 7520 (simulated, not kept)');
    expect(out).toMatch(/€19\.62 +for Paolo Ricci \(collaborator 208\) +Draft/);
  });

  it('takes currency= on a line, and keeps its decimal places for price=', async () => {
    const JPY = { code: 'JPY', symbol: '¥', symbolPosition: 'before', scale: 0, decimalPlaces: 0, type: 'monetary', isDefault: false };
    const h = signedIn([reply(200, [EUR, JPY])]);
    expect(await h.run(['simulate', '--direct', '--line', 'name=Bowl price=1200 currency=jpy', '--print-scenario']), h.err()).toBe(0);
    const doc = JSON.parse(h.out()) as { actions: Array<{ payload: { lineItems?: Array<Record<string, unknown>> } }> };
    expect(doc.actions[1]!.payload.lineItems![0]).toMatchObject({ value: 1200, units: 'JPY' });
  });

  it('says an amount Siren left out, rather than print NaN, when no program counted the line either', async () => {
    const bare = JSON.parse(JSON.stringify(noUnits)) as { ledgers: { transactions: Array<{ programs: unknown[] }> } };
    bare.ledgers.transactions[0]!.programs = [];
    const h = signedIn([notEnrolled(), reply(200, [EUR]), reply(200, bare)]);
    expect(await h.run(['simulate', '--referred-by', '208', '--line', 'sku=STEIN qty=1 price=10900']), h.err()).toBe(0);
    expect(h.out()).not.toMatch(/NaN|\[object Object\]/);
    expect(h.out()).toContain('an amount Siren left out');
    expect(h.out().replace(/\s+/g, ' ')).toContain('A transaction in Acme (3), live');
  });
});

/*
 * Review round 2 (Source 16956), against answers recorded from PR 1254's
 * preview. C2-6: a direct transaction printed "an amount Siren left out" and --json
 * kept Siren's empty `value` object, though records.transactionDetails held
 * the price. C2-7: a USD line for a program that pays EUR came back as a held
 * EUR obligation the report called "owed", with no word on why.
 */
describe('siren simulate, review round 2', () => {
  const recorded = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/simulations/${name}`, import.meta.url), 'utf8')) as Record<string, any>;
  const EUR = { code: 'EUR', symbol: '€', symbolPosition: 'before', scale: 2, decimalPlaces: 2, type: 'monetary', isDefault: false };
  const emptyObjects = (value: unknown, path = ''): string[] => {
    if (Array.isArray(value)) return value.flatMap((item, at) => emptyObjects(item, `${path}[${at}]`));
    if (value === null || typeof value !== 'object') return [];
    const entries = Object.entries(value);
    return entries.length === 0 ? [path] : entries.flatMap(([key, item]) => emptyObjects(item, path === '' ? key : `${path}.${key}`));
  };

  it("prints a direct transaction's price from the transaction details Siren kept", async () => {
    const h = signedIn([registry(), reply(200, recorded('preview-direct-sale.json'))]);
    expect(await h.run(['simulate', '--direct', '--line', 'sku=TEE qty=2 price=2500']), h.err()).toBe(0);
    expect(h.out()).toMatch(/TEE +2 x \$25\.00 +\$50\.00/);
    expect(h.out()).not.toContain('an amount Siren left out');
    expect(h.out()).toContain('A $50.00 transaction in Acme (3), live, would make 1 transaction, 0 conversions and 0 obligations.');
  });

  it('fills a line amount Siren sent as {} in --json, and pairs every amount with its currency and text', async () => {
    const direct = signedIn([registry(), reply(200, recorded('preview-direct-sale.json'))]);
    expect(await direct.run(['simulate', '--direct', '--line', 'sku=TEE qty=2 price=2500', '--json']), direct.err()).toBe(0);
    const line = JSON.parse(direct.out()).ledgers.transactions[0].lineItems[0];
    expect(line).toMatchObject({ id: 10255, quantity: 2, value: { amount: 2500, currency: 'USD', display: '$25.00' }, units: 'USD' });

    const referred = signedIn([notEnrolled(), reply(200, [USD, EUR]), reply(200, recorded('preview-referred-sale-usd.json'))]);
    expect(await referred.run(['simulate', '--referred-by', '208', '--line', 'sku=STEIN qty=1 price=10900', '--json']), referred.err()).toBe(0);
    const body = JSON.parse(referred.out());
    const program = body.ledgers.transactions[0].programs[0];
    expect(program).toMatchObject({ baseAmount: { amount: 10900, currency: 'USD', display: '$109.00' }, units: 'USD' });
    expect(program.lines[0]).toMatchObject({ lineTotal: { amount: 10900, currency: 'USD', display: '$109.00' }, units: 'USD' });
    // No amount is an empty object. The only empty objects left are Siren's own maps of what a recipe applied.
    expect(emptyObjects(body).filter((path) => !path.startsWith('appliedKeys.') && !path.startsWith('engine.'))).toEqual([]);
  });

  it("defaults a line to the one currency the referrer's programs pay", async () => {
    const enrolled = reply(200, { items: [{ collaboratorId: 208, programId: 16 }], total: 1 });
    const programs = reply(200, { items: [{ id: 16, units: 'EUR', status: 'active' }, { id: 1, units: 'USD', status: 'active' }], total: 2 });
    const h = signedIn([enrolled, programs, reply(200, [USD, EUR]), reply(200, recorded('preview-referred-sale-usd.json'))]);
    expect(await h.run(['simulate', '--referred-by', '208', '--line', 'sku=STEIN qty=1 price=10900']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['GET /collaborator-programs', 'GET /programs', 'GET /registries/currencies', 'POST /simulations/scenario']);
    const sent = (bodyAt(h, 3).actions as Array<{ payload: { lineItems?: Array<Record<string, unknown>> } }>)[1]!.payload.lineItems!;
    expect(sent[0]).toMatchObject({ value: 10900, units: 'EUR' });
  });

  it('says why Siren holds an obligation when the transaction and the program pay different currencies, and never calls a draft owed', async () => {
    const h = signedIn([notEnrolled(), reply(200, [USD, EUR]), reply(200, recorded('preview-referred-sale-usd.json'))]);
    expect(await h.run(['simulate', '--referred-by', '208', '--line', 'sku=STEIN qty=1 price=10900']), h.err()).toBe(0);
    const out = h.out();
    expect(out).toMatch(/5953 +€19\.62 +for Paolo Ricci \(collaborator 208\) +Draft, held: foreign currency/);
    expect(out).not.toContain('owed');
    expect(out).toContain(
      "Siren holds the obligation for Paolo Ricci (collaborator 208), because the transaction is in USD and EU Partner Program (program 16) pays EUR, and Siren doesn't convert currencies. Add currency=EUR to each --line to simulate a transaction in EUR.",
    );
  });

  // Review round 2, C2-24: with --json a refused action printed its failure only inside the JSON on standard output.
  it('puts a refused action on standard error with --json, and keeps the JSON on standard output', async () => {
    const failed = { ...result, actions: [{ type: 'site_visited', label: 'visit', event: null, created: {}, error: "No collaborator with key 'collaborator_99999' exists in this organization." }], ledgers: { opportunities: [], engagements: [], conversions: [], obligations: [], transactions: [] }, why: [], skipped: [] };
    const h = signedIn([reply(200, failed)]);
    expect(await h.run(['simulate', '--referred-by', '99999', '--line', 'sku=TEE price=2500 currency=USD', '--json'])).toBe(1);
    expect(JSON.parse(h.out()).actions[0].error).toContain('collaborator_99999');
    expect(h.err()).toContain('siren: Siren refused action 1, visit (site_visited).');
    expect(h.err()).toContain("No collaborator with key 'collaborator_99999' exists in this organization.");
  });
});
