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
const run = async (transaction: number, replies: Parameters<typeof harness>[0], json = false) => {
  const h = signedIn(replies);
  expect(await h.run(['explain', 'transaction', String(transaction), ...(json ? ['--json'] : [])]), h.err()).toBe(0);
  return h;
};

describe('review round 3, C3-1: explain on a transaction an app decides', () => {
  it('7582: says the app gave the transaction nothing, in its generic words when the app is gone', async () => {
    const h = await run(7582, [reply(200, real.chain7582), reply(200, REGISTRY), reply(404, { error: { message: 'No record found with that ID.' } }), reply(200, NO_NOTES), reply(200, real.requests), reply(200, real.apps)]);
    // Review round 6, C6-1: Siren's answer says user:1 answered 7d3e9277 by hand, with no send, so the app gave nothing only in the old words.
    expect(real.requests.requests.find((one: { id: string }) => one.id.startsWith('apr_7d3e9277')).answeredBy).toBe('user:1');
    expect(h.out()).toContain("  This transaction created no obligation. A person answered the app's request by hand with no obligation.\n");
    expect(h.out()).toContain('7d3e9277  a deleted app · app:25 · ask · applied · about transaction 7582');
    expect(h.out()).not.toContain('sent no app');
  });
});

