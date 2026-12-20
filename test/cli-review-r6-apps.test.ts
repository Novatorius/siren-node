import { describe, expect, it } from 'vitest';
import { sendReach } from '../src/cli/commands/requests';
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
});

describe('review round 6, C6-2: the request list reads the sends of an ask whose latest try failed', () => {
  it('an ask Siren never sent reads no sends', async () => {
    const h = await listed(row({ status: 'pending', sendCount: 0, lastError: null }));
    expect(h.out()).toMatch(/488bcfb6\t.*\tsending\n/);
    expect(h.paths()).not.toContain(`GET /apps/requests/${REQUEST}`);
  });
});

describe('review round 6, C6-n8: apps close says what a close costs once', () => {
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

