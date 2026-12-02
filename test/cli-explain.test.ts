import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { rewardState } from '../src/cli/commands/explain';
import { SANDBOX_BASE_URL } from '../src/http';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';

/*
 * siren explain <type> <id>: why a transaction paid what it did, from Siren's GET
 * /notes/chain. The chains are recorded from Siren PR 1254's preview in
 * uat-org: an approved conversion whose obligation is owed (5640), a pending one
 * with a draft obligation (5514), an obligation in a payout not paid yet (5362), a
 * paid obligation (3904), a transaction no engagement claimed (7514), and a transaction three
 * programs each rewarded (7516).
 */
const recorded = JSON.parse(readFileSync(new URL('./fixtures/records/activity-and-chains.json', import.meta.url), 'utf8')) as Record<string, any>;
const REGISTRY = [
  { code: 'EUR', name: 'Euro', symbol: '€', symbolPosition: 'before', scale: 2, decimalPlaces: 2, type: 'monetary', isDefault: true },
  { code: 'USD', name: 'US Dollar', symbol: '$', symbolPosition: 'before', scale: 2, decimalPlaces: 2, type: 'monetary', isDefault: false },
  { code: 'PTS', name: 'Points', symbol: 'pts', symbolPosition: 'after', scale: 0, decimalPlaces: 0, type: 'internal', isDefault: false },
];
const APP = 'https://sandbox.sirenaffiliates.com';
const queryOf = (h: ReturnType<typeof harness>, at: number) => Object.fromEntries(new URL(h.http.requests[at]!.url).searchParams);
const signedIn = (replies: Parameters<typeof harness>[0]) => {
  const h = harness(replies, { env: { TZ: 'UTC' } });
  h.signedIn({ [SANDBOX_BASE_URL]: session({ orgSlug: 'uat-org' }) });
  return h;
};
const chain = (key: string) => [reply(200, recorded[key]), reply(200, REGISTRY)];
/** Program 16 as GET /programs/16 answers it on the preview: 18% of each transaction. */
const PROGRAM_16 = { id: 16, name: 'EU Partner Program', status: 'active', units: 'EUR', incentiveType: { id: 'saleTransactionPercentage', name: 'Percentage of Transaction' }, incentiveTypeArgs: { activeConversionTypes: '["sale","renewal"]', transactionPercent: '18' } };
/** The transaction's notes as GET /notes answers them on the preview, newest first. */
const SALE_NOTES = {
  items: [
    { id: 14334, renderedContent: 'Conversion for transaction (€109.00) in EU Partner Program approved by admin@siren-uat.local', creationSource: 'conversion' },
    // Review round 5, C5-1: the note's key and its source data, which the tool reads in place of its words.
    { id: 14302, renderedContent: 'Transaction (€109.00) is in a currency that distributor Team bonus does not pay in, so those lines were left out of its pool. Siren does not convert currencies.', creationSource: 'transaction', content: 'foreign_currency_lines_left_out_of_pool', sourceData: { transactionId: 7517, transactionName: 'transaction (€109.00)', distributorId: 6, distributorName: 'Team bonus' } },
  ],
  total: 2,
};
const REQUEST = { id: 'apr_1a2b3c4d5e6f708192a3b4c5d6e7f809', appId: 4, feature: 'app:11', kind: 'postConversionAction', mode: 'tell', subject: { type: 'conversion', id: '5640' }, status: 'delivered', sendCount: 1, answerBy: null, answeredBy: null, answeredAt: null, lastError: null, createdAt: '2026-11-26T15:24:00+00:00' };
const OTHER = { ...REQUEST, id: 'apr_ffff3c4d5e6f708192a3b4c5d6e7f809', subject: { type: 'conversion', id: '1' } };
/** Every read explain makes for conversion 5640, in the order it sends them. */
const full = () => [reply(200, recorded.chainApprovedConversion5640), reply(200, REGISTRY), reply(200, PROGRAM_16), reply(200, SALE_NOTES), reply(200, { requests: [REQUEST, OTHER] }), reply(200, [{ id: 4, key: 'acme-payouts' }])];

describe('siren explain', () => {
  it('says an approved conversion is owed and not paid, step by step, with the rule, the transaction\'s notes and the app requests it caused', async () => {
    const h = signedIn(full());
    expect(await h.run(['explain', 'conversion', '5640']), h.err()).toBe(0);
    // Review round 5, C5-1: the distributor's id comes with Siren's note, so explain reads no distributors.
    expect(h.paths()).toEqual(['GET /notes/chain', 'GET /registries/currencies', 'GET /programs/16', 'GET /notes', 'GET /apps/requests', 'GET /apps']);
    expect(queryOf(h, 0)).toEqual({ recordType: 'conversion', recordId: '5640' });
    expect(queryOf(h, 3)).toMatchObject({ sourceType: 'transaction', sourceId: '7517' });
    expect(h.out()).toContain('conversion 5640 · transaction 7517, Steinzeug Set, €109.00');
    expect(h.out()).toContain('This transaction created €19.62 in obligations for Paolo Ricci (collaborator 208).');
    expect(h.out()).toContain('ORDER\tTYPE\tID\tCOLLABORATOR ID\tCOLLABORATOR NAME\tOUTCOME\tAMOUNT\tREASON');
    expect(h.out()).toContain('3\tobligation\t5888\t208\tPaolo Ricci\tapproved\t€19.62\towed');
    expect(h.out()).toContain("Transaction (€109.00) is in a currency that distributor Team bonus (distributor 6) doesn't pay in");
    expect(h.err()).toContain('siren explain conversion 5640 --chain shows every step.');
  });

  // Review round 2, C2-30 (Source 16956): Siren writes one near-identical note per distributor, and names none by id.
  it("folds Siren's currency notes for several distributors into one line, with each distributor's id", async () => {
    const skip = (id: number, name: string, distributorId: number) => ({
      id,
      renderedContent: `Transaction (€109.00) is in a currency that distributor ${name} does not pay in, so those lines were left out of its pool. Siren does not convert currencies.`,
      creationSource: 'transaction',
      content: 'foreign_currency_lines_left_out_of_pool',
      sourceData: { transactionId: 7517, transactionName: 'transaction (€109.00)', distributorId, distributorName: name },
    });
    const notes = { items: [skip(14302, 'Team bonus', 6), skip(14301, 'Monthly Bonus Pool', 2), skip(14300, 'Partner Revenue Share', 1)], total: 3 };
    const replies = () => [reply(200, recorded.chainApprovedConversion5640), reply(200, REGISTRY), reply(200, PROGRAM_16), reply(200, notes), reply(200, { requests: [] }), reply(200, [])];
    const h = signedIn(replies());
    expect(await h.run(['explain', 'conversion', '5640']), h.err()).toBe(0);
    expect(h.out()).toContain(
      '  Transaction (€109.00) is in a currency that 3 distributors don\'t pay in: Team bonus (distributor 6), Monthly Bonus Pool (distributor 2) and Partner Revenue Share (distributor 1). Siren left those lines out of their pools, since it doesn\'t convert currencies.',
    );
    expect(h.out().match(/convert currencies/g)).toHaveLength(1);
    const json = signedIn(replies());
    expect(await json.run(['explain', 'conversion', '5640', '--json']), json.err()).toBe(0);
    expect(JSON.parse(json.out()).noted).toEqual([expect.objectContaining({ id: 14302, ids: [14302, 14301, 14300] })]);
  });

  // Review round 2, C2-29 (Source 16956): explain --json gave sums with no collaborator or obligation id.
  it('names each obligation in formatted JSON with its collaborator and program ids', async () => {
    const h = signedIn(full());
    expect(await h.run(['explain', 'conversion', '5640', '--json']), h.err()).toBe(0);
    const body = JSON.parse(h.out());
    expect(body.earned).toEqual([{ amount: { amount: 1962, currency: 'EUR', display: '€19.62' }, obligationIds: [5888] }]);
    expect(body.obligationSums.owed).toEqual([{ amount: { amount: 1962, currency: 'EUR', display: '€19.62' }, obligationIds: [5888] }]);
    expect(body.obligations).toEqual([
      expect.objectContaining({ id: 5888, state: 'owed', amount: { amount: 1962, currency: 'EUR', display: '€19.62' }, currency: 'EUR', collaborator: { id: 208, name: 'Paolo Ricci' }, program: { id: 16, name: 'EU Partner Program' }, conversionId: 5640 }),
    ]);
  });

  it('never calls a pending conversion with a draft obligation paid or owed', async () => {
    const h = signedIn(chain('chainPendingConversion5514'));
    expect(await h.run(['explain', 'conversion', '5514']), h.err()).toBe(0);
    expect(h.out()).toContain('This transaction has a draft obligation of €33.66 for Paolo Ricci (collaborator 208), waiting for its conversion to be approved. Nothing is owed or paid yet.');
    expect(h.out()).toContain('sale conversion, pending approval');
    expect(h.out()).toContain('3\tobligation\t5760\t208\tPaolo Ricci\tdraft\t€33.66\ta draft');
    // Review round 4, C4-7: the summary says it once.
    expect(h.out().match(/waiting for its conversion to be approved/g)).toHaveLength(1);
    expect(h.out().match(/owed or paid yet/g)).toHaveLength(1);
    expect(h.out()).not.toMatch(/has been paid|This transaction paid|approved and owed|in payout/);
  });

  it('says an obligation in a payout not marked paid is not paid yet, and names the payout', async () => {
    const h = signedIn(chain('chainRewardInUnpaidPayout5362'));
    expect(await h.run(['explain', 'obligation', '5362']), h.err()).toBe(0);
    expect(queryOf(h, 0)).toEqual({ recordType: 'obligation', recordId: '5362' });
    expect(h.out()).toContain("This transaction created €5.22 in obligations for Paolo Ricci (collaborator 208). It is in a payout that hasn't been paid yet.");
    expect(h.out()).toContain('3\tobligation\t5362\t208\tPaolo Ricci\tcomplete\t€5.22\tin payout 613, not paid yet');
  });

  it('shows the whole chain with --chain, from the opportunity and the transaction to the paid payout and its fulfillment', async () => {
    const h = signedIn(chain('chainPaidReward3904'));
    expect(await h.run(['explain', 'obligation', '3904', '--chain']), h.err()).toBe(0);
    const out = h.out().split('\n');
    expect(out[2]).toBe('  This transaction paid €5.22 to Paolo Ricci (collaborator 208).');
    // Through a pipe a date is ISO 8601 with its offset, so a script can read it (review round 2, C2-11).
    expect(h.out()).toContain('2\ttransaction\t4646\t\t\tcomplete\t€29.00');
    expect(h.out()).toContain('5\tobligation\t3904\t208\tPaolo Ricci\tcomplete\t€5.22\tpaid in payout 464');
    expect(h.out()).toContain('6\tpayout\t464\t\t\tpaid\t€83.34\tpaid');
    expect(h.err()).not.toContain('--chain');
  });

  it('says why a transaction nothing claimed earned nothing, and takes transaction for a transaction', async () => {
    const h = signedIn(chain('chainEmptySale7514'));
    expect(await h.run(['explain', 'transaction', '7514']), h.err()).toBe(0);
    expect(queryOf(h, 0)).toEqual({ recordType: 'transaction', recordId: '7514' });
    expect(h.out()).toContain('transaction 7514 · Leinendecke, €79.00');
    expect(h.out()).toContain('This transaction created no obligation, because Siren has no opportunity on record for it, so no engagement could claim it.');
  });

  // Apps screen review, round 2 (Source 17022), item 6: Siren asks no app about a test transaction, and its note says so.
  it("says a test transaction asks no app, in the summary as well as the notes, when Siren's note says so", async () => {
    const test = structuredClone(recorded.chainEmptySale7514);
    test.emptySale.reason = 'no_engagement';
    test.emptySale.transaction.isTest = true;
    // The note Siren's RegisterNearMissNoteBlueprints writes for SaleIngestion::REASON_TEST_SALE_ASKS_NO_APP, from the transaction.
    const note = {
      id: 14401,
      renderedContent: "Siren awarded nothing for Leinendecke. It is a test transaction, and a test transaction asks no app, so the app that decides this program's obligations decided nothing for it. A real transaction asks the app.",
      creationSource: 'transaction',
      // Review round 5, C5-1: the tool reads the note's key, never its words.
      content: 'sale_earned_nothing_test_sale_asks_no_app',
    };
    const replies = () => [reply(200, test), reply(200, REGISTRY), reply(200, { items: [note], total: 1 }), reply(200, { requests: [] }), reply(200, [])];
    const summary = 'This test transaction created no obligation, since Siren asks no app about a test transaction.';
    const h = signedIn(replies());
    expect(await h.run(['explain', 'transaction', '7514']), h.err()).toBe(0);
    expect(h.out()).toContain(`  ${summary}\n`);
    // Review round 3, C3-12: the summary says it, so the note under "Siren noted on the transaction" is not printed again.
    expect(h.out()).not.toContain('Siren noted on the transaction');
    // Review round 5, C5-1: Siren's sentence prints nowhere, since the summary says it in the tool's words.
    expect(h.out()).not.toContain('a test transaction asks no app');
    expect(h.out()).not.toContain('opportunity has no engagement');
    const json = signedIn(replies());
    expect(await json.run(['explain', 'transaction', '7514', '--json']), json.err()).toBe(0);
    expect(JSON.parse(json.out())).toMatchObject({ summary, reason: 'test_sale_asks_no_app' });
    // Siren's chain may give the reason itself one day, and explain reads it the same way.
    test.emptySale.reason = 'test_sale_asks_no_app';
    const coded = signedIn([reply(200, test), reply(200, REGISTRY), reply(200, { items: [], total: 0 }), reply(200, { requests: [] }), reply(200, [])]);
    expect(await coded.run(['explain', 'transaction', '7514']), coded.err()).toBe(0);
    expect(coded.out()).toContain('This test transaction created no obligation, since Siren asks no app about a test transaction.');
    const codedJson = signedIn([reply(200, test), reply(200, REGISTRY), reply(200, { items: [], total: 0 }), reply(200, { requests: [] }), reply(200, [])]);
    expect(await codedJson.run(['explain', 'transaction', '7514', '--json']), codedJson.err()).toBe(0);
    expect(JSON.parse(codedJson.out()).reason).toBe('test_sale_asks_no_app');
  });

  it('adds each currency on its own when one transaction obligations in money and points', async () => {
    const h = signedIn(chain('chainThreeProgramsSale7516'));
    expect(await h.run(['explain', 'transaction:7516']), h.err()).toBe(0);
    expect(h.out()).toContain('This transaction has a draft obligation of $34.70 and 150 pts for Rosa Delgado (collaborator 25)');
    expect(h.out()).toContain('9\tobligation\t5885\t25\tRosa Delgado\tdraft\t150 pts\ta draft');
  });

  it("shows a losing engagement and Siren's reason only with --chain", async () => {
    const lost = structuredClone(recorded.chainApprovedConversion5640);
    lost.chains[0].paths.push({
      engagement: { id: 41200, status: 'active', collaborator: { id: 39, name: 'Marcus Bell' }, program: { id: 16, name: 'EU Partner Program' }, couponCode: null },
      state: 'lost',
      ending: null,
      conversions: [],
      obligations: [],
      reason: { key: 'engagement_superseded', text: 'A later engagement by Paolo Ricci won the transaction.' },
    });
    const plain = signedIn([reply(200, lost), reply(200, REGISTRY)]);
    expect(await plain.run(['explain', 'conversion', '5640']), plain.err()).toBe(0);
    expect(plain.out()).not.toContain('Marcus Bell');
    const whole = signedIn([reply(200, lost), reply(200, REGISTRY)]);
    expect(await whole.run(['explain', 'conversion', '5640', '--chain']), whole.err()).toBe(0);
    expect(whole.out()).toContain('6\tengagement\t41200\t39\tMarcus Bell\tactive\t\tA later engagement by Paolo Ricci won the transaction.');
  });

  it('prints the summary, state, money with its text, and each step with its page as JSON (review round 1, C4)', async () => {
    const h = signedIn(chain('chainPendingConversion5514'));
    expect(await h.run(['explain', 'conversion', '5514', '--json']), h.err()).toBe(0);
    expect(h.paths().slice(0, 2)).toEqual(['GET /notes/chain', 'GET /registries/currencies']);
    const body = JSON.parse(h.out());
    expect(body).toMatchObject({
      record: { type: 'conversion', id: 5514, url: `${APP}/conversions/5514?org=uat-org` },
      transaction: { id: 7343, amount: { amount: 18700, currency: 'EUR', display: '€187.00' }, currency: 'EUR', url: `${APP}/transactions/7343?org=uat-org` },
      state: 'unpaid',
      earned: [{ amount: { amount: 3366, currency: 'EUR', display: '€33.66' } }],
      obligationSums: { paid: [], inPayout: [], owed: [], draft: [{ amount: { amount: 3366, currency: 'EUR', display: '€33.66' } }] },
    });
    // The words never hold the stored integer as the amount.
    expect(body.summary).toContain('€33.66');
    expect(JSON.stringify(body.steps)).not.toMatch(/\b3366 EUR\b/);
    expect(body.rules).toEqual([]);
    expect(body.steps.map((step: { type: string; id: number }) => `${step.type} ${step.id}`)).toEqual(['engagement 40455', 'conversion 5514', 'obligation 5760']);
    expect(body.steps[2]).toMatchObject({ status: 'draft', url: `${APP}/obligations/5760?org=uat-org` });
  });

  it('leaves out a part whose read fails, and never says no app was sent a request when it could not read them', async () => {
    const h = signedIn([reply(200, recorded.chainApprovedConversion5640), reply(200, REGISTRY), reply(200, PROGRAM_16), reply(200, SALE_NOTES), reply(403, { error: { message: 'Forbidden.' } }), reply(200, [])]);
    expect(await h.run(['explain', 'conversion', '5640']), h.err()).toBe(0);
    expect(h.out()).toContain('pays 18% of each transaction');
    // Review round 2, C2-1: it says it couldn't read them, instead of staying silent or saying none were sent.
    expect(h.out().replace(/\s+/g, ' ')).toContain("The tool couldn't read Siren's app requests, so it can't say whether an app was told about this transaction.");
    expect(h.out()).not.toContain('sent no app');
  });

  /*
   * Review round 2, C2-1 (Source 16956): explain read GET /apps/requests as a
   * bare array or {items}, while Siren answers {"requests": [...]}, so it said
   * "Siren sent no app a request" on every Siren, even for conversion 29,
   * whose request needs attention. These answers are recorded from PR 1254's
   * preview, so a change in Siren's shape, or in what explain reads, fails here.
   */
  it("finds the app request Siren's real answer holds for conversion 29", async () => {
    const real = JSON.parse(readFileSync(new URL('./fixtures/records/explain-conversion-29.json', import.meta.url), 'utf8')) as Record<string, any>;
    const replies = () => [reply(200, real.chain), reply(200, real.currencies), reply(200, real.program5), reply(200, real.notes), reply(200, real.requests), reply(200, real.apps)];
    const h = signedIn(replies());
    expect(await h.run(['explain', 'conversion', '29']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['GET /notes/chain', 'GET /registries/currencies', 'GET /programs/5', 'GET /notes', 'GET /apps/requests', 'GET /apps']);
    expect(h.out()).not.toContain('sent no app');
    // Review round 3, C3-n11: the feature by its key in the app, beside its ref.
    expect(h.out()).toContain('ec16a240  acme-crm · tell-the-crm (app:1) · tell · needs attention · about conversion 29');
    const json = signedIn(replies());
    expect(await json.run(['explain', 'conversion', '29', '--json']), json.err()).toBe(0);
    expect(JSON.parse(json.out()).requests).toEqual([
      { id: 'apr_ec16a240198d5bc956c9a55c01103dd4', app: 'acme-crm', appName: 'Acme CRM', feature: 'app:1', featureKey: 'tell-the-crm', kind: 'postConversionAction', mode: 'tell', status: 'needs_attention', sends: 1, state: 'needs attention', about: { type: 'conversion', id: '29' }, saleId: null, programId: null, answeredBy: null, lastError: 'Could not connect to the host.' },
    ]);
    // Review round 6, C6-1 and C6-2: each request carries who answered and Siren's note, which the rows above read.
  });

  it('says it could not read the requests when Siren answers them in a shape it does not know', async () => {
    const h = signedIn([reply(200, recorded.chainApprovedConversion5640), reply(200, REGISTRY), reply(200, PROGRAM_16), reply(200, SALE_NOTES), reply(200, [REQUEST]), reply(200, [])]);
    expect(await h.run(['explain', 'conversion', '5640']), h.err()).toBe(0);
    expect(h.out()).not.toContain('sent no app');
    expect(h.out().replace(/\s+/g, ' ')).toContain("couldn't read Siren's app requests");
  });

  it('says a pending conversion waits for approval before a post-conversion action fires', async () => {
    const h = signedIn([reply(200, recorded.chainPendingConversion5514), reply(200, REGISTRY), reply(200, PROGRAM_16), reply(200, { items: [] }), reply(200, { requests: [] }), reply(200, [])]);
    expect(await h.run(['explain', 'conversion', '5514']), h.err()).toBe(0);
    expect(h.out().replace(/\s+/g, ' ')).toContain("Siren sent no app a request about this transaction. If its program picks an app's post-conversion action, Siren tells that app once the conversion is approved.");
  });

  it('says when this Siren has no chain route, and when it has no such record', async () => {
    const old = signedIn([reply(404, { error: { message: 'Not found.' } })]);
    expect(await old.run(['explain', 'conversion', '5640'])).toBe(1);
    expect(old.err()).toContain("This Siren doesn't have transaction chains yet.");
    const missing = signedIn([reply(404, { error: { message: 'No record found with that ID.' } })]);
    expect(await missing.run(['explain', 'conversion', '99'])).toBe(1);
    expect(missing.err()).toContain('Siren has no conversion 99 in uat-org.');
    expect(missing.err()).toContain('siren conversions list to see them');
  });

  it('refuses a type the chain does not start from, and a missing id, before sending', async () => {
    const h = signedIn([]);
    expect(await h.run(['explain', 'program', '4'])).toBe(2);
    expect(h.err()).toContain('It takes transaction, conversion, obligation, engagement.');
    expect(await h.run(['explain', 'conversion'])).toBe(2);
    expect(await h.run(['explain', 'conversion', 'abc'])).toBe(2);
    expect(h.paths()).toEqual([]);
  });
});

describe('where an obligation stands', () => {
  it('is paid only once it sits in a payout marked paid', () => {
    expect(rewardState('complete', 'paid')).toBe('paid');
    expect(rewardState('complete', 'unpaid')).toBe('inPayout');
    expect(rewardState('complete', undefined)).toBe('inPayout');
    expect(rewardState('approved', undefined)).toBe('owed');
    expect(rewardState('draft', undefined)).toBe('draft');
    expect(rewardState('rejected', undefined)).toBe('rejected');
  });
});
