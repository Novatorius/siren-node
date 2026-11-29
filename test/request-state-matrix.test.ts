import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { HttpRequest, HttpResponse } from '../src/http';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';

/*
 * The request state matrix (review round 7, Source 17098, and round 8,
 * Source 17113, which added a hand answer after the program left the app,
 * the ask Siren drops when it refuses an answer then, and the rule line's
 * cells below). Round 9, Source 17132, added five states a person reached
 * that it lacked: an ask held after its program left the app, a hand answer
 * Siren applied after the program was deleted, an answer not yet applied
 * while the app is off, an ask held with the app off and the feature
 * archived, and a held tell whose feature nothing picks. Round 10, Source
 * 17146, added five more: an open ask whose program is in the trash, which
 * Siren holds from PR 1188's 4ceacdc60d, one whose program Siren purged,
 * an ask dropped with the dropReason program_deleted, a held tell whose
 * feature Siren deleted, and a hand answer Siren took on a restored
 * program, which comes back inactive and pays nothing. Every request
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
  /** Program 48 as Siren answers it, when it pays another way than through the app (review round 8, C8-2). */
  program?: Record<string, unknown>;
  /** The sale's chain, when it isn't the one with Siren still deciding (review round 9). */
  chain?: Record<string, unknown>;
  /** Program 48 purged, so Siren answers 404 for it (review round 10, C10-2). */
  purged?: boolean;
  /** A feature Siren deleted, left out of the app's features (review round 10, C10-1). */
  deletedFeature?: string;
}

/** Program 48 after it left the app for 10% of each sale, as program 58 did in round 8. */
const PERCENT = { ...r6.program48, incentiveType: { id: 'saleTransactionPercentage', name: 'Percentage of Transaction' }, incentiveTypeArgs: { activeConversionTypes: '["sale"]', transactionPercent: '10' } };
const ARCHIVED_NOTE = 'CLI review r6 pays is archived, so Siren stopped asking. Put it back in siren.app.json and run apps apply, then send this again.';
/** Program 48 once it is deleted, as Siren keeps a deleted program (review round 9, C9-2). */
const DELETED = { ...r6.program48, status: 'deleted' };
/** Sale 7658's chain once Siren set the sale aside after a hand answer (review round 9, C9-2, as sale 7753 read). */
const SET_ASIDE = structuredClone(r6.chain7658Deciding);
SET_ASIDE.chains[0].paths[0].notCredited = 'app_set_aside';
SET_ASIDE.chains[0].outcome = 'none';
/** Sale 7658's chain with conversion 5697 approved, the conversion round 9's held tell 529036fb was about. */
const CONVERTED = structuredClone(r6.chain7658Deciding);
CONVERTED.chains[0].paths[0].conversions = [{ id: 5697, status: 'approved', type: 'sale', dateCreated: '2026-11-29T06:54:00+00:00' }];
/** A tell to notify (app:73) about conversion 5697, held for a person while the app was off (review round 9, C9-n2). */
/** Sale 7658's chain once a hand answer was applied on a restored, inactive program, as sale 7794 read: the engagement lost. */
const LOST = structuredClone(r6.chain7658Deciding);
delete LOST.chains[0].paths[0].notCredited;
LOST.chains[0].paths[0].state = 'lost';
LOST.chains[0].outcome = 'none';
/** Program 48 once restored from the trash, which Siren brings back inactive (review round 10, C10-n12, as program 77 read). */
const RESTORED = { ...r6.program48, status: 'inactive' };
const TELL = { feature: 'app:73', kind: 'postConversionAction', mode: 'tell', subject: { type: 'conversion', id: '5697' }, data: { conversion: { id: 5697 } } };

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
  { name: "the app's feature archived", feature: 'archived', request: { status: 'needs_attention', sendCount: 1, lastError: ARCHIVED_NOTE, attempts: [d1] } },
  { name: 'the app deleted', app: null, request: { status: 'applied', sendCount: 1, answer: AWARD, answeredBy: 'app:31', answeredAt: '2026-11-29T06:54:30+00:00', attempts: [d1] } },
  // Review round 8, C8-2: ask 0444827d, answered by hand after its program left the app, which Siren applied by the program's rule.
  { name: 'answered by hand, after the program left the app', program: PERCENT, request: { status: 'applied', sendCount: 1, answer: AWARD, answeredBy: 'user:1', answeredByUser: ADMIN, answeredAt: '2026-11-29T07:00:00+00:00', attempts: [failedOnce] } },
  // Review round 8, C8-2: the same ask once Siren refuses that answer, from PR 1188's 289fa1603d: it drops the ask with
  // AppWaitLimits' note and sets the sale aside.
  { name: 'an answer refused after the program left the app', feature: 'archived', program: PERCENT, request: { status: 'dropped', sendCount: 1, lastError: 'Dropped: its program no longer pays through the app, so Siren stopped waiting.', attempts: [failedOnce] } },
  // Review round 9, C9-1: asks d5308966 and 068b2570, held while the app was off, in the minutes after program 63 moved
  // to 10% of each sale and before Siren's pass dropped them.
  { name: 'held for a person after the program left the app', app: 'inactive', program: PERCENT, request: { status: 'needs_attention', sendCount: 0, lastError: r7.turnedOff, attempts: [] } },
  // Review round 9, C9-2: ask 2f353273, answered by hand after program 65 was deleted, which Siren took and then set the sale aside.
  { name: 'answered by hand after the program was deleted, the sale set aside', app: 'inactive', program: DELETED, chain: SET_ASIDE, request: { status: 'applied', sendCount: 1, answer: AWARD, answeredBy: 'user:1', answeredByUser: ADMIN, answeredAt: '2026-11-29T07:00:00+00:00', lastError: r7.turnedOff, attempts: [failedOnce] } },
  // Review round 9, C9-n3: ask 6c8170c9 in the second between a hand answer and Siren applying it, with the app off.
  { name: 'answered by hand while the app is off, not applied yet', app: 'inactive', request: { status: 'answered', sendCount: 1, answer: AWARD, answeredBy: 'user:1', answeredByUser: ADMIN, answeredAt: '2026-11-29T07:00:00+00:00', lastError: r7.turnedOff, attempts: [failedOnce] } },
  // Review round 9, C9-n1: ask 02e1c2f1, held while the app was off, then pays archived.
  { name: 'held while the app is off and its feature archived', app: 'inactive', feature: 'archived', request: { status: 'needs_attention', sendCount: 0, lastError: r7.turnedOff, attempts: [] } },
  // Review round 9, C9-n2: tell 529036fb, held for notify while the app was off, after program 60 took notify off.
  { name: 'a held tell whose feature no record picks', app: 'inactive', chain: CONVERTED, request: { ...TELL, status: 'needs_attention', sendCount: 0, lastError: r7.turnedOff, attempts: [] } },
  // Review round 10, C10-2: ask 15872cf0, held while the app was off, after program 77 went to the trash on 4ceacdc60d.
  { name: 'held while its program is in the trash', app: 'inactive', program: DELETED, request: { status: 'needs_attention', sendCount: 0, lastError: r7.turnedOff, attempts: [] } },
  // Review round 10, C10-n4: ask d83eacfb, open after program 78's purge, which Siren answers 404 for, before the drop.
  { name: 'held after its program was purged', app: 'inactive', purged: true, request: { status: 'needs_attention', sendCount: 0, lastError: r7.turnedOff, attempts: [] } },
  // Review round 10: ask d83eacfb once Siren dropped it after the purge, with the dropReason it gave.
  { name: 'dropped after its program was purged', app: 'inactive', purged: true, chain: SET_ASIDE, request: { status: 'dropped', sendCount: 0, dropReason: 'program_deleted', lastError: 'Dropped: its program was deleted.', attempts: [] } },
  // Review round 10, C10-1: tell 788ff2c9, held for notify after the apply deleted notify, with the app on again.
  { name: 'a held tell whose feature Siren deleted', deletedFeature: 'app:73', chain: CONVERTED, request: { ...TELL, status: 'needs_attention', sendCount: 0, lastError: r7.turnedOff, attempts: [] } },
  // Review round 10, C10-2 and C10-n12: ask 15872cf0 answered by hand right after program 77's restore, which paid nothing.
  { name: 'answered by hand on a restored, inactive program', program: RESTORED, chain: LOST, request: { status: 'applied', sendCount: 0, answer: AWARD, answeredBy: 'user:1', answeredByUser: ADMIN, answeredAt: '2026-11-29T07:00:00+00:00', attempts: [] } },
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
  'answered by hand, after the program left the app': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\tsale 7658\t1\tapplied',
    '  State     applied',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · applied · about sale 7658',
  ],
  'an answer refused after the program left the app': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\tsale 7658\t1\tdropped',
    '  State     dropped',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · dropped · about sale 7658',
  ],
  'held for a person after the program left the app': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\tsale 7658\t0\tdropping',
    '  State     dropping: Program 48 pays another way now, so Siren drops this ask, and its sale earns nothing from the app.',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · dropping · about sale 7658',
  ],
  'answered by hand after the program was deleted, the sale set aside': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\tsale 7658\t1\tapplied',
    '  State     applied',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · applied · about sale 7658',
  ],
  'answered by hand while the app is off, not applied yet': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\tsale 7658\t1\tanswered',
    '  State     answered',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · answered · about sale 7658',
  ],
  'held while the app is off and its feature archived': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\tsale 7658\t0\tneeds attention',
    `  State     needs attention: ${r7.turnedOff}`,
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · needs attention · about sale 7658',
  ],
  'a held tell whose feature no record picks': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tnotify\tconversion 5697\t0\tneeds attention',
    `  State     needs attention: ${r7.turnedOff}`,
    '  488bcfb6  cli-review-r6 · notify (app:73) · tell · needs attention · about conversion 5697',
  ],
  'held while its program is in the trash': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\tsale 7658\t0\tneeds attention',
    '  State     needs attention: Program 48 is in the trash, so Siren holds this ask and takes no answer for it. Restore the program and turn it on, then answer it.',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · needs attention · about sale 7658',
  ],
  'held after its program was purged': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\tsale 7658\t0\tdropping',
    '  State     dropping: Program 48 is deleted, so Siren drops this ask, and its sale earns nothing from the app.',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · dropping · about sale 7658',
  ],
  'dropped after its program was purged': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\tsale 7658\t0\tdropped',
    '  State     dropped',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · dropped · about sale 7658',
  ],
  'a held tell whose feature Siren deleted': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tapp:73\tconversion 5697\t0\tneeds attention',
    "  State     needs attention: Its feature is gone from the app, so Siren can't send it again. Close it to clear it.",
    '  488bcfb6  cli-review-r6 · app:73 · tell · needs attention · about conversion 5697',
  ],
  'answered by hand on a restored, inactive program': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\tsale 7658\t0\tapplied',
    '  State     applied',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · applied · about sale 7658',
  ],
};

const json = (body: unknown): HttpResponse => reply(200, body);

/** Siren for one state, by path: the request, its list rows, the app, and what explain reads about sale 7658. */
function sirenFor(state: StateCase): (request: HttpRequest) => HttpResponse {
  const detail = { ...base, ...state.request };
  const { data: _data, answer: _answer, answeredByUser: _user, attempts, ...row } = detail as Record<string, unknown>;
  const app =
    state.app === null
      ? undefined
      : { ...r6.app31, status: state.app ?? 'active', features: (r6.app31.features as Array<Record<string, unknown>>).filter((item) => item.ref !== state.deletedFeature).map((item) => (item.ref === 'app:74' ? { ...item, status: state.feature ?? 'active' } : item)) };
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
    if (path === '/notes/chain') return json(state.chain ?? r6.chain7658Deciding);
    if (path === '/registries/currencies') return json(REGISTRY);
    if (path === '/programs/48') return state.purged === true ? reply(404, { error: 'No record found with that ID.' }) : json(state.program ?? r6.program48);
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
    expect(Object.values(MATRIX).flat()).toHaveLength(78);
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

/*
 * Review round 8, C8-2: explain's rule line for a reward an answer named,
 * one cell for each way the answered amount and the reward can stand. The
 * sale is 7661 from explain-r6.json, a $5.00 sale whose ask d30112d0 was
 * answered with a pool of 250. Each cell is the exact line explain prints.
 */
interface RuleCase {
  name: string;
  /** The reward Siren made, in cents. */
  reward: number;
  /** Who answered: the app or admin@siren-uat.local. */
  by: 'app' | 'hand';
  program: Record<string, unknown>;
  /** The answer's pool, or null for an answer that names none. */
  pool: number | null;
}

const RULE_CASES: RuleCase[] = [
  { name: 'answered by the app, applied as answered', reward: 250, by: 'app', program: r6.program48, pool: 250 },
  { name: 'answered by hand, applied as answered', reward: 250, by: 'hand', program: r6.program48, pool: 250 },
  { name: 'answered by hand, applied as answered, the program moved on after', reward: 250, by: 'hand', program: PERCENT, pool: 250 },
  { name: "answered by hand, the program's rate applied", reward: 50, by: 'hand', program: PERCENT, pool: 250 },
  { name: "answered by the app, the program's rate applied", reward: 50, by: 'app', program: PERCENT, pool: 250 },
  { name: 'answered by hand, another amount applied, the program still the app', reward: 50, by: 'hand', program: r6.program48, pool: 250 },
];

const RULES: Record<string, string> = {
  'answered by the app, applied as answered': 'CLI review r6 decided $2.50 USD for CLI review r6 (program 48) in request d30112d0.',
  'answered by hand, applied as answered': 'admin@siren-uat.local set $2.50 USD by hand for CLI review r6 (program 48) in request d30112d0.',
  'answered by hand, applied as answered, the program moved on after': 'admin@siren-uat.local set $2.50 USD by hand for CLI review r6 (program 48) in request d30112d0.',
  "answered by hand, the program's rate applied":
    'admin@siren-uat.local answered $2.50 USD by hand in request d30112d0. Siren gave $0.50 USD, since CLI review r6 (program 48) pays 10% of each sale now and no longer pays through the app.',
  "answered by the app, the program's rate applied": 'CLI review r6 answered $2.50 USD in request d30112d0. Siren gave $0.50 USD, since CLI review r6 (program 48) pays 10% of each sale now and no longer pays through the app.',
  'answered by hand, another amount applied, the program still the app': "admin@siren-uat.local answered $2.50 USD by hand in request d30112d0. Siren's reward for CLI review r6 (program 48) is $0.50 USD.",
};

async function ruleLine(rule: RuleCase): Promise<string> {
  const chain = structuredClone(r6.chain7661);
  chain.chains[0].paths[0].obligations[0] = { ...chain.chains[0].paths[0].obligations[0], value: rule.reward };
  const hand = rule.by === 'hand';
  const detail = { ...r6.request7661, answeredBy: hand ? 'user:1' : 'app:31', answeredByUser: hand ? ADMIN : null, answer: rule.pool === null ? null : { ...r6.request7661.answer, pool: rule.pool } };
  const h = harness([], { edition: 'production', env: { TZ: 'UTC' } });
  h.signedIn({ [UAT]: session({ baseUrl: UAT, edition: 'production', orgSlug: 'uat-org' }) });
  h.http.send = async (request) => {
    h.http.requests.push(request);
    const path = new URL(request.url).pathname.replace(/^\/siren\/v1/, '');
    if (path === `/apps/requests/${String(detail.id)}`) return json(detail);
    if (path === '/apps/requests') return json({ requests: [{ ...r6.list7661, answeredBy: detail.answeredBy }] });
    if (path === '/apps') return json([r6.app31]);
    if (path === '/notes/chain') return json(chain);
    if (path === '/registries/currencies') return json(REGISTRY);
    if (path === '/programs/48') return json(rule.program);
    if (path === '/notes') return json({ items: [], total: 0 });
    if (path === '/apps/award-waits') return json({ data: [] });
    return reply(404, { error: { message: `The matrix's Siren has no ${request.method} ${path}.` } });
  };
  expect(await h.run(['explain', 'sale', '7661', '--base-url', UAT, '--json']), h.err()).toBe(0);
  return (JSON.parse(h.out()) as { rules: Array<{ text: string }> }).rules[0]!.text;
}

describe("the request state matrix: explain's rule line for an answered reward", () => {
  it('has a cell for each case', () => {
    expect(RULE_CASES.map((rule) => rule.name)).toEqual(Object.keys(RULES));
    expect(Object.values(MATRIX).flat().length + Object.keys(RULES).length).toBe(84);
  });

  for (const rule of RULE_CASES) {
    it(rule.name, async () => {
      expect(await ruleLine(rule)).toBe(RULES[rule.name]);
    });
  }
});

/*
 * Review round 9 (Source 17132): each state round 9 added runs into
 * explain's summary and next steps too, since each round 9 finding was a
 * summary or a step that told the admin to do what can't work. Each cell
 * is the exact summary and the commands explain prints.
 */
const NEXT = (words: string) => `siren ${words} --base-url ${UAT} --live`;
const ROUND_9: Record<string, { summary: string; next: string[] }> = {
  'held for a person after the program left the app': {
    summary: "CLI review r6 was to decide this sale's reward, but its program pays another way now, so Siren drops the request, and the sale earns nothing from the app.",
    next: [],
  },
  'answered by hand after the program was deleted, the sale set aside': {
    summary: 'This sale earned no reward. admin@siren-uat.local answered $2.50 USD by hand in request 488bcfb6, but CLI review r6 (program 48) is deleted, so Siren set the sale aside and paid nothing.',
    next: [],
  },
  'answered by hand while the app is off, not applied yet': {
    summary: "CLI review r6 decides this sale's reward. admin@siren-uat.local answered its request by hand, and Siren is applying the answer.",
    next: [],
  },
  'held while the app is off and its feature archived': {
    summary: "CLI review r6 decides this sale's reward, but it is off and its feature is archived, so Siren holds the request for you. Bring the feature back and turn the app on, then send the request again.",
    next: [NEXT('apps apply'), NEXT('apps on cli-review-r6'), NEXT('apps resend 488bcfb6')],
  },
};

describe("the request state matrix: explain's summary and next steps for round 9's states", () => {
  for (const [name, want] of Object.entries(ROUND_9)) {
    it(name, async () => {
      const state = CASES.find((one) => one.name === name)!;
      const said = JSON.parse(await run(state, ['explain', 'sale', '7658', '--json'])) as { summary: string; next: string[] };
      expect({ summary: said.summary, next: said.next }).toEqual(want);
    });
  }
});

/*
 * Review round 9, C9-n2: the held tell's fourth view is apps show, which
 * said "Nothing picks notify yet, so Siren never calls it" while a resend
 * still sent the tell.
 */
describe('the request state matrix: apps show for a held tell whose feature no record picks', () => {
  it('names the tell, never "never calls it"', async () => {
    const state = CASES.find((one) => one.name === 'a held tell whose feature no record picks')!;
    const answer = sirenFor(state);
    const counted = (item: Record<string, unknown>) => ({ ...item, uses: item.ref === 'app:73' ? 0 : 1, openRequests: 0, usedBy: item.ref === 'app:73' ? [] : [{ record: 'program', id: 48, name: 'CLI review r6' }] });
    const app = { ...r6.app31, status: 'inactive', needsAttention: 1, features: (r6.app31.features as Array<Record<string, unknown>>).map(counted) };
    const h = harness([], { edition: 'production', env: { TZ: 'UTC' } });
    h.signedIn({ [UAT]: session({ baseUrl: UAT, edition: 'production', orgSlug: 'uat-org' }) });
    h.http.send = async (request) => {
      h.http.requests.push(request);
      const path = new URL(request.url).pathname.replace(/^\/siren\/v1/, '');
      return path === `/apps/${String(r6.app31.key)}` ? json(app) : answer(request);
    };
    expect(await h.run(['apps', 'show', String(r6.app31.key), '--base-url', UAT]), h.err()).toBe(0);
    const all = `${h.out()}${h.err()}`.replace(/\n {2,}/g, ' ');
    expect(all).not.toMatch(/Nothing picks [^.]*notify/);
    expect(all).toContain(`No record picks notify now, and Siren holds its tell 488bcfb6 for you, which goes to the app if it's sent again. siren apps requests 488bcfb6 --base-url ${UAT} shows it.`);
  });
});

/*
 * Review round 10 (Source 17146): explain's summary and next steps for
 * the states round 10 added. A trashed program's ask is held, and the steps
 * restore the program and turn it on, since a restored program comes back
 * inactive and an answer then pays nothing (C10-n12). A purged program's
 * ask keeps round 9's drop words.
 */
const ROUND_10: Record<string, { summary: string; next: string[] }> = {
  'held while its program is in the trash': {
    summary: "CLI review r6 decides this sale's reward, but CLI review r6 (program 48) is in the trash, so Siren holds the request and takes no answer for it. Restore the program and turn it on, then answer the request.",
    next: [NEXT('programs bulk restore 48 --yes'), NEXT('programs update 48 -d status=active'), `siren apps requests 488bcfb6 --base-url ${UAT}`],
  },
  'held after its program was purged': {
    summary: "CLI review r6 was to decide this sale's reward, but CLI review r6 (program 48) is deleted, so Siren drops the request, and the sale earns nothing from the app.",
    next: [],
  },
  'dropped after its program was purged': {
    summary: 'This sale earned no reward. Siren dropped request 488bcfb6 when CLI review r6 (program 48) was deleted, so it set the sale aside.',
    next: [],
  },
  'answered by hand on a restored, inactive program': {
    summary: 'This sale earned no reward, since no engagement won it.',
    next: [],
  },
};

describe("the request state matrix: explain's summary and next steps for round 10's states", () => {
  for (const [name, want] of Object.entries(ROUND_10)) {
    it(name, async () => {
      const state = CASES.find((one) => one.name === name)!;
      const said = JSON.parse(await run(state, ['explain', 'sale', '7658', '--json'])) as { summary: string; next: string[] };
      expect({ summary: said.summary, next: said.next }).toEqual(want);
    });
  }
});

/*
 * Review round 10, C10-1 and C10-2: the request view's steps for two of
 * round 10's states, since each finding was a step that can't work. A tell
 * whose feature Siren deleted gets the close and no resend, and a trashed
 * program's ask gets the restore and the turn-on before the usual steps.
 */
describe("the request state matrix: the request view's steps for round 10's states", () => {
  const steps = async (name: string) => (await run(CASES.find((one) => one.name === name)!, ['apps', 'requests', ID])).split('\n').filter((line) => line.startsWith('siren ') || line.startsWith('› '));

  it('a held tell whose feature Siren deleted', async () => {
    expect(await steps('a held tell whose feature Siren deleted')).toEqual([`siren apps close 488bcfb6 --yes --base-url ${UAT} --live closes it.`]);
  });

  it('held while its program is in the trash', async () => {
    const lines = await steps('held while its program is in the trash');
    expect(lines.slice(0, 2)).toEqual([
      `siren programs bulk restore 48 --yes --base-url ${UAT} --live restores program 48.`,
      `siren programs update 48 -d status=active --base-url ${UAT} --live then turns it on, since a restored program comes back off.`,
    ]);
  });
});
