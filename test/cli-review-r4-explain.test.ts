import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { KNOWN_EMPTY_SALE, KNOWN_NOT_CREDITED, NOT_CREDITED, conversionTypes } from '../src/cli/commands/explain';
import { SANDBOX_BASE_URL } from '../src/http';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';

/*
 * Review round 4 (Source 17082), the explain findings: C4-1's explain half,
 * C4-2, C4-3, C4-4, C4-7's explain lines and the nits C4-n2, C4-n4, C4-n10
 * and C4-n13.
 *
 * explain-r4.json holds Siren's real answers from PR 1188's preview after it
 * rebuilt at 0d0e59b333, for the review's transactions: 7617 (a test transaction with no
 * engagement), 7619 and 7620 (not_awarded), 7621 (the test transaction), 7622 (the
 * obligation the app decided, approved), 7623 (app_gave_nothing, a transaction with no
 * ask of its own), and 7625 (the ask a person closed, now app_closed), with
 * the review's four requests and program 37 as it stands now, at 10%. The
 * answers carry no `*Formatted` field, which only the tool's own `get --json`
 * adds.
 *
 * The preview held no transaction whose app is off or that waits behind another
 * when these were saved, so those cases are built from Siren's code at
 * 0d0e59b333: GET /apps/award-waits?transactionId= answers `{data: [...]}`
 * with `behind` and `paused` (AppAwardAttention::toArray()), and a request
 * held while its app is off reads needs_attention with AppRequestHolds'
 * TURNED_OFF note.
 */
const real = JSON.parse(readFileSync(new URL('./fixtures/records/explain-r4.json', import.meta.url), 'utf8')) as Record<string, any>;
const r3 = JSON.parse(readFileSync(new URL('./fixtures/records/explain-app-decided.json', import.meta.url), 'utf8')) as Record<string, any>;
const REGISTRY = [{ code: 'USD', name: 'US Dollar', symbol: '$', symbolPosition: 'before', scale: 2, decimalPlaces: 2, type: 'monetary', isDefault: true }];
const NO_NOTES = { items: [], total: 0 };
const UAT = 'https://uat.example.com/siren/v1';
const GONE = { error: { message: 'No record found with that ID.' } };
/** The review's app, as GET /apps answered it before the walk deleted it. */
const R4_APP = (status = 'active') => ({ id: 25, key: 'cli-review-r4', name: 'CLI review r4', status, waitingSales: 1, features: [{ id: 61, ref: 'app:61', key: 'pays', kind: 'incentiveType', name: 'Pays', status: 'active' }, { id: 62, ref: 'app:62', key: 'audit', kind: 'postConversionAction', name: 'Audit', status: 'active' }] });
/** Program 37 as the CLI made it in the review: an app's incentive and no activeConversionTypes. */
const PROGRAM_37_AS_MADE = { id: 37, name: 'CLI review r4', status: 'active', units: 'USD', incentiveType: { id: 'app:61', name: 'Your apps' }, incentiveTypeArgs: [] };
const request = (prefix: string) => real.requests.requests.find((one: { id: string }) => one.id.startsWith(prefix));
/** A chain with every path's notCredited set to `code`. */
const withCode = (chain: any, code: string, state = 'lost') => ({ ...chain, chains: chain.chains.map((c: any) => ({ ...c, paths: c.paths.map((p: any) => ({ ...p, state, notCredited: code })) })) });

const live = (replies: Parameters<typeof harness>[0]) => {
  const h = harness(replies, { edition: 'production', env: { TZ: 'UTC' } });
  h.signedIn({ [UAT]: session({ baseUrl: UAT, edition: 'production', orgSlug: 'uat-org' }) });
  return h;
};
const sandbox = (replies: Parameters<typeof harness>[0]) => {
  const h = harness(replies, { env: { TZ: 'UTC' } });
  h.signedIn({ [SANDBOX_BASE_URL]: session({ orgSlug: 'uat-org' }) });
  return h;
};
const explainLive = async (transaction: number, replies: Parameters<typeof harness>[0], ...flags: string[]) => {
  const h = live(replies);
  expect(await h.run(['explain', 'transaction', String(transaction), '--base-url', UAT, ...flags]), h.err()).toBe(0);
  return h;
};
const flat = (text: string) => text.replace(/\s+/g, ' ');
/** "Siren asked it" and "Siren sent no app a request" never print together (C4-3). */
const neverBoth = (out: string) => expect(out.includes('Siren asked it') && out.includes('sent no app'), out).toBe(false);

describe('review round 4, C4-1: explain on a program that pays no conversion type', () => {
  const replies = (program: unknown, apps: unknown[] = [R4_APP()]) => [reply(200, real.chain7620), reply(200, REGISTRY), reply(200, program), reply(200, NO_NOTES), reply(200, { requests: [] }), reply(200, apps)];

  it('says a program that pays other conversion types pays no transactions, and keeps them in the line that sets it', async () => {
    const h = await explainLive(7620, replies({ ...PROGRAM_37_AS_MADE, incentiveTypeArgs: { activeConversionTypes: '["renewal"]' } }));
    expect(flat(h.out())).toContain("CLI review r4 (program 37) pays no transactions, so Siren didn't ask CLI review r4.");
    expect(h.out()).toContain(`\n  siren programs update 37 -d 'incentiveTypeArgs[activeConversionTypes]=["renewal","sale"]' --base-url ${UAT} --live\n`);
  });

  it("reads Siren's activeConversionTypes as a list, a JSON string of one, or nothing", () => {
    expect(conversionTypes(['sale'])).toEqual(['sale']);
    expect(conversionTypes('["sale","renewal"]')).toEqual(['sale', 'renewal']);
    expect(conversionTypes(null)).toEqual([]);
    expect(conversionTypes(undefined)).toEqual([]);
    expect(conversionTypes('not json')).toBeUndefined();
    expect(conversionTypes({ sale: true })).toBeUndefined();
  });
});

describe("review round 4, C4-2: explain knows every one of Siren's codes", () => {
  it("gives each code Siren's chain has its own words, and never the old lost sentence", async () => {
    for (const code of Object.keys(NOT_CREDITED)) {
      const h = await explainLive(7620, [reply(200, withCode(real.chain7620, code)), reply(200, REGISTRY), reply(404, GONE), reply(200, NO_NOTES), reply(200, { requests: [] }), reply(200, [])]);
      expect(flat(h.out()), code).toContain(`This transaction created no obligation. ${NOT_CREDITED[code]!.summary}`);
      expect(flat(h.out()), code).toContain(NOT_CREDITED[code]!.outcome);
      expect(h.out(), code).not.toContain('no engagement won it');
      expect(h.out(), code).not.toContain(', lost');
    }
  });

  it("names a code the tool doesn't know, and never says no engagement won", async () => {
    const h = await explainLive(7620, [reply(200, withCode(real.chain7620, 'app_rethinking')), reply(200, REGISTRY), reply(404, GONE), reply(200, NO_NOTES), reply(200, { requests: [] }), reply(200, [])], '--chain');
    expect(flat(h.out())).toContain('This transaction created no obligation. Siren gives the reason as app_rethinking.');
    expect(flat(h.out())).toContain('Siren gives the reason as app_rethinking');
    expect(h.out()).not.toContain('no engagement won it');
    expect(h.out()).not.toContain(', lost');
    const json = JSON.parse((await explainLive(7620, [reply(200, withCode(real.chain7620, 'app_rethinking')), reply(200, REGISTRY), reply(404, GONE), reply(200, NO_NOTES), reply(200, { requests: [] }), reply(200, [])], '--json')).out());
    expect(json.reason).toBe('app_rethinking');
    const empty = await explainLive(7617, [reply(200, { ...real.chain7617, emptySale: { ...real.chain7617.emptySale, reason: 'brand_new_reason' } }), reply(200, REGISTRY), reply(200, NO_NOTES), reply(200, { requests: [] }), reply(200, [])]);
    expect(flat(empty.out())).toContain('This transaction created no obligation. Siren gives the reason as brand_new_reason.');
  });

  /*
   * The round 2 drift-test pattern: run everywhere it can, and skipped when
   * SIREN_CHECKOUT is unset, since this repository holds no copy of Siren.
   * It reads the codes from Siren's source with `git show`, at
   * SIREN_CHAIN_REF or else origin/preview/apps.
   */
  it.skipIf(process.env.SIREN_CHECKOUT === undefined)("knows every code in Siren's RecordChainBuilder, for a path and for an empty transaction", () => {
    const ref = process.env.SIREN_CHAIN_REF ?? 'origin/preview/apps';
    const show = (path: string) => execFileSync('git', ['-C', process.env.SIREN_CHECKOUT ?? '', 'show', `${ref}:${path}`], { encoding: 'utf8' });
    const builder = show('lib/Notes/Service/Services/RecordChainBuilder.php');
    const ingestion = show('lib/Conversions/Core/Interfaces/SaleIngestion.php');
    const constants = (source: string, prefix: string) => new Map([...source.matchAll(/const (\w+) = '([a-z_]+)';/g)].map((m) => [`${prefix}::${m[1]}`, m[2]!]));
    const values = new Map([...constants(builder, 'self'), ...constants(ingestion, 'SaleIngestion')]);
    const used = (body: string) => [...body.matchAll(/\b(self|SaleIngestion)::((?:NOT_CREDITED|REASON|EMPTY)_\w+)/g)].map((m) => values.get(`${m[1]}::${m[2]}`)).filter((code): code is string => code !== undefined);
    // Every code whyNotCredited() answers, and every NOT_CREDITED_* constant.
    const why = builder.slice(builder.indexOf('function whyNotCredited('), builder.indexOf('function ', builder.indexOf('function whyNotCredited(') + 30));
    const pathCodes = new Set([...used(why), ...[...values].filter(([name]) => name.startsWith('self::NOT_CREDITED_')).map(([, code]) => code)]);
    expect(pathCodes.has('app_closed')).toBe(true);
    for (const code of pathCodes) expect(KNOWN_NOT_CREDITED, code).toContain(code);
    // Every reason the empty transaction's match gives.
    const at = builder.indexOf('$reason = match (true) {');
    const emptyCodes = new Set(used(builder.slice(at, builder.indexOf('};', at))));
    expect(emptyCodes.size).toBeGreaterThan(4);
    for (const code of emptyCodes) expect(KNOWN_EMPTY_SALE(), code).toContain(code);
  });
});

describe('review round 4, C4-3: explain says the app is off, or the transaction waits behind another', () => {
  const offApps = () => r3.apps.map((app: { key: string }) => (app.key === 'apps-review-r4' ? { ...app, status: 'inactive' } : app));
  const program29 = { id: 29, name: 'Apps review r4 program', units: 'USD', incentiveType: { id: 'app:38', name: 'Your apps' }, incentiveTypeArgs: { activeConversionTypes: '["sale"]' } };
  const paused = (reason: 'off' | 'archived') => ({ data: [{ id: 7, status: 'waiting', transactionId: 7610, programId: 29, behind: null, paused: { reason, appName: 'Apps review r4', featureName: 'Pay' } }] });

  it('7610 while its app is off: says the request is held and the wait paused, with the line that turns it on', async () => {
    const h = await explainLive(7610, [reply(200, r3.chain7610), reply(200, REGISTRY), reply(200, program29), reply(200, NO_NOTES), reply(200, r3.requests), reply(200, offApps()), reply(200, paused('off'))]);
    // Review round 6, C6-2: explain reads the open ask's sends after the waits.
    expect(h.paths()).toContain('GET /apps/award-waits');
    const out = flat(h.out());
    expect(out).toContain("Apps review r4 decides this transaction's obligation, but it is off. Siren holds its request, and the transaction's wait is paused while it's off.");
    // Review round 5, C5-4: the command prints whole on its own line.
    expect(h.out()).toContain(`  Turn it on:\n  siren apps on apps-review-r4 --base-url ${UAT} --live\n`);
    // Review round 5, C5-6: the step doesn't say again what the summary says.
    expect(out).toContain('app_deciding');
    expect(out).not.toContain('held while');
    expect(out).not.toContain('waits for its answer');
    neverBoth(h.out());
  });

  const behindChain = withCode(real.chain7623, 'app_deciding');
  const open7622 = { requests: [{ ...request('apr_182d1e9d'), appId: 25, status: 'sent' }] };

  it("7623 behind 7622 on a Siren without the route: reads the open ask on the same visit, and says the app is off when it is", async () => {
    const h = await explainLive(7623, [reply(200, behindChain), reply(200, REGISTRY), reply(200, PROGRAM_37_AS_MADE), reply(200, NO_NOTES), reply(200, open7622), reply(200, [R4_APP()]), reply(404, GONE)]);
    expect(flat(h.out())).toContain("Siren asks it once transaction 7622 is settled.");
    neverBoth(h.out());
    const off = await explainLive(7623, [reply(200, behindChain), reply(200, REGISTRY), reply(200, PROGRAM_37_AS_MADE), reply(200, NO_NOTES), reply(200, open7622), reply(200, [R4_APP('inactive')]), reply(404, GONE)]);
    expect(flat(off.out())).toContain("CLI review r4 decides this transaction's obligation, but it is off. Siren asks it once transaction 7622 is settled, and the transaction's wait is paused while it's off.");
    expect(off.out()).not.toContain('sent no app');
  });

  it('7623 after the app gave it nothing: lists the ask it shared with 7622, never that no app was asked', async () => {
    const h = await explainLive(7623, [reply(200, real.chain7623), reply(200, REGISTRY), reply(200, PROGRAM_37_AS_MADE), reply(200, NO_NOTES), reply(200, { requests: [{ ...request('apr_182d1e9d'), appId: 25 }] }), reply(200, [R4_APP()])]);
    const out = flat(h.out());
    expect(out).toContain("This transaction created no obligation. CLI review r4, which decides this program's obligations, gave it nothing.");
    expect(out).toContain('182d1e9d cli-review-r4 · pays (app:61) · ask · applied · about transaction 7622');
    expect(out).not.toContain('sent no app');
  });
});

describe("review round 4, C4-4: the rule line never contradicts the obligation", () => {
  it('7622: names the ask that decided $3.00, not 10% of $20.00', async () => {
    const h = await explainLive(7622, [reply(200, real.chain7622), reply(200, REGISTRY), reply(200, real.program37), reply(200, NO_NOTES), reply(200, { requests: real.requests.requests.map((one: object) => ({ ...one, appId: 25 })) }), reply(200, [R4_APP()])]);
    const out = flat(h.out());
    expect(out).toContain('CLI review r4 decided $3.00 for CLI review r4 (program 37) in request 182d1e9d.');
    expect(out).not.toContain('$2.00');
    expect(out).not.toContain('10%');
  });

  it("names the obligation, with no sum, when the program pays another amount now and no ask decided it", async () => {
    const h = await explainLive(7622, [reply(200, real.chain7622), reply(200, REGISTRY), reply(200, real.program37), reply(200, NO_NOTES), reply(200, { requests: [] }), reply(200, [])]);
    expect(flat(h.out())).toContain("CLI review r4 (program 37) pays 10% of each transaction now. This transaction's obligation is $3.00.");
    expect(h.out()).not.toContain('$2.00');
  });

  it('7625: works out no amount for a transaction that earned nothing, and says the app had its obligation', async () => {
    const h = await explainLive(7625, [reply(200, real.chain7625), reply(200, REGISTRY), reply(200, real.program37), reply(200, NO_NOTES), reply(200, real.requests), reply(200, [])]);
    expect(h.out()).not.toContain('$4.00');
    expect(flat(h.out())).toContain("CLI review r4 (program 37) left this transaction's obligation to an app, through app:61. It pays 10% of each transaction now.");
  });
});

describe('review round 4, C4-7 and the nits: shorter explain output', () => {
  it('C4-n10: an id Siren has none of keeps the word transaction', async () => {
    const h = sandbox([reply(404, { error: { message: 'No record found with that ID.' } })]);
    expect(await h.run(['explain', 'transaction', '999999'])).toBe(1);
    expect(flat(h.err())).toContain('Siren has no transaction 999999 in uat-org.');
    expect(flat(h.err())).not.toContain('sale 999999');
    expect(flat(h.err())).toContain('siren transactions list');
  });
});
