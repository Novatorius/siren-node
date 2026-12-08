import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { sendReach, stateReason } from '../src/cli/commands/requests';
import { harness, session } from './cli-fakes';
import { appRecord } from './apps-siren-answers';
import { reply } from './http-fakes';

/*
 * Review round 7 (Source 17098), the apps findings: C7-1, the request
 * view's reason for an ask that needs a person, and C7-2, a delete held by
 * an open ask, with the nits C7-n2 to C7-n5.
 *
 * review-r7.json holds Siren's answers from PR 1188's preview as the
 * review saved them: ask 1bb31eb7 about transaction 7680, whose sends failed on a
 * host that didn't resolve, and ask 2054ce6a about transaction 7684, with the
 * stand-in sends r7-work/cases.py merged into it through relay2.py.
 */
const r7 = JSON.parse(readFileSync(new URL('./fixtures/review-r7.json', import.meta.url), 'utf8')) as Record<string, any>;
const UAT = 'https://uat.example.com/siren/v1';
const LIVE = ` --base-url ${UAT} --live`;
const DNS = 'The host name in the URL could not be found.';
const { f1, d2, d1, f2 } = r7.sends;

/** The app the review made, cli-review-r7 (app 34), with notify (app:78) and pays (app:79). */
const reviewApp = (features: Array<Record<string, unknown>> = [{}, {}], overrides: Record<string, unknown> = {}) => {
  const base = (appRecord().features as Array<Record<string, unknown>>)[0]!;
  return appRecord({
    id: 34,
    key: 'cli-review-r7',
    name: 'CLI review r7',
    features: [
      { ...base, id: 78, ref: 'app:78', key: 'notify', kind: 'postConversionAction', name: 'Approved conversions', ...features[0] },
      { ...base, id: 79, ref: 'app:79', key: 'pays', kind: 'incentiveType', name: 'CLI review r7 pays', ...features[1] },
    ],
    ...overrides,
  });
};

const live = (replies: Parameters<typeof harness>[0]) => {
  const h = harness(replies, { edition: 'production', env: { TZ: 'UTC' } });
  h.signedIn({ [UAT]: session({ baseUrl: UAT, edition: 'production', orgSlug: 'uat-org' }) });
  return h;
};

/**
 * `siren apps requests <whole id>` through a pipe: the request, the apps, the open ask's program, which still pays
 * through pays (review round 9, C9-1, read since), its deliveries, then the idPrefix lookup for its tip.
 */
const view = async (request: Record<string, unknown>, deliveries: unknown[] = r7.sends1bb31eb7) => {
  const open = ['pending', 'sent', 'needs_attention'].includes(String(request.status));
  const program = open ? [reply(200, { id: 1, name: 'CLI review r7', status: 'active', incentiveType: { id: 'app:79', name: 'Your apps' } })] : [];
  const h = live([reply(200, request), reply(200, [reviewApp()]), ...program, reply(200, deliveries), reply(200, { requests: [request], total: 1 })]);
  expect(await h.run(['apps', 'requests', String(request.id), '--base-url', UAT]), h.err()).toBe(0);
  return h;
};
const stateLine = (h: ReturnType<typeof harness>) => h.out().split('\n').find((line) => line.startsWith('  State'));

describe('review round 7, C7-1: the request view gives the reason from the request as it stands', () => {
  it("1bb31eb7, held after apps off, reads Siren's reason, never its old send's error", async () => {
    const held = { ...r7.request1bb31eb7, status: 'needs_attention', lastError: r7.turnedOff };
    const h = await view(held);
    expect(stateLine(h)).toBe(`  State     needs attention: ${r7.turnedOff}`);
    expect(h.out()).not.toContain(`needs attention: ${DNS}`);
  });

  it('2054ce6a, failed then delivered and then held for a person, reads Siren\'s reason, never the first send\'s error', async () => {
    const reason = 'No answer after 5 sends.';
    const held = { ...r7.request2054ce6a, ...r7.cases['attention-after-delivered'], lastError: reason };
    const h = await view(held, []);
    expect(stateLine(h)).toBe(`  State     needs attention: ${reason}`);
    expect(h.out()).not.toContain(DNS);
  });

  it('a held ask with no note of Siren\'s reads the state alone', async () => {
    const held = { ...r7.request2054ce6a, ...r7.cases['attention-after-delivered'], lastError: null };
    expect(stateLine(await view(held, []))).toBe('  State     needs attention');
  });

  it('a send error stays the reason while no later send reached the app', async () => {
    const h = await view(r7.request1bb31eb7);
    expect(stateLine(h)).toBe(`  State     send failed: ${DNS}`);
  });

  it("sendReach keeps a failed try's error only until a later send reaches the app", () => {
    expect(sendReach([d2, f1])).toEqual({ reach: 'delivered', error: null, nextTryAt: null });
    expect(sendReach([f1, d2])?.error).toBeNull();
    expect(sendReach([f2, d1])).toMatchObject({ reach: 'delivered', error: DNS });
    expect(sendReach([f1])).toMatchObject({ reach: 'failed', error: DNS });
  });

  it('stateReason reads lastError for needs attention, the sends for send failed, and nothing for any other state', () => {
    const row = (over: Record<string, unknown>) => ({ ...r7.request2054ce6a, ...over });
    expect(stateReason(row({ status: 'needs_attention', lastError: r7.turnedOff }), sendReach([f1]))).toBe(r7.turnedOff);
    expect(stateReason(row({ status: 'sent', lastError: DNS }), sendReach([f1]))).toBe(DNS);
    expect(stateReason(row({ status: 'sent', lastError: DNS }), sendReach([f2, d1]))).toBeNull();
    expect(stateReason(row({ status: 'sent', lastError: null }), sendReach([d2, f1]))).toBeNull();
    expect(stateReason(row({ status: 'dropped', lastError: r7.closedNote }))).toBeNull();
  });
});

/** The 409 Siren gave the review's last delete: app:79 counted once, for ask 2054ce6a, and that ask again in openRequests. */
const heldByAsk = () =>
  reply(409, {
    error: {
      message: 'Programs, program groups, distributors, collaborator groups or autofulfillers still use features of "CLI review r7", so it can\'t be deleted. The app\'s page lists each one. Turn it off instead. Siren then stops calling it and keeps what it already did.',
      code: 'app_in_use',
      context: { reason: 'app_in_use', uses: { 'app:79': 1 }, openRequests: 1, waitingSales: 0 },
    },
  });
/** GET /apps/cli-review-r7 then: no record selects either feature, and app:79's one use is its open ask. */
const unpicked = () => reply(200, reviewApp([{ uses: 0, openRequests: 0, usedBy: [] }, { uses: 1, openRequests: 1, usedBy: [] }]));
const openAsk = { ...r7.request2054ce6a, status: 'sent', sendCount: 1, lastError: DNS };
const none = () => reply(200, { requests: [] });
/** The open asks read once per open status: pending, sent, answered, applying, needs_attention. */
const asksByStatus = (sent: unknown[] = [openAsk]) => [none(), reply(200, { requests: sent }), none(), none(), none()];

describe('review round 7, C7-2: an open ask that holds a delete', () => {
  it('reads records as uses less open asks, names the ask, and prints the close that ends it, then the delete', async () => {
    const h = live([heldByAsk(), unpicked(), ...asksByStatus()]);
    expect(await h.run(['apps', 'delete', 'cli-review-r7', '--yes', '--base-url', UAT, '--live'])).toBe(1);
    const err = h.err();
    expect(err).not.toContain('Records still select');
    expect(err).not.toContain('change each record');
    expect(err).toContain('It has 1 open ask: 2054ce6a.');
    expect(err).toContain(`Close 2054ce6a first, and its transaction creates no obligation from the app: siren apps close 2054ce6a --yes${LIVE}\n`);
    expect(err).toContain(`Then run siren apps delete cli-review-r7 --yes${LIVE}.`);
    // Each open status is read for the app's asks.
    const statuses = h.http.requests.slice(2).map((request) => new URL(request.url).searchParams.get('status'));
    expect(statuses).toEqual(['pending', 'sent', 'answered', 'applying', 'needs_attention']);
    expect(h.http.requests.slice(2).every((request) => new URL(request.url).searchParams.get('appId') === '34')).toBe(true);
  });

  it('the printed close and the printed delete then run as printed', async () => {
    const h = live([heldByAsk(), unpicked(), ...asksByStatus()]);
    expect(await h.run(['apps', 'delete', 'cli-review-r7', '--yes', '--base-url', UAT, '--live'])).toBe(1);
    const close = /: (siren apps close .*)\n/.exec(h.err())![1]!;
    const remove = /Then run (siren apps delete .*)\.\n/.exec(h.err())![1]!;
    const closed = { ...openAsk, status: 'dropped', lastError: r7.closedNote };
    const after = live([reply(200, { requests: [openAsk], total: 1 }), reply(200, closed), reply(200, { requests: [openAsk], total: 1 }), reply(204)]);
    expect(await after.run(close.split(' ').slice(1)), after.err()).toBe(0);
    expect(after.out()).toContain('Closed 2054ce6a. Its transaction creates no obligation from the app.');
    expect(await after.run(remove.split(' ').slice(1)), after.err()).toBe(0);
    expect(after.out()).toContain('Deleted cli-review-r7.');
  });

  it('an ask whose answer Siren is applying, and a payout, get no close line', async () => {
    const applying = { ...openAsk, id: 'apr_aaaa0000aaaa0000aaaa0000aaaa0000', status: 'applying', answeredBy: 'app:34' };
    const payout = { ...openAsk, id: 'apr_bbbb0000bbbb0000bbbb0000bbbb0000', kind: 'payoutMethod', subject: { type: 'payout', id: '88' }, status: 'needs_attention' };
    const h = live([heldByAsk(), unpicked(), none(), none(), none(), reply(200, { requests: [applying] }), reply(200, { requests: [payout] })]);
    expect(await h.run(['apps', 'delete', 'cli-review-r7', '--yes', '--base-url', UAT, '--live'])).toBe(1);
    expect(h.err()).toContain("Siren is applying the app's answer to aaaa0000, which ends it.");
    expect(h.err()).toContain('It has 2 open asks: aaaa0000 and bbbb0000.');
    expect(h.err()).toContain(`Answer bbbb0000 by hand with what the app did, which siren apps requests bbbb0000 --base-url ${UAT} shows.`);
    expect(h.err()).not.toContain('apps close');
  });

  it('a record that still selects a feature keeps its line beside the close line', async () => {
    const picked = reply(200, reviewApp([{ uses: 0, openRequests: 0, usedBy: [] }, { uses: 2, openRequests: 1, usedBy: [{ record: 'program', id: 54 }] }]));
    const h = live([heldByAsk(), picked, ...asksByStatus(), reply(200, { id: 54, name: 'CLI review r7', status: 'active' })]);
    expect(await h.run(['apps', 'delete', 'cli-review-r7', '--yes', '--base-url', UAT, '--live'])).toBe(1);
    expect(h.err()).toContain('still selects app:79');
    expect(h.err()).toContain(`Close 2054ce6a first, and its transaction creates no obligation from the app: siren apps close 2054ce6a --yes${LIVE}`);
  });

  it("when the asks can't be read, it says how many and where they are listed, as before", async () => {
    const h = live([heldByAsk(), unpicked(), reply(500, { error: { message: 'down' } })]);
    expect(await h.run(['apps', 'delete', 'cli-review-r7', '--yes', '--base-url', UAT, '--live'])).toBe(1);
    expect(h.err()).toContain(`It has 1 open ask, which siren apps requests --app cli-review-r7 --base-url ${UAT} lists.`);
    expect(h.err()).not.toContain('change each record');
  });
});

describe('review round 7, the apps nits', () => {
  it('C7-n2: a resend of a request Siren never sent says "Sent", and one sent before says "Sent ... again"', async () => {
    const tell = { ...r7.request1bb31eb7, id: 'apr_349ed86d255af4f81dffc7e08d248aa2', mode: 'tell', kind: 'postConversionAction', status: 'sent', sendCount: 1 };
    const first = live([reply(200, tell), reply(200, { requests: [tell], total: 1 })]);
    expect(await first.run(['apps', 'resend', tell.id, '--base-url', UAT, '--live']), first.err()).toBe(0);
    expect(first.out().split('\n')[0]).toBe('Sent 349ed86d');
    const again = live([reply(200, { ...tell, sendCount: 2 }), reply(200, { requests: [tell], total: 1 })]);
    expect(await again.run(['apps', 'resend', tell.id, '--base-url', UAT, '--live']), again.err()).toBe(0);
    expect(again.out().split('\n')[0]).toBe('Sent 349ed86d again');
  });

  it("C7-n3: the sends' last column is RESULT, since a failed try holds Siren's own error, which the app never said", async () => {
    const h = await view(r7.request1bb31eb7);
    expect(h.out()).toContain('#\tSTATUS\tHTTP\tRESULT\n');
    expect(h.out()).not.toContain('THE APP SAID');
  });

  it('C7-n4: an answer to a tell says a tell takes no answer, and never to fix it and run again', async () => {
    const tell = { ...r7.request1bb31eb7, id: 'apr_349ed86d255af4f81dffc7e08d248aa2', mode: 'tell', kind: 'postConversionAction' };
    const refused = reply(422, { error: { message: 'This request only told the app something, so it takes no answer.', code: 'app_answer_invalid', context: {} } });
    const h = live([refused, reply(200, tell)]);
    expect(await h.run(['apps', 'answer', tell.id, '--body', '{"outcome":"none"}', '--base-url', UAT, '--live'])).toBe(1);
    expect(h.err()).toBe(`siren: This request only told the app something, so it takes no answer. Run siren apps requests ${tell.id} --base-url ${UAT} to see where it stands.\n`);
  });

  it('C7-n5: a Siren with no personal access tokens says so, never "Not found"', async () => {
    const h = harness([reply(404, { error: { message: 'Not found.' } })], { edition: 'production', env: { SIREN_TOKEN: `siren_pat_${'ab'.repeat(24)}`, SIREN_BASE_URL: UAT } });
    expect(await h.run(['apps', 'list']), h.err()).toBe(1);
    expect(h.err()).toContain("siren: This Siren can't check a personal access token. It answered 404 to GET /personal-tokens/current, so it takes no SIREN_TOKEN yet.");
    expect(h.err()).not.toContain('Not found');
  });
});
