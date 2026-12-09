import { describe, expect, it } from 'vitest';
import { requestStateWord, sendReach } from '../src/cli/commands/requests';
import { runCli } from '../src/cli/run';
import { harness } from './cli-fakes';
import { appRecord } from './apps-siren-answers';
import { reply } from './http-fakes';

/*
 * Review round 6 (Source 17094), the fixes that sit on feat/apps: the
 * request list and view read each send's status and error (C6-2), and the
 * nits C6-n7, n8, n9 and n10.
 *
 * The ask is 488bcfb6 as GET /apps/requests/{id} answered it on PR 1188's
 * preview: its app's address didn't resolve, so its one send failed, and
 * the list still read "waiting".
 */

const REQUEST = 'apr_488bcfb68006a89f756252e1b0a39c4c';
const SHORT = '488bcfb6';
const ERROR = 'The host name in the URL could not be found.';
const strip = (text: string) => text.replace(/\u001b\[[\d;?]*[A-Za-z]/g, '');
const tty = (h: ReturnType<typeof harness>) => ({ ...h.io, stdoutTty: true, stderrTty: true, interactive: true, env: { ...h.io.env, TERM: 'xterm-256color', TZ: 'UTC' } });

const failedSend = (send = 1) => ({ send, status: 'failed', tries: 1, httpStatus: null, error: ERROR, queuedAt: '2026-11-29T06:54:10+00:00', lastTriedAt: '2026-11-29T06:54:11+00:00', nextTryAt: '2026-11-29T06:55:11+00:00', deliveredAt: null });
const deliveredSend = (send = 1) => ({ send, status: 'delivered', tries: 1, httpStatus: 202, error: null, queuedAt: '2026-11-29T06:54:10+00:00', lastTriedAt: '2026-11-29T06:54:11+00:00', nextTryAt: null, deliveredAt: '2026-11-29T06:54:11+00:00' });
const queuedSend = (send = 1) => ({ send, status: 'pending', tries: 0, httpStatus: null, error: null, queuedAt: '2026-11-29T06:54:10+00:00', lastTriedAt: null, nextTryAt: '2026-11-29T06:54:10+00:00', deliveredAt: null });

/** The list's fields of 488bcfb6, as GET /apps/requests answered them. */
const row = (overrides: Record<string, unknown> = {}) => ({
  id: REQUEST,
  appId: 4,
  feature: 'app:14',
  kind: 'incentiveType',
  mode: 'ask',
  subject: { type: 'award', id: '39798:48:t7658' },
  status: 'sent',
  sendCount: 1,
  answerBy: '2026-11-29T07:54:10+00:00',
  applyLease: null,
  answeredBy: null,
  answeredAt: null,
  lastError: ERROR,
  dropsAt: null,
  createdAt: '2026-11-29T06:54:00+00:00',
  ...overrides,
});
/** The same request as GET /apps/requests/{id} answers it, with its sends. */
const detail = (attempts: unknown[], overrides: Record<string, unknown> = {}) => ({ ...row(overrides), data: {}, answer: null, answeredByUser: null, attempts });
const app = () => {
  const notify = (appRecord().features as Array<Record<string, unknown>>)[0]!;
  return appRecord({ features: [notify, { ...notify, id: 14, ref: 'app:14', kind: 'incentiveType', key: 'pays', name: 'Pays' }] });
};
const list = (...rows: unknown[]) => reply(200, { requests: rows });
const found = (...rows: unknown[]) => reply(200, { requests: rows, total: rows.length });

/** `siren apps requests` through a pipe: the apps, the list, the attention list, the id lookup, then each failed ask's sends. */
const listed = async (listRow: Record<string, unknown>, ...details: unknown[]) => {
  const h = harness([reply(200, [app()]), list(listRow), list(), found(listRow), ...details.map((one) => reply(200, one))], { env: { TZ: 'UTC' } });
  h.signedIn();
  expect(await h.run(['apps', 'requests', '--all']), h.err()).toBe(0);
  return h;
};

describe('review round 6, C6-2: what each send came to', () => {
  it('sendReach reads delivered, failed and untried from the sends, in either order', () => {
    expect(sendReach([failedSend()])).toEqual({ reach: 'failed', error: ERROR, nextTryAt: '2026-11-29T06:55:11+00:00' });
    expect(sendReach([deliveredSend(2), failedSend(1)])?.reach).toBe('delivered');
    expect(sendReach([failedSend(2), deliveredSend(1)])?.reach).toBe('delivered');
    expect(sendReach([queuedSend()])?.reach).toBe('untried');
    expect(sendReach([])?.reach).toBe('untried');
    expect(sendReach(undefined)).toBeUndefined();
  });

  it('an open ask reads "waiting" only once a send reached the app', () => {
    expect(requestStateWord(row(), sendReach([failedSend()]))).toBe('send failed');
    expect(requestStateWord(row(), sendReach([failedSend(2), deliveredSend(1)]))).toBe('waiting');
    expect(requestStateWord(row({ lastError: null }), sendReach([queuedSend()]))).toBe('sending');
    // From the list's fields alone: Siren clears lastError when a send reaches the app.
    expect(requestStateWord(row())).toBe('send failed');
    expect(requestStateWord(row({ lastError: null }))).toBe('waiting');
    expect(requestStateWord(row({ status: 'pending', sendCount: 0, lastError: null }))).toBe('sending');
    // A held or closed request keeps its own note in lastError, which is no failed send.
    expect(requestStateWord(row({ status: 'needs_attention' }))).toBe('needs attention');
    expect(requestStateWord(row({ status: 'dropped' }))).toBe('dropped');
  });
});

describe('review round 6, C6-2: the request list reads the sends of an ask whose latest try failed', () => {
  it('488bcfb6, whose one send failed, reads "send failed", never "waiting"', async () => {
    const h = await listed(row(), detail([failedSend()]));
    expect(h.out()).toMatch(/488bcfb6\t.*\tsend failed\n/);
    expect(h.out()).not.toContain('waiting');
    expect(h.paths()).toContain(`GET /apps/requests/${REQUEST}`);
  });

  it('one failed send and one delivered send read "waiting", whichever came last', async () => {
    for (const attempts of [[failedSend(2), deliveredSend(1)], [deliveredSend(2), failedSend(1)]]) {
      const h = await listed(row({ sendCount: 2 }), detail(attempts, { sendCount: 2 }));
      expect(h.out()).toMatch(/488bcfb6\t.*\twaiting\n/);
      expect(h.out()).not.toContain('send failed');
    }
  });

  // Review round 7: an ask Siren sent with no failed try may still be queued, so the list reads its sends too, as the
  // view does, and both say "sending" until a send reaches the app. Round 6 read none and said "waiting".
  it('an ask with no failed try reads its sends: "waiting" once one reached the app, "sending" while it is queued', async () => {
    const delivered = await listed(row({ lastError: null }), detail([deliveredSend()], { lastError: null }));
    expect(delivered.out()).toMatch(/488bcfb6\t.*\twaiting\n/);
    expect(delivered.paths()).toContain(`GET /apps/requests/${REQUEST}`);
    const queued = await listed(row({ lastError: null }), detail([queuedSend()], { lastError: null }));
    expect(queued.out()).toMatch(/488bcfb6\t.*\tsending\n/);
  });

  it('an ask Siren never sent reads no sends', async () => {
    const h = await listed(row({ status: 'pending', sendCount: 0, lastError: null }));
    expect(h.out()).toMatch(/488bcfb6\t.*\tsending\n/);
    expect(h.paths()).not.toContain(`GET /apps/requests/${REQUEST}`);
  });

  it("the list's own fields decide when the sends can't be read", async () => {
    const h = harness([reply(200, [app()]), list(row()), list(), found(row()), reply(500, { error: { message: 'down' } })], { env: { TZ: 'UTC' } });
    h.signedIn();
    expect(await h.run(['apps', 'requests', '--all']), h.err()).toBe(0);
    expect(h.out()).toMatch(/488bcfb6\t.*\tsend failed\n/);
  });
});

/** `siren apps requests <short id>`: the lookup by the id's start, the request, its app list and its deliveries. */
const view = async (request: Record<string, unknown>, deliveries: unknown[] = []) => {
  const h = harness([reply(200, { requests: [request] }), reply(200, request), reply(200, [app()]), reply(200, deliveries)], { env: { TZ: 'UTC' } });
  h.signedIn();
  expect(await h.run(['apps', 'requests', SHORT]), h.err()).toBe(0);
  return h;
};

describe('review round 6, C6-2: the request view says when every send failed', () => {
  it("488bcfb6's view says the send failed, with the error, and when Siren tries again", async () => {
    const h = await view(detail([failedSend()]));
    expect(h.out()).toContain(`  State     send failed: ${ERROR}\n`);
    expect(h.out()).toContain('  Answer    none yet. Siren tries again at 2026-11-29T06:55:11+00:00');
    expect(h.out()).not.toContain('waiting');
  });

  it('an ask that reached its app on one of two sends reads "waiting"', async () => {
    const h = await view(detail([failedSend(2), deliveredSend(1)], { sendCount: 2 }));
    expect(h.out()).toContain('  State     waiting\n');
    expect(h.out()).toContain('Siren sends it again if none comes by');
  });
});

describe('review round 6, C6-n7: a held ask Siren never sent says so', () => {
  it('reads "Siren hasn\'t sent it yet" and "sends it", not "again"', async () => {
    const held = detail([], { status: 'needs_attention', sendCount: 0, lastError: 'The app was turned off while Siren waited on this.' });
    const h = await view(held);
    expect(h.out()).toContain("SENDS\nSiren hasn't sent it yet.\n");
    expect(h.out()).not.toContain('latest 50 deliveries');
    expect(h.printed()).toContain(`siren apps resend ${SHORT} sends it.`);
  });
});

describe('review round 6, C6-n8: apps close says what a close costs once', () => {
  it('the answer after the question leaves it out', async () => {
    const closed = row({ status: 'dropped', lastError: 'Closed by admin@siren-uat.local, earning nothing from the app.' });
    const h = harness([reply(200, { requests: [closed] }), reply(200, detail([], { status: 'sent' })), reply(200, closed), reply(200, { requests: [closed] })], { typed: ['y'] });
    h.signedIn();
    expect(await runCli(['apps', 'close', SHORT], tty(h)), h.err()).toBe(0);
    const out = strip(h.out()).replace(/\s+/g, ' ');
    expect(out.match(/creates no obligation from the app/g)?.length, out).toBe(1);
  });

  it('with --yes, which asks nothing, the answer says it', async () => {
    const closed = row({ status: 'dropped' });
    const h = harness([reply(200, { requests: [closed] }), reply(200, closed), reply(200, { requests: [closed] })]);
    h.signedIn();
    expect(await h.run(['apps', 'close', SHORT, '--yes']), h.err()).toBe(0);
    expect(h.out()).toContain('Its transaction creates no obligation from the app.');
  });
});

describe('review round 6, C6-n9: help examples that change a live Siren carry --live', () => {
  it('apps resend and apps answer examples take --live, resend says a short id works, and the pool is not only cents', async () => {
    const resend = harness([]);
    expect(await resend.run(['apps', 'resend', '--help'])).toBe(0);
    expect(resend.out()).toContain('first 8 characters');
    expect(resend.out()).toContain('$ siren apps resend 182d1e9d --live');
    const answer = harness([]);
    expect(await answer.run(['apps', 'answer', '--help'])).toBe(0);
    expect(answer.out()).toContain(`$ siren apps answer 182d1e9d --body '{"outcome":"none"}' --live`);
    expect(answer.out().replace(/\s+/g, ' ')).toContain("smallest unit, such as cents for USD");
    const root = harness([]);
    expect(await root.run(['--help'])).toBe(0);
    expect(root.out()).toContain('$ siren apps apply --live');
  });
});

describe('review round 6, C6-n10: the token refusal never claims a session', () => {
  it('names siren login, not "your session"', async () => {
    const h = harness([], { env: { SIREN_TOKEN: `siren_pat_${'ab'.repeat(24)}`, SIREN_BASE_URL: 'http://127.0.0.1:39991' } });
    expect(await h.run(['apps', 'list', '--base-url', 'http://127.0.0.1:39992'])).toBe(1);
    expect(h.err()).not.toContain('your session');
    expect(h.err()).toContain('which siren login starts');
    expect(h.http.requests).toHaveLength(0);
  });
});

describe('review round 6 fix walk: a resend reads as the new send stands', () => {
  it('a resend of 47442239, whose first send failed, reads "sending", though Siren keeps the old error until the new try ends', async () => {
    const resent = row({ sendCount: 2 });
    const h = harness([reply(200, { requests: [resent] }), reply(200, resent), reply(200, { requests: [resent] })]);
    h.signedIn();
    expect(await h.run(['apps', 'resend', SHORT]), h.err()).toBe(0);
    expect(h.out()).toContain('State   sending');
    expect(h.out()).not.toContain('send failed');
  });
});
