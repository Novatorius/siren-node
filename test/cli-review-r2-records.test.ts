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

  it('shows the shape of a pick in FIELDS, with an example and the command that lists the choices', async () => {
    const h = signedIn();
    expect(await h.run(['programs', 'update', '--help'])).toBe(0);
    const help = h.out().replace(/\s+/g, ' ');
    expect(help).toContain('postConversionActions= A JSON list of the post-conversion actions the program runs, each {"type":"<id>"}, such as [{"type":"app:6"}]. A save replaces the whole list, so name every action to keep. siren get /programs/post-conversion-action-types lists them.');
  });
});

describe('every money field says it takes the smallest unit (C2-5)', () => {
  it('says so for the fixed payouts on programs create and update', async () => {
    for (const op of ['create', 'update']) {
      const h = signedIn();
      expect(await h.run(['programs', op, '--help'])).toBe(0);
      const help = h.out().replace(/\s+/g, ' ');
      for (const field of ['payoutPerTransaction', 'payoutPerProduct', 'payoutPerLead']) {
        expect(help, `${op} ${field}`).toMatch(new RegExp(`incentiveTypeArgs\\[${field}\\]= The fixed payout for each [a-z ]+, a whole number in the currency's smallest unit: 5000 is \\$50\\.00, in the program's units\\.`));
      }
    }
  });
});

describe('write help says what every field takes, and its example runs (C2-14)', () => {
  it('gives every field of every write a type, its values or its shape', async () => {
    for (const resource of RESOURCE_COMMANDS) {
      for (const op of ['create', 'update'] as const) {
        if (resource.ops[op] === undefined) continue;
        const h = signedIn();
        expect(await h.run([resource.name, op, '--help'])).toBe(0);
        expect(h.out(), `${resource.name} ${op}`).not.toContain('Any value Siren takes');
        expect(h.out(), `${resource.name} ${op}`).not.toMatch(/= +Required\./);
      }
    }
  });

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

  it('lists the fields coupons create takes, though Siren leaves its body open', async () => {
    const h = signedIn();
    expect(await h.run(['coupons', 'create', '--help'])).toBe(0);
    expect(h.out()).toContain('FIELDS');
    expect(h.out()).toMatch(/code= +Text, the coupon code, up to 50 characters\. Required\./);
    expect(exampleOf(h.out())).toBe('coupons create -d code=SPRING20 -d integration=woocommerce -d propertyId=1');
  });

  it('breaks a long example between shell words with a backslash, within 80 columns', async () => {
    const h = signedIn();
    expect(await h.run(['distributors', 'create', '--help'])).toBe(0);
    const lines = h.out().split('\n');
    const at = lines.findIndex((line) => line.startsWith('  $ siren distributors create'));
    expect(lines[at]).toMatch(/ \\$/);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(80);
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

describe('an operation typo names the one it was near (C2-22)', () => {
  it('asks "Did you mean siren collaborators list?" for lsit', async () => {
    const h = signedIn();
    expect(await h.run(['collaborators', 'lsit'])).toBe(2);
    expect(h.err()).toContain('siren collaborators has no lsit. It has list, get, create, update, delete and bulk. Did you mean siren collaborators list?');
  });
});

const envelope = (items: unknown[]) => ({ items, total: items.length, page: 1, perPage: 10, totalPages: 1 });
const USD = [{ code: 'USD', symbol: '$', symbolPosition: 'before', scale: 2, decimalPlaces: 2, type: 'monetary', isDefault: true }];

describe('piped rows and --json carry every id (C2-3)', () => {
  it("asks Siren for a conversion's collaboratorId and prints it before the name, with the program's id too", async () => {
    const row = { id: 5695, collaboratorId: 174, collaboratorName: 'Ana Ferreira', amount: 216, obligationAwardType: 'USD', status: 'pending', programId: 11, programName: 'Standard Affiliate', dateCreated: '2026-11-28T16:33:10+00:00' };
    const h = signedIn([reply(200, envelope([row])), reply(200, USD)]);
    expect(await h.run(['conversions', 'list']), h.err()).toBe(0);
    expect(new URL(h.http.requests[0]!.url).searchParams.get('fields')?.split(',')).toContain('collaboratorId');
    expect(h.out()).toBe(['ID\tSTATUS\tREWARD\tCOLLABORATOR ID\tCOLLABORATOR\tPROGRAM ID\tPROGRAM\tCREATED', '5695\tpending\t$2.16 USD\t174\tAna Ferreira\t11\tStandard Affiliate\t2026-11-28T16:33:10+00:00', ''].join('\n'));
  });
});

describe('money in --json is an integer beside its currency and its text (C2-5, C2-29)', () => {
  it("adds currency beside a conversion's amount, which Siren names by obligationAwardType", async () => {
    const h = signedIn([reply(200, envelope([{ id: 5695, amount: 216, obligationAwardType: 'USD', status: 'pending' }])), reply(200, USD)]);
    expect(await h.run(['conversions', 'list', '--json']), h.err()).toBe(0);
    expect(JSON.parse(h.out()).items[0]).toEqual({ id: 5695, amount: 216, amountFormatted: '$2.16 USD', currency: 'USD', obligationAwardType: 'USD', status: 'pending' });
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
      payouts: { payoutPerLead: { amount: 800, currency: 'USD', formatted: '$8.00 USD' } },
      // pkt/cli-activity-explain adds the record's page in Siren's app.
      url: expect.stringContaining('/programs/18'),
    });
    const text = signedIn([reply(200, program), reply(200, USD)]);
    expect(await text.run(['programs', 'get', '18']), text.err()).toBe(0);
    expect(text.out()).toMatch(/incentiveTypeArgs\.payoutPerLead +\$8\.00 USD/);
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

describe('a single Next step carries no number (C2-18)', () => {
  it('names siren programs list alone after siren resources', async () => {
    const h = signedIn();
    expect(await h.run(['resources'])).toBe(0);
    expect(h.err()).toContain('Next\n  siren programs list\n');
  });
});

describe('a terminal shows related records by name alone (C2-3)', () => {
  it('keeps the date within 80 columns, where a pipe adds every related record and its id', async () => {
    const row = { id: 5695, collaboratorId: 174, collaboratorName: 'Ana Ferreira', amount: 216, obligationAwardType: 'USD', status: 'pending', programId: 11, programName: 'Standard Affiliate', dateCreated: '2026-11-28T16:33:10+00:00' };
    const h = signedIn([reply(200, envelope([row])), reply(200, USD)]);
    expect(await runCli(['conversions', 'list'], { ...h.io, stdoutTty: true, env: { ...h.io.env, TZ: 'UTC' } })).toBe(0);
    const shown = h.out().replace(/\u001b\[[\d;]*m/g, '');
    // Review round 4, C4-n18: the program shows too, since each column counts as wide as it prints.
    expect(shown).toMatch(/ID +STATUS +REWARD +COLLABORATOR +PROGRAM +CREATED \(UTC\)/);
    expect(shown).not.toContain('COLLABORATOR ID');
    for (const line of shown.split('\n')) expect(line.length).toBeLessThanOrEqual(80);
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

  it('says a program takes engagementTypes as an object keyed by type, and a distributor as a list', async () => {
    const programs = signedIn();
    expect(await programs.run(['programs', 'create', '--help'])).toBe(0);
    expect(programs.out().replace(/\s+/g, ' ')).toContain('{"referredSiteVisit": {"calculationType": "fixed", "calculationArgs": {"value": 100}}}');
    expect(programs.out()).toMatch(/status= +One of active, inactive or draft\./);
    const distributors = signedIn();
    expect(await distributors.run(['distributors', 'create', '--help'])).toBe(0);
    expect(distributors.out().replace(/\s+/g, ' ')).toContain('[{"type": "referredSiteVisit", "calculationType": "fixed", "calculationArgs": {"value": 100}}]');
  });
});
