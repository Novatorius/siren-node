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
  it('says so in --json too', async () => {
    const h = sandbox();
    expect(await h.run(['explain', 'obligation', '1629', '--json']), h.err()).toBe(0);
    const shown = JSON.parse(h.out()) as { summary: string; transaction: unknown };
    expect(shown.transaction).toBeNull();
    expect(shown.summary).toContain('comes from no transaction Siren holds');
  });
});

