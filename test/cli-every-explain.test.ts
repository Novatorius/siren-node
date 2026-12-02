import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SANDBOX_BASE_URL } from '../src/http';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';

/*
 * Every-command run against the PR previews, 2026-12-01. An obligation made by
 * hand has no transaction, and Siren answers its chain with none, recorded from
 * PR 1250's sandbox for obligation 1629. explain said "This transaction earned no
 * obligation, since no engagement won it." of a $25.00 obligation (B20). And the
 * refusal for a type explain doesn't take named transaction and
 * obligation, though help says transaction and obligation (B16).
 */

const NO_SALE = { record: { type: 'obligation', id: 1629 }, scopeTransactionId: null, replacedObligation: null, capped: false, caps: { engagements: 25, transactions: 25, conversions: 200, opportunities: 5 }, chains: [], emptySale: null };

function sandbox() {
  const h = harness([], { env: { TZ: 'UTC' } });
  h.signedIn({ [SANDBOX_BASE_URL]: session({ orgSlug: 'cli-every-sandbox' }) });
  h.http.send = async (request) => {
    h.http.requests.push(request);
    const path = new URL(request.url).pathname.replace(/^\/siren\/v1/, '');
    if (path === '/notes/chain') return reply(200, NO_SALE);
    if (path === '/registries/currencies') return reply(200, []);
    if (path === '/apps/requests') return reply(200, { requests: [] });
    if (path === '/apps') return reply(200, []);
    if (path === '/notes') return reply(200, { items: [], total: 0 });
    return reply(404, { error: { message: `The fake has no ${request.method} ${path}.` } });
  };
  return h;
}

describe('explain of a record no transaction made', () => {
  it('says the obligation comes from no transaction, never that a transaction earned nothing', async () => {
    const h = sandbox();
    expect(await h.run(['explain', 'obligation', '1629']), h.err()).toBe(0);
    expect(h.out()).not.toContain('This transaction created no obligation');
    expect(h.out()).toContain('Obligation 1629 comes from no transaction Siren holds');
  });

  it('says so in --json too', async () => {
    const h = sandbox();
    expect(await h.run(['explain', 'obligation', '1629', '--json']), h.err()).toBe(0);
    const shown = JSON.parse(h.out()) as { summary: string; transaction: unknown };
    expect(shown.transaction).toBeNull();
    expect(shown.summary).toContain('comes from no transaction Siren holds');
  });
});

describe('explain of a type it does not take', () => {
  it('names the types in the words its help uses', async () => {
    const h = sandbox();
    expect(await h.run(['explain', 'payout', '3'])).toBe(2);
    expect(h.err()).toContain('It takes transaction, conversion, obligation, engagement.');
  });
});

/*
 * Round 2, B36: PR 1250 names an ask about a transaction's obligation `obligation
 * <opportunity>:<program>:t<transaction>`, where PR 1188 named it `award`, and
 * explain left the ask the obligation waits on out. The chain and asks are
 * PR 1188's for transaction 7610, with each award subject renamed as PR 1250 sends it.
 */
describe('B36: explain lists the ask an obligation waits on, under its obligation subject', () => {
  const real = JSON.parse(readFileSync(new URL('./fixtures/records/explain-app-decided.json', import.meta.url), 'utf8')) as Record<string, any>;
  const renamed = { ...real.requests, requests: real.requests.requests.map((one: { subject: { type: string } }) => (one.subject.type === 'award' ? { ...one, subject: { ...one.subject, type: 'obligation' } } : one)) };
  const REGISTRY = [{ code: 'USD', name: 'US Dollar', symbol: '$', symbolPosition: 'before', scale: 2, decimalPlaces: 2, type: 'monetary', isDefault: true }];
  const program = { id: 29, name: 'Apps review r4 program', units: 'USD', incentiveType: { id: 'app:38', name: 'Your apps' }, incentiveTypeArgs: [] };

  it('names the waiting ask about transaction 7610', async () => {
    const h = harness([reply(200, real.chain7610), reply(200, REGISTRY), reply(200, program), reply(200, { items: [], total: 0 }), reply(200, renamed), reply(200, real.apps)], { env: { TZ: 'UTC' } });
    h.signedIn({ [SANDBOX_BASE_URL]: session({ orgSlug: 'uat-org' }) });
    expect(await h.run(['explain', 'transaction', '7610']), h.err()).toBe(0);
    expect(h.out()).toContain('707ed9e0  apps-review-r4 · pay (app:38) · ask · waiting · about transaction 7610');
    expect(h.out()).not.toContain('sent no app');
  });
});
