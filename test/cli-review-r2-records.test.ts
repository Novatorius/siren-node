import { describe, expect, it } from 'vitest';
import { RESOURCE_COMMANDS } from '../src/cli/resources.generated';
import { runCli } from '../src/cli/run';
import { harness } from './cli-fakes';
import { reply } from './http-fakes';

/*
 * Hands-on review of the Siren CLI, round 2 (Source 16956), the record
 * commands: wiring a feature to a program (C2-4), money fields that say they
 * take the smallest unit (C2-5), and write help whose examples run and whose
 * every field says what it takes (C2-14).
 */

function signedIn(replies: Parameters<typeof harness>[0] = []) {
  const h = harness(replies);
  h.signedIn();
  return h;
}

const bodyOf = (h: ReturnType<typeof harness>) => JSON.parse(h.out()).body;

/** The first example in help, its backslash-continued lines joined, without "siren". */
function exampleOf(help: string): string {
  const lines = help.split('\n');
  const at = lines.findIndex((line) => line.startsWith('  $ siren '));
  const parts: string[] = [];
  for (let i = at; i < lines.length; i++) {
    const line = lines[i]!.trim().replace(/^\$ /, '');
    parts.push(line.replace(/ \\$/, ''));
    if (!line.endsWith(' \\')) break;
  }
  return parts.join(' ').replace(/^siren /, '');
}

describe('a list or an object field takes JSON in -d (C2-4)', () => {
  it('sends postConversionActions as a list, from JSON, from positions, and from a[]', async () => {
    const json = signedIn();
    expect(await json.run(['programs', 'update', '16', '-d', 'postConversionActions=[{"type":"app:6"}]', '--dry-run', '--json']), json.err()).toBe(0);
    expect(bodyOf(json)).toEqual({ postConversionActions: [{ type: 'app:6' }] });
    const indexed = signedIn();
    expect(await indexed.run(['programs', 'update', '16', '-d', 'postConversionActions[0][type]=app:6', '-d', 'postConversionActions[1][type]=bindCollaboratorToOpportunity', '--dry-run', '--json'])).toBe(0);
    expect(bodyOf(indexed)).toEqual({ postConversionActions: [{ type: 'app:6' }, { type: 'bindCollaboratorToOpportunity' }] });
    const appended = signedIn();
    expect(await appended.run(['programs', 'update', '16', '-d', 'transactionCompilers[]=includeLineItems', '--dry-run', '--json'])).toBe(0);
    expect(bodyOf(appended)).toEqual({ transactionCompilers: ['includeLineItems'] });
  });

  it('refuses a list field given text that is not a JSON list, before sending', async () => {
    const h = signedIn();
    expect(await h.run(['programs', 'update', '16', '-d', 'postConversionActions=app:6', '--dry-run'])).toBe(2);
    expect(h.err()).toContain('postConversionActions takes a JSON list, such as [1,2], and "app:6" isn\'t JSON.');
    expect(h.http.requests).toHaveLength(0);
  });
});

describe('write help says what every field takes, and its example runs (C2-14)', () => {
  it("builds each create's example from the fields Siren requires, and the example passes the tool's own checks", async () => {
    for (const resource of RESOURCE_COMMANDS) {
      const route = resource.ops.create;
      if (route === undefined) continue;
      const h = signedIn();
      expect(await h.run([resource.name, 'create', '--help'])).toBe(0);
      const example = exampleOf(h.out());
      // The example's words, as a shell splits them.
      const words = (example.match(/(?:[^\s']+|'[^']*')+/g) ?? []).map((word) => word.replace(/'/g, ''));
      const dry = signedIn();
      expect(await dry.run([...words, '--dry-run', '--json']), `${resource.name}: ${example}\n${dry.err()}`).toBe(0);
      const body = JSON.parse(dry.out()).body ?? {};
      for (const field of route.required ?? []) expect(body, `${resource.name} create example sends ${field}`).toHaveProperty(field);
      expect(example, resource.name).not.toMatch(/=value\b/);
    }
  });

  it('refuses a create that leaves out a required field before sending, in --dry-run too, and names it', async () => {
    const h = signedIn();
    expect(await h.run(['programs', 'create', '-d', 'status=active', '--dry-run'])).toBe(2);
    expect(h.err()).toContain("siren programs create needs name, since Siren requires it, so nothing was sent. For example: siren programs create -d 'name=Referral program' -d status=draft");
    expect(h.out()).toBe('');
    const sent = signedIn();
    expect(await sent.run(['transactions', 'create', '-d', 'bindingId=abc'])).toBe(2);
    expect(sent.err()).toContain('siren transactions create needs details');
    expect(sent.http.requests).toHaveLength(0);
  });
});

describe('the transport answers a create the tool sends whole', () => {
  it('sends the create example of programs as printed', async () => {
    const h = signedIn([reply(201, { id: 27, name: 'Referral program', status: 'inactive' })]);
    expect(await h.run(['programs', 'create', '-d', 'name=Referral program', '-d', 'status=inactive']), h.err()).toBe(0);
    expect(JSON.parse(h.http.requests[0]!.body!)).toEqual({ name: 'Referral program', status: 'inactive' });
  });
});

describe('a word where an id goes is refused before sending (C2-21)', () => {
  it('refuses conversions get abc in good words, and sends nothing', async () => {
    const h = signedIn();
    expect(await h.run(['conversions', 'get', 'abc'])).toBe(2);
    expect(h.err()).toContain('"abc" isn\'t a conversion id. Ids are whole numbers, such as 12. siren conversions list shows them.');
    expect(h.err()).not.toContain('lists the fields');
    expect(h.http.requests).toHaveLength(0);
    for (const op of ['update', 'delete']) {
      const other = signedIn();
      expect(await other.run(['programs', op, 'abc', ...(op === 'update' ? ['-d', 'name=x'] : [])])).toBe(2);
      expect(other.http.requests).toHaveLength(0);
    }
  });

  it('keeps a key that is not a number where the route names a record by one, such as a currency', async () => {
    const h = signedIn([reply(200, { currency: 'USD', method: 'paypal' })]);
    expect(await h.run(['autofulfillers', 'get', 'USD', '--json']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['GET /autofulfillers/USD']);
  });
});

const envelope = (items: unknown[]) => ({ items, total: items.length, page: 1, perPage: 10, totalPages: 1 });
const USD = [{ code: 'USD', symbol: '$', symbolPosition: 'before', scale: 2, decimalPlaces: 2, type: 'monetary', isDefault: true }];

describe('money in --json is an integer beside its currency and its text (C2-5, C2-29)', () => {
  it("adds currency beside a conversion's amount, which Siren names by obligationAwardType", async () => {
    const h = signedIn([reply(200, envelope([{ id: 5695, amount: 216, obligationAwardType: 'USD', status: 'pending' }])), reply(200, USD)]);
    expect(await h.run(['conversions', 'list', '--json']), h.err()).toBe(0);
    expect(JSON.parse(h.out()).items[0]).toEqual({ id: 5695, amount: { amount: 216, currency: 'USD', display: '$2.16' }, obligationAwardType: 'USD', status: 'pending' });
  });

  it("gives a program's fixed payout as {amount, currency, formatted}, prints it as money, and never prints an empty object", async () => {
    const program = { id: 18, name: 'Lead Generation Program', units: 'USD', incentiveTypeArgs: { payoutPerLead: '800' }, lineItemFilters: {}, createdDate: '2025-08-01 13:00:00' };
    const json = signedIn([reply(200, program), reply(200, USD)]);
    expect(await json.run(['programs', 'get', '18', '--json']), json.err()).toBe(0);
    expect(JSON.parse(json.out())).toEqual({
      id: 18,
      name: 'Lead Generation Program',
      units: 'USD',
      incentiveTypeArgs: { payoutPerLead: 800 },
      lineItemFilters: null,
      // Review round 2, C2-11: a time Siren sends without a zone is UTC, written with its offset.
      createdDate: '2025-08-01T13:00:00+00:00',
      payouts: { payoutPerLead: { amount: 800, currency: 'USD', display: '$8.00' } },
      // pkt/cli-activity-explain adds the record's page in Siren's app.
      url: expect.stringContaining('/programs/18'),
    });
    const text = signedIn([reply(200, program), reply(200, USD)]);
    expect(await text.run(['programs', 'get', '18']), text.err()).toBe(0);
    expect(text.out()).toMatch(/incentiveTypeArgs\.payoutPerLead +\$8\.00/);
  });
});

describe("a write's answer reads like the record view (C2-19, C2-11)", () => {
  const program = { id: 26, name: 'CLI fix r2', incentiveType: 'saleTransactionPercentage', status: 'inactive', units: 'USD', dateCreated: '2026-11-28 17:08:17', dateModified: '2026-11-28 17:08:17' };

  it('labels the dates and gives each its zone in a terminal, and ISO 8601 through a pipe', async () => {
    const piped = harness([reply(200, program)], { env: { TZ: 'America/New_York' } });
    piped.signedIn();
    expect(await piped.run(['programs', 'update', '26', '-d', 'status=inactive']), piped.err()).toBe(0);
    expect(piped.out()).toContain('program 26 updated in');
    expect(piped.out()).toMatch(/\n {2}created +2026-11-28T17:08:17\+00:00\n/);
    expect(piped.out()).not.toContain('dateCreated');
    expect(piped.out()).not.toContain('dateModified');
    const shown = harness([reply(200, program)], { env: { TZ: 'America/New_York' } });
    shown.signedIn();
    expect(await runCli(['programs', 'update', '26', '-d', 'status=inactive'], { ...shown.io, stdoutTty: true })).toBe(0);
    expect(shown.out().replace(/\u001b\[[\d;]*m/g, '')).toMatch(/created +Nov 28, 2026 12:08 EST/);
  });
});

/*
 * Found while checking review round 2 against PR 1254's preview: a create
 * with status=inactive answered "This program isn't ready to run yet. Finish
 * its setup" and named nothing, though Siren lists the fields it lacks. The
 * help offered only active and inactive, which both need the setup, and its
 * engagementTypes shape was a list, which Siren refuses for a program.
 */
describe('a program that is not ready to run', () => {
  it('names the fields Siren says it still needs, and the draft that needs none', async () => {
    const h = signedIn([
      reply(422, { error: { message: "This program isn't ready to run yet. Finish its setup, then try again.", context: { type: 'PROGRAM_NOT_READY', missing: ['units', 'engagementTypes', 'incentiveType'] } } }),
    ]);
    expect(await h.run(['programs', 'create', '-d', 'name=CLI fix r2', '-d', 'status=inactive'])).toBe(1);
    const said = h.err().replace(/\s+/g, ' ');
    expect(said).toContain('Siren refused the new program, since it is not ready to run.');
    expect(said).toContain('It still needs units, engagementTypes and incentiveType.');
    expect(said).toContain('or send -d status=draft, since a draft needs only a name.');
  });
});
