import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { HttpRequest, HttpResponse } from '../src/http';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';

/*
 * The request state matrix (review round 7, Source 17098). Every request
 * state runs through the three views that name it, `siren apps requests`
 * (the list), `siren apps requests <id>` (the request view) and `siren
 * explain sale` (its Apps row), and each cell is the exact line that view
 * prints. Each fix round so far made the next round's rough finding by
 * changing one view's word for one state: C6-2's fix made C7-1. A change
 * that moves any cell has to change this table on purpose, and the test
 * also checks that the three views say the same word for each state.
 *
 * The requests are ask 488bcfb6 about sale 7658 (explain-r6.json, as round
 * 6's review saved it from PR 1188's preview), in each state Siren writes.
 * The sends are the ones r7-work/cases.py merged through relay2.py in round
 * 7 (review-r7.json): f1, a send whose five tries failed on a host that
 * didn't resolve, d2 and d1, sends the app took with a 200, and f2, a
 * failed send Siren tries again. The notes are Siren's own words: those the
 * round 7 review read live (turnedOff, closedNote), and the drop
 * and archive notes from AppWaitLimits::dropNote and
 * AppRequestService::archivedWords on Siren PR 1188.
 *
 * Siren is a fake routed by path, so a view that reads more or less than
 * before still gets the same answers.
 */
const r6 = JSON.parse(readFileSync(new URL('./fixtures/records/explain-r6.json', import.meta.url), 'utf8')) as Record<string, any>;
const r7 = JSON.parse(readFileSync(new URL('./fixtures/review-r7.json', import.meta.url), 'utf8')) as Record<string, any>;
const UAT = 'https://uat.example.com/siren/v1';
const DNS = 'The host name in the URL could not be found.';
const REGISTRY = [{ code: 'USD', name: 'US Dollar', symbol: '$', symbolPosition: 'before', scale: 2, decimalPlaces: 2, type: 'monetary', isDefault: true }];
const ID = r6.request7658.id as string;
const { f1, d2, d1, f2 } = r7.sends;
/** Send 1 of 488bcfb6 as Siren listed it: one failed try, tried again a minute later. */
const failedOnce = r6.request7658.attempts[0];
/** A send Siren queued and hasn't tried yet. */
const queued = { ...failedOnce, status: 'pending', tries: 0, error: null, lastTriedAt: null, nextTryAt: failedOnce.queuedAt };
const AWARD = { outcome: 'award', units: 'USD', pool: 250, engagementIds: [41647] };
const ADMIN = { id: 1, email: 'admin@siren-uat.local' };

interface StateCase {
  /** The state's name in the review's list. */
  name: string;
  /** The fields Siren holds on the request in this state, over the base ask. */
  request: Record<string, unknown>;
  /** The app's status, or null when the app is deleted. */
  app?: 'active' | 'inactive' | null;
  /** The feature's status. */
  feature?: 'active' | 'archived';
}

const base = { ...r6.request7658, answer: null, answeredByUser: null, answeredBy: null, answeredAt: null, lastError: null };
const CASES: StateCase[] = [
  { name: 'waiting', request: { status: 'sent', sendCount: 1, attempts: [d1] } },
  { name: 'sending', request: { status: 'sent', sendCount: 1, attempts: [queued] } },
  { name: 'send failed', request: { status: 'sent', sendCount: 1, lastError: DNS, attempts: [failedOnce] } },
  { name: 'failed then delivered', request: { status: 'sent', ...r7.cases['failed-then-delivered'] } },
  { name: 'delivered then failed', request: { status: 'sent', ...r7.cases['delivered-then-failed'] } },
  { name: 'all tries spent', request: { status: 'sent', sendCount: 1, lastError: DNS, attempts: [f1] } },
  // As ask 1bb31eb7 was in round 7 (C7-1): its send failed, then the app was turned off and Siren held it for a person.
  { name: 'held while the app is off', app: 'inactive', request: { status: 'needs_attention', sendCount: 1, lastError: r7.turnedOff, attempts: [failedOnce] } },
  { name: 'answered by the app', request: { status: 'applied', sendCount: 1, answer: AWARD, answeredBy: 'app:31', answeredAt: '2026-11-29T06:54:30+00:00', attempts: [d1] } },
  { name: 'answered by hand, with a reward', request: { status: 'applied', sendCount: 1, answer: AWARD, answeredBy: 'user:1', answeredByUser: ADMIN, answeredAt: '2026-11-29T07:00:00+00:00', lastError: r7.turnedOff, attempts: [failedOnce] } },
  { name: 'answered by hand, with no reward', request: { status: 'applied', sendCount: 1, answer: { outcome: 'none' }, answeredBy: 'user:1', answeredByUser: ADMIN, answeredAt: '2026-11-29T07:00:00+00:00', attempts: [failedOnce] } },
  { name: 'closed by a person', request: { status: 'dropped', sendCount: 1, lastError: r7.closedNote, attempts: [failedOnce] } },
  { name: 'set aside or timed out', request: { status: 'dropped', sendCount: 2, lastError: "Dropped: the app didn't answer within 24 hours.", attempts: [f2, d1] } },
  { name: "the app's feature archived", feature: 'archived', request: { status: 'needs_attention', sendCount: 1, lastError: 'CLI review r6 pays is archived, so Siren stopped asking. Put it back in siren.app.json and run apps apply, then send this again.', attempts: [d1] } },
  { name: 'the app deleted', app: null, request: { status: 'applied', sendCount: 1, answer: AWARD, answeredBy: 'app:31', answeredAt: '2026-11-29T06:54:30+00:00', attempts: [d1] } },
];

/**
 * Each state's three cells: the list's row through a pipe, the request
 * view's State line, and explain's Apps row. Change a cell only on purpose.
 */
const MATRIX: Record<string, [list: string, view: string, explain: string]> = {
  waiting: [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\tsale 7658\t1\twaiting',
    '  State     waiting',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · waiting · about sale 7658',
  ],
  sending: [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\tsale 7658\t1\tsending',
    '  State     sending',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · sending · about sale 7658',
  ],
  'send failed': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\tsale 7658\t1\tsend failed',
    `  State     send failed: ${DNS}`,
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · send failed · about sale 7658',
  ],
  'failed then delivered': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\tsale 7658\t2\twaiting',
    '  State     waiting',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · waiting · about sale 7658',
  ],
  'delivered then failed': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\tsale 7658\t2\twaiting',
    '  State     waiting',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · waiting · about sale 7658',
  ],
  'all tries spent': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\tsale 7658\t1\tsend failed',
    `  State     send failed: ${DNS}`,
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · send failed · about sale 7658',
  ],
  'held while the app is off': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\tsale 7658\t1\tneeds attention',
    `  State     needs attention: ${r7.turnedOff}`,
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · needs attention · about sale 7658',
  ],
  'answered by the app': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\tsale 7658\t1\tapplied',
    '  State     applied',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · applied · about sale 7658',
  ],
  'answered by hand, with a reward': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\tsale 7658\t1\tapplied',
    '  State     applied',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · applied · about sale 7658',
  ],
  'answered by hand, with no reward': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\tsale 7658\t1\tapplied',
    '  State     applied',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · applied · about sale 7658',
  ],
  'closed by a person': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\tsale 7658\t1\tdropped',
    '  State     dropped',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · dropped · about sale 7658',
  ],
  'set aside or timed out': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\tsale 7658\t2\tdropped',
    '  State     dropped',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · dropped · about sale 7658',
  ],
  "the app's feature archived": [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\tsale 7658\t1\tneeds attention',
    '  State     needs attention: CLI review r6 pays is archived, so Siren stopped asking. Put it back in siren.app.json and run apps apply, then send this again.',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · needs attention · about sale 7658',
  ],
  'the app deleted': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tapp 31\tapp:74\tsale 7658\t1\tapplied',
    '  State     applied',
    '  488bcfb6  a deleted app · app:74 · ask · applied · about sale 7658',
  ],
};

const json = (body: unknown): HttpResponse => reply(200, body);

/** Siren for one state, by path: the request, its list rows, the app, and what explain reads about sale 7658. */
function sirenFor(state: StateCase): (request: HttpRequest) => HttpResponse {
  const detail = { ...base, ...state.request };
  const { data: _data, answer: _answer, answeredByUser: _user, attempts, ...row } = detail as Record<string, unknown>;
  const app = state.app === null ? undefined : { ...r6.app31, status: state.app ?? 'active', features: (r6.app31.features as Array<Record<string, unknown>>).map((item) => (item.ref === 'app:74' ? { ...item, status: state.feature ?? 'active' } : item)) };
  const deliveries = (attempts as Array<Record<string, unknown>>).map((send) => ({
    id: 900 + Number(send.send),
    eventId: `${ID}.${String(send.send)}`,
    eventType: 'app.request',
    status: send.status,
    httpStatusCode: send.httpStatus,
    responseBody: '',
    errorMessage: send.error,
    attemptCount: send.tries,
    createdAt: send.queuedAt,
  }));
  return (request) => {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/siren\/v1/, '');
    const query = Object.fromEntries(url.searchParams);
    if (path === `/apps/requests/${ID}`) return json(detail);
    if (path === '/apps/requests') {
      if (query.idPrefix !== undefined) return json({ requests: ID.startsWith(query.idPrefix) ? [row] : [], total: 1 });
      if (query.status !== undefined) return json({ requests: query.status === row.status ? [row] : [] });
      return json({ requests: [row] });
    }
    if (path === '/apps') return json(app === undefined ? [] : [app]);
    if (path === `/apps/${String(r6.app31.key)}/deliveries`) return json(deliveries);
    if (path === '/notes/chain') return json(r6.chain7658Deciding);
    if (path === '/registries/currencies') return json(REGISTRY);
    if (path === '/programs/48') return json(r6.program48);
    if (path === '/notes') return json({ items: [], total: 0 });
    if (path === '/apps/award-waits') return json({ data: [] });
    return reply(404, { error: { message: `The matrix's Siren has no ${request.method} ${path}.` } });
  };
}

async function run(state: StateCase, argv: string[]): Promise<string> {
  const h = harness([], { edition: 'production', env: { TZ: 'UTC' } });
  h.signedIn({ [UAT]: session({ baseUrl: UAT, edition: 'production', orgSlug: 'uat-org' }) });
  const answer = sirenFor(state);
  h.http.send = async (request) => {
    h.http.requests.push(request);
    return answer(request);
  };
  expect(await h.run([...argv, '--base-url', UAT]), h.err()).toBe(0);
  return h.out();
}

/** The three cells one state prints now. */
async function cells(state: StateCase): Promise<[string, string, string]> {
  const list = (await run(state, ['apps', 'requests', '--all'])).split('\n').find((line) => line.startsWith('488bcfb6\t')) ?? '(no row)';
  const view = (await run(state, ['apps', 'requests', ID])).split('\n').find((line) => line.startsWith('  State')) ?? '(no State line)';
  const explain = (await run(state, ['explain', 'sale', '7658'])).split('\n').find((line) => line.startsWith('  488bcfb6  ')) ?? '(no Apps row)';
  return [list, view, explain];
}

/** The state word in each cell: the list's last column, the view's State up to its reason, and explain's fourth part. */
const words = ([list, view, explain]: readonly string[]): string[] => [list!.split('\t').at(-1)!, view!.replace(/^ {2}State {5}/, '').replace(/:.*$/, ''), explain!.split(' · ')[3]!];

describe('the request state matrix: every state, in the list, the request view and explain', () => {
  it('has a row for each state, and three cells in each', () => {
    expect(CASES.map((state) => state.name)).toEqual(Object.keys(MATRIX));
    expect(Object.values(MATRIX).flat()).toHaveLength(42);
  });

  for (const state of CASES) {
    it(state.name, async () => {
      const printed = await cells(state);
      expect(printed).toEqual(MATRIX[state.name]);
      // The three views name the state in one word, whatever else a view adds.
      expect(new Set(words(printed)).size, words(printed).join(' | ')).toBe(1);
    });
  }
});
