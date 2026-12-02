import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SANDBOX_BASE_URL } from '../src/http';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';

/*
 * Review round 3 (Source 17073), C3-1, the blocker: explain said no app was
 * asked about a transaction whose obligation an app decides. The chains are Siren's
 * real answers from PR 1188's preview for the review's transactions 7605, 7578,
 * 7582 and 7599, and 7610, which waits on its app. The asks are the ones GET
 * /apps/requests held for them.
 */
const real = JSON.parse(readFileSync(new URL('./fixtures/records/explain-app-decided.json', import.meta.url), 'utf8')) as Record<string, any>;
const REGISTRY = [{ code: 'USD', name: 'US Dollar', symbol: '$', symbolPosition: 'before', scale: 2, decimalPlaces: 2, type: 'monetary', isDefault: true }];
const signedIn = (replies: Parameters<typeof harness>[0]) => {
  const h = harness(replies, { env: { TZ: 'UTC' } });
  h.signedIn({ [SANDBOX_BASE_URL]: session({ orgSlug: 'uat-org' }) });
  return h;
};
const NO_NOTES = { items: [], total: 0 };
/** The app the review made, which decided program 31's obligations through its feature pays (app:47). */
const REVIEW_APP = { id: 21, key: 'cli-review-r3', name: 'CLI review r3', status: 'active', waitingSales: 0, features: [{ id: 47, ref: 'app:47', key: 'pays', kind: 'incentiveType', name: 'Pays', status: 'active' }] };
/** A program whose obligations an app decides, as GET /programs/{id} answers it. */
const program = (id: number, name: string) => ({ id, name, units: 'USD', incentiveType: { id: 'app:47', name: 'Your apps' }, incentiveTypeArgs: [] });
const run = async (transaction: number, replies: Parameters<typeof harness>[0], json = false) => {
  const h = signedIn(replies);
  expect(await h.run(['explain', 'transaction', String(transaction), ...(json ? ['--json'] : [])]), h.err()).toBe(0);
  return h;
};

describe('review round 3, C3-1: explain on a transaction an app decides', () => {
  it('7610: says the app decides the obligation and Siren waits, names the app, and lists the ask about the transaction', async () => {
    const replies = () => [reply(200, real.chain7610), reply(200, REGISTRY), reply(200, { ...program(29, 'Apps review r4 program'), incentiveType: { id: 'app:38', name: 'Your apps' } }), reply(200, NO_NOTES), reply(200, real.requests), reply(200, real.apps)];
    const h = await run(7610, replies());
    expect(h.paths()).toEqual(['GET /notes/chain', 'GET /registries/currencies', 'GET /programs/29', 'GET /notes', 'GET /apps/requests', 'GET /apps', 'GET /apps/award-waits', 'GET /apps/requests/apr_707ed9e0a99ed2082e77e681c54d5898']);
    // Review round 6, C6-2: the ask is open, so explain reads its sends. This fake answers that read with GET /apps again, so the list's words stand.
    const out = h.out();
    expect(out).toContain("  Apps review r4 decides this transaction's obligation. Siren asked it and waits for its answer.\n");
    // Review round 5, C5-6: the summary says the app decides, so the rule line and the step don't say it again. --json keeps the rule.
    expect(out).not.toContain('pays what Apps review r4 decides');
    expect(out).toContain("Apps review r4 decides this transaction's obligation");
    expect(out).toContain('707ed9e0  apps-review-r4 · pay (app:38) · ask · waiting · about transaction 7610');
    expect(out).not.toContain('sent no app');
    expect(out).not.toContain('no engagement won it');
    expect(out).not.toContain(', lost');
    const json = JSON.parse((await run(7610, replies(), true)).out());
    expect(json.reason).toBe('app_deciding');
    expect(json.rules[0].text).toBe('Apps review r4 program (program 29) pays what Apps review r4 decides, through feature pay (app:38).');
    expect(json.requests).toEqual([expect.objectContaining({ id: 'apr_707ed9e0a99ed2082e77e681c54d5898', app: 'apps-review-r4', appName: 'Apps review r4', featureKey: 'pay', status: 'sent', state: 'waiting', saleId: 7610, programId: 29 })]);
  });

  it('7582: says the app gave the transaction nothing, in its generic words when the app is gone', async () => {
    const h = await run(7582, [reply(200, real.chain7582), reply(200, REGISTRY), reply(404, { error: { message: 'No record found with that ID.' } }), reply(200, NO_NOTES), reply(200, real.requests), reply(200, real.apps)]);
    // Review round 6, C6-1: Siren's answer says user:1 answered 7d3e9277 by hand, with no send, so the app gave nothing only in the old words.
    expect(real.requests.requests.find((one: { id: string }) => one.id.startsWith('apr_7d3e9277')).answeredBy).toBe('user:1');
    expect(h.out()).toContain("  This transaction created no obligation. A person answered the app's request by hand with no obligation.\n");
    expect(h.out()).toContain('7d3e9277  a deleted app · app:25 · ask · applied · about transaction 7582');
    expect(h.out()).not.toContain('sent no app');
  });

  it('7578 and 7599: say Siren stopped waiting for the app and set the transaction aside', async () => {
    for (const transaction of [7578, 7599] as const) {
      const h = await run(transaction, [reply(200, real[`chain${transaction}`]), reply(200, REGISTRY), reply(404, { error: { message: 'No record found with that ID.' } }), reply(200, NO_NOTES), reply(200, real.requests), reply(200, real.apps)]);
      // Review round 5, C5-1: the code says Siren set the transaction aside, and the tool reads no name out of the request's note.
      // PR 1188's head gives a person's close its own code, app_closed.
      expect(h.out(), String(transaction)).toContain("  This transaction created no obligation. Siren stopped waiting for the app that decides this program's obligations, so it set the transaction aside.\n");
      expect(h.out(), String(transaction)).toMatch(new RegExp(`· ask · (applied|dropped) · about transaction ${transaction}`));
      expect(h.out(), String(transaction)).not.toContain('sent no app');
    }
  });

  it('7605: after the app paid, names the app on the rule line and lists the ask that set the obligation', async () => {
    const h = await run(7605, [reply(200, real.chain7605), reply(200, REGISTRY), reply(200, program(31, 'CLI review r3')), reply(200, NO_NOTES), reply(200, real.requests), reply(200, [...real.apps, REVIEW_APP])]);
    // Review round 4, C4-4: the rule line names the ask that set the obligation, not today's rule.
    expect(h.out()).toContain('  CLI review r3 decided $3.00 for CLI review r3 (program 31) in request db1bcb75.\n');
    expect(h.out()).not.toContain('Your apps');
    expect(h.out()).toContain('db1bcb75  cli-review-r3 · pays (app:47) · ask · applied · about transaction 7605');
    expect(h.out()).not.toContain('sent no app');
  });
});

describe('review round 3, the explain findings beside C3-1', () => {
  const note = { id: 13595, renderedContent: "Siren awarded nothing for transaction ($5.00). It is a test transaction, and a test transaction asks no app, so the app that decides this program's obligations decided nothing for it. A real transaction asks the app.", creationSource: 'transaction' };
  const testSale = () => [reply(200, real.chain7604), reply(200, REGISTRY), reply(200, { items: [note], total: 1 }), reply(200, { requests: [] }), reply(200, [])];

  it("C3-12 and C3-n12: a test transaction's sentence prints once, and its engagement isn't called lost", async () => {
    const h = signedIn(testSale());
    expect(await h.run(['explain', 'transaction', '7604', '--chain']), h.err()).toBe(0);
    // Review round 5, C5-1: the summary says it in the tool's words, and Siren's note, named by the chain's reason, isn't printed.
    expect(h.out()).not.toContain('a test transaction asks no app');
    expect(h.out().match(/This test transaction created no obligation/g)).toHaveLength(1);
    expect(h.out()).not.toMatch(/engagement\s+41623.*lost/);
  });

  it("C3-n13: a test transaction's currency comes from its text when Siren's code is empty", async () => {
    const h = signedIn(testSale());
    expect(await h.run(['explain', 'transaction', '7604', '--json']), h.err()).toBe(0);
    expect(JSON.parse(h.out()).transaction).toMatchObject({ amount: { amount: 500, currency: 'USD', display: '$5.00' } });
  });

  it('C3-n25: a missing id keeps the word the person typed', async () => {
    const h = signedIn([]);
    expect(await h.run(['explain', 'transaction'])).toBe(2);
    expect(h.err()).toContain('Name the transaction by its id, such as siren explain transaction 1.');
  });

  it('C3-12: explain --help opens with one line', async () => {
    const h = signedIn([]);
    expect(await h.run(['explain', '--help'])).toBe(0);
    const [summary, next] = h.out().split('\n');
    expect(summary).toContain('Say why a transaction, conversion or obligation');
    expect(summary).toBe('Say why a transaction, conversion or obligation had its outcome.');
    expect(next).toBe('');
  });
});
