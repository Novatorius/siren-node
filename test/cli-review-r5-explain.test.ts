import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CURRENCY_SKIP_NOTE_KEY, TEST_SALE_NOTE_KEY } from '../src/cli/commands/explain';
import { runCli } from '../src/cli/run';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';

/*
 * Review round 5 (Source 17088), the explain findings: C5-1, C5-2, C5-4's
 * explain lines, C5-5's explain half, C5-6's explain lines and the nits
 * C5-n2, C5-n5 and C5-n13.
 *
 * explain-r5.json holds Siren's answers from PR 1188's preview at
 * 44793407f0, read after the review: the test transactions 7637 and 7644, whose
 * note Siren reworded in aa0154fa0d, the applied ask on 7641 and the ask a
 * person closed on 7645, with the review's three requests. The app was
 * deleted by then, so `app29` is GET /apps as the review's transcripts show
 * it. The case of an ask that needs a person is 7645's chain and request as
 * the review saw them a minute after `apps on`: app_deciding, and the ask
 * needs_attention with 0 sends.
 */
const r5 = JSON.parse(readFileSync(new URL('./fixtures/records/explain-r5.json', import.meta.url), 'utf8')) as Record<string, any>;
const r4 = JSON.parse(readFileSync(new URL('./fixtures/records/explain-r4.json', import.meta.url), 'utf8')) as Record<string, any>;
const r3 = JSON.parse(readFileSync(new URL('./fixtures/records/explain-app-decided.json', import.meta.url), 'utf8')) as Record<string, any>;
const REGISTRY = [{ code: 'USD', name: 'US Dollar', symbol: '$', symbolPosition: 'before', scale: 2, decimalPlaces: 2, type: 'monetary', isDefault: true }];
const NO_NOTES = { items: [], total: 0 };
const UAT = 'https://uat.example.com/siren/v1';
const strip = (text: string) => text.replace(/\u001b\[[\d;?]*[A-Za-z]/g, '');
const tty = (h: ReturnType<typeof harness>) => ({ ...h.io, stdoutTty: true, stderrTty: true, env: { ...h.io.env, TERM: 'xterm-256color' } });

const live = (replies: Parameters<typeof harness>[0]) => {
  const h = harness(replies, { edition: 'production', env: { TZ: 'UTC' } });
  h.signedIn({ [UAT]: session({ baseUrl: UAT, edition: 'production', orgSlug: 'uat-org' }) });
  return h;
};
const explainLive = async (transaction: number, replies: Parameters<typeof harness>[0], ...flags: string[]) => {
  const h = live(replies);
  expect(await h.run(['explain', 'transaction', String(transaction), '--base-url', UAT, ...flags]), h.err()).toBe(0);
  return h;
};
/** explain in a terminal 80 columns wide, as the review ran it. */
const explainTty = async (transaction: number, replies: Parameters<typeof harness>[0], ...flags: string[]) => {
  const h = live(replies);
  expect(await runCli(['explain', 'transaction', String(transaction), '--base-url', UAT, ...flags], tty(h)), h.err()).toBe(0);
  return strip(h.out());
};

/** 7645's ask as the review saw it after `apps on`: held for a person, and never sent. */
const ask7645 = (overrides: Record<string, unknown> = {}) => ({ ...r5.requests.requests.find((one: { id: string }) => one.id.startsWith('apr_78631cad')), status: 'needs_attention', sendCount: 0, lastError: 'The app was turned off while Siren waited on this. Turn it on, then send this again.', ...overrides });
const deciding7645 = () => ({ ...r5.chain7645, chains: r5.chain7645.chains.map((c: any) => ({ ...c, paths: c.paths.map((p: any) => ({ ...p, notCredited: 'app_deciding' })) })) });
const attentionReplies = (request = ask7645(), app: unknown[] = [r5.app29]) => [reply(200, deciding7645()), reply(200, REGISTRY), reply(200, r5.program43AsApp), reply(200, NO_NOTES), reply(200, { requests: [request] }), reply(200, app), reply(200, { data: [] })];
const testSaleReplies = () => [reply(200, r5.chain7637), reply(200, REGISTRY), reply(200, r5.notes7637), reply(200, { requests: [] }), reply(200, [])];

describe('review round 5, C5-1: explain spots a test transaction by its fields, never by its words', () => {
  it("a real transaction's note with the same words never makes it a test transaction", async () => {
    const real = structuredClone(r5.chain7644);
    real.chains[0].transactions[0].isTest = false;
    // Siren's words before aa0154fa0d, which the old match read, on a transaction that is no test.
    const notes = { items: r4.notes7621.items.map((one: object) => ({ ...one, content: 'sale_earned_nothing_not_awarded' })), total: 1 };
    const replies = () => [reply(200, real), reply(200, REGISTRY), reply(200, r5.program43AsApp), reply(200, notes), reply(200, { requests: [] }), reply(200, [r5.app29])];
    const h = await explainLive(7644, replies(), '--json');
    expect(JSON.parse(h.out()).reason).not.toBe('test_sale_asks_no_app');
    expect(JSON.parse(h.out()).noted[0].text).toContain('a test transaction asks no app');
  });
});

/** Every `text`, `renderedContent` and `lastError` in a fixture, reworded to words no match could expect. */
function reworded<T>(value: T, seed = { n: 0 }): T {
  if (Array.isArray(value)) return value.map((one) => reworded(one, seed)) as T;
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, one]) => [key, ['text', 'renderedContent', 'lastError'].includes(key) && typeof one === 'string' && one !== '' ? `Zorp ${(seed.n += 1)} quux blat.` : reworded(one, seed)]),
  ) as T;
}

describe('review round 5, C5-1: rewording every note keeps every answer', () => {
  const cases: Array<[string, number, () => Parameters<typeof harness>[0]]> = [
    ['the test transaction 7637', 7637, testSaleReplies],
    ['the test transaction 7644', 7644, () => [reply(200, r5.chain7644), reply(200, REGISTRY), reply(200, r5.program43AsApp), reply(200, r5.notes7644), reply(200, { requests: [] }), reply(200, [r5.app29])]],
    ['the r4 test transaction 7621', 7621, () => [reply(200, r4.chain7621), reply(200, REGISTRY), reply(200, { items: r4.notes7621.items.map((one: object) => ({ ...one, content: 'sale_earned_nothing_test_sale_asks_no_app' })) }), reply(200, { requests: [] }), reply(200, [])]],
    ['the ask a person closed, 7645', 7645, () => [reply(200, r5.chain7645), reply(200, REGISTRY), reply(200, r5.program43), reply(200, NO_NOTES), reply(200, r5.requests), reply(200, [])]],
    ['the ask that needs a person, 7645', 7645, () => attentionReplies()],
    ['the r4 close, 7625', 7625, () => [reply(200, r4.chain7625), reply(200, REGISTRY), reply(200, r4.program37), reply(200, NO_NOTES), reply(200, r4.requests), reply(200, [])]],
    ['the set-aside ask, 7599', 7599, () => [reply(200, r3.chain7599), reply(200, REGISTRY), reply(200, { id: 27, name: 'p', incentiveType: { id: 'app:38' }, incentiveTypeArgs: {} }), reply(200, NO_NOTES), reply(200, r3.requests), reply(200, r3.apps)]],
    ['the app deciding, 7610', 7610, () => [reply(200, r3.chain7610), reply(200, REGISTRY), reply(200, { id: 29, name: 'Apps review r4 program', units: 'USD', incentiveType: { id: 'app:38', name: 'Your apps' }, incentiveTypeArgs: { activeConversionTypes: '["sale"]' } }), reply(200, NO_NOTES), reply(200, r3.requests), reply(200, r3.apps), reply(200, { data: [] })]],
  ];

  for (const [name, transaction, replies] of cases) {
    it(`${name}: the same reason and summary with every note reworded`, async () => {
      const before = JSON.parse((await explainLive(transaction, replies(), '--json')).out());
      const after = JSON.parse((await explainLive(transaction, replies().map((one) => (one instanceof Error ? one : reply(one.status, reworded(JSON.parse(one.body))))), '--json')).out());
      expect(after.reason).toBe(before.reason);
      expect(after.summary).toBe(before.summary);
      expect(after.next).toEqual(before.next);
    });
  }
});

describe("review round 5, C5-1 and C5-n2: a closed ask reads from Siren's code, the same before and after the app is gone", () => {
  it('7645: says a person closed the request, from app_closed, and offers no resend', async () => {
    const h = await explainLive(7645, [reply(200, r5.chain7645), reply(200, REGISTRY), reply(200, r5.program43), reply(200, NO_NOTES), reply(200, r5.requests), reply(200, [])]);
    expect(h.out()).toContain("This transaction created no obligation. A person closed the app's request without an obligation.");
    expect(h.out()).not.toContain('apps resend');
    const named = await explainLive(7645, [reply(200, r5.chain7645), reply(200, REGISTRY), reply(200, r5.program43), reply(200, NO_NOTES), reply(200, r5.requests), reply(200, [r5.app29])]);
    expect(named.out()).toContain("This transaction created no obligation. A person closed CLI review r5's request without an obligation.");
  });
});

describe('review round 5, C5-4: explain prints every command whole on a line of its own', () => {
  it('the programs update line for a program that pays no transactions prints whole, under the sentence that says what it does', async () => {
    const program = { ...r5.program43AsApp, incentiveTypeArgs: { activeConversionTypes: '[]' } };
    const chain = { ...r5.chain7645, chains: r5.chain7645.chains.map((c: any) => ({ ...c, paths: c.paths.map((p: any) => ({ ...p, notCredited: 'not_awarded' })) })) };
    const out = await explainTty(7645, [reply(200, chain), reply(200, REGISTRY), reply(200, program), reply(200, NO_NOTES), reply(200, { requests: [] }), reply(200, [r5.app29])]);
    expect(out).toContain(`  Make program 43 pay transactions:\n  › siren programs update 43 -d 'incentiveTypeArgs[activeConversionTypes]=["sale"]' --base-url ${UAT} --live\n`);
  });
});

describe('review round 5, C5-5: the test transaction names the way to a transaction that asks the app', () => {
  it('7637: a real transaction on the same visit, with the opportunity as its trackingId, on its own line', async () => {
    // Review round 6, C6-n3: the fixture was read after a real transaction used 7637's visit, which the chain marks
    // engagement_used_later. Before that transaction the path is not_awarded, and that is when the command helps.
    const before = structuredClone(r5.chain7637);
    for (const c of before.chains) for (const p of c.paths) p.notCredited = 'not_awarded';
    const testSaleReplies = () => [reply(200, before), reply(200, REGISTRY), reply(200, r5.notes7637), reply(200, { requests: [] }), reply(200, [])];
    const h = await explainLive(7637, testSaleReplies());
    expect(h.out()).toContain(`  A real transaction on the same visit asks the app:\n  siren post /event/sale -d source=siren-cli -d externalId=real-transaction-7637 -d total=5.00 -d currency=USD -d trackingId=39791 --base-url ${UAT} --live\n`);
    const json = await explainLive(7637, testSaleReplies(), '--json');
    expect(JSON.parse(json.out()).next).toEqual([`siren post /event/sale -d source=siren-cli -d externalId=real-transaction-7637 -d total=5.00 -d currency=USD -d trackingId=39791 --base-url ${UAT} --live`]);
  });
});

describe('review round 5, the explain nits', () => {
  it("C5-n5: an Apps row that wraps hangs under the row's words, not under its id", async () => {
    const out = await explainTty(7645, attentionReplies());
    const at = out.split('\n').findIndex((line) => line.startsWith('  78631cad  '));
    expect(out.split('\n')[at + 1]).toMatch(/^ {12}\S/);
  });
});

describe("review round 5, C5-1: the note keys explain reads are Siren's", () => {
  /*
   * Read from the Siren checkout SIREN_CHECKOUT names, at SIREN_CHAIN_REF
   * or else origin/preview/apps, as the round 4 drift test does. Skipped
   * when SIREN_CHECKOUT is unset.
   */
  it.skipIf(process.env.SIREN_CHECKOUT === undefined)('finds each key as a constant in Siren', () => {
    const ref = process.env.SIREN_CHAIN_REF ?? 'origin/preview/apps';
    const show = (path: string) => execFileSync('git', ['-C', process.env.SIREN_CHECKOUT ?? '', 'show', `${ref}:${path}`], { encoding: 'utf8' });
    expect(show('lib/Notes/Engine/Service/Listeners/CreateNoteForSaleEarnedNothing.php')).toContain(`TEST_SALE_ASKS_NO_APP = '${TEST_SALE_NOTE_KEY}'`);
    expect(show('lib/Inbound/Service/Listeners/RegisterInboundNoteBlueprints.php')).toContain(`FOREIGN_CURRENCY_LINES_LEFT_OUT_OF_POOL = '${CURRENCY_SKIP_NOTE_KEY}'`);
  });
});
