import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';

/*
 * Review round 6 (Source 17094), the explain findings: C6-1, who decided a
 * obligation, and C6-2, an ask whose every send failed, with the nits C6-n1,
 * C6-n2 and C6-n3.
 *
 * explain-r6.json holds Siren's answers from PR 1188's preview as the
 * review saved them: transaction 7661, whose ask d30112d0 admin@siren-uat.local
 * answered by hand, and ask 488bcfb6 about transaction 7658, whose one send failed
 * because the app's host didn't resolve. Every case reads structured
 * fields: `answeredBy`, `answeredByUser`, and each send's `status`.
 */
const r6 = JSON.parse(readFileSync(new URL('./fixtures/records/explain-r6.json', import.meta.url), 'utf8')) as Record<string, any>;
const REGISTRY = [{ code: 'USD', name: 'US Dollar', symbol: '$', symbolPosition: 'before', scale: 2, decimalPlaces: 2, type: 'monetary', isDefault: true }];
const NO_NOTES = { items: [], total: 0 };
const UAT = 'https://uat.example.com/siren/v1';
const flat = (text: string) => text.replace(/\s+/g, ' ');

const live = (replies: Parameters<typeof harness>[0]) => {
  const h = harness(replies, { edition: 'production', env: { TZ: 'America/New_York' } });
  h.signedIn({ [UAT]: session({ baseUrl: UAT, edition: 'production', orgSlug: 'uat-org' }) });
  return h;
};
const explainLive = async (transaction: number, replies: Parameters<typeof harness>[0], ...flags: string[]) => {
  const h = live(replies);
  expect(await h.run(['explain', 'transaction', String(transaction), '--base-url', UAT, ...flags]), h.err()).toBe(0);
  return h;
};

/** Transaction 7661 with its ask: the chain, currencies, program 48, notes, the request list, the apps, then the ask read whole. */
const handReplies = (list = r6.list7661, whole: unknown = r6.request7661) => [reply(200, r6.chain7661), reply(200, REGISTRY), reply(200, r6.program48), reply(200, NO_NOTES), reply(200, { requests: [list] }), reply(200, [r6.app31]), reply(200, whole)];

describe('review round 6, C6-1: explain says who decided an obligation', () => {
  it("a person's answer still reads as a person's when the request can't be read whole, as after the app is deleted", async () => {
    const h = await explainLive(7661, [...handReplies().slice(0, 4), reply(200, { requests: [r6.list7661] }), reply(200, []), reply(500, { error: { message: 'down' } })]);
    expect(flat(h.out())).toContain('A person set $2.50 by hand for CLI review r6 (program 48) in request d30112d0.');
    expect(h.out()).not.toContain('An app decided');
  });

  it('a hand answer of no obligation names the person, not the app', async () => {
    const chain = structuredClone(r6.chain7658Deciding);
    for (const c of chain.chains) for (const p of c.paths) p.notCredited = 'app_gave_nothing';
    const list = { ...r6.list7658, status: 'applied', answeredBy: 'user:1', lastError: null, sendCount: 0 };
    const whole = { ...r6.request7658, ...list, answer: { outcome: 'none' }, answeredByUser: { id: 1, email: 'admin@siren-uat.local' }, attempts: [] };
    const h = await explainLive(7658, [reply(200, chain), reply(200, REGISTRY), reply(200, r6.program48), reply(200, NO_NOTES), reply(200, { requests: [list] }), reply(200, [r6.app31]), reply(200, whole)]);
    expect(flat(h.out())).toContain("This transaction created no obligation. admin@siren-uat.local answered CLI review r6's request by hand with no obligation.");
    expect(h.out()).not.toContain('gave it nothing');
  });
});

