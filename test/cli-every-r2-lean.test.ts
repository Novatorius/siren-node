import { describe, expect, it } from 'vitest';
import { SANDBOX_BASE_URL } from '../src/http';
import { runCli } from '../src/cli/run';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';
import { appRecord } from './apps-siren-answers';

/*
 * Every-command run, round 2, 2026-12-01: the record, enroller, sandbox and
 * developer-tool bugs the first round left open.
 */

const envelope = (items: unknown[]) => ({ items, total: items.length, page: 1, perPage: 10, totalPages: 1 });
const signedIn = (replies: Parameters<typeof harness>[0], options: Parameters<typeof harness>[1] = {}) => {
  const h = harness(replies, { env: { TZ: 'UTC' }, ...options });
  h.signedIn();
  return h;
};
const flat = (text: string) => text.replace(/\s+/g, ' ');
const LIVE = 'https://siren.acme.example/siren/v1';
const PR_SANDBOX = 'https://siren-pr-9-sandbox.acme.example/siren/v1';

describe('B43 and B34: seed through a pipe', () => {
  const queued = (transactions: number) => reply(202, { jobId: 'seed1', status: 'queued', transactions, collaborators: 1, months: 1 });
  const done = reply(200, { jobId: 'seed1', status: 'complete', progress: { months: 1, salesSent: 2, salesRefused: 0, conversions: 2, collaboratorsMade: 1, collaboratorsUsed: 1 } });

  it('sends the progress line to standard error, so standard output holds the result', async () => {
    const h = harness([queued(2), done]);
    h.signedIn({ [SANDBOX_BASE_URL]: session({ orgSlug: 'acme' }) });
    expect(await h.run(['seed', '--transactions', '2']), h.err()).toBe(0);
    expect(h.out()).not.toContain('Seeding acme');
    expect(h.err()).toContain('Seeding acme: 0 of 2 transactions');
    expect(h.out()).toContain('Seeded acme');
  });

  it('counts one queued transaction in the singular', async () => {
    const h = harness([queued(1)]);
    h.signedIn({ [SANDBOX_BASE_URL]: session({ orgSlug: 'acme' }) });
    expect(await h.run(['seed', '--transactions', '1', '--no-wait']), h.err()).toBe(0);
    expect(h.printed()).toContain('Queued 1 sample transaction for');
  });
});

describe('B12: answers that wrap their rows or their record', () => {
  it('lists properties from {properties, total}', async () => {
    const h = signedIn([reply(200, { properties: [{ id: 1, name: 'Shop' }, { id: 2, name: 'Blog' }], total: 2 })]);
    expect(await h.run(['properties', 'list']), h.err()).toBe(0);
    expect(h.err()).toContain('2 properties');
    expect(h.out()).toContain('Shop');
    expect(h.out()).toContain('Blog');
  });

  it("lists coupon codes from the answer's codes, never as one record", async () => {
    const h = signedIn([reply(200, { maxCodes: 50, total: 1, page: 1, perPage: 20, stores: [{ id: 'stripe@property:4' }], properties: [{ id: 4, name: 'Shop' }], codes: [{ id: 3, code: 'SPRING20', holderId: 12 }] })]);
    expect(await h.run(['coupon-codes', 'list']), h.err()).toBe(0);
    expect(h.err()).toContain('1 coupon code');
    expect(h.out()).toContain('SPRING20');
    expect(h.printed()).not.toContain('properties get');
  });

  it("lists notifications from the answer's rules", async () => {
    const h = signedIn([reply(200, { rules: [{ id: 40, name: 'Welcome', event: 'applied' }], events: [{ id: 'applied' }, { id: 'approved' }], limit: { used: 1 } })]);
    expect(await h.run(['notifications', 'list']), h.err()).toBe(0);
    expect(h.err()).toContain('1 notification');
    expect(h.out()).toContain('Welcome');
  });

  it('names a notification Siren saved as {notification}, by its id', async () => {
    const h = signedIn([reply(201, { notification: { id: 41, event: 'applied', name: 'cli-every' } })]);
    expect(await h.run(['notifications', 'create', '-d', 'event=applied', '-d', 'subject=Hi', '-d', 'body={"type":"doc"}']), h.err()).toBe(0);
    expect(h.out()).toContain('notification 41');
    expect(h.out()).not.toContain('notification.id');
  });

  it('shows a coupon from {coupon} with plain labels', async () => {
    const h = signedIn([reply(200, { coupon: { id: 2, code: 'SPRING20', holderId: 12 }, mergedFrom: null })]);
    expect(await h.run(['coupons', 'get', '2']), h.err()).toBe(0);
    expect(h.out()).not.toContain('coupon.id');
    expect(h.out()).toContain('SPRING20');
  });
});

describe('B10: one record named in words', () => {
  it('names a collaborator group without a dash on get, create and update', async () => {
    const get = signedIn([reply(200, { id: 3, name: 'VIP' })]);
    expect(await get.run(['collaborator-groups', 'get', '3']), get.err()).toBe(0);
    expect(get.out().split('\n')[0]).not.toContain('collaborator-group');
    const made = signedIn([reply(201, { id: 4, name: 'cli-every' })]);
    expect(await made.run(['collaborator-groups', 'create', '-d', 'name=cli-every', '-d', 'structure=flat']), made.err()).toBe(0);
    expect(made.out()).toContain('collaborator group 4');
    const changed = signedIn([reply(200, { id: 4, name: 'cli-every 2' })]);
    expect(await changed.run(['collaborator-groups', 'update', '4', '-d', 'name=cli-every 2']), changed.err()).toBe(0);
    expect(changed.out()).toContain('collaborator group 4');
  });
});

describe('B14: a coupon list shows its code', () => {
  it('puts the code beside the id', async () => {
    const h = signedIn([reply(200, envelope([{ id: 9, code: 'CLIEVERY', holderId: null, dateCreated: '2026-12-01 21:46:01' }]))]);
    expect(await h.run(['coupons', 'list']), h.err()).toBe(0);
    expect(h.out()).toContain('CODE');
    expect(h.out()).toContain('CLIEVERY');
  });
});

describe('B41: a transaction shows its total', () => {
  it('asks Siren for the total and currency', async () => {
    const h = signedIn([reply(200, { id: 299, status: 'complete', totalValue: 12420, currency: 'EUR', dateCreated: '2026-10-30T14:03:11+00:00' })]);
    expect(await h.run(['transactions', 'get', '299']), h.err()).toBe(0);
    const fields = new URL(h.http.requests[0]!.url).searchParams.get('fields') ?? '';
    expect(fields.split(',')).toEqual(expect.arrayContaining(['totalValue', 'currency']));
  });
});

describe('B18: a delete names what it deleted', () => {
  it('names an autofulfiller by its currency', async () => {
    const h = signedIn([reply(200, { deleted: true })]);
    expect(await h.run(['autofulfillers', 'delete', 'EUR', '--yes']), h.err()).toBe(0);
    expect(h.out()).toContain('autofulfiller EUR');
  });

  it('names an application form by its id, in words', async () => {
    const h = signedIn([reply(200, { deleted: true })]);
    expect(await h.run(['application-forms', 'delete', '5', '--yes']), h.err()).toBe(0);
    expect(h.out()).toContain('application form 5');
  });
});

describe('B11: a list Siren has no route for', () => {
  it('never names the same list again', async () => {
    const h = signedIn([reply(404, { error: 'No route was found matching the URL and request method.' })]);
    expect(await h.run(['personal-tokens', 'list'])).toBe(1);
    expect(h.err()).not.toContain('Run siren personal-tokens list');
  });
});

describe('B17 and B19: help for a create says what it takes', () => {
  it('lists the fields of move-emails, products, properties and notifications', async () => {
    const wants: Record<string, string[]> = {
      'move-emails': ['collaboratorIds'],
      products: ['propertyId', 'integration', 'platformId', 'name'],
      properties: ['name', 'siteUrl', 'kind'],
      notifications: ['event', 'subject', 'body'],
    };
    for (const [name, fields] of Object.entries(wants)) {
      const h = signedIn([]);
      expect(await h.run([name, 'create', '--help']), name).toBe(0);
      for (const field of fields) expect(h.out(), `${name} ${field}`).toContain(field);
      expect(h.out(), name).not.toContain('name=Example');
    }
  });

  it('gives credit-holds an internal currency in its example', async () => {
    const h = signedIn([]);
    expect(await h.run(['credit-holds', 'create', '--help'])).toBe(0);
    expect(h.out()).not.toContain('currency=USD');
  });
});

describe('B23: a raw delete keyed by query', () => {
  it('sends DELETE /collaborator-programs with both keys', async () => {
    const h = signedIn([reply(200, { deleted: true })]);
    expect(await h.run(['delete', '/collaborator-programs', '-d', 'collaboratorId=419', '-d', 'programId=21', '--yes']), h.err()).toBe(0);
    expect(h.http.requests[0]!.method).toBe('DELETE');
    const sent = new URL(h.http.requests[0]!.url);
    expect(sent.pathname.endsWith('/collaborator-programs')).toBe(true);
    expect(Object.fromEntries(sent.searchParams)).toEqual({ collaboratorId: '419', programId: '21' });
  });

  it('refuses a keyed delete that leaves out a key Siren requires, and sends nothing', async () => {
    const h = signedIn([]);
    expect(await h.run(['delete', '/collaborator-programs', '-d', 'collaboratorId=419', '--yes'])).toBe(2);
    expect(h.err()).toContain('programId');
    expect(h.sent()).toEqual([]);
  });

  it('still never sends DELETE /test-sales', async () => {
    const h = signedIn([]);
    expect(await h.run(['delete', '/test-sales', '--yes'])).toBe(2);
    expect(h.sent()).toEqual([]);
  });
});

describe('B24: raw writes point at help that has the answer', () => {
  it("patch's example is a route that serves PATCH", async () => {
    const h = signedIn([]);
    expect(await h.run(['patch', '--help'])).toBe(0);
    expect(h.out()).not.toContain('siren patch /programs');
  });

  it('a 405 names the methods the path serves', async () => {
    const h = signedIn([reply(405, { error: 'Method not allowed.' })]);
    expect(await h.run(['patch', '/programs/12', '-d', 'name=x'])).toBe(1);
    expect(flat(h.err())).toContain('PUT');
    expect(h.err()).not.toContain('siren patch --help');
  });

  it("a raw post Siren refuses field by field points at the record command's help", async () => {
    const h = signedIn([reply(400, { error: { message: 'Validation failed.', code: 'VALIDATION_FAILED', context: { type: 'VALIDATION_FAILED', failedValidations: [{ field: 'name', message: 'name is required.', type: 'REQUIRED' }] } } })]);
    expect(await h.run(['post', '/programs', '-d', 'description=x'])).toBe(1);
    expect(h.err()).toContain('siren programs create --help');
  });

  it("a refused raw post points at the record command's help", async () => {
    const h = signedIn([reply(400, { error: 'A program needs a name.' })]);
    expect(await h.run(['post', '/programs', '-d', 'status=draft'])).toBe(1);
    expect(h.err()).toContain('siren programs create --help');
  });
});

describe('B28 and B40: refusals that point somewhere real', () => {
  it('condition-sets create names its fix as a whole sentence', async () => {
    const h = signedIn([reply(422, { error: 'Fix the conditions.', problems: { 'conditions.0': 'Pick a condition.' } })]);
    h.write('set.json', JSON.stringify({ name: 'cli-every', conditions: [{}] }));
    expect(await h.run(['condition-sets', 'create', 'set.json'])).toBe(1);
    expect(h.err()).not.toContain('conditions says what it takes');
  });

  it('a 404 says to check the id, never to fix what it names', async () => {
    const h = signedIn([reply(404, { error: "This condition set doesn't exist in your organization." })]);
    expect(await h.run(['condition-sets', 'get', '9999'])).toBe(1);
    expect(h.err()).not.toContain('Fix what it names');
  });
});

describe('B29 and B30: enrollers', () => {
  it('enrollers activate sets the status with PUT', async () => {
    const h = signedIn([reply(200, { id: 4, name: 'cli-every', status: 'active', enabled: true })]);
    expect(await h.run(['enrollers', 'activate', '4']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['PUT /enrollers/4']);
    expect(JSON.parse(String(h.http.requests[0]!.body))).toEqual({ status: 'active' });
    expect(h.out()).toContain('Enroller 4');
    expect(h.out()).toContain('active');
  });

  it('a run on a draft names enrollers activate', async () => {
    const h = signedIn([reply(422, { error: 'Set this enroller to Active before you run it.' })]);
    expect(await h.run(['enrollers', 'run', '3'])).toBe(1);
    expect(h.err()).toContain('siren enrollers activate 3');
  });

  it('says no one matches, never "About 0 people"', async () => {
    const h = signedIn([reply(200, { matching: 0, willMove: 0, renews: 0, alreadyThere: 0, capped: false, liveJobId: null, waitsForCheck: false, waiting: null, message: 'About 0 people match now, and none of them would move. They are already where this enroller puts them.' })]);
    expect(await h.run(['enrollers', 'run', '2'])).toBe(1);
    expect(h.err()).not.toContain('About 0 people');
    expect(h.err()).toContain('No one matches');
  });
});

describe('B32: sandbox commands never send a person in a loop', () => {
  it('on a live Siren, names the sandbox session the person has', async () => {
    const h = harness([], { edition: 'production', env: { SIREN_BASE_URL: LIVE } });
    h.signedIn({ [LIVE]: session({ edition: 'production', baseUrl: LIVE }), [PR_SANDBOX]: session({ edition: 'sandbox', baseUrl: PR_SANDBOX }) });
    expect(await h.run(['sandbox', 'list'])).toBe(1);
    expect(flat(h.err())).toContain('--base-url siren-pr-9-sandbox.acme.example');
  });

  it('with no session on the sandbox, never offers the live one back', async () => {
    const h = harness([]);
    h.signedIn({ [LIVE]: session({ edition: 'production', baseUrl: LIVE }) });
    expect(await h.run(['sandbox', 'list', '--sandbox'])).toBe(1);
    expect(h.err()).not.toContain('--live');
  });
});

describe('B39: inbox times name their zone', () => {
  it('heads the sent column with the zone', async () => {
    const h = harness([reply(200, { emails: [{ id: 7, createdAt: '2026-12-01T22:15:00+00:00', recipients: ['ana@example.com'], subject: 'Welcome' }], total: 1 })]);
    h.signedIn({ [SANDBOX_BASE_URL]: session({ orgSlug: 'acme' }) });
    expect(await runCli(['sandbox', 'inbox'], { ...h.io, stdoutTty: true, env: { ...h.io.env, TERM: 'xterm-256color', TZ: 'UTC' } }), h.err()).toBe(0);
    expect(h.out()).toContain('SENT (UTC)');
    expect(h.out()).not.toContain('2026-12-01 22:15');
  });
});

describe('B39: logs tail says which zone its clock times are in', () => {
  it('names the zone in its first report', async () => {
    const h = signedIn([reply(200, { entries: [], nextCursor: 'c1', nextPollMs: 1000 })], { onSleep: (_count, abort) => abort() });
    await h.run(['logs', 'tail']);
    expect(flat(h.out())).toMatch(/Times +\S+, this machine's clock/);
  });
});

describe("B7: an ask's data shows its money as money", () => {
  it('reads an obligation of 2235 USD as $22.35', async () => {
    const data = { obligation: { value: 2235, units: 'USD', currency: 'USD' }, program: { id: 5, name: 'Spring Promo' } };
    const request = { id: 'apr_0123456789abcdef0123456789abcdef', appId: 4, feature: 'app:11', kind: 'incentiveType', mode: 'ask', subject: { type: 'reward', id: '29:5:t23' }, status: 'pending', sendCount: 1, answer: null, answeredBy: null, answeredAt: null, answeredByUser: null, createdAt: '2026-11-29T03:12:25+00:00', data };
    const h = harness([reply(200, request), reply(200, [appRecord()]), reply(200, [])]);
    h.signedIn();
    expect(await h.run(['apps', 'requests', request.id]), h.err()).toBe(0);
    const shown = h.out().slice(h.out().indexOf('DATA'));
    expect(shown).toMatch(/obligation +value \$22\.35\n/);
    expect(shown).not.toContain('2235');
  });
});
