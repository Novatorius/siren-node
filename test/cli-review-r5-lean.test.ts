import { describe, expect, it } from 'vitest';
import { harness, session } from './cli-fakes';
import { runCli } from '../src/cli/run';
import { appRecord } from './apps-siren-answers';
import { reply } from './http-fakes';
import { emptyOrgRefusal } from '../src/cli/commands/trigger';
import { SirenError } from '../src/errors';
import { CliRefusal } from '../src/cli/targets';

/*
 * Review round 5 (Source 17088), the fixes that sit on pkt/cli-lean: the
 * in-use apps delete refusal (C5-4 and C5-6), trigger's pointer at
 * simulate (C5-4), the way to a transaction that asks an app (C5-5), the short
 * program and test transaction answers (C5-6), the nits C5-n1, n7, n8, n9, n10
 * and n12, and the places that read Siren's sentences (C5-1's ruling).
 */

const flat = (text: string) => text.replace(/\s+/g, ' ');
const strip = (text: string) => text.replace(/\u001b\[[\d;?]*[A-Za-z]/g, '');
const UAT = 'https://uat.example.com/siren/v1';
const REGISTRY = [{ code: 'USD', name: 'US Dollar', symbol: '$', symbolPosition: 'before', scale: 2, decimalPlaces: 2, type: 'monetary', isDefault: true }];

const live = (replies: Parameters<typeof harness>[0], env: Record<string, string> = {}) => {
  const h = harness(replies, { edition: 'production', env: { SIREN_BASE_URL: UAT, TZ: 'America/New_York', ...env } });
  h.signedIn({ [UAT]: session({ baseUrl: UAT, edition: 'production', orgSlug: 'uat-org' }) });
  return h;
};

/** The review's app, cli-review-r5: app:69 notifies and app:70 pays, both picked by program 43. */
function reviewApp(kinds: { pays: boolean } = { pays: true }) {
  const [notify] = appRecord().features as Array<Record<string, unknown>>;
  const used = [{ record: 'program', id: 43 }];
  return appRecord({
    status: 'active',
    features: [
      { ...notify, id: 69, ref: 'app:69', key: 'notify', kind: 'postConversionAction', uses: 1, usedBy: used },
      ...(kinds.pays ? [{ ...notify, id: 70, ref: 'app:70', key: 'pays', name: 'CLI review r5 pays', kind: 'incentiveType', uses: 1, usedBy: used }] : []),
    ],
  });
}

describe('review round 5, C5-4: trigger points at nothing this Siren cannot run', () => {
  const lacks = () => reply(404, { error: { message: 'Not found.' } });

  it('names a real transaction through siren post on a live Siren, and never simulate', async () => {
    const h = live([lacks()]);
    expect(await h.run(['trigger', 'transaction', '--collaborator', '491', '--program', '43', '--amount', '2000', '--currency', 'USD', '--live'])).toBe(1);
    expect(flat(h.err())).not.toContain('simulate');
    expect(flat(h.err())).toContain('siren post --help shows how to send a real transaction here, which asks your apps.');
  });

  it("reads the program from the flag or Siren's context, never from Siren's sentence", async () => {
    const run = { siren: () => ({ collaborators: { list: async () => [{ id: 17 }] } }) } as never;
    const input = { command: (words: string) => `siren ${words}` };
    // Reworded, with another program's number in the sentence: the context's programId still wins.
    const reworded = new SirenError('No one can be credited in program 9 right now.', { statusCode: 409, code: 'no_collaborator', data: { programId: 2 } });
    const refusal = (await emptyOrgRefusal(input, run, reworded, {} as never)) as CliRefusal;
    expect(refusal.parts.fix).toBe('siren collaborator-programs create -d collaboratorId=17 -d programId=2');
    // The old sentence with no context names no program, so the refusal names seed, which needs none.
    const old = new SirenError('Program 2 has no active collaborator to credit.', { statusCode: 409, code: 'no_collaborator' });
    const plain = (await emptyOrgRefusal(input, run, old, {} as never)) as CliRefusal;
    expect(plain.parts.fix).toBe('siren seed');
  });
});

describe('review round 5, C5-5: the way to a transaction that asks the app', () => {
  const answer = (message = "The transaction was recorded. Test transactions don't ask apps, so it earned nothing.") => ({ status: 'recorded', created: true, transactionId: 7637, conversions: [], message, reason: 'test_sale_asks_no_app', isTest: true });
  const chain = { chains: [{ opportunity: { id: 39791 }, transactions: [{ id: 7637, isTest: true, opportunityId: 39791, amount: 500, currency: '' }] }] };

  it("answers a test transaction once, then prints the real transaction's command filled with its visit and value, keeping --live", async () => {
    const h = live([reply(201, answer()), reply(200, chain), reply(200, REGISTRY)]);
    expect(await h.run(['test-sales', 'create', '-d', 'collaboratorId=491', '-d', 'value=500', '--live']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['POST /test-sales', 'GET /notes/chain', 'GET /registries/currencies']);
    expect(h.out()).toMatch(/^test transaction 7637 recorded in /);
    for (const gone of ['saved', 'created', 'isTest', 'transactionId', 'conversions', 'recorded\n']) expect(h.out(), gone).not.toMatch(new RegExp(`^\\s+${gone}`, 'm'));
    expect(h.out()).toContain("Test transactions don't ask apps");
    const command = `siren post /event/sale -d source=siren-cli -d externalId=real-transaction-7637 -d total=5.00 -d currency=USD -d trackingId=39791 --live`;
    expect(h.err().split('\n')).toContain(`  ${command}`);
  });

  it('spots the test transaction by its reason code, so a reworded message still gets the line', async () => {
    const h = live([reply(201, answer('Siren kept this transaction as a test, and asked nobody.')), reply(200, chain), reply(200, REGISTRY)]);
    expect(await h.run(['test-sales', 'create', '-d', 'collaboratorId=491', '-d', 'value=500', '--live']), h.err()).toBe(0);
    expect(h.err()).toContain('-d trackingId=39791 --live');
    // A transaction whose reason is another code gets no line, whatever its message says.
    const other = live([reply(201, { ...answer('Test transactions don\'t ask apps, so it earned nothing.'), reason: 'not_awarded' })]);
    expect(await other.run(['test-sales', 'create', '-d', 'collaboratorId=491', '-d', 'value=500', '--live']), other.err()).toBe(0);
    expect(other.paths()).toEqual(['POST /test-sales']);
    expect(other.err()).not.toContain('/event/sale');
  });

  it("prints no line when the visit can't be read, so no line holds a placeholder", async () => {
    const h = live([reply(201, answer()), reply(404, { error: { message: 'Not found.' } })]);
    expect(await h.run(['test-sales', 'create', '-d', 'collaboratorId=491', '-d', 'value=500', '--live']), h.err()).toBe(0);
    expect(h.err()).not.toContain('/event/sale');
    expect(h.err()).not.toContain('…');
  });
});

describe('review round 5, C5-6: the program writes are short', () => {
  const create = ['programs', 'create', '-d', 'name=CLI review r5', '-d', 'status=active', '-d', 'units=USD', '-d', 'incentiveType=app:70', '-d', 'incentiveResolverType=newestBindingWins', '--live'];
  const apps = [reviewApp()];

  it('fills the types in one line under 100 columns, printed only once Siren made the program', async () => {
    const made = { id: 43, name: 'CLI review r5', status: 'active', units: 'USD', dateCreated: '2026-11-29T05:55:59+00:00', incentiveType: { id: 'app:70', name: 'Your apps' }, incentiveTypeArgs: { activeConversionTypes: '["sale"]' } };
    const h = live([reply(200, apps), reply(201, made), reply(200, { postConversionActions: [] })]);
    expect(await h.run(create), h.err()).toBe(0);
    expect(h.err().trim()).toBe('Filled activeConversionTypes with ["sale","lead","renewal"] from pays (app:70).');
    expect(h.err().trim().length).toBeLessThan(100);
    // The key column holds short keys, so no row is 40 columns of key.
    expect(h.out()).toMatch(/^ {2}conversion types +sale\n/m);
    expect(h.out()).not.toContain('incentiveTypeArgs.activeConversionTypes');

    const refused = live([reply(200, apps), reply(400, { error: { message: 'Siren refused the new program, since it is not ready to run.', code: 'VALIDATION_FAILED' } })]);
    expect(await refused.run(create)).toBe(1);
    expect(refused.err()).not.toContain('Filled');
  });

  it("prints a write's dates in the person's zone in a terminal", async () => {
    const made = { id: 43, name: 'CLI review r5', status: 'active', units: 'USD', dateCreated: '2026-11-29T05:55:59+00:00', incentiveType: 'saleTransactionPercentage', incentiveTypeArgs: { transactionPercent: 10 } };
    const h = live([reply(201, made), reply(200, { postConversionActions: [] })], { TERM: 'xterm-256color' });
    expect(await runCli(['programs', 'create', '-d', 'name=CLI review r5', '-d', 'status=draft', '-d', 'incentiveType=saleTransactionPercentage', '--live'], { ...h.io, stdoutTty: true } as never), h.err()).toBe(0);
    expect(strip(h.out())).not.toContain('2026-11-29T05:55:59');
    expect(strip(h.out())).toMatch(/Nov 29, 2026|EST/);
  });

  it('C5-n7: an update that empties the list warns, as the views mark it', async () => {
    const updated = { id: 43, name: 'CLI review r5', status: 'active', incentiveType: { id: 'app:70', name: 'Your apps' } };
    const h = live([reply(200, updated), reply(200, { postConversionActions: [] }), reply(200, apps)]);
    expect(await h.run(['programs', 'update', '43', '-d', 'incentiveTypeArgs[activeConversionTypes]=[]', '--live']), h.err()).toBe(0);
    expect(flat(h.err())).toContain("Program 43 pays no conversion type yet, so Siren never asks");
    expect(flat(h.err())).toContain(`siren programs update 43 -d 'incentiveTypeArgs[activeConversionTypes]=`);
  });
});

describe('review round 5, the nits on pkt/cli-lean', () => {
  it('C5-n1: the two type lists end with their own names', async () => {
    const resolvers = harness([reply(200, { options: [{ id: 'newestBindingWins', name: 'Newest engagement wins' }] })]);
    resolvers.signedIn();
    expect(await resolvers.run(['get', '/programs/incentive-types'])).toBe(0);
    expect(resolvers.err()).toContain('1 attribution models (incentiveResolverType)');
    const incentives = harness([reply(200, { options: [{ id: 'saleTransactionPercentage', name: 'Percentage of Transaction' }] })]);
    incentives.signedIn();
    expect(await incentives.run(['get', '/incentives/types'])).toBe(0);
    expect(incentives.err()).toContain('1 incentive types (incentiveType)');
  });

  it('C5-n9: a collaborator write that names programs shows the programs it joined', async () => {
    const h = live([reply(201, { id: 491, status: 'active', email: 'cli-review-r5@example.com' }), reply(200, { id: 491, programs: [{ id: 43, name: 'CLI review r5' }] })]);
    expect(await h.run(['collaborators', 'create', '-d', 'nickname=r5', '-d', 'status=active', '-d', 'email=cli-review-r5@example.com', '-d', 'programs=[43]', '--live']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['POST /collaborators', 'GET /collaborators/491']);
    expect(h.out()).toMatch(/programs +CLI review r5 \(program 43\)/);
  });

  it('C5-n10: a list of hundreds of pages names the next page, not --all', async () => {
    const h = harness([reply(200, { items: Array.from({ length: 10 }, (_, at) => ({ id: 5686 - at, status: 'pending' })), total: 5673, page: 1, perPage: 10, totalPages: 568 })]);
    h.signedIn();
    expect(await h.run(['conversions', 'list'])).toBe(0);
    expect(h.err()).toContain('--offset 10 reads the next page.');
    expect(h.err()).not.toContain('--all');
  });
});
