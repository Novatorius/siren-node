import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { HttpRequest, HttpResponse } from '../src/http';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';

/*
 * Review round 8 (Source 17113), the explain findings. C8-2: ask 0444827d
 * about transaction 7712 was answered by hand with a pool of 250 after program 58
 * moved to 10% of each transaction, and Siren made an obligation of 50 by the program's
 * rule. explain said the person "set $0.50 by hand". C8-n3: an ask held
 * because its feature is archived offered a resend Siren refuses.
 *
 * Transaction 7661 from explain-r6.json stands in for 7712: the same shape, a $5.00
 * transaction whose ask d30112d0 admin@siren-uat.local answered by hand with a pool
 * of 250. Program 48 here pays 10% of each transaction, as program 58 did, and the
 * obligation is the $0.50 Siren made by that rule. The amounts are read from
 * the answer's pool and units and from the obligation, never from the words.
 */
const r6 = JSON.parse(readFileSync(new URL('./fixtures/records/explain-r6.json', import.meta.url), 'utf8')) as Record<string, any>;
const UAT = 'https://uat.example.com/siren/v1';
const REGISTRY = [{ code: 'USD', name: 'US Dollar', symbol: '$', symbolPosition: 'before', scale: 2, decimalPlaces: 2, type: 'monetary', isDefault: true }];
const flat = (text: string) => text.replace(/\s+/g, ' ');
const PERCENT = { ...r6.program48, incentiveType: { id: 'saleTransactionPercentage', name: 'Percentage of Transaction' }, incentiveTypeArgs: { activeConversionTypes: '["sale"]', transactionPercent: '10' } };
const ID = r6.request7661.id as string;

/** chain7661 with its one obligation at `value`, in USD. */
const chainWith = (value: number) => {
  const chain = structuredClone(r6.chain7661);
  chain.chains[0].paths[0].obligations[0] = { ...chain.chains[0].paths[0].obligations[0], value, valueFormatted: `$${(value / 100).toFixed(2)} USD` };
  return chain;
};

function explain(options: { chain?: unknown; program?: unknown; request?: Record<string, unknown>; list?: Record<string, unknown> }, ...flags: string[]) {
  const request = { ...r6.request7661, ...options.request };
  const list = { ...r6.list7661, ...options.list };
  const route = (req: HttpRequest): HttpResponse => {
    const path = new URL(req.url).pathname.replace(/^\/siren\/v1/, '');
    if (path === `/apps/requests/${ID}`) return reply(200, request);
    if (path === '/apps/requests') return reply(200, { requests: [list] });
    if (path === '/apps') return reply(200, [r6.app31]);
    if (path === '/notes/chain') return reply(200, options.chain ?? chainWith(50));
    if (path === '/registries/currencies') return reply(200, REGISTRY);
    if (path === '/programs/48') return reply(200, options.program ?? PERCENT);
    if (path === '/notes') return reply(200, { items: [], total: 0 });
    if (path === '/apps/award-waits') return reply(200, { data: [] });
    return reply(404, { error: { message: `no ${path}` } });
  };
  return (async () => {
    const h = harness([], { edition: 'production', env: { TZ: 'UTC' } });
    h.signedIn({ [UAT]: session({ baseUrl: UAT, edition: 'production', orgSlug: 'uat-org' }) });
    h.http.send = async (req) => {
      h.http.requests.push(req);
      return route(req);
    };
    expect(await h.run(['explain', 'transaction', '7661', '--base-url', UAT, ...flags]), h.err()).toBe(0);
    return h;
  })();
}

describe('review round 8, C8-2: explain says what Siren did, not what was typed', () => {
  it('a hand answer of $2.50 that Siren paid at the program\'s 10% names both amounts and why', async () => {
    const h = await explain({});
    const out = flat(h.out());
    expect(out).toContain(
      'admin@siren-uat.local answered $2.50 by hand in request d30112d0. Siren gave $0.50, since CLI review r6 (program 48) pays 10% of each transaction now and no longer pays through the app.',
    );
    expect(out).not.toContain('set $0.50 by hand');
  });

  it('--json keeps the answered amount on the request and the same rule line', async () => {
    const json = JSON.parse((await explain({}, '--json')).out());
    expect(json.requests[0]).toMatchObject({ person: 'admin@siren-uat.local', answered: { amount: 250, currency: 'USD' } });
    expect(json.rules[0].text).toContain('Siren gave $0.50, since CLI review r6 (program 48) pays 10% of each transaction now');
    expect(json.earned[0]).toMatchObject({ amount: { amount: 50, currency: 'USD', display: '$0.50' } });
  });

  it("the app's own answer reads the same way, naming the app", async () => {
    const h = await explain({ request: { answeredBy: 'app:31', answeredByUser: null }, list: { answeredBy: 'app:31' } });
    expect(flat(h.out())).toContain('CLI review r6 answered $2.50 in request d30112d0. Siren gave $0.50, since CLI review r6 (program 48) pays 10% of each transaction now');
    expect(h.out()).not.toContain('decided $0.50');
  });

  it('a program that still pays through the app, with another amount applied, says both and blames no rate', async () => {
    const h = await explain({ program: r6.program48 });
    const out = flat(h.out());
    expect(out).toContain("admin@siren-uat.local answered $2.50 by hand in request d30112d0. Siren's obligation for CLI review r6 (program 48) is $0.50.");
    expect(out).not.toContain('no longer pays');
  });

  it('a hand answer Siren applied as typed still names the person, even after the program moved on (C4-4)', async () => {
    const h = await explain({ chain: chainWith(250) });
    expect(flat(h.out())).toContain('admin@siren-uat.local set $2.50 by hand for CLI review r6 (program 48) in request d30112d0.');
  });

  it("an answer that names no pool, such as one the read couldn't fetch, keeps the old line", async () => {
    const h = await explain({ chain: chainWith(250), request: { answer: null } });
    expect(flat(h.out())).toContain('admin@siren-uat.local set $2.50 by hand for CLI review r6 (program 48) in request d30112d0.');
  });
});

describe('review round 8, C8-n3: explain on an ask held because its feature is archived', () => {
  const archivedNote = 'CLI review r6 pays is archived, so Siren stopped asking. Put it back in siren.app.json and run apps apply, then send this again.';
  const held = { ...r6.request7658, status: 'needs_attention', lastError: archivedNote };
  const app = { ...r6.app31, features: (r6.app31.features as Array<Record<string, unknown>>).map((item) => (item.ref === 'app:74' ? { ...item, status: 'archived' } : item)) };
  const route = (req: HttpRequest): HttpResponse => {
    const path = new URL(req.url).pathname.replace(/^\/siren\/v1/, '');
    if (path === `/apps/requests/${String(held.id)}`) return reply(200, held);
    if (path === '/apps/requests') return reply(200, { requests: [{ ...r6.list7658, status: 'needs_attention', lastError: archivedNote }] });
    if (path === '/apps') return reply(200, [app]);
    if (path === '/notes/chain') return reply(200, r6.chain7658Deciding);
    if (path === '/registries/currencies') return reply(200, REGISTRY);
    if (path === '/programs/48') return reply(200, r6.program48);
    if (path === '/notes') return reply(200, { items: [], total: 0 });
    if (path === '/apps/award-waits') return reply(200, { data: [] });
    return reply(404, { error: { message: `no ${path}` } });
  };

  it('says the feature comes back first, and prints apply before the resend', async () => {
    const h = harness([], { edition: 'production', env: { TZ: 'UTC' } });
    h.signedIn({ [UAT]: session({ baseUrl: UAT, edition: 'production', orgSlug: 'uat-org' }) });
    h.http.send = async (req) => {
      h.http.requests.push(req);
      return route(req);
    };
    expect(await h.run(['explain', 'transaction', '7658', '--base-url', UAT]), h.err()).toBe(0);
    const out = flat(h.out());
    expect(out).toContain("CLI review r6 decides this transaction's obligation, but its feature is archived, so Siren holds the request for you. Bring the feature back, then send the request again.");
    expect(out).not.toContain('until you send it');
    expect(out).toContain(`Name the feature in siren.app.json again and apply it, then send the request: siren apps apply --base-url ${UAT}`);
    expect(out).toContain(`siren apps resend 488bcfb6 --base-url ${UAT}`);
    expect(out.indexOf('siren apps apply')).toBeLessThan(out.indexOf('siren apps resend'));
    expect(out).not.toContain('Send it:');
  });
});
