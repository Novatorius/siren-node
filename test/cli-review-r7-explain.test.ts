import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { HttpRequest, HttpResponse } from '../src/http';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';

/*
 * Review round 7 (Source 17098), C7-n1: explain read a tell whose sends
 * failed as "sending", where the request list read "send failed", since
 * explain read the sends of the transaction's own ask alone. The transaction is 7661
 * from explain-r6.json, answered by hand, and the tell is about its
 * conversion 5689, with the failed send round 7's tell 349ed86d had.
 */
const r6 = JSON.parse(readFileSync(new URL('./fixtures/records/explain-r6.json', import.meta.url), 'utf8')) as Record<string, any>;
const r7 = JSON.parse(readFileSync(new URL('./fixtures/review-r7.json', import.meta.url), 'utf8')) as Record<string, any>;
const UAT = 'https://uat.example.com/siren/v1';
const DNS = 'The host name in the URL could not be found.';
const REGISTRY = [{ code: 'USD', name: 'US Dollar', symbol: '$', symbolPosition: 'before', scale: 2, decimalPlaces: 2, type: 'monetary', isDefault: true }];
const TELL = 'apr_349ed86d255af4f81dffc7e08d248aa2';
const tellRow = { ...r6.list7661, id: TELL, feature: 'app:73', kind: 'postConversionAction', mode: 'tell', subject: { type: 'conversion', id: '5689' }, status: 'sent', sendCount: 1, answeredBy: null, answeredAt: null, lastError: DNS };

const siren = (tellAttempts: unknown[]) => (request: HttpRequest): HttpResponse => {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/siren\/v1/, '');
  if (path === `/apps/requests/${TELL}`) return reply(200, { ...tellRow, data: {}, answer: null, answeredByUser: null, attempts: tellAttempts });
  if (path === `/apps/requests/${String(r6.request7661.id)}`) return reply(200, r6.request7661);
  if (path === '/apps/requests') return reply(200, { requests: [r6.list7661, tellRow] });
  if (path === '/apps') return reply(200, [r6.app31]);
  if (path === '/notes/chain') return reply(200, r6.chain7661);
  if (path === '/registries/currencies') return reply(200, REGISTRY);
  if (path === '/programs/48') return reply(200, r6.program48);
  if (path === '/notes') return reply(200, { items: [], total: 0 });
  if (path === '/apps/award-waits') return reply(200, { data: [] });
  return reply(404, { error: { message: `no ${path}` } });
};

const explain = async (tellAttempts: unknown[]) => {
  const h = harness([], { edition: 'production', env: { TZ: 'UTC' } });
  h.signedIn({ [UAT]: session({ baseUrl: UAT, edition: 'production', orgSlug: 'uat-org' }) });
  const answer = siren(tellAttempts);
  h.http.send = async (request) => {
    h.http.requests.push(request);
    return answer(request);
  };
  expect(await h.run(['explain', 'transaction', '7661', '--base-url', UAT]), h.err()).toBe(0);
  return h;
};

describe('review round 7, C7-n1: explain reads a tell by its sends, as the list does', () => {
  it('a tell whose send failed reads "send failed", never "sending"', async () => {
    const h = await explain([r7.sends.f1]);
    expect(h.paths()).toContain(`GET /apps/requests/${TELL}`);
    expect(h.out()).toContain('349ed86d  cli-review-r6 · notify (app:73) · tell · send failed · about conversion 5689');
  });

  it('a tell Siren delivered needs no read and reads "delivered"', async () => {
    const delivered = { ...tellRow, status: 'delivered', lastError: null };
    const again = harness([], { edition: 'production', env: { TZ: 'UTC' } });
    again.signedIn({ [UAT]: session({ baseUrl: UAT, edition: 'production', orgSlug: 'uat-org' }) });
    const base = siren([]);
    again.http.send = async (request) => {
      again.http.requests.push(request);
      return new URL(request.url).pathname.endsWith('/apps/requests') ? reply(200, { requests: [r6.list7661, delivered] }) : base(request);
    };
    expect(await again.run(['explain', 'transaction', '7661', '--base-url', UAT]), again.err()).toBe(0);
    expect(again.paths()).not.toContain(`GET /apps/requests/${TELL}`);
    expect(again.out()).toContain('349ed86d  cli-review-r6 · notify (app:73) · tell · delivered · about conversion 5689');
  });
});
