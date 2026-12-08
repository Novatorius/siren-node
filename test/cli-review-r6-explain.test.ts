import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { runCli } from '../src/cli/run';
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
const ERROR = 'The host name in the URL could not be found.';
const strip = (text: string) => text.replace(/\u001b\[[\d;?]*[A-Za-z]/g, '');
const flat = (text: string) => text.replace(/\s+/g, ' ');
const tty = (h: ReturnType<typeof harness>) => ({ ...h.io, stdoutTty: true, stderrTty: true, env: { ...h.io.env, TERM: 'xterm-256color' } });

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
/** Transaction 7658 while the app decides: as above, with the award waits before the ask read whole. */
const decidingReplies = (whole: unknown, list = r6.list7658) => [reply(200, r6.chain7658Deciding), reply(200, REGISTRY), reply(200, r6.program48), reply(200, NO_NOTES), reply(200, { requests: [list] }), reply(200, [r6.app31]), reply(200, { data: [] }), reply(200, whole)];

const failedSend = (send = 1) => r6.request7658.attempts.find((one: { send: number }) => one.send === 1) && { ...r6.request7658.attempts[0], send };
const deliveredSend = (send = 1) => ({ send, status: 'delivered', tries: 1, httpStatus: 202, error: null, queuedAt: '2026-11-29T06:54:10+00:00', lastTriedAt: '2026-11-29T06:54:11+00:00', nextTryAt: null, deliveredAt: '2026-11-29T06:54:11+00:00' });
const withSends = (attempts: unknown[], overrides: Record<string, unknown> = {}) => ({ ...r6.request7658, sendCount: attempts.length, ...overrides, attempts });

describe('review round 6, C6-1: explain says who decided an obligation', () => {
  it("7661: names admin@siren-uat.local, from answeredBy user:1 and answeredByUser, never the app", async () => {
    expect(r6.list7661.answeredBy).toBe('user:1');
    expect(r6.request7661.answeredByUser.email).toBe('admin@siren-uat.local');
    const h = await explainLive(7661, handReplies());
    expect(h.paths()).toContain('GET /apps/requests/apr_d30112d00fba68d94e19331c042548b8');
    const out = flat(h.out());
    expect(out).toContain('admin@siren-uat.local set $2.50 by hand for CLI review r6 (program 48) in request d30112d0.');
    expect(out).not.toContain('CLI review r6 decided');
    const json = JSON.parse((await explainLive(7661, handReplies(), '--json')).out());
    expect(json.rules[0].text).toBe('admin@siren-uat.local set $2.50 by hand for CLI review r6 (program 48) in request d30112d0.');
    expect(json.requests[0]).toMatchObject({ answeredBy: 'user:1', person: 'admin@siren-uat.local' });
  });

  it('the same ask answered by the app, app:31, names the app', async () => {
    const list = { ...r6.list7661, answeredBy: 'app:31' };
    const whole = { ...r6.request7661, answeredBy: 'app:31', answeredByUser: null };
    const h = await explainLive(7661, handReplies(list, whole));
    expect(flat(h.out())).toContain('CLI review r6 decided $2.50 for CLI review r6 (program 48) in request d30112d0.');
    expect(h.out()).not.toContain('by hand');
    // Review round 8, C8-2: an applied ask is read whole for the amount its answer named, and it names no person.
    expect(h.paths()).toContain('GET /apps/requests/apr_d30112d00fba68d94e19331c042548b8');
    expect(JSON.parse((await explainLive(7661, handReplies(list, whole), '--json')).out()).requests[0]).not.toHaveProperty('person');
  });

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

describe('review round 6, C6-2: explain reads what each send came to', () => {
  it("7658: every send failed, so it says Siren couldn't reach the app, with the error, and one hint that runs as printed", async () => {
    const h = await explainLive(7658, decidingReplies(r6.request7658));
    const out = flat(h.out());
    expect(out).toContain(`CLI review r6 decides this transaction's obligation. Siren couldn't reach the app: ${ERROR} It tries again at`);
    expect(out).not.toContain('waits for its answer');
    expect(h.out()).toContain(`  Once the app's address answers, send the request again:\n  siren apps resend 488bcfb6 --base-url ${UAT} --live\n`);
    expect(h.out()).toContain('488bcfb6  cli-review-r6 · pays (app:74) · ask · send failed · about transaction 7658');
    const json = JSON.parse((await explainLive(7658, decidingReplies(r6.request7658), '--json')).out());
    expect(json.next).toEqual([`siren apps resend 488bcfb6 --base-url ${UAT} --live`]);
    expect(json.requests[0]).toMatchObject({ state: 'send failed', sendsReached: 'failed', sendError: ERROR });
  });

  it('the try time prints in the person\'s zone in a terminal', async () => {
    const h = live(decidingReplies(r6.request7658));
    expect(await runCli(['explain', 'transaction', '7658', '--base-url', UAT], tty(h)), h.err()).toBe(0);
    expect(flat(strip(h.out()))).toMatch(/It tries again at Nov 29 01:55 EST\./);
  });

  it('one failed send and one delivered send read "waits", whichever came last', async () => {
    for (const attempts of [[failedSend(2), deliveredSend(1)], [deliveredSend(2), failedSend(1)]]) {
      const list = { ...r6.list7658, sendCount: 2, lastError: attempts[0]!.status === 'failed' ? ERROR : null };
      const h = await explainLive(7658, decidingReplies(withSends(attempts), list));
      expect(flat(h.out())).toContain("CLI review r6 decides this transaction's obligation. Siren asked it and waits for its answer.");
      expect(h.out()).not.toContain("couldn't reach");
      expect(h.out()).toContain('· ask · waiting · about transaction 7658');
    }
  });

  it('a send not tried yet says Siren hasn\'t asked, never "waits"', async () => {
    const queued = { ...r6.request7658.attempts[0], status: 'pending', tries: 0, error: null, lastTriedAt: null };
    const h = await explainLive(7658, decidingReplies(withSends([queued], { lastError: null }), { ...r6.list7658, lastError: null }));
    expect(flat(h.out())).toContain("Siren hasn't asked it about this transaction yet.");
    expect(h.out()).toContain('· ask · sending · about transaction 7658');
  });

  it("a lastError with no sends read is never taken for a failed send, as a resend keeps the old note until its try ends", async () => {
    const h = await explainLive(7658, decidingReplies({ unrelated: true }));
    expect(h.out()).not.toContain("couldn't reach");
    expect(h.out()).not.toContain('send failed');
  });
});

describe('review round 6, the explain nits', () => {
  it('C6-n1: a draft obligation prints the command that approves its conversion', async () => {
    const h = await explainLive(7661, handReplies());
    expect(h.out()).toContain(`  Approve its conversion to make the obligation owed:\n  siren conversions update 5689 -d status=approved --base-url ${UAT} --live\n`);
  });

  it('C6-n2: an ask applied since the chain was read says so, never that Siren waits', async () => {
    const applied = { ...r6.list7658, status: 'applied', answeredBy: 'app:31', lastError: null };
    const h = await explainLive(7658, decidingReplies({}, applied));
    expect(flat(h.out())).toContain('Its request was answered, and Siren applied the answer a moment ago');
  });

  it('C6-n2: the same while the app is off, as the fix walk saw it after a hand answer, never "Siren holds its request"', async () => {
    const applied = { ...r6.list7658, status: 'applied', answeredBy: 'user:1', lastError: null };
    const off = { ...r6.app31, status: 'inactive' };
    const h = await explainLive(7658, [reply(200, r6.chain7658Deciding), reply(200, REGISTRY), reply(200, r6.program48), reply(200, NO_NOTES), reply(200, { requests: [applied] }), reply(200, [off]), reply(200, { data: [{ programId: 48, paused: { reason: 'off' } }] }), reply(200, {})]);
    expect(flat(h.out())).toContain('Siren applied the answer a moment ago');
    expect(h.out()).not.toContain('holds its request');
    expect(h.out()).not.toContain('waits for its answer');
  });

  it("C6-n3: a test transaction whose visit a real transaction used prints no real-transaction command", async () => {
    const test = structuredClone(r6.chain7661);
    for (const c of test.chains) {
      c.outcome = null;
      c.winningEngagementIds = [];
      for (const t of c.transactions) t.isTest = true;
      for (const p of c.paths) Object.assign(p, { state: 'lost', notCredited: 'engagement_used_later', conversions: [], obligations: [], reason: { key: 'sale_earned_nothing_test_sale_asks_no_app', text: 'x', records: [] } });
    }
    const h = await explainLive(7661, [reply(200, test), reply(200, REGISTRY), reply(200, NO_NOTES), reply(200, { requests: [] }), reply(200, [])]);
    expect(h.out()).toContain('This test transaction created no obligation');
    expect(h.out()).not.toContain('post /event/sale');
  });
});
