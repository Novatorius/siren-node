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
 * program, which comes back inactive and pays nothing. Round 11, Source
 * 17156, added three: an ask sent to the app while its program is in the
 * trash, and an ask held and one sent while its program is off. Each ends
 * in what Siren's next code names for its status. Every request
 * state runs through the three views that name it, `siren apps requests`
 * (the list), `siren apps requests <id>` (the request view) and `siren
 * explain transaction` (its Apps row), and each cell is the exact line that view
 * prints. Each fix round so far made the next round's rough finding by
 * changing one view's word for one state: C6-2's fix made C7-1. A change
 * that moves any cell has to change this table on purpose, and the test
 * also checks that the three views say the same word for each state.
 *
 * The requests are ask 488bcfb6 about transaction 7658 (explain-r6.json, as round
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
  /** The transaction's chain, when it isn't the one with Siren still deciding (review round 9). */
  chain?: Record<string, unknown>;
  /** Program 48 purged, so Siren answers 404 for it (review round 10, C10-2). */
  purged?: boolean;
  /** A feature Siren deleted, left out of the app's features (review round 10, C10-1). */
  deletedFeature?: string;
}

/** Program 48 after it left the app for 10% of each transaction, as program 58 did in round 8. */
const PERCENT = { ...r6.program48, incentiveType: { id: 'saleTransactionPercentage', name: 'Percentage of Transaction' }, incentiveTypeArgs: { activeConversionTypes: '["sale"]', transactionPercent: '10' } };
const ARCHIVED_NOTE = 'CLI review r6 pays is archived, so Siren stopped asking. Put it back in siren.app.json and run apps apply, then send this again.';
/** Program 48 once it is deleted, as Siren keeps a deleted program (review round 9, C9-2). */
const DELETED = { ...r6.program48, status: 'deleted' };
/** Transaction 7658's chain once Siren set the transaction aside after a hand answer (review round 9, C9-2, as transaction 7753 read). */
const SET_ASIDE = structuredClone(r6.chain7658Deciding);
SET_ASIDE.chains[0].paths[0].notCredited = 'app_set_aside';
SET_ASIDE.chains[0].outcome = 'none';
/** Transaction 7658's chain with conversion 5697 approved, the conversion round 9's held tell 529036fb was about. */
const CONVERTED = structuredClone(r6.chain7658Deciding);
CONVERTED.chains[0].paths[0].conversions = [{ id: 5697, status: 'approved', type: 'sale', dateCreated: '2026-11-29T06:54:00+00:00' }];
/** A tell to notify (app:73) about conversion 5697, held for a person while the app was off (review round 9, C9-n2). */
/** Transaction 7658's chain once a hand answer was applied on a restored, inactive program, as transaction 7794 read: the engagement lost. */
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
  { name: 'answered by hand, with an obligation', request: { status: 'applied', sendCount: 1, answer: AWARD, answeredBy: 'user:1', answeredByUser: ADMIN, answeredAt: '2026-11-29T07:00:00+00:00', lastError: r7.turnedOff, attempts: [failedOnce] } },
  { name: 'answered by hand, with no obligation', request: { status: 'applied', sendCount: 1, answer: { outcome: 'none' }, answeredBy: 'user:1', answeredByUser: ADMIN, answeredAt: '2026-11-29T07:00:00+00:00', attempts: [failedOnce] } },
  { name: 'closed by a person', request: { status: 'dropped', sendCount: 1, lastError: r7.closedNote, attempts: [failedOnce] } },
  { name: 'set aside or timed out', request: { status: 'dropped', sendCount: 2, lastError: "Dropped: the app didn't answer within 24 hours.", attempts: [f2, d1] } },
  { name: "the app's feature archived", feature: 'archived', request: { status: 'needs_attention', sendCount: 1, lastError: ARCHIVED_NOTE, attempts: [d1] } },
  { name: 'the app deleted', app: null, request: { status: 'applied', sendCount: 1, answer: AWARD, answeredBy: 'app:31', answeredAt: '2026-11-29T06:54:30+00:00', attempts: [d1] } },
  // Review round 8, C8-2: ask 0444827d, answered by hand after its program left the app, which Siren applied by the program's rule.
  { name: 'answered by hand, after the program left the app', program: PERCENT, request: { status: 'applied', sendCount: 1, answer: AWARD, answeredBy: 'user:1', answeredByUser: ADMIN, answeredAt: '2026-11-29T07:00:00+00:00', attempts: [failedOnce] } },
  // Review round 8, C8-2: the same ask once Siren refuses that answer, from PR 1188's 289fa1603d: it drops the ask with
  // AppWaitLimits' note and sets the transaction aside.
  { name: 'an answer refused after the program left the app', feature: 'archived', program: PERCENT, request: { status: 'dropped', sendCount: 1, lastError: 'Dropped: its program no longer pays through the app, so Siren stopped waiting.', attempts: [failedOnce] } },
  // Review round 9, C9-1: asks d5308966 and 068b2570, held while the app was off, in the minutes after program 63 moved
  // to 10% of each transaction and before Siren's pass dropped them.
  { name: 'held for a person after the program left the app', app: 'inactive', program: PERCENT, request: { status: 'needs_attention', sendCount: 0, lastError: r7.turnedOff, attempts: [] } },
  // Review round 9, C9-2: ask 2f353273, answered by hand after program 65 was deleted, which Siren took and then set the transaction aside.
  { name: 'answered by hand after the program was deleted, the transaction set aside', app: 'inactive', program: DELETED, chain: SET_ASIDE, request: { status: 'applied', sendCount: 1, answer: AWARD, answeredBy: 'user:1', answeredByUser: ADMIN, answeredAt: '2026-11-29T07:00:00+00:00', lastError: r7.turnedOff, attempts: [failedOnce] } },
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
  // Review round 11, R11-1: ask f5e8ad1c, sent to the app with the app on, after program 86 went to the trash. The app
  // owes the answer, so Siren takes none from a person, and its next code is restore_turn_on_await_app.
  { name: 'sent while its program is in the trash', program: DELETED, request: { status: 'sent', sendCount: 1, attempts: [d1] } },
  // Review round 11, R11-2: ask b336ffe5, held while the app was off, after program 89's restore alone left it inactive.
  { name: 'held while its program is off', app: 'inactive', program: RESTORED, request: { status: 'needs_attention', sendCount: 0, lastError: r7.turnedOff, attempts: [] } },
  // Review round 11, R11-2: the same with the app on and the ask sent, so Siren waits for the app once the program is on.
  { name: 'sent while its program is off', program: RESTORED, request: { status: 'sent', sendCount: 1, attempts: [d1] } },
];

/**
 * Each state's three cells: the list's row through a pipe, the request
 * view's State line, and explain's Apps row. Change a cell only on purpose.
 */
const MATRIX: Record<string, [list: string, view: string, explain: string]> = {
  waiting: [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\ttransaction 7658\t1\twaiting',
    '  State     waiting',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · waiting · about transaction 7658',
  ],
  sending: [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\ttransaction 7658\t1\tsending',
    '  State     sending',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · sending · about transaction 7658',
  ],
  'send failed': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\ttransaction 7658\t1\tsend failed',
    `  State     send failed: ${DNS}`,
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · send failed · about transaction 7658',
  ],
  'failed then delivered': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\ttransaction 7658\t2\twaiting',
    '  State     waiting',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · waiting · about transaction 7658',
  ],
  'delivered then failed': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\ttransaction 7658\t2\twaiting',
    '  State     waiting',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · waiting · about transaction 7658',
  ],
  'all tries spent': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\ttransaction 7658\t1\tsend failed',
    `  State     send failed: ${DNS}`,
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · send failed · about transaction 7658',
  ],
  'held while the app is off': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\ttransaction 7658\t1\tneeds attention',
    `  State     needs attention: ${r7.turnedOff}`,
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · needs attention · about transaction 7658',
  ],
  'answered by the app': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\ttransaction 7658\t1\tapplied',
    '  State     applied',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · applied · about transaction 7658',
  ],
  'answered by hand, with an obligation': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\ttransaction 7658\t1\tapplied',
    '  State     applied',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · applied · about transaction 7658',
  ],
  'answered by hand, with no obligation': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\ttransaction 7658\t1\tapplied',
    '  State     applied',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · applied · about transaction 7658',
  ],
  'closed by a person': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\ttransaction 7658\t1\tdropped',
    '  State     dropped',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · dropped · about transaction 7658',
  ],
  'set aside or timed out': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\ttransaction 7658\t2\tdropped',
    '  State     dropped',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · dropped · about transaction 7658',
  ],
  "the app's feature archived": [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\ttransaction 7658\t1\tneeds attention',
    '  State     needs attention: CLI review r6 pays is archived, so Siren stopped asking. Put it back in siren.app.json and run apps apply, then send this again.',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · needs attention · about transaction 7658',
  ],
  'the app deleted': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tapp 31\tapp:74\ttransaction 7658\t1\tapplied',
    '  State     applied',
    '  488bcfb6  a deleted app · app:74 · ask · applied · about transaction 7658',
  ],
  'answered by hand, after the program left the app': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\ttransaction 7658\t1\tapplied',
    '  State     applied',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · applied · about transaction 7658',
  ],
  'an answer refused after the program left the app': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\ttransaction 7658\t1\tdropped',
    '  State     dropped',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · dropped · about transaction 7658',
  ],
  'held for a person after the program left the app': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\ttransaction 7658\t0\tdropping',
    '  State     dropping: Program 48 pays another way now, so Siren drops this ask, and its transaction creates no obligation from the app.',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · dropping · about transaction 7658',
  ],
  'answered by hand after the program was deleted, the transaction set aside': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\ttransaction 7658\t1\tapplied',
    '  State     applied',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · applied · about transaction 7658',
  ],
  'answered by hand while the app is off, not applied yet': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\ttransaction 7658\t1\tanswered',
    '  State     answered',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · answered · about transaction 7658',
  ],
  'held while the app is off and its feature archived': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\ttransaction 7658\t0\tneeds attention',
    `  State     needs attention: ${r7.turnedOff}`,
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · needs attention · about transaction 7658',
  ],
  'a held tell whose feature no record picks': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tnotify\tconversion 5697\t0\tneeds attention',
    `  State     needs attention: ${r7.turnedOff}`,
    '  488bcfb6  cli-review-r6 · notify (app:73) · tell · needs attention · about conversion 5697',
  ],
  'held while its program is in the trash': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\ttransaction 7658\t0\tneeds attention',
    '  State     needs attention: Program 48 is in the trash, so Siren holds this ask and takes no answer for it. Restore the program and turn it on, then answer it.',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · needs attention · about transaction 7658',
  ],
  'held after its program was purged': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\ttransaction 7658\t0\tdropping',
    '  State     dropping: Program 48 is deleted, so Siren drops this ask, and its transaction creates no obligation from the app.',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · dropping · about transaction 7658',
  ],
  'dropped after its program was purged': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\ttransaction 7658\t0\tdropped',
    '  State     dropped',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · dropped · about transaction 7658',
  ],
  'a held tell whose feature Siren deleted': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tapp:73\tconversion 5697\t0\tneeds attention',
    "  State     needs attention: Its feature is gone from the app, so Siren can't send it again. Close it to clear it.",
    '  488bcfb6  cli-review-r6 · app:73 · tell · needs attention · about conversion 5697',
  ],
  'answered by hand on a restored, inactive program': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\ttransaction 7658\t0\tapplied',
    '  State     applied',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · applied · about transaction 7658',
  ],
  'sent while its program is in the trash': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\ttransaction 7658\t1\twaiting',
    "  State     waiting: Program 48 is in the trash, so Siren holds this ask and takes no answer for it. Restore the program and turn it on. Siren then waits for the app's answer.",
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · waiting · about transaction 7658',
  ],
  'held while its program is off': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\ttransaction 7658\t0\tneeds attention',
    '  State     needs attention: Program 48 is off, so Siren holds this ask and takes no answer for it, since an answer would pay nothing. Turn the program on, then answer it.',
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · needs attention · about transaction 7658',
  ],
  'sent while its program is off': [
    '488bcfb6\t2026-11-29T06:54:00+00:00\tcli-review-r6\tpays\ttransaction 7658\t1\twaiting',
    "  State     waiting: Program 48 is off, so Siren holds this ask and takes no answer for it, since an answer would pay nothing. Turn the program on. Siren then waits for the app's answer.",
    '  488bcfb6  cli-review-r6 · pays (app:74) · ask · waiting · about transaction 7658',
  ],
};

const json = (body: unknown): HttpResponse => reply(200, body);

/** Siren for one state, by path: the request, its list rows, the app, and what explain reads about transaction 7658. */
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
  const explain = (await run(state, ['explain', 'transaction', '7658'])).split('\n').find((line) => line.startsWith('  488bcfb6  ')) ?? '(no Apps row)';
  return [list, view, explain];
}

/** The state word in each cell: the list's last column, the view's State up to its reason, and explain's fourth part. */
const words = ([list, view, explain]: readonly string[]): string[] => [list!.split('\t').at(-1)!, view!.replace(/^ {2}State {5}/, '').replace(/:.*$/, ''), explain!.split(' · ')[3]!];

describe('the request state matrix: every state, in the list, the request view and explain', () => {
  it('has a row for each state, and three cells in each', () => {
    expect(CASES.map((state) => state.name)).toEqual(Object.keys(MATRIX));
    expect(Object.values(MATRIX).flat()).toHaveLength(87);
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
 * Review round 8, C8-2: explain's rule line for an obligation an answer named,
 * one cell for each way the answered amount and the obligation can stand. The
 * transaction is 7661 from explain-r6.json, a $5.00 transaction whose ask d30112d0 was
 * answered with a pool of 250. Each cell is the exact line explain prints.
 */
interface RuleCase {
  name: string;
  /** The obligation Siren made, in cents. */
  obligation: number;
  /** Who answered: the app or admin@siren-uat.local. */
  by: 'app' | 'hand';
  program: Record<string, unknown>;
  /** The answer's pool, or null for an answer that names none. */
  pool: number | null;
}

const RULE_CASES: RuleCase[] = [
  { name: 'answered by the app, applied as answered', obligation: 250, by: 'app', program: r6.program48, pool: 250 },
  { name: 'answered by hand, applied as answered', obligation: 250, by: 'hand', program: r6.program48, pool: 250 },
  { name: 'answered by hand, applied as answered, the program moved on after', obligation: 250, by: 'hand', program: PERCENT, pool: 250 },
  { name: "answered by hand, the program's rate applied", obligation: 50, by: 'hand', program: PERCENT, pool: 250 },
  { name: "answered by the app, the program's rate applied", obligation: 50, by: 'app', program: PERCENT, pool: 250 },
  { name: 'answered by hand, another amount applied, the program still the app', obligation: 50, by: 'hand', program: r6.program48, pool: 250 },
];

const RULES: Record<string, string> = {
  'answered by the app, applied as answered': 'CLI review r6 decided $2.50 for CLI review r6 (program 48) in request d30112d0.',
  'answered by hand, applied as answered': 'admin@siren-uat.local set $2.50 by hand for CLI review r6 (program 48) in request d30112d0.',
  'answered by hand, applied as answered, the program moved on after': 'admin@siren-uat.local set $2.50 by hand for CLI review r6 (program 48) in request d30112d0.',
  "answered by hand, the program's rate applied":
    'admin@siren-uat.local answered $2.50 by hand in request d30112d0. Siren gave $0.50, since CLI review r6 (program 48) pays 10% of each transaction now and no longer pays through the app.',
  "answered by the app, the program's rate applied": 'CLI review r6 answered $2.50 in request d30112d0. Siren gave $0.50, since CLI review r6 (program 48) pays 10% of each transaction now and no longer pays through the app.',
  'answered by hand, another amount applied, the program still the app': "admin@siren-uat.local answered $2.50 by hand in request d30112d0. Siren's obligation for CLI review r6 (program 48) is $0.50.",
};

async function ruleLine(rule: RuleCase): Promise<string> {
  const chain = structuredClone(r6.chain7661);
  chain.chains[0].paths[0].obligations[0] = { ...chain.chains[0].paths[0].obligations[0], value: rule.obligation };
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
  expect(await h.run(['explain', 'transaction', '7661', '--base-url', UAT, '--json']), h.err()).toBe(0);
  return (JSON.parse(h.out()) as { rules: Array<{ text: string }> }).rules[0]!.text;
}

describe("the request state matrix: explain's rule line for an answered obligation", () => {
  it('has a cell for each case', () => {
    expect(RULE_CASES.map((rule) => rule.name)).toEqual(Object.keys(RULES));
    expect(Object.values(MATRIX).flat().length + Object.keys(RULES).length).toBe(93);
    // Review round 11: a refusal cell for each next code, and a strand guard cell for each command that meets it.
    expect(NEXT_CELLS.map((one) => one.next)).toEqual(Object.keys(NEXT_REFUSALS));
    expect(GUARD_CELLS.map((one) => one.name)).toEqual(Object.keys(GUARD_REFUSALS));
    expect(GROUP_CELLS.map((one) => one.next)).toEqual(Object.keys(GROUP_REFUSALS));
    expect(R12_CELLS.map((one) => one.name)).toEqual(Object.keys(R12_REFUSALS));
    expect(Object.values(MATRIX).flat().length + Object.keys(RULES).length + Object.keys(NEXT_REFUSALS).length + Object.keys(GUARD_REFUSALS).length + Object.keys(GROUP_REFUSALS).length + 1 + Object.keys(R12_REFUSALS).length + 1 + Object.keys(R13_REFUSALS).length + 1 + Object.keys(R14_VIEWS).length + Object.keys(R15_REFUSALS).length + Object.keys(R16_VIEWS).length + Object.keys(R17_REFUSALS).length).toBe(138);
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
    summary: "CLI review r6 was to decide this transaction's obligation, but its program pays another way now, so Siren drops the request, and the transaction creates no obligation from the app.",
    next: [],
  },
  'answered by hand after the program was deleted, the transaction set aside': {
    summary: 'This transaction created no obligation. admin@siren-uat.local answered $2.50 by hand in request 488bcfb6, but CLI review r6 (program 48) is deleted, so Siren set the transaction aside and paid nothing.',
    next: [],
  },
  'answered by hand while the app is off, not applied yet': {
    summary: "CLI review r6 decides this transaction's obligation. admin@siren-uat.local answered its request by hand, and Siren is applying the answer.",
    next: [],
  },
  'held while the app is off and its feature archived': {
    summary: "CLI review r6 decides this transaction's obligation, but it is off and its feature is archived, so Siren holds the request for you. Bring the feature back and turn the app on, then send the request again.",
    next: [NEXT('apps apply'), NEXT('apps on cli-review-r6'), NEXT('apps resend 488bcfb6')],
  },
};

describe("the request state matrix: explain's summary and next steps for round 9's states", () => {
  for (const [name, want] of Object.entries(ROUND_9)) {
    it(name, async () => {
      const state = CASES.find((one) => one.name === name)!;
      const said = JSON.parse(await run(state, ['explain', 'transaction', '7658', '--json'])) as { summary: string; next: string[] };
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
  // Review round 11: the last sentence and the last step are what Siren's next code, restore_turn_on_answer, names for
  // a held ask, so the steps end in the answer itself, where round 10 ended in the request view.
  'held while its program is in the trash': {
    summary: "CLI review r6 decides this transaction's obligation, but CLI review r6 (program 48) is in the trash, so Siren holds the request and takes no answer for it. Restore the program and turn it on, then answer it.",
    next: [NEXT('programs bulk restore 48 --yes'), NEXT('programs update 48 -d status=active'), NEXT(`apps answer 488bcfb6 --body '{"outcome":"none"}'`)],
  },
  'held after its program was purged': {
    summary: "CLI review r6 was to decide this transaction's obligation, but CLI review r6 (program 48) is deleted, so Siren drops the request, and the transaction creates no obligation from the app.",
    next: [],
  },
  'dropped after its program was purged': {
    summary: 'This transaction created no obligation. Siren dropped request 488bcfb6 when CLI review r6 (program 48) was deleted, so it set the transaction aside.',
    next: [],
  },
  // Review round 11, R11-2: explain said no engagement won it. The cause is the program, off when the answer came.
  'answered by hand on a restored, inactive program': {
    summary: 'This transaction created no obligation. admin@siren-uat.local answered $2.50 by hand in request 488bcfb6, but CLI review r6 (program 48) is off, so the answer paid nothing.',
    next: [],
  },
};

describe("the request state matrix: explain's summary and next steps for round 10's states", () => {
  for (const [name, want] of Object.entries(ROUND_10)) {
    it(name, async () => {
      const state = CASES.find((one) => one.name === name)!;
      const said = JSON.parse(await run(state, ['explain', 'transaction', '7658', '--json'])) as { summary: string; next: string[] };
      expect({ summary: said.summary, next: said.next }).toEqual(want);
    });
  }
});

/*
 * Review round 11 (Source 17156): explain's summary and next steps for
 * the states round 11 added. Each ends in what Siren's next code names for
 * the ask's status (PR 1188, f639f0922a): the answer for a held ask, and
 * for a sent one only the program's steps, since Siren then waits for the
 * app's answer (R11-1). An off program is named as the cause (R11-2).
 */
const ROUND_11: Record<string, { summary: string; next: string[]; lead: string }> = {
  'sent while its program is in the trash': {
    summary: "CLI review r6 decides this transaction's obligation, but CLI review r6 (program 48) is in the trash, so Siren holds the request and takes no answer for it. Restore the program and turn it on. Siren then waits for the app's answer.",
    next: [NEXT('programs bulk restore 48 --yes'), NEXT('programs update 48 -d status=active')],
    // Review round 12, R12-n3: the summary says Siren then waits for the app, so the lead doesn't.
    lead: 'Run these in turn:',
  },
  'held while its program is off': {
    summary: "CLI review r6 decides this transaction's obligation, but CLI review r6 (program 48) is off, so Siren holds the request and takes no answer for it. Turn the program on, then answer it.",
    next: [NEXT('programs update 48 -d status=active'), NEXT(`apps answer 488bcfb6 --body '{"outcome":"none"}'`)],
    lead: 'Run these in turn. The answer gives no obligation, so put the award in --body to pay one:',
  },
  'sent while its program is off': {
    summary: "CLI review r6 decides this transaction's obligation, but CLI review r6 (program 48) is off, so Siren holds the request and takes no answer for it. Turn the program on. Siren then waits for the app's answer.",
    next: [NEXT('programs update 48 -d status=active')],
    // Review round 12, R12-n3: one command, and the summary already says Siren then waits for the app.
    lead: 'Run this:',
  },
};

describe("the request state matrix: explain's summary and next steps for round 11's states", () => {
  for (const [name, want] of Object.entries(ROUND_11)) {
    it(name, async () => {
      const state = CASES.find((one) => one.name === name)!;
      const said = JSON.parse(await run(state, ['explain', 'transaction', '7658', '--json'])) as { summary: string; next: string[] };
      expect({ summary: said.summary, next: said.next }).toEqual({ summary: want.summary, next: want.next });
      // Review round 11, R11-n1: the lead above the commands never says the summary's last sentence again.
      const shown = await run(state, ['explain', 'transaction', '7658']);
      expect(shown).toContain(want.lead);
      expect(shown.split('\n').filter((line) => line.includes('Restore the program and turn it on') || line.includes('Turn the program on'))).toHaveLength(1);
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

/*
 * Review round 11 (Source 17156, against Source 17155): the refusals
 * Siren sends from PR 1188's 4a9ba46436, one cell for each code and next
 * value, and for the strand guard on each command that meets it. Each cell
 * is the exact text the command prints to stderr through a pipe.
 */
const REFUSED = (state: StateCase, write: (request: HttpRequest, path: string) => HttpResponse | undefined) => {
  const answer = sirenFor(state);
  return (request: HttpRequest) => {
    const path = new URL(request.url).pathname.replace(/^\/siren\/v1/, '');
    return (request.method === 'GET' ? undefined : write(request, path)) ?? answer(request);
  };
};

async function refused(state: StateCase, argv: string[], write: (request: HttpRequest, path: string) => HttpResponse | undefined, files: Record<string, string> = {}): Promise<string> {
  const h = harness([], { edition: 'production', env: { TZ: 'UTC' } });
  h.signedIn({ [UAT]: session({ baseUrl: UAT, edition: 'production', orgSlug: 'uat-org' }) });
  for (const [name, body] of Object.entries(files)) h.write(name, body);
  const answer = REFUSED(state, write);
  h.http.send = async (request) => {
    h.http.requests.push(request);
    return answer(request);
  };
  expect(await h.run([...argv, '--base-url', UAT, '--live'])).toBe(1);
  return h.err();
}

const state = (name: string) => CASES.find((one) => one.name === name)!;
const program = (code: string, next: string, reason?: string) => () =>
  reply(409, { error: { message: 'Siren: The program this transaction waits on is off.', code, context: { next, status: 'needs_attention', ...(reason === undefined ? {} : { reason }) } } });
const NEXT_CELLS: Array<{ next: string; code: string; state: string; argv: string[]; route: string }> = [
  { next: 'restore_turn_on_answer', code: 'app_request_program_trashed', state: 'held while its program is in the trash', argv: ['apps', 'answer', '488bcfb6', '--body', '{"outcome":"none"}'], route: '/answer' },
  { next: 'restore_turn_on_await_app', code: 'app_request_program_trashed', state: 'sent while its program is in the trash', argv: ['apps', 'answer', '488bcfb6', '--body', '{"outcome":"none"}'], route: '/answer' },
  { next: 'restore_turn_on_resend', code: 'app_request_program_trashed', state: 'held while its program is in the trash', argv: ['apps', 'resend', '488bcfb6'], route: '/resend' },
  { next: 'turn_on_answer', code: 'app_request_program_inactive', state: 'held while its program is off', argv: ['apps', 'answer', '488bcfb6', '--body', '{"outcome":"none"}'], route: '/answer' },
  { next: 'turn_on_await_app', code: 'app_request_program_inactive', state: 'sent while its program is off', argv: ['apps', 'answer', '488bcfb6', '--body', '{"outcome":"none"}'], route: '/answer' },
  { next: 'turn_on_resend', code: 'app_request_program_inactive', state: 'held while its program is off', argv: ['apps', 'resend', '488bcfb6'], route: '/resend' },
  // Review round 12, S12-2: PR 1188's b01ac33a3c gives a resend that would ask an app that is off its own codes.
  { next: 'restore_turn_on_app_on_resend', code: 'app_request_program_trashed', state: 'held while its program is in the trash', argv: ['apps', 'resend', '488bcfb6'], route: '/resend' },
  { next: 'turn_on_app_on_resend', code: 'app_request_program_inactive', state: 'held while its program is off', argv: ['apps', 'resend', '488bcfb6'], route: '/resend' },
];
const LIVE = ` --base-url ${UAT} --live`;
const READ = ` --base-url ${UAT}`;
const NEXT_REFUSALS: Record<string, string> = {
  restore_turn_on_answer:
    `siren: Program 48 is in the trash, so Siren took no answer and keeps the ask open. Restore the program and turn it on, then answer it.\n` +
    `siren programs bulk restore 48 --yes${LIVE} restores program 48.\n` +
    `siren programs update 48 -d status=active${LIVE} then turns it on, since a restored program comes back off.\n` +
    `Then run siren apps answer 488bcfb6 --body '{"outcome":"none"}'${LIVE} to answer it with no obligation, or put the award in --body.\n`,
  restore_turn_on_await_app:
    `siren: Program 48 is in the trash, so Siren took no answer and keeps the ask open. Restore the program and turn it on. Siren then waits for the app's answer.\n` +
    `siren programs bulk restore 48 --yes${LIVE} restores program 48.\n` +
    `siren programs update 48 -d status=active${LIVE} then turns it on, since a restored program comes back off.\n` +
    `Run siren apps requests 488bcfb6${READ} to see where it stands.\n`,
  restore_turn_on_resend:
    `siren: Program 48 is in the trash, so Siren sent nothing and keeps the ask open. Restore the program and turn it on, then send it again.\n` +
    `siren programs bulk restore 48 --yes${LIVE} restores program 48.\n` +
    `siren programs update 48 -d status=active${LIVE} then turns it on, since a restored program comes back off.\n` +
    `Then run siren apps resend 488bcfb6${LIVE} to send it again.\n`,
  turn_on_answer:
    `siren: Program 48 is off, so Siren took no answer and keeps the ask open. Turn the program on, then answer it.\n` +
    `siren programs update 48 -d status=active${LIVE} turns it on.\n` +
    `Then run siren apps answer 488bcfb6 --body '{"outcome":"none"}'${LIVE} to answer it with no obligation, or put the award in --body.\n`,
  turn_on_await_app:
    `siren: Program 48 is off, so Siren took no answer and keeps the ask open. Turn the program on. Siren then waits for the app's answer.\n` +
    `siren programs update 48 -d status=active${LIVE} turns it on.\n` +
    `Run siren apps requests 488bcfb6${READ} to see where it stands.\n`,
  turn_on_resend:
    `siren: Program 48 is off, so Siren sent nothing and keeps the ask open. Turn the program on, then send it again.\n` +
    `siren programs update 48 -d status=active${LIVE} turns it on.\n` +
    `Then run siren apps resend 488bcfb6${LIVE} to send it again.\n`,
  restore_turn_on_app_on_resend:
    `siren: Program 48 is in the trash, so Siren sent nothing and keeps the ask open. Restore the program and turn it on, turn the app on, then send it again.\n` +
    `siren programs bulk restore 48 --yes${LIVE} restores program 48.\n` +
    `siren programs update 48 -d status=active${LIVE} then turns it on, since a restored program comes back off.\n` +
    `siren apps on cli-review-r6${LIVE} then turns cli-review-r6 on.\n` +
    `Then run siren apps resend 488bcfb6${LIVE} to send it again.\n`,
  turn_on_app_on_resend:
    `siren: Program 48 is off, so Siren sent nothing and keeps the ask open. Turn the program on, turn the app on, then send it again.\n` +
    `siren programs update 48 -d status=active${LIVE} turns it on.\n` +
    `siren apps on cli-review-r6${LIVE} then turns cli-review-r6 on.\n` +
    `Then run siren apps resend 488bcfb6${LIVE} to send it again.\n`,
};

describe("the request state matrix: Siren's refusal for each next code", () => {
  for (const cell of NEXT_CELLS) {
    it(`${cell.code}, ${cell.next}`, async () => {
      const resend = cell.route === '/resend';
      const said = await refused(state(cell.state), cell.argv, (request, path) => (path.endsWith(cell.route) ? program(cell.code, cell.next, resend ? cell.code : undefined)() : undefined));
      expect(said).toBe(NEXT_REFUSALS[cell.next]);
    });
  }
});

/*
 * PR 1188's bc8adf3bd3: a can't-pay refusal names the program that holds the transaction up in `context.program`. Program 48,
 * the app program, is in the trash, and its group goes on to program 49, which is off, so the steps turn program 49 on
 * and never restore program 48. The message is Siren's for that case, and the tool prints none of it.
 */
const GROUP_MESSAGE = '"Pay by app" is in the trash, so this transaction goes on to "Fallback" in its group, and that program is off.';
const GROUP_CELLS: Array<{ next: string; argv: string[]; route: string }> = [
  { next: 'turn_on_answer', argv: ['apps', 'answer', '488bcfb6', '--body', '{"outcome":"none"}'], route: '/answer' },
  { next: 'turn_on_resend', argv: ['apps', 'resend', '488bcfb6'], route: '/resend' },
];
const GROUP_LEAD = 'siren: Program 48 is in the trash, so this transaction goes on to program 49 · Fallback in its group, and that program is off, so Siren';
const GROUP_REFUSALS: Record<string, string> = {
  turn_on_answer:
    `${GROUP_LEAD} took no answer and keeps the ask open. Turn the program on, then answer it.\n` +
    `siren programs update 49 -d status=active${LIVE} turns it on.\n` +
    `Then run siren apps answer 488bcfb6 --body '{"outcome":"none"}'${LIVE} to answer it with no obligation, or put the award in --body.\n`,
  turn_on_resend:
    `${GROUP_LEAD} sent nothing and keeps the ask open. Turn the program on, then send it again.\n` +
    `siren programs update 49 -d status=active${LIVE} turns it on.\n` +
    `Then run siren apps resend 488bcfb6${LIVE} to send it again.\n`,
};

describe("the request state matrix: a group's fallback that is off, named in Siren's context", () => {
  for (const cell of GROUP_CELLS) {
    it(`app_request_program_inactive, ${cell.next}, program 49 after program 48 in the trash`, async () => {
      // Program 48 sits in program group 3, as an app program with a fallback does.
      const said = await refused({ ...state('held while its program is in the trash'), program: { ...DELETED, programGroupId: 3 } } as StateCase, cell.argv, (request, path) =>
        path.endsWith(cell.route)
          ? reply(409, { error: { message: `Siren: ${GROUP_MESSAGE}`, code: 'app_request_program_inactive', context: { next: cell.next, status: 'needs_attention', program: { id: 49, name: 'Fallback', status: 'inactive' } } } })
          : undefined,
      );
      expect(said).toBe(GROUP_REFUSALS[cell.next]);
    });
  }
});

describe("the request state matrix: a grouped program's own ask, which no view guesses for", () => {
  // The views read no refusal, so for program 48 in program group 3, in the trash, they name no restore of it. Review
  // round 12, R12-n1: Siren may pay the transaction at another program in the group, and refuses every answer and send while
  // that one is off, so the views say so and offer no answer, send or wait. The two cells changed on purpose.
  const grouped = { ...state('held while its program is in the trash'), program: { ...DELETED, programGroupId: 3 } } as StateCase;
  const GROUPED = "Program 48 is in the trash, and it sits in program group 3, so Siren may pay this transaction at another program in that group. If that program is off too, Siren takes no answer for this ask, the app's included, and sends nothing, and an answer it refuses names the program to turn on.";
  it('the view and explain name no restore of program 48', async () => {
    const view = await run(grouped, ['apps', 'requests', ID]);
    const explain = await run(grouped, ['explain', 'transaction', '7658']);
    expect(view.split('\n').find((line) => line.startsWith('  State'))).toBe(`  State     needs attention: ${GROUPED}`);
    expect(explain.split('\n')[2]).toBe("  CLI review r6 decides this transaction's obligation, but CLI review r6 (program 48) is in the trash, and it sits in program group 3, so Siren may pay this transaction at another program in that group. If that program is off too, Siren takes no answer for the request, the app's included, and sends nothing, and an answer it refuses names the program to turn on.");
    expect(`${view}${explain}`).not.toMatch(/[Rr]estore|apps answer|apps resend|apps on|wait for the app/);
  });

  it('a sent ask in that group: no wait for the app, and no send', async () => {
    const sent = { ...state('sent while its program is in the trash'), program: { ...DELETED, programGroupId: 3 } } as StateCase;
    const view = await run(sent, ['apps', 'requests', ID]);
    const explain = JSON.parse(await run(sent, ['explain', 'transaction', '7658', '--json'])) as { summary: string; next: string[] };
    expect(view).toContain(GROUPED);
    expect(explain.next).toEqual([]);
    expect(`${view}${explain.summary}`).not.toMatch(/[Rr]estore|apps answer|apps resend|wait for the app|waits for the app/);
  });
});

const WAITING_ROWS = [
  { id: ID, mode: 'ask', feature: 'app:74', saleId: 7658 },
  { id: 'apr_529036fb00000000000000000000000a', mode: 'tell', feature: 'app:73', saleId: null },
];
const guard = (message: string, reason: string, code = 'app_requests_waiting') => () => reply(409, { error: { message, code, context: { reason, count: 2, requests: WAITING_ROWS } } });
const NO_PAYS = JSON.stringify({ version: 1, apps: { [String(r6.app31.key)]: { name: String(r6.app31.name), description: '', url: 'https://cli-review-r6.example.com/siren', features: { notify: { kind: 'postConversionAction', name: 'notify' } } } } });
const GUARD_CELLS: Array<{ name: string; argv: string[]; method: string; path: string; reason: string; code?: string; files?: Record<string, string> }> = [
  { name: 'apps apply, a feature archived', argv: ['apps', 'apply', '--yes'], method: 'PUT', path: `/apps/${String(r6.app31.key)}`, reason: 'archive_feature', files: { 'siren.app.json': NO_PAYS } },
  { name: 'apps delete', argv: ['apps', 'delete', String(r6.app31.key), '--yes'], method: 'DELETE', path: `/apps/${String(r6.app31.key)}`, reason: 'app_in_use', code: 'app_in_use' },
  { name: 'programs update, a move off the app', argv: ['programs', 'update', '48', '-d', 'incentiveType=saleTransactionPercentage'], method: 'PUT', path: '/programs/48', reason: 'move_program' },
  { name: 'programs delete, a purge', argv: ['programs', 'delete', '48', '--yes'], method: 'DELETE', path: '/programs/48', reason: 'purge_program' },
  { name: 'raw delete, a purge', argv: ['delete', '/programs/48', '--yes'], method: 'DELETE', path: '/programs/48', reason: 'purge_program' },
];
/*
 * Review round 12, R12-1: the state's app is off, so each cell's tell gets the app's turn-on before its send, as the
 * tell's own view gives it. The five cells changed on purpose.
 */
const GUARD_REFUSALS: Record<string, string> = {
  "apps apply, a feature archived":
    `siren: Open app requests wait on this. Nothing changed. Clear each one first:\n` +
    `Ask 488bcfb6 about transaction 7658 needs you. Answer it, here with no obligation, or close it, which sets the transaction aside:\n` +
    `  siren apps answer 488bcfb6 --body '{"outcome":"none"}'${LIVE}\n` +
    `  siren apps close 488bcfb6 --yes${LIVE}\n` +
    `Tell 529036fb to app:73 hasn't reached the app, and cli-review-r6 is off. Turn it on and send the tell again, or close it:\n` +
    `  siren apps on cli-review-r6${LIVE}\n` +
    `  siren apps resend 529036fb${LIVE}\n` +
    `  siren apps close 529036fb --yes${LIVE}\n` +
    `Then run siren apps apply${LIVE} again.\n`,
  "apps delete":
    `siren: cli-review-r6 is still in use, so Siren kept it. It has 2 open requests: 488bcfb6 and 529036fb.\n` +
    `Ask 488bcfb6 about transaction 7658 needs you. Answer it, here with no obligation, or close it, which sets the transaction aside:\n` +
    `  siren apps answer 488bcfb6 --body '{"outcome":"none"}'${LIVE}\n` +
    `  siren apps close 488bcfb6 --yes${LIVE}\n` +
    `Tell 529036fb to app:73 hasn't reached the app, and cli-review-r6 is off. Turn it on and send the tell again, or close it:\n` +
    `  siren apps on cli-review-r6${LIVE}\n` +
    `  siren apps resend 529036fb${LIVE}\n` +
    `  siren apps close 529036fb --yes${LIVE}\n` +
    `Then run siren apps delete cli-review-r6 --yes${LIVE}.\n`,
  "programs update, a move off the app":
    `siren: Open app requests wait on this. Nothing changed. Clear each one first:\n` +
    `Ask 488bcfb6 about transaction 7658 needs you. Answer it, here with no obligation, or close it, which sets the transaction aside:\n` +
    `  siren apps answer 488bcfb6 --body '{"outcome":"none"}'${LIVE}\n` +
    `  siren apps close 488bcfb6 --yes${LIVE}\n` +
    `Tell 529036fb to app:73 hasn't reached the app, and cli-review-r6 is off. Turn it on and send the tell again, or close it:\n` +
    `  siren apps on cli-review-r6${LIVE}\n` +
    `  siren apps resend 529036fb${LIVE}\n` +
    `  siren apps close 529036fb --yes${LIVE}\n` +
    `Then run siren programs update 48 -d incentiveType=saleTransactionPercentage${LIVE} again.\n`,
  "programs delete, a purge":
    `siren: Open app requests wait on this. Nothing changed. Clear each one first:\n` +
    `Ask 488bcfb6 about transaction 7658 needs you. Answer it, here with no obligation, or close it, which sets the transaction aside:\n` +
    `  siren apps answer 488bcfb6 --body '{"outcome":"none"}'${LIVE}\n` +
    `  siren apps close 488bcfb6 --yes${LIVE}\n` +
    `Tell 529036fb to app:73 hasn't reached the app, and cli-review-r6 is off. Turn it on and send the tell again, or close it:\n` +
    `  siren apps on cli-review-r6${LIVE}\n` +
    `  siren apps resend 529036fb${LIVE}\n` +
    `  siren apps close 529036fb --yes${LIVE}\n` +
    `Then run siren programs delete 48 --yes${LIVE} again.\n`,
  "raw delete, a purge":
    `siren: Open app requests wait on this. Nothing changed. Clear each one first:\n` +
    `Ask 488bcfb6 about transaction 7658 needs you. Answer it, here with no obligation, or close it, which sets the transaction aside:\n` +
    `  siren apps answer 488bcfb6 --body '{"outcome":"none"}'${LIVE}\n` +
    `  siren apps close 488bcfb6 --yes${LIVE}\n` +
    `Tell 529036fb to app:73 hasn't reached the app, and cli-review-r6 is off. Turn it on and send the tell again, or close it:\n` +
    `  siren apps on cli-review-r6${LIVE}\n` +
    `  siren apps resend 529036fb${LIVE}\n` +
    `  siren apps close 529036fb --yes${LIVE}\n` +
    `Then run siren delete /programs/48 --yes${LIVE} again.\n`,
};

describe("the request state matrix: Siren's strand guard on each command that meets it", () => {
  for (const cell of GUARD_CELLS) {
    it(cell.name, async () => {
      const said = await refused(state('held while the app is off'), cell.argv, (request, path) => (request.method === cell.method && path === cell.path ? guard('Open app requests wait on this.', cell.reason, cell.code)() : undefined), cell.files);
      expect(said).toBe(GUARD_REFUSALS[cell.name]);
    });
  }
});

/*
 * Review round 12 (Source 17171): the strand guard's cells for round 12's findings. R12-2: an ask on an off or
 * trashed program gets its program's steps and the answer before the close. R12-3: the raw delete of an app that
 * records still select gets the refusal apps delete gives. R12-n2 and R12-n4: past five requests, the run again waits
 * for the rest, and the delete's lead says cleared.
 */
const SIX_ROWS = [WAITING_ROWS[0]!, ...Array.from({ length: 5 }, (_, at) => ({ id: `apr_${'abcde'[at]!.repeat(8)}${'0'.repeat(24)}`, mode: 'ask', feature: 'app:74', saleId: 7900 + at }))];
const R12_CELLS: Array<{ name: string; state: string; argv: string[]; method: string; path: string; body: Record<string, unknown>; group?: number }> = [
  { name: 'R12-2, a move with an ask on an off program', state: 'held while its program is off', argv: ['programs', 'update', '48', '-d', 'incentiveType=saleTransactionPercentage'], method: 'PUT', path: '/programs/48', body: { code: 'app_requests_waiting', context: { reason: 'move_program', count: 1, requests: [WAITING_ROWS[0]] } } },
  { name: 'R12-2, a purge with an ask on a trashed program', state: 'held while its program is in the trash', argv: ['programs', 'delete', '48', '--yes'], method: 'DELETE', path: '/programs/48', body: { code: 'app_requests_waiting', context: { reason: 'purge_program', count: 1, requests: [WAITING_ROWS[0]] } } },
  { name: 'R12-3, the raw delete of an app records select', state: 'held while the app is off', argv: ['delete', `/apps/${String(r6.app31.key)}`, '--yes'], method: 'DELETE', path: `/apps/${String(r6.app31.key)}`, body: { code: 'app_in_use', context: { reason: 'app_in_use', uses: { 'app:74': 2 }, openRequests: 1, requests: [WAITING_ROWS[0]] } } },
  { name: 'R12-n2, six requests on a move', state: 'held while the app is off', argv: ['programs', 'update', '48', '-d', 'incentiveType=saleTransactionPercentage'], method: 'PUT', path: '/programs/48', body: { code: 'app_requests_waiting', context: { reason: 'move_program', count: 6, requests: SIX_ROWS } } },
  // PR 1188's b01ac33a3c gives each listed request Siren's code for clearing it (S12-1). Program 48 sits in program
  // group 3 and is in the trash: with `answer` the program its group pays at is on, and with a program's code it isn't.
  { name: 'R12-n1, a grouped ask Siren says to answer', state: 'held while its program is in the trash', group: 3, argv: ['programs', 'delete', '48', '--yes'], method: 'DELETE', path: '/programs/48', body: { code: 'app_requests_waiting', context: { reason: 'purge_program', count: 1, requests: [{ ...WAITING_ROWS[0], status: 'needs_attention', next: 'answer' }] } } },
  { name: "R12-n1, a grouped ask with a program's code", state: 'held while its program is in the trash', group: 3, argv: ['programs', 'delete', '48', '--yes'], method: 'DELETE', path: '/programs/48', body: { code: 'app_requests_waiting', context: { reason: 'purge_program', count: 1, requests: [{ ...WAITING_ROWS[0], status: 'needs_attention', next: 'turn_on_answer' }] } } },
  { name: 'R12-n4, six requests on an app delete', state: 'held while the app is off', argv: ['apps', 'delete', String(r6.app31.key), '--yes'], method: 'DELETE', path: `/apps/${String(r6.app31.key)}`, body: { code: 'app_in_use', context: { reason: 'app_in_use', uses: {}, openRequests: 6, requests: SIX_ROWS } } },
];
/*
 * Review round 13 changed three of these cells on purpose: the purge whose lines restore program 48 says to run the
 * delete twice (R13-1), and past five requests the count line names cli-review-r6's own list (R13-n3).
 */
const R12_REFUSALS: Record<string, string> = {
  'R12-2, a move with an ask on an off program':
    `siren: Open app requests wait on this. Nothing changed. Clear it first:\n` +
    `Ask 488bcfb6 about transaction 7658 waits on program 48, which is off, so Siren takes no answer for it yet. Turn the program on, then answer it:\n` +
    `  siren programs update 48 -d status=active${LIVE}\n` +
    `  siren apps answer 488bcfb6 --body '{"outcome":"none"}'${LIVE}\n` +
    `Or close it, which can't be undone and sets the transaction aside:\n` +
    `  siren apps close 488bcfb6 --yes${LIVE}\n` +
    `Then run siren programs update 48 -d incentiveType=saleTransactionPercentage${LIVE} again.\n`,
  'R12-2, a purge with an ask on a trashed program':
    `siren: Open app requests wait on this. Nothing changed. Clear it first:\n` +
    `Ask 488bcfb6 about transaction 7658 waits on program 48, which is in the trash, so Siren takes no answer for it yet. Restore the program and turn it on, then answer it:\n` +
    `  siren programs bulk restore 48 --yes${LIVE}\n` +
    `  siren programs update 48 -d status=active${LIVE}\n` +
    `  siren apps answer 488bcfb6 --body '{"outcome":"none"}'${LIVE}\n` +
    `Or close it, which can't be undone and sets the transaction aside:\n` +
    `  siren apps close 488bcfb6 --yes${LIVE}\n` +
    `If you restore program 48, run the delete below twice: the first run moves it back to the trash, and the second deletes it for good.\n` +
    `Then run siren programs delete 48 --yes${LIVE} again.\n`,
  'R12-3, the raw delete of an app records select':
    `siren: cli-review-r6 is still in use, so Siren kept it. Records still select its features: app:74 (2). It has 1 open request: 488bcfb6.\n` +
    `Ask 488bcfb6 about transaction 7658 needs you. Answer it, here with no obligation, or close it, which sets the transaction aside:\n` +
    `  siren apps answer 488bcfb6 --body '{"outcome":"none"}'${LIVE}\n` +
    `  siren apps close 488bcfb6 --yes${LIVE}\n` +
    `If it is on, run siren apps off cli-review-r6${LIVE} to stop Siren calling it now and keep what it already did. To delete it, change each record that selects those features to another choice, then run siren delete /apps/cli-review-r6 --yes${LIVE}.\n`,
  'R12-n2, six requests on a move':
    `siren: Open app requests wait on this. Nothing changed. Clear each one first:\n` +
    `Ask 488bcfb6 about transaction 7658 needs you. Answer it, here with no obligation, or close it, which sets the transaction aside:\n` +
    `  siren apps answer 488bcfb6 --body '{"outcome":"none"}'${LIVE}\n` +
    `  siren apps close 488bcfb6 --yes${LIVE}\n` +
    `Ask aaaaaaaa about transaction 7900 is open. Answer it if it needs you, as this shows, or close it, which sets the transaction aside:\n` +
    `  siren apps requests aaaaaaaa${READ}\n` +
    `  siren apps close aaaaaaaa --yes${LIVE}\n` +
    `Ask bbbbbbbb about transaction 7901 is open. Answer it if it needs you, as this shows, or close it, which sets the transaction aside:\n` +
    `  siren apps requests bbbbbbbb${READ}\n` +
    `  siren apps close bbbbbbbb --yes${LIVE}\n` +
    `Ask cccccccc about transaction 7902 is open. Answer it if it needs you, as this shows, or close it, which sets the transaction aside:\n` +
    `  siren apps requests cccccccc${READ}\n` +
    `  siren apps close cccccccc --yes${LIVE}\n` +
    `Ask dddddddd about transaction 7903 is open. Answer it if it needs you, as this shows, or close it, which sets the transaction aside:\n` +
    `  siren apps requests dddddddd${READ}\n` +
    `  siren apps close dddddddd --yes${LIVE}\n` +
    `1 more request waits, which siren apps requests --app cli-review-r6${READ} lists.\n` +
    `Once that one is cleared too, run siren programs update 48 -d incentiveType=saleTransactionPercentage${LIVE} again.\n`,
  'R12-n1, a grouped ask Siren says to answer':
    `siren: Open app requests wait on this. Nothing changed. Clear it first:\n` +
    `Ask 488bcfb6 about transaction 7658 needs you. Answer it, here with no obligation, or close it, which sets the transaction aside:\n` +
    `  siren apps answer 488bcfb6 --body '{"outcome":"none"}'${LIVE}\n` +
    `  siren apps close 488bcfb6 --yes${LIVE}\n` +
    `Then run siren programs delete 48 --yes${LIVE} again.\n`,
  "R12-n1, a grouped ask with a program's code":
    `siren: Open app requests wait on this. Nothing changed. Clear it first:\n` +
    `Ask 488bcfb6 about transaction 7658: Program 48 is in the trash, so Siren pays the transaction at another program in program group 3, and that program is off too. Siren takes no answer for it until that program is on, and an answer it refuses names that program. Close it to clear it now, which can't be undone and sets the transaction aside:\n` +
    `  siren apps close 488bcfb6 --yes${LIVE}\n` +
    `Then run siren programs delete 48 --yes${LIVE} again.\n`,
  'R12-n4, six requests on an app delete':
    `siren: cli-review-r6 is still in use, so Siren kept it. It has 6 open requests, which siren apps requests --app cli-review-r6${READ} lists.\n` +
    `Ask 488bcfb6 about transaction 7658 needs you. Answer it, here with no obligation, or close it, which sets the transaction aside:\n` +
    `  siren apps answer 488bcfb6 --body '{"outcome":"none"}'${LIVE}\n` +
    `  siren apps close 488bcfb6 --yes${LIVE}\n` +
    `Ask aaaaaaaa about transaction 7900 is open. Answer it if it needs you, as this shows, or close it, which sets the transaction aside:\n` +
    `  siren apps requests aaaaaaaa${READ}\n` +
    `  siren apps close aaaaaaaa --yes${LIVE}\n` +
    `Ask bbbbbbbb about transaction 7901 is open. Answer it if it needs you, as this shows, or close it, which sets the transaction aside:\n` +
    `  siren apps requests bbbbbbbb${READ}\n` +
    `  siren apps close bbbbbbbb --yes${LIVE}\n` +
    `Ask cccccccc about transaction 7902 is open. Answer it if it needs you, as this shows, or close it, which sets the transaction aside:\n` +
    `  siren apps requests cccccccc${READ}\n` +
    `  siren apps close cccccccc --yes${LIVE}\n` +
    `Ask dddddddd about transaction 7903 is open. Answer it if it needs you, as this shows, or close it, which sets the transaction aside:\n` +
    `  siren apps requests dddddddd${READ}\n` +
    `  siren apps close dddddddd --yes${LIVE}\n` +
    `1 more request waits, which siren apps requests --app cli-review-r6${READ} lists.\n` +
    `Once every open request is cleared, run siren apps delete cli-review-r6 --yes${LIVE}.\n`,
};

describe("the request state matrix: round 12's strand guard cells", () => {
  for (const cell of R12_CELLS) {
    it(cell.name, async () => {
      const base = state(cell.state);
      const at = cell.group === undefined ? base : ({ ...base, program: { ...(base as { program: Record<string, unknown> }).program, programGroupId: cell.group } } as StateCase);
      const said = await refused(at, cell.argv, (request, path) => (request.method === cell.method && path === cell.path ? reply(409, { error: { message: 'Open app requests wait on this.', ...cell.body } }) : undefined));
      expect(said).toBe(R12_REFUSALS[cell.name]);
    });
  }
});

/*
 * Review round 13 (Source 17174). R13-1: a purge whose lines restore a program in the trash says to run the delete
 * twice, and the first delete of a program says it moved it to the trash. R13-n2: a tell Siren says waits on an app
 * that is off, whose app the tool can't find, gets the list of apps before its send. R13-n3: past five requests to more
 * than one app, the count line names every app's list.
 */
const R13_CELLS: Array<{ name: string; state: string; kept?: boolean; group?: number; argv: string[]; method: string; path: string; body: Record<string, unknown> }> = [
  // R13-n1, PR 1188's f58dc03348: Siren names the program the code turns on, the group's fallback for a grouped ask,
  // and says whether its close takes the request.
  { name: "R13-n1, a grouped ask with the fallback Siren names", state: 'held while its program is in the trash', group: 3, argv: ['programs', 'delete', '48', '--yes'], method: 'DELETE', path: '/programs/48', body: { code: 'app_requests_waiting', context: { reason: 'app_requests_waiting', count: 1, requests: [{ ...WAITING_ROWS[0], status: 'needs_attention', next: 'turn_on_answer', closable: true, program: { id: 49, name: 'Fallback', status: 'inactive' } }] } } },
  // Review round 15, R15-1: the ask's read holds the answer, so the held words name it.
  { name: 'R13-n1, an ask holding an answer Siren takes no close for', state: 'held while its program is off', kept: true, argv: ['programs', 'update', '48', '-d', 'incentiveType=saleTransactionPercentage'], method: 'PUT', path: '/programs/48', body: { code: 'app_requests_waiting', context: { reason: 'app_requests_waiting', count: 1, requests: [{ ...WAITING_ROWS[0], status: 'needs_attention', next: 'turn_on_resend', closable: false, program: { id: 48, name: 'CLI review r6', status: 'inactive' } }] } } },
  { name: 'R13-1, a sent ask on a trashed program, on a purge', state: 'sent while its program is in the trash', argv: ['delete', '/programs/48', '--yes'], method: 'DELETE', path: '/programs/48', body: { code: 'app_requests_waiting', context: { reason: 'app_requests_waiting', count: 1, requests: [{ ...WAITING_ROWS[0], status: 'sent', next: 'restore_turn_on_await_app' }] } } },
  { name: "R13-n2, a tell to an app the tool can't find", state: 'held while the app is off', argv: ['programs', 'update', '48', '-d', 'incentiveType=saleTransactionPercentage'], method: 'PUT', path: '/programs/48', body: { code: 'app_requests_waiting', context: { reason: 'move_program', count: 1, requests: [{ id: 'apr_529036fb00000000000000000000000a', mode: 'tell', feature: 'app:9999', saleId: null, status: 'needs_attention', next: 'app_on_resend' }] } } },
  { name: 'R13-n3, six requests to two apps', state: 'held while the app is off', argv: ['programs', 'update', '48', '-d', 'incentiveType=saleTransactionPercentage'], method: 'PUT', path: '/programs/48', body: { code: 'app_requests_waiting', context: { reason: 'move_program', count: 6, requests: [WAITING_ROWS[0]!, ...Array.from({ length: 5 }, (_, at) => ({ id: `apr_${'abcde'[at]!.repeat(8)}${'0'.repeat(24)}`, mode: 'ask', feature: 'app:9999', saleId: 7900 + at }))] } } },
];
const R13_REFUSALS: Record<string, string> = {
  'R13-n1, a grouped ask with the fallback Siren names':
    `siren: Open app requests wait on this. Nothing changed. Clear it first:\n` +
    `Ask 488bcfb6 about transaction 7658 waits on program 48, which is in the trash, so Siren pays the transaction at program 49 · Fallback, the fallback in program group 3, which is off too. Siren takes no answer for it until that program is on. Turn program 49 on, then answer it:\n` +
    `  siren programs update 49 -d status=active${LIVE}\n` +
    `  siren apps answer 488bcfb6 --body '{"outcome":"none"}'${LIVE}\n` +
    `Or close it, which can't be undone and sets the transaction aside:\n` +
    `  siren apps close 488bcfb6 --yes${LIVE}\n` +
    `Then run siren programs delete 48 --yes${LIVE} again.\n`,
  'R13-n1, an ask holding an answer Siren takes no close for':
    `siren: Open app requests wait on this. Nothing changed. Clear it first:\n` +
    `Ask 488bcfb6 about transaction 7658 waits on program 48 · CLI review r6, which is off, so Siren keeps the answer it holds and doesn't apply it yet. Turn program 48 on. Siren then applies the answer it holds within a few minutes, or send it again to apply it now:\n` +
    `  siren programs update 48 -d status=active${LIVE}\n` +
    `  siren apps resend 488bcfb6${LIVE}\n` +
    `Then run siren programs update 48 -d incentiveType=saleTransactionPercentage${LIVE} again.\n`,
  'R13-1, a sent ask on a trashed program, on a purge':
    `siren: Open app requests wait on this. Nothing changed. Clear it first:\n` +
    `Ask 488bcfb6 about transaction 7658 waits on program 48, which is in the trash, so Siren takes no answer for it yet. Restore the program and turn it on. Siren then waits for the app's answer:\n` +
    `  siren programs bulk restore 48 --yes${LIVE}\n` +
    `  siren programs update 48 -d status=active${LIVE}\n` +
    `Or close it, which can't be undone and sets the transaction aside:\n` +
    `  siren apps close 488bcfb6 --yes${LIVE}\n` +
    `If you restore program 48, run the delete below twice: the first run moves it back to the trash, and the second deletes it for good.\n` +
    `Then run siren delete /programs/48 --yes${LIVE} again.\n`,
  "R13-n2, a tell to an app the tool can't find":
    `siren: Open app requests wait on this. Nothing changed. Clear it first:\n` +
    `Tell 529036fb to app:9999 hasn't reached the app, and Siren says its app is off. The first command lists the apps, so turn that one on with siren apps on and its key, then send the tell again, or close it:\n` +
    `  siren apps list${READ}\n` +
    `  siren apps resend 529036fb${LIVE}\n` +
    `  siren apps close 529036fb --yes${LIVE}\n` +
    `Then run siren programs update 48 -d incentiveType=saleTransactionPercentage${LIVE} again.\n`,
  'R13-n3, six requests to two apps':
    `siren: Open app requests wait on this. Nothing changed. Clear each one first:\n` +
    `Ask 488bcfb6 about transaction 7658 needs you. Answer it, here with no obligation, or close it, which sets the transaction aside:\n` +
    `  siren apps answer 488bcfb6 --body '{"outcome":"none"}'${LIVE}\n` +
    `  siren apps close 488bcfb6 --yes${LIVE}\n` +
    `Ask aaaaaaaa about transaction 7900 is open. Answer it if it needs you, as this shows, or close it, which sets the transaction aside:\n` +
    `  siren apps requests aaaaaaaa${READ}\n` +
    `  siren apps close aaaaaaaa --yes${LIVE}\n` +
    `Ask bbbbbbbb about transaction 7901 is open. Answer it if it needs you, as this shows, or close it, which sets the transaction aside:\n` +
    `  siren apps requests bbbbbbbb${READ}\n` +
    `  siren apps close bbbbbbbb --yes${LIVE}\n` +
    `Ask cccccccc about transaction 7902 is open. Answer it if it needs you, as this shows, or close it, which sets the transaction aside:\n` +
    `  siren apps requests cccccccc${READ}\n` +
    `  siren apps close cccccccc --yes${LIVE}\n` +
    `Ask dddddddd about transaction 7903 is open. Answer it if it needs you, as this shows, or close it, which sets the transaction aside:\n` +
    `  siren apps requests dddddddd${READ}\n` +
    `  siren apps close dddddddd --yes${LIVE}\n` +
    `1 more request waits, which siren apps requests --all${READ} lists.\n` +
    `Once that one is cleared too, run siren programs update 48 -d incentiveType=saleTransactionPercentage${LIVE} again.\n`,
};

describe("the request state matrix: round 13's strand guard cells", () => {
  it("R13-1, the first delete of a program that holds no ask: in the trash, not deleted for good", async () => {
    const h = harness([], { edition: 'production', env: { TZ: 'UTC' } });
    h.signedIn({ [UAT]: session({ baseUrl: UAT, edition: 'production', orgSlug: 'uat-org' }) });
    h.http.send = async (request) => {
      h.http.requests.push(request);
      return request.method === 'DELETE' ? reply(200, { id: 48, name: 'CLI review r6', status: 'deleted', incentiveType: 'saleTransactionPercentage' }) : reply(200, { requests: [] });
    };
    expect(await h.run(['programs', 'delete', '48', '--yes', '--base-url', UAT, '--live'])).toBe(0);
    expect(h.out()).toBe("Moved program 48 · CLI review r6 to the trash. It isn't deleted for good yet.\n");
    expect(h.err()).toBe(`siren programs delete 48 --yes${LIVE} again deletes it for good.\n`);
  });

  for (const cell of R13_CELLS) {
    it(cell.name, async () => {
      const base = cell.kept === true ? kept(cell.state) : state(cell.state);
      const at = cell.group === undefined ? base : ({ ...base, program: { ...(base as { program: Record<string, unknown> }).program, programGroupId: cell.group } } as StateCase);
      const said = await refused(at, cell.argv, (request, path) => (request.method === cell.method && path === cell.path ? reply(409, { error: { message: 'Open app requests wait on this.', ...cell.body } }) : undefined));
      expect(said).toBe(R13_REFUSALS[cell.name]);
    });
  }
});

/*
 * Review round 14 (Source 17180). R14-1: an ask that holds an answer Siren's job kept while its program can't pay gets
 * the program's steps, then the send, in the view and explain, and a second answer is refused with them. From PR 1188's
 * 7dfc4579b726 Siren applies it by itself within a few minutes of the program coming on. R14-n1: with the program on
 * and the app off, the send needs no turn-on of the app.
 */
const KEPT = { answeredBy: 'user:1', answeredAt: '2026-11-30T07:14:58+00:00', answer: { outcome: 'none' }, lastError: "The program this transaction waits on is off, so Siren didn't apply this answer, which would pay nothing. Turn the program on, and Siren applies it within a few minutes, or send this again to apply it at once." };
const kept = (name: string) => ({ ...state(name), request: { ...state(name).request, ...KEPT } }) as StateCase;
const R14_CELLS: Array<{ name: string; state: string; argv: string[] }> = [
  { name: 'R14-1, the view of a held answer on an off program', state: 'held while its program is off', argv: ['apps', 'requests', ID] },
  { name: 'R14-1, explain of a held answer on an off program', state: 'held while its program is off', argv: ['explain', 'transaction', '7658'] },
  { name: 'R14-1, the view of a held answer on a program in the trash', state: 'held while its program is in the trash', argv: ['apps', 'requests', ID] },
  { name: 'R14-n1, the view of a held answer with the app off', state: 'held while the app is off', argv: ['apps', 'requests', ID] },
  { name: 'R14-n1, explain of a held answer with the app off', state: 'held while the app is off', argv: ['explain', 'transaction', '7658'] },
];
const R14_VIEWS: Record<string, string> = {
  'R14-1, the view of a held answer on an off program':
    `apr_488bcfb68006a89f756252e1b0a39c4c\n` +
    `\n` +
    `  State     needs attention: Program 48 is off, so Siren keeps the answer this ask holds and doesn't apply it, since it would pay nothing. Turn the program on. Siren then applies the answer it holds within a few minutes, or send it again to apply it now.\n` +
    `  Kind      ask · Incentive structure (incentiveType)\n` +
    `  App       cli-review-r6 · pays (app:74)\n` +
    `  About     transaction 7658\n` +
    `  Created   2026-11-29T06:54:00+00:00\n` +
    `  Answer    {"outcome":"none"}\n` +
    `  From      user:1 at 2026-11-30T07:14:58+00:00\n` +
    `\n` +
    `SENDS\n` +
    `Siren hasn't sent it yet.\n` +
    `\n` +
    `DATA\n` +
    `  reason          sale\n` +
    `  program         id 48, name CLI review r6, units USD\n` +
    `  conversionType  sale\n` +
    `  opportunity     id 39798\n` +
    `  transaction     id 7658, status complete, total $5.00, lines (1)\n` +
    `  binding         null\n` +
    `  engagements\n` +
    `    1  engagementId 41647, collaboratorId 496, score 100, createdDate 2026-11-29T06:53:40+00:00\n` +
    `\n` +
    `siren programs update 48 -d status=active${LIVE} turns it on.\n` +
    `siren apps resend 488bcfb6${LIVE} then applies the answer it holds now.\n`,
  'R14-1, explain of a held answer on an off program':
    `transaction 7658 · Order, $5.00\n` +
    `\n` +
    `  CLI review r6 decides this transaction's obligation, but CLI review r6 (program 48) is off, so Siren keeps the answer the request holds and doesn't apply it. Turn the program on. Siren then applies the answer it holds within a few minutes, or send it again to apply it now.\n` +
    `  Run these in turn:\n` +
    `  siren programs update 48 -d status=active${LIVE}\n` +
    `  siren apps resend 488bcfb6${LIVE}\n` +
    `\n` +
    `ORDER\tTYPE\tID\tCOLLABORATOR ID\tCOLLABORATOR NAME\tOUTCOME\tAMOUNT\tREASON\n1\tengagement\t41647\t496\tcli-review-r6@example.com\tcomplete\t\tapp_deciding\n` +
    `\n` +
    `Apps\n` +
    `  488bcfb6  cli-review-r6 · pays (app:74) · ask · needs attention · about transaction 7658\n` +
    `  siren apps requests 488bcfb6${READ}\n` +
    `\n` +
    `https://uat.example.com/transactions/7658?org=uat-org\n`,
  'R14-1, the view of a held answer on a program in the trash':
    `apr_488bcfb68006a89f756252e1b0a39c4c\n` +
    `\n` +
    `  State     needs attention: Program 48 is in the trash, so Siren keeps the answer this ask holds and doesn't apply it. Restore the program and turn it on. Siren then applies the answer it holds within a few minutes, or send it again to apply it now.\n` +
    `  Kind      ask · Incentive structure (incentiveType)\n` +
    `  App       cli-review-r6 · pays (app:74)\n` +
    `  About     transaction 7658\n` +
    `  Created   2026-11-29T06:54:00+00:00\n` +
    `  Answer    {"outcome":"none"}\n` +
    `  From      user:1 at 2026-11-30T07:14:58+00:00\n` +
    `\n` +
    `SENDS\n` +
    `Siren hasn't sent it yet.\n` +
    `\n` +
    `DATA\n` +
    `  reason          sale\n` +
    `  program         id 48, name CLI review r6, units USD\n` +
    `  conversionType  sale\n` +
    `  opportunity     id 39798\n` +
    `  transaction     id 7658, status complete, total $5.00, lines (1)\n` +
    `  binding         null\n` +
    `  engagements\n` +
    `    1  engagementId 41647, collaboratorId 496, score 100, createdDate 2026-11-29T06:53:40+00:00\n` +
    `\n` +
    `siren programs bulk restore 48 --yes${LIVE} restores program 48.\n` +
    `siren programs update 48 -d status=active${LIVE} then turns it on, since a restored program comes back off.\n` +
    `siren apps resend 488bcfb6${LIVE} then applies the answer it holds now.\n`,
  'R14-n1, the view of a held answer with the app off':
    `apr_488bcfb68006a89f756252e1b0a39c4c\n` +
    `\n` +
    `  State     needs attention: It holds an answer Siren hasn't applied yet. Siren applies it within a few minutes, or a send applies it now.\n` +
    `  Kind      ask · Incentive structure (incentiveType)\n` +
    `  App       cli-review-r6 · pays (app:74)\n` +
    `  About     transaction 7658\n` +
    `  Created   2026-11-29T06:54:00+00:00\n` +
    `  Answer    {"outcome":"none"}\n` +
    `  From      user:1 at 2026-11-30T07:14:58+00:00\n` +
    `\n` +
    `SENDS\n` +
    `#	STATUS	HTTP	RESULT\n` +
    `1	failed	–	The host name in the URL could not be found.\n` +
    `\n` +
    `DATA\n` +
    `  reason          sale\n` +
    `  program         id 48, name CLI review r6, units USD\n` +
    `  conversionType  sale\n` +
    `  opportunity     id 39798\n` +
    `  transaction     id 7658, status complete, total $5.00, lines (1)\n` +
    `  binding         null\n` +
    `  engagements\n` +
    `    1  engagementId 41647, collaboratorId 496, score 100, createdDate 2026-11-29T06:53:40+00:00\n` +
    `\n` +
    `siren apps resend 488bcfb6${LIVE} applies the answer it holds now, or Siren does within a few minutes.\n`,
  'R14-n1, explain of a held answer with the app off':
    `transaction 7658 · Order, $5.00\n` +
    `\n` +
    `  CLI review r6 decides this transaction's obligation. Its request holds an answer Siren hasn't applied, and Siren applies it within a few minutes, or a send applies it now.\n` +
    `  Send it to apply the answer now:\n` +
    `  siren apps resend 488bcfb6${LIVE}\n` +
    `\n` +
    `ORDER\tTYPE\tID\tCOLLABORATOR ID\tCOLLABORATOR NAME\tOUTCOME\tAMOUNT\tREASON\n1\tengagement\t41647\t496\tcli-review-r6@example.com\tcomplete\t\tapp_deciding\n` +
    `\n` +
    `Apps\n` +
    `  488bcfb6  cli-review-r6 · pays (app:74) · ask · needs attention · about transaction 7658\n` +
    `  siren apps requests 488bcfb6${READ}\n` +
    `\n` +
    `https://uat.example.com/transactions/7658?org=uat-org\n`,
  'R14-1, a second answer':
    `siren: Siren already holds an answer for 488bcfb6 and hasn't applied it, so this answer changed nothing. Program 48 is off. Turn the program on. Siren then applies the answer it holds within a few minutes, or send it again to apply it now.\n` +
    `siren programs update 48 -d status=active${LIVE} turns it on.\n` +
    `siren apps resend 488bcfb6${LIVE} then applies the answer it holds now.\n` +
    `Run siren apps requests 488bcfb6${READ} to see where it stands.\n`,
};

describe("the request state matrix: round 14's held answers", () => {
  for (const cell of R14_CELLS) {
    it(cell.name, async () => {
      const said = await run(kept(cell.state), cell.argv);
      expect(said).toBe(R14_VIEWS[cell.name]);
    });
  }

  it('R14-1, a second answer to a held answer on an off program', async () => {
    const said = await refused(kept('held while its program is off'), ['apps', 'answer', ID, '--body', '{"outcome":"none"}'], (request, path) => (request.method === 'POST' && path.endsWith('/answer') ? reply(200, { status: 'accepted', duplicate: true }) : undefined));
    expect(said).toBe(R14_VIEWS['R14-1, a second answer']);
  });
});

/*
 * Review round 15 (Source 17182). R15-1: Siren gives the resend codes to an ask that holds no answer too, so only an
 * ask whose read holds one is told Siren applies it by itself. R15-n3: a grouped ask in the guard that holds an answer
 * says Siren keeps it until the fallback is on.
 */
const R15_CELLS: Array<{ name: string; state: string; kept: boolean; argv: string[]; route: string; code: string; next: string; body?: Record<string, unknown> }> = [
  { name: 'R15-1, a refused resend of a sent ask on an off program', state: 'sent while its program is off', kept: false, argv: ['apps', 'resend', ID], route: '/resend', code: 'app_request_program_inactive', next: 'turn_on_resend' },
  { name: 'R15-1, a refused resend of a sent ask in the trash', state: 'sent while its program is in the trash', kept: false, argv: ['apps', 'resend', ID], route: '/resend', code: 'app_request_program_trashed', next: 'restore_turn_on_resend' },
  { name: 'R15-1, a refused resend of a held answer on an off program', state: 'held while its program is off', kept: true, argv: ['apps', 'resend', ID], route: '/resend', code: 'app_request_program_inactive', next: 'turn_on_resend' },
];
const R15_REFUSALS: Record<string, string> = {
  'R15-1, a refused resend of a sent ask on an off program':
    `siren: Program 48 is off, so Siren sent nothing and keeps the ask open. Turn the program on, then send it again.\nsiren programs update 48 -d status=active${LIVE} turns it on.\nThen run siren apps resend 488bcfb6${LIVE} to send it again.\n`,
  'R15-1, a refused resend of a sent ask in the trash':
    `siren: Program 48 is in the trash, so Siren sent nothing and keeps the ask open. Restore the program and turn it on, then send it again.\nsiren programs bulk restore 48 --yes${LIVE} restores program 48.\nsiren programs update 48 -d status=active${LIVE} then turns it on, since a restored program comes back off.\nThen run siren apps resend 488bcfb6${LIVE} to send it again.\n`,
  'R15-1, a refused resend of a held answer on an off program':
    `siren: Program 48 is off, so Siren sent nothing and keeps the ask open. Turn the program on. Siren then applies the answer it holds within a few minutes, or send it again to apply it now.\nsiren programs update 48 -d status=active${LIVE} turns it on.\nThen run siren apps resend 488bcfb6${LIVE} to apply it now.\n`,
  'R15-n3':
    `siren: Open app requests wait on this. Nothing changed. Clear it first:\nAsk 488bcfb6 about transaction 7658 waits on program 48, which is in the trash, so Siren pays the transaction at program 49 · Fallback, the fallback in program group 3, which is off too. Siren keeps the answer it holds and doesn't apply it until that program is on. Turn program 49 on. Siren then applies the answer it holds within a few minutes, or send it again to apply it now:\n  siren programs update 49 -d status=active${LIVE}\n  siren apps resend 488bcfb6${LIVE}\nThen run siren programs delete 48 --yes${LIVE} again.\n`,
};

describe("the request state matrix: round 15's resend words", () => {
  for (const cell of R15_CELLS) {
    it(cell.name, async () => {
      const said = await refused(cell.kept ? kept(cell.state) : state(cell.state), cell.argv, (request, path) => (path.endsWith(cell.route) ? program(cell.code, cell.next, cell.code)() : undefined));
      expect(said).toBe(R15_REFUSALS[cell.name]);
    });
  }

  it('R15-n3, a grouped held answer in the guard', async () => {
    const base = kept('held while its program is in the trash');
    const at = { ...base, program: { ...(base as { program: Record<string, unknown> }).program, programGroupId: 3 } } as StateCase;
    const body = { code: 'app_requests_waiting', context: { reason: 'app_requests_waiting', count: 1, requests: [{ ...WAITING_ROWS[0], status: 'needs_attention', next: 'turn_on_resend', closable: false, program: { id: 49, name: 'Fallback', status: 'inactive' } }] } };
    const said = await refused(at, ['programs', 'delete', '48', '--yes'], (request, path) => (request.method === 'DELETE' && path === '/programs/48' ? reply(409, { error: { message: 'Open app requests wait on this.', ...body } }) : undefined));
    expect(said).toBe(R15_REFUSALS['R15-n3']);
  });
});

/*
 * Review round 16 (Source 17185). R16-1: Siren applies a held answer within a few minutes only while the program that
 * pays the transaction is on, and a grouped program's transaction is paid at another program in its group. R16-n1: a grouped held
 * answer's view and explain say the request already holds an answer.
 */
const groupedKept = (name: string) => {
  const base = kept(name);
  return { ...base, program: { ...(base as { program: Record<string, unknown> }).program, programGroupId: 3 } } as StateCase;
};
const R16_CELLS: Array<{ name: string; argv: string[] }> = [
  { name: 'R16-n1, the view of a grouped held answer', argv: ['apps', 'requests', ID] },
  { name: 'R16-n1, explain of a grouped held answer', argv: ['explain', 'transaction', '7658'] },
];
const R16_VIEWS: Record<string, string> = {
  'R16-n1, the view of a grouped held answer':
    `apr_488bcfb68006a89f756252e1b0a39c4c\n\n  State     needs attention: Program 48 is in the trash, and it sits in program group 3, so Siren may pay this transaction at another program in that group. The ask already holds an answer, which Siren applies once that program is on. A send applies it now, or its refusal names the program to turn on.\n  Kind      ask · Incentive structure (incentiveType)\n  App       cli-review-r6 · pays (app:74)\n  About     transaction 7658\n  Created   2026-11-29T06:54:00+00:00\n  Answer    {"outcome":"none"}\n  From      user:1 at 2026-11-30T07:14:58+00:00\n\nSENDS\nSiren hasn't sent it yet.\n\nDATA\n  reason          sale\n  program         id 48, name CLI review r6, units USD\n  conversionType  sale\n  opportunity     id 39798\n  transaction     id 7658, status complete, total $5.00, lines (1)\n  binding         null\n  engagements\n    1  engagementId 41647, collaboratorId 496, score 100, createdDate 2026-11-29T06:53:40+00:00\n\nsiren apps resend 488bcfb6${LIVE} applies it now, or its refusal names the program to turn on.\n`,
  'R16-n1, explain of a grouped held answer':
    `transaction 7658 · Order, $5.00\n\n  CLI review r6 decides this transaction's obligation, but CLI review r6 (program 48) is in the trash, and it sits in program group 3, so Siren may pay this transaction at another program in that group. Its request already holds an answer, which Siren applies once that program is on. A send applies it now, or its refusal names the program to turn on.\n  Send it to apply the answer now, or to see which program to turn on:\n  siren apps resend 488bcfb6${LIVE}\n\nORDER\tTYPE\tID\tCOLLABORATOR ID\tCOLLABORATOR NAME\tOUTCOME\tAMOUNT\tREASON\n1\tengagement\t41647\t496\tcli-review-r6@example.com\tcomplete\t\tapp_deciding\n\nApps\n  488bcfb6  cli-review-r6 · pays (app:74) · ask · needs attention · about transaction 7658\n  siren apps requests 488bcfb6${READ}\n\nhttps://uat.example.com/transactions/7658?org=uat-org\n`,
  'R16-1, a second answer':
    `siren: Siren already holds an answer for 488bcfb6 and hasn't applied it, so this answer changed nothing. Program 48 is in the trash, and it sits in program group 3, so Siren may pay this transaction at another program in that group. Siren applies the answer once that program is on. A send applies it now, or its refusal names the program to turn on. Run siren apps resend 488bcfb6${LIVE} to send it.\n`,
  'R16-1, the guard':
    `siren: Open app requests wait on this. Nothing changed. Clear it first:\nAsk 488bcfb6 about transaction 7658 holds an answer, and Siren pays the transaction at program 49 · Fallback, which is off, so Siren doesn't apply it until that program is on. Turn program 49 on. Siren then applies the answer it holds within a few minutes, or send it again to apply it now:\n  siren programs update 49 -d status=active${LIVE}\n  siren apps resend 488bcfb6${LIVE}\nThen run siren programs delete 48 --yes${LIVE} again.\n`,
};

describe("the request state matrix: round 16's grouped held answers", () => {
  for (const cell of R16_CELLS) {
    it(cell.name, async () => {
      const said = await run(groupedKept('held while its program is in the trash'), cell.argv);
      expect(said).toBe(R16_VIEWS[cell.name]);
    });
  }

  it('R16-1, a second answer to a grouped held answer', async () => {
    const said = await refused(groupedKept('held while its program is in the trash'), ['apps', 'answer', ID, '--body', '{"outcome":"none"}'], (request, path) => (request.method === 'POST' && path.endsWith('/answer') ? reply(200, { status: 'accepted', duplicate: true }) : undefined));
    expect(said).toBe(R16_VIEWS['R16-1, a second answer']);
  });

  it("R16-1, the guard's resend code with the paying program off", async () => {
    const at = groupedKept('held while its program is in the trash');
    const body = { code: 'app_requests_waiting', context: { reason: 'app_requests_waiting', count: 1, requests: [{ ...WAITING_ROWS[0], status: 'needs_attention', next: 'resend', closable: false, program: { id: 49, name: 'Fallback', status: 'inactive' } }] } };
    const said = await refused(at, ['programs', 'delete', '48', '--yes'], (request, path) => (request.method === 'DELETE' && path === '/programs/48' ? reply(409, { error: { message: 'Open app requests wait on this.', ...body } }) : undefined));
    expect(said).toBe(R16_VIEWS['R16-1, the guard']);
  });
});

/*
 * Review round 17 (Source 17187), R17-n1: Siren's `resend` code for a grouped held ask says the paying program can apply
 * it now, so the guard says Siren applies it within a few minutes, as for an ask whose own program is on.
 */
const R17_REFUSALS: Record<string, string> = {
  'R17-n1':
    `siren: Open app requests wait on this. Nothing changed. Clear it first:\nAsk 488bcfb6 about transaction 7658 holds an answer, which Siren applies within a few minutes. Send it again to apply it now:\n  siren apps resend 488bcfb6${LIVE}\nThen run siren programs delete 48 --yes${LIVE} again.\n`,
};

describe("the request state matrix: round 17's resend code", () => {
  it("R17-n1, the guard's resend code for a grouped held ask with no program named", async () => {
    const at = groupedKept('held while its program is in the trash');
    const body = { code: 'app_requests_waiting', context: { reason: 'app_requests_waiting', count: 1, requests: [{ ...WAITING_ROWS[0], status: 'needs_attention', next: 'resend', closable: false }] } };
    const said = await refused(at, ['programs', 'delete', '48', '--yes'], (request, path) => (request.method === 'DELETE' && path === '/programs/48' ? reply(409, { error: { message: 'Open app requests wait on this.', ...body } }) : undefined));
    expect(said).toBe(R17_REFUSALS['R17-n1']);
  });
});
