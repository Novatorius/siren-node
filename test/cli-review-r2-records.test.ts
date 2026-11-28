import { describe, expect, it } from 'vitest';
import { RESOURCE_COMMANDS } from '../src/cli/resources.generated';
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
    expect(h.err()).toContain("siren programs create needs name, since Siren requires it, so nothing was sent. For example: siren programs create -d 'name=Referral program' -d status=inactive");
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
