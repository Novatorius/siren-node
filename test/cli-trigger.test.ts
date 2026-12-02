import { describe, expect, it } from 'vitest';
import { reply } from './http-fakes';
import { BASE, bodyOf } from './record-fakes';
import { harness, session } from './cli-fakes';
import { SANDBOX_BASE_URL } from '../src/http';
import { appRecord, requestRow } from './apps-siren-answers';
import { resolveReferences } from '../src/cli/commands/fixtures';

/*
 * `siren trigger`, `trigger ask`, `apps test` and `fixtures`. `simulate` is in
 * cli-simulate.test.ts.
 * Contract: contract/devtools-trigger.md in the run folder, section 4. The
 * Siren routes they call are POST /test-activity, GET
 * /test-activity/sales/{id}, POST /simulations/transaction and POST
 * /apps/{key}/features/{feature}/test, on Siren's pkt/devtools-trigger.
 */

const REQUEST = 'apr_9c60190a4501399d0ae55f041c237b39';

/** What POST /test-activity answers for a transaction, as TestActivityResult::toArray() builds it. */
function transaction(overrides: Record<string, unknown> = {}) {
  return {
    event: 'sale',
    simulated: false,
    status: 'created',
    message: 'The transaction was recorded.',
    opportunityId: 615,
    transactionId: 3307,
    total: { value: 4999, units: 'USD' },
    collaborator: { id: 42, name: 'Sam Lee' },
    conversions: [
      { id: 1042, type: 'transaction', status: 'pending', programId: 3, programName: 'Partner program', collaboratorId: 42, collaboratorName: 'Sam Lee', obligationId: 2210, waitsOn: null },
    ],
    obligations: [{ id: 2210, collaboratorId: 42, collaboratorName: 'Sam Lee', programId: 3, value: 750, units: 'USD', status: 'pending', holdReason: null }],
    waits: [],
    ...overrides,
  };
}


/** The answer without the money text --json adds beside each amount, to compare with Siren's body. */
function unformatted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unformatted);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !key.endsWith('Formatted')).map(([key, member]) => [key, unformatted(member)]));
}

const wait = (status: string) => ({
  requestKey: REQUEST,
  app: 'acme-crm',
  appName: 'Acme CRM',
  feature: 'split-the-pool',
  featureName: 'Split the pool',
  kind: 'metricFilter',
  status,
  programId: 3,
});

/** What GET /apps/{key} answers, Siren listing the features as `items`. */
function app(items: Array<{ key: string; kind: string }>) {
  return { key: 'acme-crm', name: 'Acme CRM', items };
}

function live() {
  return { [BASE]: session({ edition: 'production', baseUrl: BASE }) };
}

describe('siren trigger <event>', () => {
  it('records a transaction on a sandbox and prints who earns what', async () => {
    const h = harness([reply(201, transaction())]);
    h.signedIn();
    expect(await h.run(['trigger', 'transaction', '--collaborator', '42', '--program', '3', '--amount', '4999', '--currency', 'USD']), h.err()).toBe(0);

    // The org's apps are read last, to say what each was sent. These tests answer none.
    expect(h.paths()).toEqual(['POST /test-activity', 'GET /apps']);
    expect(bodyOf(h.http.requests[0])).toEqual({ event: 'sale', collaboratorId: 42, programId: 3, amount: '49.99', currency: 'USD' });
    const out = h.out();
    expect(out).toContain('Transaction recorded in Acme (3), sandbox');
    expect(out).toMatch(/Transaction\s+3307 · \$49\.99/);
    expect(out).toMatch(/Collaborator\s+Sam Lee \(42\)/);
    expect(out).toMatch(/Conversion\s+1042 · transaction in Partner program · pending/);
    expect(out).toMatch(/Earns\s+Sam Lee {2,}\$7\.50 {2,}pending/);
    expect(out).toContain('siren trigger refund --transaction 3307');
    for (const line of out.split('\n')) expect([...line].length, line).toBeLessThanOrEqual(80);
  });

  it('sends each --add as a field, JSON when it reads as JSON, and refuses one with no =', async () => {
    const h = harness([reply(201, transaction())]);
    h.signedIn();
    expect(await h.run(['trigger', 'transaction', '--add', 'source=shopify', '--add', 'items.0.quantity=2', '--add', 'note={"a":1}'])).toBe(0);
    expect(bodyOf(h.http.requests[0])).toEqual({ event: 'sale', fields: { source: 'shopify', 'items.0.quantity': 2, note: { a: 1 } } });

    const bad = harness([reply(201, transaction())]);
    bad.signedIn();
    expect(await bad.run(['trigger', 'transaction', '--add', 'source'])).toBe(2);
    expect(bad.err()).toContain('--add takes key=value');
    expect(bad.paths()).toEqual([]);
  });

  it('refuses a whole number flag that is not one, before sending', async () => {
    const h = harness([reply(201, transaction())]);
    h.signedIn();
    expect(await h.run(['trigger', 'transaction', '--collaborator', 'sam'])).toBe(2);
    expect(h.paths()).toEqual([]);
  });

  it('runs on a sandbox only: a live target is refused with --live, and nothing is sent with the session', async () => {
    // The sandbox answers 401 for its test activity route, so it serves it and the fix names it (review round 2, C2-2).
    const h = harness([reply(401, { error: { message: 'Authentication required.' } })], { edition: 'production' });
    h.signedIn(live());
    expect(await h.run(['trigger', 'transaction', '--base-url', BASE, '--live'])).toBe(1);
    // The only request is that check of the sandbox's route, which carries no credential.
    expect(h.http.requests.map((request) => request.url)).toEqual([`${SANDBOX_BASE_URL}/test-activity/sales/1`]);
    expect(h.http.requests[0]!.headers.authorization).toBeUndefined();
    expect(h.err()).toContain('runs on a sandbox only');
    expect(h.err()).toContain('siren login --sandbox');
  });

  it('waits on an app answer, reading the transaction again every 2 seconds, then prints the obligation', async () => {
    const h = harness([
      reply(201, transaction({ obligations: [], waits: [wait('sent')] })),
      reply(200, transaction({ status: null, message: null, waits: [wait('sent')], obligations: [] })),
      reply(200, transaction({ status: null, message: null, waits: [wait('applied')] })),
    ]);
    h.signedIn();
    expect(await h.run(['trigger', 'transaction']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['POST /test-activity', 'GET /test-activity/sales/3307', 'GET /test-activity/sales/3307', 'GET /apps']);
    expect(h.err()).toContain('Waiting on Acme CRM › Split the pool');
    expect(h.out()).toMatch(/Earns\s+Sam Lee/);
    expect(h.out()).toMatch(/Answered\s+Acme CRM › Split the pool · applied/);
  });

  it('stops waiting at --wait and says what still waits, and --wait 0 never reads again', async () => {
    const open = transaction({ obligations: [], waits: [wait('sent')] });
    const h = harness([reply(201, open), reply(200, open), reply(200, open), reply(200, { requests: [requestRow({ id: REQUEST })], total: 1 })]);
    h.signedIn();
    expect(await h.run(['trigger', 'transaction', '--wait', '4']), h.err()).toBe(0);
    // Then one idPrefix lookup, which finds the request by its short id, so the hint gives that (CLI pass 3).
    expect(h.paths()).toEqual(['POST /test-activity', 'GET /test-activity/sales/3307', 'GET /test-activity/sales/3307', 'GET /apps/requests', 'GET /apps']);
    expect(Object.fromEntries(new URL(h.http.requests[3]!.url).searchParams)).toEqual({ idPrefix: 'apr_9c60190a' });
    expect(h.out()).toMatch(/Waits\s+Acme CRM › Split the pool · sent/);
    expect(h.out()).toMatch(/siren apps requests 9c60190a +the ask an obligation waits on/);

    // A Siren from before idPrefix answers its latest requests instead, so the hint keeps the whole id.
    const none = harness([reply(201, open), reply(200, { requests: [requestRow({ id: 'apr_1111111111111111111111111111aaaa' }), requestRow({ id: 'apr_2222222222222222222222222222bbbb' }), requestRow({ id: REQUEST })], total: 3 })]);
    none.signedIn();
    expect(await none.run(['trigger', 'transaction', '--wait', '0'])).toBe(0);
    expect(none.paths()).toEqual(['POST /test-activity', 'GET /apps/requests', 'GET /apps']);
    expect(none.out()).toContain(`siren apps requests ${REQUEST}`);
  });

  it("takes --amount in the currency's smallest unit, as every amount the tool takes, and refuses a decimal before sending", async () => {
    const decimal = harness([]);
    decimal.signedIn();
    expect(await decimal.run(['trigger', 'transaction', '--amount', '49.99'])).toBe(2);
    expect(decimal.err()).toContain("--amount takes a whole number in the currency's smallest unit, such as 4999 for $49.99");
    expect(decimal.http.requests).toHaveLength(0);
    // A currency with no decimal places takes its whole units.
    const yen = harness([reply(201, transaction())]);
    yen.signedIn();
    expect(await yen.run(['trigger', 'transaction', '--amount', '500', '--currency', 'JPY']), yen.err()).toBe(0);
    expect(bodyOf(yen.http.requests[0])).toMatchObject({ amount: '500', currency: 'JPY' });
    // With no --currency it reads the organization's own from the registry.
    const own = harness([reply(200, [{ code: 'EUR', name: 'Euro', symbol: '€', symbolPosition: 'before', scale: 2, decimalPlaces: 2, type: 'monetary', isDefault: true }]), reply(201, transaction())]);
    own.signedIn();
    expect(await own.run(['trigger', 'transaction', '--amount', '1962']), own.err()).toBe(0);
    expect(own.paths()[0]).toBe('GET /registries/currencies');
    expect(bodyOf(own.http.requests[1])).toEqual({ event: 'sale', amount: '19.62' });
  });

  it("prints an obligation in points as the organization draws them, never as a currency named by its code", async () => {
    const points = { id: 2211, collaboratorId: 42, collaboratorName: 'Sam Lee', programId: 4, value: 150, units: 'DTS', status: 'pending', holdReason: null };
    const h = harness([
      reply(201, transaction({ obligations: [...transaction().obligations, points] })),
      reply(200, []),
      reply(200, [{ code: 'DTS', label: 'DTS', name: 'Dev points', symbol: 'pts', symbolPosition: 'after', scale: 0, decimalPlaces: 0, type: 'internal', isDefault: false }]),
    ]);
    h.signedIn();
    expect(await h.run(['trigger', 'transaction', '--amount', '4999', '--currency', 'USD']), h.err()).toBe(0);
    // The currencies are read only because an obligation is in points.
    expect(h.paths()).toEqual(['POST /test-activity', 'GET /apps', 'GET /registries/currencies']);
    expect(h.out()).toMatch(/Sam Lee\s+150 pts\s+pending/);
    expect(h.out()).toMatch(/Sam Lee\s+\$7\.50\s+pending/);
    expect(h.out()).not.toContain('DTS 1.50');
  });

  it('prints the last body and nothing else with --json', async () => {
    const h = harness([reply(201, transaction())]);
    h.signedIn();
    expect(await h.run(['trigger', 'transaction', '--json'])).toBe(0);
    // Each amount keeps Siren's integer in the smallest unit, with its currency and its money text beside it.
    const printed = JSON.parse(h.out()) as ReturnType<typeof transaction> & { total: Record<string, unknown>; obligations: Array<Record<string, unknown>> };
    expect(printed.total).toEqual({ value: 4999, units: 'USD', valueFormatted: '$49.99' });
    expect(printed.obligations[0]).toMatchObject({ value: 750, units: 'USD', valueFormatted: '$7.50' });
    expect(unformatted(printed)).toEqual(transaction());
    expect(h.err()).toBe('');
  });

  it('records a refund of a named transaction, and a visit with its opportunity', async () => {
    const refund = harness([reply(201, transaction({ event: 'refund', conversions: [{ ...transaction().conversions[0], status: 'rejected' }] }))]);
    refund.signedIn();
    expect(await refund.run(['trigger', 'refund', '--transaction', '3307', '--amount', '1000', '--currency', 'USD'])).toBe(0);
    expect(bodyOf(refund.http.requests[0])).toEqual({ event: 'refund', transactionId: 3307, amount: '10.00', currency: 'USD' });
    expect(refund.out()).toContain('Refund recorded in Acme (3), sandbox');

    const visit = harness([reply(200, transaction({ event: 'visit', transactionId: null, total: null, conversions: [], obligations: [] }))]);
    visit.signedIn();
    expect(await visit.run(['trigger', 'visit', '--collaborator', '42'])).toBe(0);
    expect(visit.out()).toContain('Visit recorded in Acme (3), sandbox');
    expect(visit.out()).toMatch(/Opportunity\s+615/);
    expect(visit.out()).toContain('siren trigger transaction --opportunity 615');
  });

  it("says why Siren made nothing, with Siren's message", async () => {
    const h = harness([reply(409, { error: { message: 'This organization has no active collaborator to credit.', code: 'no_collaborator' } })]);
    h.signedIn();
    expect(await h.run(['trigger', 'transaction'])).toBe(1);
    expect(h.err()).toContain('This organization has no active collaborator to credit.');
  });
});

describe('siren trigger ask <app> <feature>', () => {
  it("sends the feature's sample as a test, waits for the answer, and prints it", async () => {
    const sent = requestRow({ id: REQUEST, kind: 'metricFilter', subject: { type: 'test', id: 'test_abc' }, status: 'sent' });
    const h = harness([
      reply(202, { test: true, request: { ...sent, data: {}, answer: null, answeredByUser: null } }),
      reply(200, { ...sent, status: 'sent', data: {}, answer: null, answeredByUser: null }),
      reply(200, { ...sent, status: 'applied', data: {}, answer: { outcome: 'suppress', reason: 'Refunded.' }, answeredByUser: null }),
      reply(200, { requests: [requestRow({ id: REQUEST })], total: 1 }),
    ]);
    h.signedIn();
    expect(await h.run(['trigger', 'ask', 'acme-crm', 'split-the-pool']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['POST /apps/acme-crm/features/split-the-pool/test', `GET /apps/requests/${REQUEST}`, `GET /apps/requests/${REQUEST}`, 'GET /apps/requests']);
    expect(h.out()).toContain('siren apps requests 9c60190a');
    expect(h.out()).toMatch(/Request\s+apr_9c60190a4501399d0ae55f041c237b39/);
    expect(h.out()).toContain('Siren asked acme-crm › split-the-pool in Acme (3), sandbox (test)');
    expect(h.out()).toMatch(/Answer\s+\{"outcome":"suppress","reason":"Refunded\."\}/);
    expect(h.out()).toContain('Nothing acted on it.');
  });

  it('runs on a live organization with --live, saying the app gets a sample marked test, with --yes in place of the question', async () => {
    const sent = requestRow({ id: REQUEST, mode: 'tell', status: 'delivered' });
    const h = harness([reply(200, app([{ key: 'notify', kind: 'postConversionAction' }])), reply(202, { test: true, request: { ...sent, data: {}, answer: null, answeredByUser: null } }), reply(200, { requests: [requestRow({ id: REQUEST })], total: 1 })], { edition: 'production' });
    h.signedIn(live());
    expect(await h.run(['trigger', 'ask', 'acme-crm', 'notify', '--base-url', BASE, '--live', '--yes']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['GET /apps/acme-crm', 'POST /apps/acme-crm/features/notify/test', 'GET /apps/requests']);
    expect(h.err()).toContain('acme-crm › notify receives a sample request marked test in Acme (3), live.');
    expect(h.out()).toContain('Siren told acme-crm › notify in Acme (3), live (test)');
  });

  it('asks before a live sample, and sends nothing unless the person says yes', async () => {
    const sent = requestRow({ id: REQUEST, mode: 'tell', status: 'delivered' });
    const yes = harness([reply(200, app([{ key: 'notify', kind: 'postConversionAction' }])), reply(202, { test: true, request: { ...sent, data: {}, answer: null, answeredByUser: null } }), reply(200, { requests: [requestRow({ id: REQUEST })], total: 1 })], { edition: 'production', interactive: true, typed: ['y'] });
    yes.signedIn(live());
    expect(await yes.run(['trigger', 'ask', 'acme-crm', 'notify', '--base-url', BASE, '--live']), yes.err()).toBe(0);
    expect(yes.prompts).toEqual(['Send it? [y/N] ']);
    expect(yes.paths()).toEqual(['GET /apps/acme-crm', 'POST /apps/acme-crm/features/notify/test', 'GET /apps/requests']);

    const no = harness([reply(200, app([{ key: 'notify', kind: 'postConversionAction' }]))], { edition: 'production', interactive: true, typed: [''] });
    no.signedIn(live());
    expect(await no.run(['trigger', 'ask', 'acme-crm', 'notify', '--base-url', BASE, '--live'])).toBe(1);
    expect(no.paths()).toEqual(['GET /apps/acme-crm']);
    expect(no.err()).toContain('Nothing was sent.');

    const script = harness([reply(200, { key: 'acme-crm', features: [{ key: 'notify', kind: 'postConversionAction' }] })], { edition: 'production' });
    script.signedIn(live());
    expect(await script.run(['trigger', 'ask', 'acme-crm', 'notify', '--base-url', BASE, '--live'])).toBe(1);
    expect(script.paths()).toEqual(['GET /apps/acme-crm']);
    expect(script.err()).toContain('trigger ask acme-crm notify --live --yes');
  });

  it("refuses a sample on a live organization when Siren doesn't say what kind the feature is", async () => {
    const h = harness([reply(200, { key: 'acme-crm', name: 'Acme CRM', items: [] })], { edition: 'production' });
    h.signedIn(live());
    expect(await h.run(['trigger', 'ask', 'acme-crm', 'payout', '--base-url', BASE, '--live', '--yes'])).toBe(1);
    expect(h.paths()).toEqual(['GET /apps/acme-crm']);
    expect(h.err()).toContain("Siren didn't say what kind of feature acme-crm › payout is");
  });

  it('refuses a payout method on a live organization outright, even with --yes, and names a sandbox', async () => {
    // The sandbox answers 401 for /apps, so it serves sample asks and the fix names it (review round 2, C2-2).
    const h = harness([reply(200, app([{ key: 'payout', kind: 'payoutMethod' }])), reply(401, { error: { message: 'Authentication required.' } })], { edition: 'production' });
    h.signedIn(live());
    expect(await h.run(['trigger', 'ask', 'acme-crm', 'payout', '--base-url', BASE, '--live', '--yes'])).toBe(1);
    expect(h.paths()).toEqual(['GET /apps/acme-crm', 'GET /apps']);
    expect(h.http.requests[1]!.url).toBe(`${SANDBOX_BASE_URL}/apps`);
    expect(h.err()).toContain('acme-crm › payout is a payout method, so Siren sends it no sample in Acme (3), live.');
    expect(h.err()).toContain("An app that doesn't read the request's test flag could pay out on a sample.");
    expect(h.err()).toContain('siren login --sandbox');
  });

  it('sends a payout method its sample on a sandbox without asking', async () => {
    const sent = requestRow({ id: REQUEST, kind: 'payoutMethod', subject: { type: 'test', id: 'test_abc' }, status: 'pending' });
    const h = harness([reply(202, { test: true, request: { ...sent, data: {}, answer: null, answeredByUser: null } }), reply(200, { requests: [requestRow({ id: REQUEST })], total: 1 })]);
    h.signedIn();
    expect(await h.run(['trigger', 'ask', 'acme-crm', 'payout', '--wait', '0']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['POST /apps/acme-crm/features/payout/test', 'GET /apps/requests']);
  });

  it("is a usage error without the app and the feature, and trigger alone needs an event", async () => {
    const h = harness([]);
    expect(await h.run(['trigger', 'ask', 'acme-crm'])).toBe(2);
    expect(await h.run(['trigger'])).toBe(2);
  });
});

describe('siren apps test <app>', () => {
  it("sends the address one test delivery and prints what it answered", async () => {
    const h = harness([reply(200, { delivered: true, httpStatus: 200, error: null, eventType: 'webhook.test' })]);
    h.signedIn();
    expect(await h.run(['apps', 'test', 'acme-crm']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['POST /apps/acme-crm/test']);
    expect(h.out()).toContain('Siren reached acme-crm in Acme (3), sandbox');
    expect(h.out()).toMatch(/Reply\s+HTTP 200/);
  });

  it('exits 1 with the status and the error when the delivery failed', async () => {
    const h = harness([reply(200, { delivered: false, httpStatus: 500, error: 'Internal Server Error', eventType: 'webhook.test' })]);
    h.signedIn();
    expect(await h.run(['apps', 'test', 'acme-crm'])).toBe(1);
    expect(h.err()).toContain('HTTP 500');
    expect(h.err()).toContain('Internal Server Error');
  });

  // Review round 2, C2-15 and C2-20 (Source 16956): the failure named only the app, and the key was needed even in the app's folder.
  it("names the whole address it sent to, and takes siren.app.json's app when the key is left out", async () => {
    const h = harness([
      reply(200, { delivered: false, httpStatus: null, error: 'The host name in the URL could not be found.', eventType: 'webhook.test' }),
      reply(200, { id: 9, key: 'acme-crm', url: 'https://acme.example/siren?token=secret', features: [] }),
    ]);
    h.signedIn();
    h.write('siren.app.json', JSON.stringify({ version: 1, apps: { 'acme-crm': { name: 'Acme CRM', url: 'https://acme.example/siren', features: {} } } }));
    expect(await h.run(['apps', 'test'])).toBe(1);
    expect(h.paths()).toEqual(['POST /apps/acme-crm/test', 'GET /apps/acme-crm']);
    expect(h.err()).toContain('Siren could not reach acme-crm at https://acme.example/siren in');
    expect(h.err()).not.toContain('token=secret');
    const none = harness([]);
    none.signedIn();
    expect(await none.run(['apps', 'test'])).toBe(2);
    expect(none.err()).toContain('such as siren apps test acme-payouts');
  });
});

describe('siren fixtures <file>', () => {
  it('runs the steps in order, feeding one answer into the next, a whole reference keeping its type', async () => {
    const h = harness([reply(200, transaction({ event: 'visit', transactionId: null, total: null, conversions: [], obligations: [] })), reply(201, transaction()), reply(201, transaction({ event: 'refund' }))]);
    h.signedIn();
    h.write(
      'flow.json',
      JSON.stringify({
        fixtures: [
          { name: 'visit', trigger: 'visit', params: { collaborator: 42 } },
          { name: 'transaction', trigger: 'transaction', params: { opportunity: '${visit:opportunityId}', amount: 4999, currency: 'USD', wait: 0 } },
          { name: 'refund', trigger: 'refund', params: { transaction: '${transaction:transactionId}', add: { note: 'order ${transaction:transactionId}' } } },
        ],
      }),
    );
    expect(await h.run(['fixtures', 'flow.json']), h.err()).toBe(0);
    expect(bodyOf(h.http.requests[0])).toEqual({ event: 'visit', collaboratorId: 42 });
    expect(bodyOf(h.http.requests[1])).toEqual({ event: 'sale', opportunityId: 615, amount: '49.99', currency: 'USD' });
    expect(bodyOf(h.http.requests[2])).toEqual({ event: 'refund', transactionId: 3307, fields: { note: 'order 3307' } });
  });

  it('reads the environment, prints each step, and answers --json with every result', async () => {
    const h = harness([reply(200, transaction({ event: 'visit', transactionId: null, total: null, conversions: [], obligations: [] })), reply(201, transaction())], { env: { SHOP: 'shopify' } });
    h.signedIn();
    h.write(
      'flow.json',
      JSON.stringify({
        fixtures: [
          { name: 'visit', trigger: 'visit' },
          { name: 'transaction', trigger: 'transaction', params: { opportunity: '${visit:opportunityId}', add: { source: '${.env:SHOP}' }, wait: 0 } },
        ],
      }),
    );
    expect(await h.run(['fixtures', 'flow.json']), h.err()).toBe(0);
    expect(bodyOf(h.http.requests[1])).toEqual({ event: 'sale', opportunityId: 615, fields: { source: 'shopify' } });
    expect(h.out()).toContain('visit');
    expect(h.out()).toContain('Ran 2 fixtures in Acme (3), sandbox');

    const json = harness([reply(200, transaction({ event: 'visit' })), reply(201, transaction())]);
    json.signedIn();
    json.write('flow.json', JSON.stringify({ fixtures: [{ name: 'visit', trigger: 'visit' }, { name: 'transaction', trigger: 'transaction', params: { wait: 0 } }] }));
    expect(await json.run(['fixtures', 'flow.json', '--json'])).toBe(0);
    expect(unformatted(JSON.parse(json.out()))).toEqual({ steps: [{ name: 'visit', trigger: 'visit', result: transaction({ event: 'visit' }) }, { name: 'transaction', trigger: 'transaction', result: transaction() }] });
  });

  it("refuses to send the tool's own settings or a secret-looking variable from the environment (review of PR 94)", () => {
    const env = { SIREN_TOKEN: 'secret', STRIPE_SECRET_KEY: 'sk', DB_PASSWORD: 'pw', GITHUB_TOKEN: 'gh', SHOP: 'shopify' };
    for (const name of ['SIREN_TOKEN', 'STRIPE_SECRET_KEY', 'DB_PASSWORD', 'GITHUB_TOKEN']) {
      expect(() => resolveReferences(`\${.env:${name}}`, new Map(), env, 'fixtures.0.params.x')).toThrow(`fixtures.0.params.x reads \${.env:${name}}, which the tool doesn't send.`);
    }
    expect(resolveReferences('${.env:SHOP}', new Map(), env, 'fixtures.0.params.x')).toBe('shopify');
  });

  it('prints the finished steps with --json when a later step stops the run (review of PR 94)', async () => {
    const h = harness([reply(201, transaction())]);
    h.signedIn();
    h.write('flow.json', JSON.stringify({ fixtures: [{ name: 'transaction', trigger: 'transaction', params: { wait: 0 } }, { name: 'refund', trigger: 'refund', params: { transaction: '${sael:transactionId}' } }] }));
    expect(await h.run(['fixtures', 'flow.json', '--json'])).toBe(1);
    expect(unformatted(JSON.parse(h.out()))).toEqual({ steps: [{ name: 'transaction', trigger: 'transaction', result: transaction() }] });
    expect(h.err()).toContain('no step before it is named "sael"');
  });

  it('stops before a step whose reference names nothing, having sent the steps before it', async () => {
    const h = harness([reply(201, transaction())]);
    h.signedIn();
    h.write('flow.json', JSON.stringify({ fixtures: [{ name: 'transaction', trigger: 'transaction', params: { wait: 0 } }, { name: 'refund', trigger: 'refund', params: { transaction: '${sael:transactionId}' } }] }));
    expect(await h.run(['fixtures', 'flow.json'])).toBe(1);
    expect(h.paths()).toEqual(['POST /test-activity']);
    expect(h.err()).toContain('${sael:transactionId}');
  });

  it('refuses a file it cannot read, or a step with no name or trigger, before sending', async () => {
    const h = harness([]);
    h.signedIn();
    expect(await h.run(['fixtures', 'missing.json'])).toBe(1);
    h.write('bad.json', JSON.stringify({ fixtures: [{ trigger: 'transaction' }] }));
    expect(await h.run(['fixtures', 'bad.json'])).toBe(1);
    expect(h.err()).toContain('fixtures.0.name');
    expect(h.paths()).toEqual([]);
  });

  it('runs on a sandbox only, unless every step is an ask', async () => {
    const h = harness([reply(201, transaction())], { edition: 'production' });
    h.signedIn(live());
    h.write('flow.json', JSON.stringify({ fixtures: [{ name: 'transaction', trigger: 'transaction' }] }));
    expect(await h.run(['fixtures', 'flow.json', '--base-url', BASE, '--live'])).toBe(1);
    // Only the check of the sandbox's route goes out, with no credential (review round 2, C2-2).
    expect(h.http.requests.map((request) => request.url)).toEqual([`${SANDBOX_BASE_URL}/test-activity/sales/1`]);
  });

  it("checks an ask step's app and feature keys as trigger ask does, before sending it", async () => {
    for (const [params, words] of [
      [{ app: 'Acme CRM', feature: 'notify' }, 'Acme CRM'],
      [{ app: 'acme-crm', feature: 'Notify_All' }, 'Notify_All'],
      [{ app: 'acme-crm' }, 'A feature key'],
    ] as const) {
      const h = harness([]);
      h.signedIn();
      h.write('flow.json', JSON.stringify({ fixtures: [{ name: 'ask', trigger: 'ask', params }] }));
      expect(await h.run(['fixtures', 'flow.json'])).toBe(2);
      expect(h.err()).toContain(words);
      expect(h.paths()).toEqual([]);
    }
  });

  it('follows the live guard of trigger ask for each ask step', async () => {
    const sent = requestRow({ id: REQUEST, mode: 'tell', status: 'delivered' });
    const flow = JSON.stringify({
      fixtures: [
        { name: 'notify', trigger: 'ask', params: { app: 'acme-crm', feature: 'notify', wait: 0 } },
        { name: 'payout', trigger: 'ask', params: { app: 'acme-crm', feature: 'payout' } },
      ],
    });
    const h = harness(
      [
        reply(200, app([{ key: 'notify', kind: 'postConversionAction' }, { key: 'payout', kind: 'payoutMethod' }])),
        reply(202, { test: true, request: { ...sent, data: {}, answer: null, answeredByUser: null } }),
        reply(200, { requests: [requestRow({ id: REQUEST })], total: 1 }),
        reply(200, app([{ key: 'notify', kind: 'postConversionAction' }, { key: 'payout', kind: 'payoutMethod' }])),
      ],
      { edition: 'production' },
    );
    h.signedIn(live());
    h.write('flow.json', flow);
    expect(await h.run(['fixtures', 'flow.json', '--base-url', BASE, '--live', '--yes'])).toBe(1);
    // The last read is the check of the sandbox's /apps route (review round 2, C2-2).
    expect(h.paths()).toEqual(['GET /apps/acme-crm', 'POST /apps/acme-crm/features/notify/test', 'GET /apps/requests', 'GET /apps/acme-crm', 'GET /apps']);
    expect(h.err()).toContain('acme-crm › notify receives a sample request marked test in Acme (3), live.');
    expect(h.err()).toContain('acme-crm › payout is a payout method');

    const script = harness([reply(200, app([{ key: 'notify', kind: 'postConversionAction' }]))], { edition: 'production' });
    script.signedIn(live());
    script.write('flow.json', flow);
    expect(await script.run(['fixtures', 'flow.json', '--base-url', BASE, '--live'])).toBe(1);
    expect(script.paths()).toEqual(['GET /apps/acme-crm']);
    expect(script.err()).toContain('fixtures flow.json --live --yes');
  });
});

describe('what Siren sends, printed', () => {
  /** Siren's text with an escape sequence, a link and a bell in it, which must never reach the screen. */
  const sly = (text: string) => `${text}\u001b[2J\u001b]8;;https://evil.example\u0007\u009b1A`;
  /**
   * No control character is left, only the line breaks, and no line passes 80
   * columns, unless `wraps` is false: piped simulate output keeps each
   * sentence whole (review round 2, C2-8, Source 16956).
   */
  const clear = (text: string, wraps = true) => {
    expect(text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
    if (wraps) for (const line of text.split('\n')) expect([...line].length, line).toBeLessThanOrEqual(80);
  };
  const slySession = () => ({ [SANDBOX_BASE_URL]: session({ orgName: sly('Acme') }) });
  const slySale = (overrides: Record<string, unknown> = {}) =>
    transaction({
      message: sly('The transaction was recorded.'),
      collaborator: { id: 42, name: sly('Sam Lee') },
      conversions: [{ id: 1042, type: sly('transaction'), status: sly('pending'), programId: 3, programName: sly('Partner program'), collaboratorId: 42, collaboratorName: sly('Sam'), obligationId: 2210, waitsOn: null }],
      obligations: [
        { id: 2210, collaboratorId: 42, collaboratorName: sly('Sam Lee'), programId: 3, value: 750, units: 'USD', status: sly('pending'), holdReason: sly('fraud check') },
        { id: 2211, collaboratorId: 43, collaboratorName: 'Kim', programId: 4, value: 100, units: sly('pts'), status: 'pending', holdReason: null },
      ],
      waits: [{ ...wait('sent'), requestKey: sly(REQUEST), appName: sly('Acme CRM'), featureName: sly('Split the pool'), status: sly('sent') }],
      ...overrides,
    });

  it('cleans every value from Siren in trigger, simulate and fixtures', async () => {
    const h = harness([reply(201, slySale())]);
    h.signedIn(slySession());
    expect(await h.run(['trigger', 'transaction', '--wait', '0']), h.err()).toBe(0);
    // Review round 2, C2-8 (Source 16956): piped output is never wrapped, so only the control characters are checked here.
    clear(h.out(), false);
    expect(h.out()).toContain('Transaction recorded in Acme (3), sandbox');
    expect(h.out()).toMatch(/Collaborator\s+Sam Lee \(42\)/);

    const scenario = {
      actions: [{ type: 'site_visited', label: sly('visit'), event: null, created: {}, error: sly('No such key.') }],
      ledgers: {
        transactions: [{ id: 1, lineItems: [{ name: sly('Tee'), quantity: 1, value: 500, units: 'USD' }], programs: [{ programName: sly('Partner program'), baseAmount: 500, percent: 10, lines: [] }] }],
        conversions: [{ collaboratorName: sly('Sam Lee'), programName: sly('Partner program'), status: sly('pending') }],
        obligations: [{ value: 50, awardType: 'USD', collaboratorName: sly('Sam Lee'), status: 'draft', holdReason: sly('fraud check') }],
      },
      why: [{ message: sly('Sam earned.') }],
      skipped: [{ message: sly('Kim was skipped.') }],
      distributions: [],
    };
    const sim = harness([reply(200, scenario), reply(200, [{ code: 'USD', symbol: '$', scale: 2, decimalPlaces: 2, type: 'monetary', isDefault: true }])]);
    sim.signedIn(slySession());
    sim.write('flow.json', '{"actions":[]}');
    expect(await sim.run(['simulate', 'flow.json']), sim.err()).toBe(1);
    clear(sim.out(), false);
    expect(sim.out()).toContain('Partner program counted $5.00 of it');

    const steps = harness([reply(201, slySale()), reply(202, { test: true, request: { ...requestRow({ id: REQUEST, status: sly('applied') }), data: {}, answer: { note: sly('ok') }, answeredByUser: null } })]);
    steps.signedIn(slySession());
    steps.write('flow.json', JSON.stringify({ fixtures: [{ name: 'transaction', trigger: 'transaction', params: { wait: 0 } }, { name: 'ask', trigger: 'ask', params: { app: 'acme-crm', feature: 'notify', wait: 0 } }] }));
    expect(await steps.run(['fixtures', 'flow.json']), steps.err()).toBe(0);
    clear(steps.out());
    expect(steps.out()).toContain('Ran 2 fixtures in Acme (3), sandbox');
  });

  it('cleans the request in trigger ask, and the reply and error in apps test', async () => {
    const asked = { ...requestRow({ id: REQUEST, status: sly('applied') }), data: {}, answer: { reason: sly('Refunded.') }, lastError: sly('Timed out.'), answeredByUser: null };
    const h = harness([reply(202, { test: true, request: asked })]);
    h.signedIn(slySession());
    expect(await h.run(['trigger', 'ask', 'acme-crm', 'split-the-pool', '--wait', '0']), h.err()).toBe(0);
    clear(h.out());
    expect(h.out()).toMatch(/Error\s+Timed out\./);

    const ok = harness([reply(200, { delivered: true, httpStatus: 200, error: null, eventType: sly('webhook.test') })]);
    ok.signedIn(slySession());
    expect(await ok.run(['apps', 'test', 'acme-crm']), ok.err()).toBe(0);
    clear(ok.out());
    expect(ok.out()).toMatch(/Event\s+webhook\.test/);

    const failed = harness([reply(200, { delivered: false, httpStatus: 500, error: sly('Internal Server Error'), eventType: 'webhook.test' })]);
    failed.signedIn(slySession());
    expect(await failed.run(['apps', 'test', 'acme-crm'])).toBe(1);
    // A plain error is one line by design, so only its characters are checked.
    expect(failed.err()).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
    expect(failed.err()).toContain('HTTP 500: Internal Server Error');
  });
});

// Review round 1, C2: an older Siren answers a bare 404 for the test activity route.
describe('siren trigger on a Siren without test activity', () => {
  it("says this Siren doesn't have test activity yet, with no success line", async () => {
    const h = harness([reply(404, { error: { message: 'Not found.' } })]);
    h.signedIn();
    expect(await h.run(['trigger', 'transaction', '--collaborator', '42', '--program', '3', '--amount', '4999', '--currency', 'USD'])).toBe(1);
    const flat = h.err().replace(/\s+/g, ' ');
    // Review round 2, C2-2: it names the tool the Siren lacks and what makes it available.
    expect(flat).toContain("sandbox.sirenaffiliates.com doesn't have Siren's developer tools yet, which siren trigger needs. They come in a later Siren release.");
    // Review round 2, C2-2: no Siren has the tools today, so the fix names what works here, and never another Siren.
    expect(flat).toContain('Until then, a transaction on your store makes a conversion, which siren conversions list shows.');
    expect(flat).not.toContain('--base-url');
    expect(h.out()).not.toContain('recorded');
  });

  it('keeps a 404 that names a missing record in Siren\'s own words', async () => {
    const h = harness([reply(404, { error: { message: 'No collaborator 42 in this organization.', code: 'collaborator_unknown' } })]);
    h.signedIn();
    expect(await h.run(['trigger', 'transaction', '--collaborator', '42', '--program', '3', '--amount', '4999', '--currency', 'USD'])).toBe(1);
    expect(h.err()).toContain('No collaborator 42');
    expect(h.err()).not.toContain("doesn't have test activity");
  });
});

// Review round 1, C3: trigger says what it sent each app, or why it sent nothing, and --approve approves the transaction.
describe('siren trigger and the apps a program picks', () => {
  const apps = () => reply(200, [appRecord()]);
  const picks = (...types: string[]) => reply(200, { id: 3, postConversionActions: types.map((type) => ({ type })) });

  it('says no program picks the app, and names the update that picks it, keeping what the program had', async () => {
    const h = harness([reply(201, transaction()), apps(), picks('bindCollaboratorToOpportunity')]);
    h.signedIn();
    expect(await h.run(['trigger', 'transaction', '--amount', '4999', '--currency', 'USD']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['POST /test-activity', 'GET /apps', 'GET /programs/3']);
    expect(new URL(h.http.requests[2]!.url).searchParams.get('fields')).toBe('postConversionActions');
    const flat = h.out().replace(/\s+/g, ' ');
    expect(flat).toContain('Apps Acme › Tell the CRM: sent nothing. No program here picks it.');
    expect(flat).toContain(`siren programs update 3 --data '{"postConversionActions":[{"type":"bindCollaboratorToOpportunity"},{"type":"app:11"}]}'`);
    expect(flat).toContain('picks it in Partner program');
  });

  it('says the app waits for approval and names the approve command, before the refund', async () => {
    const h = harness([reply(201, transaction()), apps(), picks('app:11')]);
    h.signedIn();
    expect(await h.run(['trigger', 'transaction', '--amount', '4999', '--currency', 'USD']), h.err()).toBe(0);
    const out = h.out();
    expect(out.replace(/\s+/g, ' ')).toContain('Acme › Tell the CRM: waits for conversion 1042 to be approved.');
    expect(out.indexOf('siren conversions update 1042 -d status=approved')).toBeGreaterThan(-1);
    expect(out.indexOf('siren conversions update 1042 -d status=approved')).toBeLessThan(out.indexOf('siren trigger refund --transaction 3307'));
  });

  it('says a feature the plan leaves out sent nothing, and why', async () => {
    const locked = appRecord();
    locked.features[0] = { ...locked.features[0]!, entitled: false, requiredPlan: 'Pro' } as never;
    const h = harness([reply(201, transaction()), reply(200, [locked]), picks('app:11')]);
    h.signedIn();
    expect(await h.run(['trigger', 'transaction']), h.err()).toBe(0);
    expect(h.out().replace(/\s+/g, ' ')).toContain('Acme › Tell the CRM: sent nothing. It needs Pro.');
  });

  it('approves each conversion with --approve, reads the transaction again, and names the tell Siren sent', async () => {
    const approved = transaction({ conversions: [{ ...transaction().conversions[0]!, status: 'approved' }] });
    const tell = requestRow({ id: 'apr_aaaabbbbccccddddeeeeffff00001111', feature: 'app:11', kind: 'postConversionAction', mode: 'tell', subject: { type: 'conversion', id: '1042' }, status: 'delivered' });
    const h = harness([reply(201, transaction()), reply(200, { id: 1042, status: 'approved' }), reply(200, approved), apps(), picks('app:11'), reply(200, { requests: [tell], total: 1 })]);
    h.signedIn();
    expect(await h.run(['trigger', 'transaction', '--amount', '4999', '--currency', 'USD', '--approve']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['POST /test-activity', 'PUT /conversions/1042', 'GET /test-activity/sales/3307', 'GET /apps', 'GET /programs/3', 'GET /apps/requests']);
    expect(bodyOf(h.http.requests[1])).toEqual({ status: 'approved' });
    expect(new URL(h.http.requests[5]!.url).searchParams.get('appId')).toBe('4');
    const flat = h.out().replace(/\s+/g, ' ');
    expect(flat).toContain('1042 · transaction in Partner program · approved');
    expect(flat).toContain('Acme › Tell the CRM: told about conversion 1042 · delivered · apr_aaaabbbbccccddddeeeeffff00001111');
    expect(flat).not.toContain('status=approved');
  });

  it('refuses --approve on anything but a transaction, before anything is sent', async () => {
    const h = harness([]);
    h.signedIn();
    expect(await h.run(['trigger', 'refund', '--approve'])).toBe(2);
    expect(h.http.requests).toHaveLength(0);
  });
});

// Review round 1, C18: each refusal an empty sandbox meets names the one command that clears it.
describe('siren trigger in an empty sandbox', () => {
  const refused = (message: string, code: string) => reply(409, { error: { message, code } });

  it('names siren seed when the organization has nobody to credit', async () => {
    const h = harness([refused('This organization has no active collaborator to credit.', 'no_collaborator')]);
    h.signedIn();
    expect(await h.run(['trigger', 'transaction'])).toBe(1);
    const flat = h.err().replace(/\s+/g, ' ');
    expect(flat).toContain('This organization has no active collaborator to credit.');
    expect(flat).toContain('Make sample collaborators in every active program with siren seed and run this again.');
  });

  it('names the enrollment, with a real collaborator id, when the program has nobody', async () => {
    const h = harness([refused('Program 2 has no active collaborator to credit.', 'no_collaborator'), reply(200, { items: [{ id: 17, status: 'active' }], total: 1 })]);
    h.signedIn();
    expect(await h.run(['trigger', 'transaction', '--program', '2'])).toBe(1);
    expect(h.paths()).toEqual(['POST /test-activity', 'GET /collaborators']);
    expect(h.err().replace(/\s+/g, ' ')).toContain('Enroll someone with siren collaborator-programs create -d collaboratorId=17 -d programId=2 and run this again.');
  });

  it('names the enrollment of the collaborator given when they are not in the program', async () => {
    const h = harness([refused('Collaborator 42 is not enrolled in program 3.', 'collaborator_not_enrolled')]);
    h.signedIn();
    expect(await h.run(['trigger', 'transaction', '--collaborator', '42', '--program', '3'])).toBe(1);
    expect(h.err().replace(/\s+/g, ' ')).toContain('siren collaborator-programs create -d collaboratorId=42 -d programId=3');
  });

  it('names trigger transaction when a refund has no transaction to undo', async () => {
    const h = harness([refused('There is no transaction to refund.', 'no_sale')]);
    h.signedIn();
    expect(await h.run(['trigger', 'refund'])).toBe(1);
    expect(h.err().replace(/\s+/g, ' ')).toContain('Make one with siren trigger transaction first.');
  });
});
