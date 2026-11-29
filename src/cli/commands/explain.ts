import { NotFoundError } from '../../errors';
import { parseJsonBody } from '../../http';
import { contextOf } from '../context';
import type { CommandInput } from '../context';
import { recordLink } from '../links';
import { currenciesFor, moneyText } from '../money';
import type { CurrencyDefinitions } from '../money';
import { orgScope } from '../org';
import { day } from '../record-view';
import { clean, hanging, styleFor, wrapWords } from '../style';
import { isoTime } from '../times';
import { CliRefusal } from '../targets';
import { gated } from './condition-sets';
import { recordArgs } from './open';
import { awardSale, requestStateWord, shortId, subjectWords } from './requests';
import { kindName } from '../app-kinds';

/*
 * `siren explain <type> <id>`: why a sale, a conversion or a reward paid
 * what it did. It reads Siren's GET /notes/chain with recordType and
 * recordId, the read behind the record flow graph in Siren's app, and words
 * what it finds. Siren did every calculation. The command only reads, and it
 * never calls a reward paid until it sits in a payout marked paid.
 */

/** The records the chain route starts from. A sale is a transaction and a reward an obligation. */
export const EXPLAIN_TYPES = ['transaction', 'conversion', 'obligation', 'engagement'] as const;

/** Where a reward stands. */
type RewardState = 'paid' | 'inPayout' | 'owed' | 'draft' | 'rejected';

/** A reward's state in words, for its step, with the payout it sits in. */
function stateWords(state: RewardState, payoutId: unknown): string {
  const payout = payoutId == null ? 'a payout' : `payout ${clean(String(payoutId))}`;
  switch (state) {
    case 'paid':
      return `paid in ${payout}`;
    case 'inPayout':
      return `in ${payout}, which hasn't been paid yet`;
    case 'owed':
      return 'approved and owed, not paid yet';
    case 'draft':
      return 'a draft, waiting for its conversion to be approved, so not owed or paid yet';
    default:
      return "rejected, so it won't be paid";
  }
}

/** Why a sale with nothing to draw earned nothing, by Siren's `emptySale.reason`. */
const EMPTY_SALE: Readonly<Record<string, string>> = {
  no_engagement: 'its opportunity has no engagement',
  no_engagement_before_sale: 'every engagement came after the sale',
  no_opportunity: 'Siren has no opportunity on record for it, so no engagement could claim it',
  unknown_tracking_id: "it names an opportunity Siren doesn't have",
  engagements_unreadable: "this sign-in can't read the engagements behind its conversions",
  unknown: "the chain was cut short, so Siren can't say",
  test_sale_asks_no_app: "it is a test sale, and a test sale asks no app, so the app that decides its program's rewards decided nothing for it. A real sale asks the app",
};

/** Siren's words for a test sale an app's program would have paid (SaleIngestion::REASON_TEST_SALE_ASKS_NO_APP and its note). */
const TEST_SALE_ASKS_NO_APP = /a test sale asks no app/i;

/**
 * The summary for a test sale that a program an app pays would have paid,
 * when Siren's note on the sale says so, or undefined (Apps screen review,
 * round 2, A2-9 and item 6). Siren asks no app about a test sale, so the
 * program awards nothing, and the summary says why instead of that no
 * engagement won it.
 */
export function testSaleSummary(explained: Pick<Explanation, 'earned'>, noted: ReadonlyArray<{ text: string }>): string | undefined {
  if (explained.earned.length > 0 || !noted.some((note) => TEST_SALE_ASKS_NO_APP.test(note.text))) return undefined;
  return `This sale earned no reward. ${EMPTY_SALE.test_sale_asks_no_app!.replace(/^it is/, 'It is')}.`;
}

/**
 * The app that decides a program's rewards, by name, for the words below,
 * or undefined when the tool can't tell which app it is (it was deleted, or
 * the requests couldn't be read).
 */
export type AppFor = (programId: number | null) => string | undefined;

/** Siren's `notCredited` codes for a sale whose reward an app decides (Siren PR 1188), in the Apps screen's words. */
const APP_DECIDED = ['app_deciding', 'app_gave_nothing', 'app_set_aside'] as const;
type AppDecided = (typeof APP_DECIDED)[number];
const isAppDecided = (code: unknown): code is AppDecided => (APP_DECIDED as readonly unknown[]).includes(code);

/**
 * The summary for a sale an app decides, review round 3, C3-1. The words
 * follow the Apps screen's chart: the app is asked and Siren waits, the app
 * gave nothing, or Siren stopped waiting and set the sale aside.
 */
export function appDecidedSummary(code: AppDecided, app: string | undefined): string {
  switch (code) {
    case 'app_deciding':
      return `${app ?? 'An app'} decides this sale's reward. Siren asked it and waits for its answer.`;
    case 'app_gave_nothing':
      return `This sale earned no reward. ${app === undefined ? "The app that decides this program's rewards" : `${app}, which decides this program's rewards,`} gave it nothing.`;
    default:
      return `This sale earned no reward. Siren stopped waiting for ${app ?? "the app that decides this program's rewards"}, so it set the sale aside.`;
  }
}

/** An engagement's outcome when an app decides the sale, for its step. */
function appDecidedOutcome(code: AppDecided, app: string | undefined): string {
  const who = app ?? 'the app';
  return code === 'app_deciding' ? `waiting for ${who} to decide its reward` : code === 'app_gave_nothing' ? `${who} gave it nothing` : `set aside, since ${who} didn't answer in time`;
}

/** How a win that no longer stands ended, by Siren's `ending`. */
const ENDINGS: Readonly<Record<string, string>> = {
  rejected: 'turned down',
  reversed: 'approved, then rejected',
  order_ended: 'cancelled before approval, because the order ended',
  reversed_by_order: 'approved, then reversed because the order ended',
  partly_refunded: 'cancelled, because a partial refund brought the reward to nothing',
  deleted: 'the reward was deleted',
};

/**
 * Where a reward stands. Siren pays approved rewards into payouts, so a
 * reward is paid only once it sits in a payout marked paid.
 */
export function rewardState(status: string, payoutStatus: string | undefined): RewardState {
  switch (status) {
    case 'approved':
      return 'owed';
    case 'complete':
      return payoutStatus === 'paid' ? 'paid' : 'inPayout';
    case 'rejected':
    case 'cancelled':
    case 'deleted':
      return 'rejected';
    default:
      return 'draft';
  }
}

/** One step of the explanation: a record, what it says, and where it opens. */
export interface ExplainStep {
  type: string | null;
  id: number | null;
  status: string | null;
  text: string;
  url: string | null;
  /** True for a step only --chain shows: the sale, the opportunity, engagements that didn't win and what they led to, payouts and other notes. */
  chainOnly: boolean;
}

type Row = Record<string, unknown>;
const rows = (value: unknown): Row[] => (Array.isArray(value) ? value.filter((row): row is Row => typeof row === 'object' && row !== null && !Array.isArray(row)) : []);
const object = (value: unknown): Row | undefined => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Row) : undefined);
const text = (value: unknown): string => clean(String(value ?? ''));

/** A name with its record type and id beside it: `Paolo Ricci (collaborator 208)`. */
function named(row: Row | undefined, type: string): string {
  if (row === undefined) return `a ${type}`;
  const name = typeof row.name === 'string' && row.name !== '' ? clean(row.name) : `a ${type}`;
  return `${name} (${type} ${text(row.id)})`;
}

/** Sums by currency, as `€19.62 EUR and 1,745 pts`. */
function sumsText(sums: ReadonlyMap<string, number>, definitions: CurrencyDefinitions): string {
  return [...sums].map(([currency, amount]) => money(amount, currency, definitions)).join(' and ');
}

/** An amount as the tool prints money, or the stored integer and code when the currency can't be read. */
function money(amount: unknown, currency: unknown, definitions: CurrencyDefinitions): string {
  const code = typeof currency === 'string' ? currency : null;
  return moneyText(amount, code, definitions) ?? `${text(amount)}${code === null ? '' : ` ${clean(code)}`}`;
}

/** One reward, with its collaborator and program by id, so a script never has to match names. */
export interface ExplainReward {
  id: number;
  state: RewardState;
  amount: number | null;
  currency: string | null;
  collaborator: { id: number; name: string } | null;
  program: { id: number; name: string } | null;
  conversionId: number | null;
  payoutId: number | null;
}

/** What one chain answer says, worked out once for the text and for --json. */
export interface Explanation {
  sale: { id: number; name: string | null; amount: number | null; currency: string | null; status: string | null } | null;
  state: 'none' | 'unpaid' | 'partly_paid' | 'paid';
  summary: string;
  /** Siren's code for why a sale earned nothing, such as `test_sale_asks_no_app`, or null when it earned something or Siren gave none. */
  reason: string | null;
  earned: Array<{ amount: number; currency: string }>;
  rewards: Record<Exclude<RewardState, 'rejected'>, Array<{ amount: number; currency: string }>>;
  /** Each reward on its own, with the ids behind it (review round 2, C2-29). */
  obligations: ExplainReward[];
  steps: ExplainStep[];
  capped: boolean;
  /** The programs whose app decides this sale, with Siren's `notCredited` code for each, review round 3, C3-1. */
  appDecided: Array<{ code: AppDecided; programId: number | null }>;
}

/** The explanation of Siren's chain answer. `link` builds a record's address in the app. */
export function explain(chain: unknown, definitions: CurrencyDefinitions, link: (type: string, id: unknown, extra?: { fulfillmentId?: unknown }) => string, zone: string | undefined, plain = false, appFor: AppFor = () => undefined): Explanation {
  // Through a pipe and in --json a date is ISO 8601 with its offset (review round 2, C2-11). People read Jul 7, 2026.
  const dated = (value: string) => (plain ? isoTime(value) ?? clean(value) : day(value, zone));
  const answer = object(chain) ?? {};
  const steps: ExplainStep[] = [];
  const by: Record<RewardState, Map<string, number>> = { paid: new Map(), inPayout: new Map(), owed: new Map(), draft: new Map(), rejected: new Map() };
  const earners: string[] = [];
  const obligations: ExplainReward[] = [];
  const idOf = (value: unknown): number | null => (value != null && /^\d+$/.test(String(value)) ? Number(value) : null);
  const who2 = (record: Row | undefined, nameKey: string) => (record === undefined || idOf(record.id) === null ? null : { id: idOf(record.id)!, name: text(record[nameKey]) || text(record.name) });
  const winners: string[] = [];
  const appDecided: Explanation['appDecided'] = [];
  let sale: Explanation['sale'] = null;
  let testSale = false;
  const step = (type: string | null, id: unknown, status: string | null, words: string, chainOnly: boolean, extra: { fulfillmentId?: unknown } = {}) => {
    const shown = typeof id === 'number' || (typeof id === 'string' && id !== '') ? Number(id) : null;
    steps.push({ type, id: shown, status, text: words, url: type === null || shown === null ? null : link(type, shown, extra), chainOnly });
  };
  // Review round 3, C3-n13: a test sale's chain row has an empty currency beside "$5.00 USD", so the code comes from the text.
  const currencyOf = (t: Row): string | null => (typeof t.currency === 'string' && t.currency !== '' ? t.currency : (/\b([A-Z]{3})$/.exec(text(t.amountFormatted))?.[1] ?? null));
  const saleOf = (t: Row): NonNullable<Explanation['sale']> => {
    if (t.isTest === true) testSale = true;
    return { id: Number(t.id), name: typeof t.name === 'string' ? t.name : null, amount: typeof t.amount === 'number' ? t.amount : null, currency: currencyOf(t), status: typeof t.status === 'string' ? t.status : null };
  };
  const saleWords = (t: Row) =>
    [
      typeof t.name === 'string' && t.name !== '' ? clean(t.name) : 'a sale',
      t.amount == null ? 'no amount' : money(t.amount, currencyOf(t), definitions),
      text(t.status),
      ...(t.isTest === true ? ['a test sale'] : []),
      ...(typeof t.refunded === 'string' && t.refunded !== '' ? [`refunded ${clean(t.refunded)}`] : []),
    ].join(', ');

  const empty = object(answer.emptySale);
  if (empty !== undefined) {
    const t = object(empty.transaction);
    if (t !== undefined) {
      sale = saleOf(t);
      step('transaction', t.id, typeof t.status === 'string' ? t.status : null, saleWords(t), false);
    }
  }

  for (const c of rows(answer.chains)) {
    const payouts = new Map(rows(c.payouts).map((p) => [String(p.id), p]));
    const opportunity = object(c.opportunity);
    if (opportunity !== undefined && opportunity.id != null) step('opportunity', opportunity.id, typeof opportunity.status === 'string' ? opportunity.status : null, `${text(opportunity.status)}${typeof opportunity.dateCreated === 'string' ? `, opened ${dated(opportunity.dateCreated)}` : ''}`, true);
    for (const t of rows(c.transactions)) {
      sale ??= saleOf(t);
      if (t.isTest === true) testSale = true;
      step('transaction', t.id, typeof t.status === 'string' ? t.status : null, saleWords(t), true);
    }
    for (const p of rows(c.paths)) {
      const e = object(p.engagement) ?? {};
      const collaborator = object(e.collaborator);
      const who = named(collaborator, 'collaborator');
      const program = object(e.program);
      const state = text(p.state);
      const won = state === 'won';
      if (won) winners.push(who);
      const reason = object(p.reason);
      const ending = typeof p.ending === 'string' ? ENDINGS[p.ending] ?? p.ending.replace(/_/g, ' ') : undefined;
      // Review round 3, C3-1: a sale an app decides is no lost sale. Siren's notCredited says what the app did.
      const decided = isAppDecided(p.notCredited) ? p.notCredited : undefined;
      const programId = program === undefined ? null : idOf(program.id);
      if (decided !== undefined) appDecided.push({ code: decided, programId });
      // Review round 3, C3-n12: a test sale's engagement earned nothing because the sale is a test, which "lost" reads past.
      const reasonText = reason !== undefined && typeof reason.text === 'string' ? reason.text : '';
      const asksNoApp = testSale && TEST_SALE_ASKS_NO_APP.test(reasonText);
      const outcome = won
        ? 'won the sale'
        : decided !== undefined
          ? appDecidedOutcome(decided, appFor(programId))
          : asksNoApp
            ? 'earned nothing, as this is a test sale'
            : state === 'open'
              ? 'still open, the sale may not have happened yet'
              : state === 'reversed'
                ? `won, then ${ending ?? 'reversed'}`
                : state === 'lost'
                  ? 'lost'
                  : state;
      step(
        'engagement',
        e.id,
        typeof e.status === 'string' ? e.status : null,
        [
          `${who}${program === undefined ? '' : ` on ${named(program, 'program')}`}${typeof e.couponCode === 'string' && e.couponCode !== '' ? ` with coupon ${clean(e.couponCode)}` : ''}, ${outcome}`,
          // Review round 3, C3-12: the test sale's sentence prints once, in the summary.
          ...(reasonText !== '' && !asksNoApp ? [clean(reasonText)] : []),
        ].join('. '),
        !won && decided === undefined,
      );
      for (const v of rows(p.conversions)) {
        const decided = object(v.decidedBy);
        const status = text(v.status);
        const words = [
          `${text(v.type) || 'a'} conversion, ${status === 'pending' ? 'pending, waiting for approval' : status}`,
          ...(decided !== undefined && typeof decided.name === 'string' && decided.name !== '' ? [`${status === 'rejected' ? 'rejected' : 'approved'} by ${clean(decided.name)}`] : []),
          ...(v.reversed === true ? ['since reversed'] : []),
        ].join(', ');
        const why = object(v.reason);
        step('conversion', v.id, status || null, `${words}${why !== undefined && typeof why.text === 'string' && why.text !== '' ? `. ${clean(why.text)}` : ''}`, !won);
      }
      for (const o of rows(p.obligations)) {
        const payout = o.payoutId == null ? undefined : payouts.get(String(o.payoutId));
        const rewardIs = rewardState(text(o.status), typeof payout?.status === 'string' ? payout.status : undefined);
        const amount = typeof o.value === 'number' ? o.value : undefined;
        const currency = typeof o.currency === 'string' ? o.currency : undefined;
        if (amount !== undefined && currency !== undefined) {
          by[rewardIs].set(currency, (by[rewardIs].get(currency) ?? 0) + amount);
          if (rewardIs !== 'rejected') earners.push(who);
        }
        if (idOf(o.id) !== null) {
          obligations.push({ id: idOf(o.id)!, state: rewardIs, amount: amount ?? null, currency: currency ?? null, collaborator: who2(collaborator, 'name'), program: who2(program, 'name'), conversionId: idOf(o.conversionId) ?? idOf(rows(p.conversions)[0]?.id), payoutId: idOf(o.payoutId) });
        }
        step('obligation', o.id, text(o.status) || null, `${amount === undefined ? 'no amount' : money(amount, currency, definitions)} to ${who}: ${stateWords(rewardIs, o.payoutId)}`, !won);
      }
    }
    for (const p of rows(c.payouts)) {
      const parts = [
        money(p.value, p.currency, definitions),
        text(p.status),
        ...(p.fulfillmentId != null ? [`in fulfillment ${text(p.fulfillmentId)}`] : []),
        ...(typeof p.datePaid === 'string' ? [`paid ${dated(p.datePaid)}`] : []),
        ...(typeof p.waitingReason === 'string' && p.waitingReason !== '' ? [`waiting: ${clean(p.waitingReason).replace(/_/g, ' ')}`] : []),
        ...(typeof p.failureReason === 'string' && p.failureReason !== '' ? [`failed: ${clean(p.failureReason)}`] : []),
      ];
      step('payout', p.id, typeof p.status === 'string' ? p.status : null, parts.join(', '), true, { fulfillmentId: p.fulfillmentId });
    }
    for (const r of rows(c.otherReasons)) if (typeof r.text === 'string' && r.text !== '') step(null, null, null, clean(r.text), true);
  }

  const earned = new Map<string, number>();
  for (const state of ['paid', 'inPayout', 'owed', 'draft'] as const) for (const [currency, amount] of by[state]) earned.set(currency, (earned.get(currency) ?? 0) + amount);
  const unique = [...new Set(earners)];
  const to = unique.join(' and ');
  const standing = (['paid', 'inPayout', 'owed', 'draft'] as const).filter((state) => by[state].size > 0);
  const state: Explanation['state'] = earned.size === 0 ? 'none' : by.paid.size === 0 ? 'unpaid' : standing.length === 1 ? 'paid' : 'partly_paid';

  let summary: string;
  let reason: string | null = null;
  if (empty !== undefined) {
    reason = text(empty.reason);
    summary = `This sale earned no reward, because ${EMPTY_SALE[reason] ?? reason.replace(/_/g, ' ')}.`;
  } else if (earned.size === 0 && appDecided.length > 0) {
    const first = appDecided.find((one) => one.code === 'app_deciding') ?? appDecided[0]!;
    reason = first.code;
    summary = appDecidedSummary(first.code, appFor(first.programId));
  } else if (earned.size === 0) {
    const rejected = by.rejected.size > 0;
    summary = rejected
      ? `This sale's rewards were rejected, so it pays nothing.`
      : winners.length === 0
        ? 'This sale earned no reward, since no engagement won it.'
        : `This sale earned no reward for ${[...new Set(winners)].join(' and ')}. The steps say why.`;
  } else if (state === 'paid') {
    summary = `This sale paid ${sumsText(by.paid, definitions)} to ${to}.`;
  } else if (standing.length === 1 && standing[0] === 'draft') {
    summary = `This sale has a draft reward of ${sumsText(by.draft, definitions)} for ${to}, waiting for its conversion to be approved. Nothing is owed or paid yet.`;
  } else {
    const parts = [
      ...(by.paid.size > 0 ? [`${sumsText(by.paid, definitions)} has been paid`] : []),
      ...(by.inPayout.size > 0 ? [`${sumsText(by.inPayout, definitions)} is in a payout that hasn't been paid yet`] : []),
      ...(by.owed.size > 0 ? [`${sumsText(by.owed, definitions)} is approved and owed, not paid yet`] : []),
      ...(by.draft.size > 0 ? [`${sumsText(by.draft, definitions)} is a draft reward, waiting for its conversion to be approved`] : []),
    ];
    const tail = standing.length === 1 ? { inPayout: "It is in a payout that hasn't been paid yet.", owed: 'It is approved and owed, not paid yet.' }[standing[0] as 'inPayout' | 'owed'] : `${parts.join('. ').replace(/^./, (first) => first.toUpperCase())}.${state === 'unpaid' ? ' Nothing has been paid yet.' : ''}`;
    summary = `This sale earned ${sumsText(earned, definitions)} for ${to}. ${tail}`;
  }

  const list = (sums: Map<string, number>) => [...sums].map(([currency, amount]) => ({ amount, currency }));
  return {
    sale,
    state,
    summary,
    reason: reason === '' ? null : reason,
    earned: list(earned),
    rewards: { paid: list(by.paid), inPayout: list(by.inPayout), owed: list(by.owed), draft: list(by.draft) },
    obligations,
    steps,
    capped: answer.capped === true,
    appDecided,
  };
}

/** The words a person reads for a record type: a transaction is a sale and an obligation a reward, as the summary and the help say (review round 1, C27). */
const SAID: Readonly<Record<string, string>> = { transaction: 'sale', obligation: 'reward' };
const said = (type: string): string => SAID[type] ?? type;

/** Money as --json gives it: the stored integer, its code, and the text the tool prints (review round 1, C4). */
function moneyJson(amount: number, currency: string, definitions: CurrencyDefinitions): { amount: number; currency: string; formatted: string } {
  return { amount, currency, formatted: money(amount, currency, definitions) };
}

/** The rule a program pays by, as a program read answers it: its incentive type and that type's settings. */
export interface ExplainRule {
  program: { id: number; name: string };
  incentive: { id: string; name: string };
  args: Record<string, unknown>;
  text: string;
}

/** A request Siren sent an app about one of the sale's records. */
export interface ExplainRequest {
  id: string;
  /** The app's key, or null for an app since deleted. */
  app: string | null;
  /** The app's name, as the Apps screen titles it. */
  appName: string | null;
  feature: string;
  /** The feature's key in the app, such as `pays`, or null when the app is gone. */
  featureKey: string | null;
  kind: string;
  /** Siren's status code, such as `needs_attention`. */
  status: string;
  /** The state in the word apps requests prints, such as `waiting` (review round 3, C3-n10). */
  state: string;
  about: { type: string; id: string };
  /** The sale an ask about a reward is for, from its `award` subject, review round 3, C3-1. */
  saleId: number | null;
  /** The program an ask about a reward is for. */
  programId: number | null;
}

/** What explain reads beside the chain: the rules behind the amounts, Siren's notes on the sale, and the app requests the sale caused. */
export interface ExplainExtras {
  rules: ExplainRule[];
  /** Siren's notes on the sale. `ids` lists every note a folded line stands for. */
  noted: Array<{ id: number; ids?: number[]; text: string }>;
  /** Null when the requests could not be read, so no line claims none were sent. */
  requests: ExplainRequest[] | null;
  /** The app that decides a program's rewards, by name, review round 3, C3-1. */
  appFor: AppFor;
}

type Http = { request(request: { method: 'GET'; path: string; query?: Record<string, string>; retriable: boolean }): Promise<Response> };

/** One GET as JSON, or undefined when it fails, so a missing part never hides the explanation. */
async function readOrNothing(http: Http, path: string, query?: Record<string, string>): Promise<unknown> {
  try {
    return await parseJsonBody(await http.request({ method: 'GET', path, ...(query === undefined ? {} : { query }), retriable: true }));
  } catch {
    return undefined;
  }
}

/** A setting as a number, from Siren's strings or numbers, or undefined. */
const numberOf = (value: unknown): number | undefined => (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '') ? (Number.isFinite(Number(value)) ? Number(value) : undefined) : undefined);

/**
 * The rule a program pays by, in words. A percentage of the sale names the
 * rate and works it out on the sale, so "18% of €109.00 is €19.62" shows
 * why the reward is what it is. A fixed amount names the amount. Any other
 * incentive names its type and settings, in Siren's words.
 */
export function ruleText(program: Row, sale: Explanation['sale'], definitions: CurrencyDefinitions, feature?: (ref: string) => { app: string; key: string } | undefined, asked?: string): string {
  const incentive = object(program.incentiveType) ?? {};
  const args = object(program.incentiveTypeArgs) ?? {};
  const name = `${text(program.name) || 'The program'} (program ${text(program.id)})`;
  // Review round 3, C3-1: an app's incentive structure names the app and its feature, never "Your apps".
  const ref = /^app:\d+$/.test(text(incentive.id)) ? text(incentive.id) : asked;
  if (ref !== undefined && (/^app:\d+$/.test(text(incentive.id)) || text(incentive.name) === 'Your apps')) {
    const found = feature?.(ref);
    return found === undefined ? `${name} pays what an app decides, through ${ref}.` : `${name} pays what ${found.app} decides, through feature ${found.key} (${ref}).`;
  }
  const units = typeof program.units === 'string' ? program.units : sale?.currency ?? null;
  const percent = numberOf(args.transactionPercent);
  if (percent !== undefined) {
    const base = `${name} pays ${percent}% of each sale`;
    if (sale === null || sale.amount === null || sale.currency === null) return `${base}.`;
    const share = Math.round((sale.amount * percent) / 100);
    return `${base}, and ${percent}% of ${money(sale.amount, sale.currency, definitions)} is ${money(share, sale.currency, definitions)}.`;
  }
  const fixed = Object.entries(args).find(([key]) => /^payoutPer/.test(key));
  if (fixed !== undefined && numberOf(fixed[1]) !== undefined) {
    const per = fixed[0].replace(/^payoutPer/, '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase() || 'sale';
    return `${name} pays ${money(numberOf(fixed[1]), units, definitions)} for each ${per === 'transaction' ? 'sale' : per}.`;
  }
  const settings = Object.entries(args)
    .filter(([key]) => key !== 'activeConversionTypes' && key !== 'autoApprove')
    .map(([key, value]) => `${clean(key)} ${clean(String(value))}`);
  return `${name} pays by ${text(incentive.name) || text(incentive.id) || 'its incentive'}${settings.length === 0 ? '' : `, with ${settings.join(', ')}`}.`;
}

/**
 * Reads what the chain leaves out (review round 1, the ruling on explain):
 * each winning program, for the rule behind its reward; Siren's own notes
 * on the sale, such as a distributor that left it out for its currency,
 * which only siren activity showed before; and the organization's latest
 * 100 app requests, kept to those about the sale, its conversions or its
 * rewards. Each read that fails leaves its part out.
 */
async function extrasFor(http: Http, chain: unknown, explained: Explanation, definitions: CurrencyDefinitions): Promise<ExplainExtras> {
  const answer = object(chain) ?? {};
  const programs = new Map<string, Row>();
  const about = new Set<string>();
  for (const c of rows(answer.chains)) {
    for (const t of rows(c.transactions)) about.add(`transaction ${text(t.id)}`);
    for (const p of rows(c.paths)) {
      const program = object(object(p.engagement)?.program);
      // The program an app decides is read too, for the rule that names the app (review round 3, C3-1).
      if ((text(p.state) === 'won' || isAppDecided(p.notCredited)) && program !== undefined && program.id != null) programs.set(String(program.id), program);
      for (const v of rows(p.conversions)) about.add(`conversion ${text(v.id)}`);
      for (const o of rows(p.obligations)) about.add(`obligation ${text(o.id)}`);
    }
  }
  if (explained.sale !== null) about.add(`transaction ${explained.sale.id}`);
  const saleId = explained.sale?.id;
  const [read, notes, requests, apps] = await Promise.all([
    Promise.all([...programs.keys()].slice(0, 5).map((id) => readOrNothing(http, `/programs/${id}`))),
    saleId === undefined ? undefined : readOrNothing(http, '/notes', { sourceType: 'transaction', sourceId: String(saleId), number: '20', order: 'desc', fields: 'id,renderedContent,creationSource' }),
    readOrNothing(http, '/apps/requests', { limit: '100' }),
    readOrNothing(http, '/apps'),
  ]);
  const appRows = rows(Array.isArray(apps) ? apps : object(apps)?.items);
  const appsById = new Map(appRows.map((app) => [String(app.id), app]));
  /** The app and feature key behind a feature's ref, such as app:47, from GET /apps. */
  const feature = (ref: string): { app: string; key: string; appKey: string } | undefined => {
    for (const app of appRows) {
      const item = rows(app.features).find((one) => text(one.ref) === ref);
      if (item !== undefined) return { app: text(app.name) || text(app.key), key: text(item.key), appKey: text(app.key) };
    }
    return undefined;
  };
  // Siren answers GET /apps/requests as {"requests": [...]} (review round 2, C2-1). Any other shape, or a failed
  // read, is null, so explain says it couldn't read them rather than that none were sent.
  const listed = requestsIn(requests);
  const found: ExplainRequest[] | null =
    listed === null
      ? null
      : listed
          .filter((request) => {
            const subject = object(request.subject);
            if (subject === undefined) return false;
            // Review round 3, C3-1: an ask about a sale's reward names it as award <opportunity>:<program>:t<sale>.
            const award = awardSale({ type: text(subject.type), id: text(subject.id) });
            if (award !== undefined) return saleId !== undefined && award.sale === saleId;
            return about.has(`${text(subject.type)} ${text(subject.id)}`);
          })
          .map((request) => {
            const subject = object(request.subject) ?? {};
            const app = appsById.get(String(request.appId));
            const award = awardSale({ type: text(subject.type), id: text(subject.id) });
            const item = app === undefined ? undefined : rows(app.features).find((one) => text(one.ref) === text(request.feature));
            return {
              id: text(request.id),
              app: app === undefined ? null : text(app.key),
              appName: app === undefined ? null : text(app.name) || null,
              feature: text(request.feature),
              featureKey: item === undefined ? null : text(item.key),
              kind: text(request.kind),
              status: text(request.status),
              state: requestStateWord({ status: text(request.status) as never, mode: text(request.mode) as never }),
              about: { type: text(subject.type), id: text(subject.id) },
              saleId: award?.sale ?? null,
              programId: award?.program ?? null,
            };
          });
  const rules = read
    .map(object)
    .filter((program): program is Row => program !== undefined)
    .map((program) => {
      const asked = found?.find((request) => request.programId === Number(program.id) && request.kind === 'incentiveType')?.feature;
      return {
        program: { id: Number(program.id), name: text(program.name) },
        incentive: { id: text(object(program.incentiveType)?.id), name: text(object(program.incentiveType)?.name) },
        args: object(program.incentiveTypeArgs) ?? {},
        text: ruleText(program, explained.sale, definitions, feature, asked),
      };
    });
  const noteRows = Array.isArray(notes) ? rows(notes) : rows(object(notes)?.items);
  // Siren's notes from the sale itself, such as a distributor that left it out. The conversion and reward notes repeat the steps.
  const saleNotes = noteRows.filter((note) => note.creationSource === 'transaction' && typeof note.renderedContent === 'string' && note.renderedContent !== '').map((note) => ({ id: Number(note.id), text: clean(String(note.renderedContent)) }));
  const noted = await withDistributorIds(http, saleNotes);
  // The app that decides a program's rewards: the one its ask about this sale went to, else the one its incentive names.
  const appFor: AppFor = (programId) => {
    const ask = found?.find((request) => request.kind === 'incentiveType' && (programId === null || request.programId === programId));
    if (ask?.appName != null) return ask.appName;
    const rule = rules.find((one) => one.program.id === programId);
    return rule !== undefined && /^app:\d+$/.test(rule.incentive.id) ? feature(rule.incentive.id)?.app : undefined;
  };
  return { rules, noted, requests: found, appFor };
}

/**
 * The requests in Siren's answer to `GET /apps/requests`, which is
 * `{"requests": [...]}` (AppRequestsController, the same shape the SDK's
 * apps.requests.list() checks). Null for any other shape, or a failed read.
 */
export function requestsIn(answer: unknown): Row[] | null {
  const list = object(answer)?.requests;
  return Array.isArray(list) && list.every((one) => object(one) !== undefined) ? rows(list) : null;
}

/** Siren's note for a distributor that left a sale out for its currency (DistributorCurrencySkipNote). */
const CURRENCY_SKIP = /^Sale \((.+)\) is in a currency that distributor (.+) does not pay in, so those lines were left out of its pool\. Siren does not convert currencies\.$/;

/** `a`, `a and b`, `a, b and c`. */
const listed = (words: string[]): string => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`);

/**
 * Siren's notes on a sale, with its currency notes for distributors folded
 * into one, and each distributor named with its id (review round 2, C2-30).
 * Siren writes one near-identical note per distributor and names it without
 * its id, so this reads the distributors once when there is such a note. A
 * name the read doesn't find keeps no id, and a failed read keeps the names.
 * The note ids stay, so --json still points at each of Siren's notes.
 */
export async function withDistributorIds(http: Http, notes: Array<{ id: number; text: string }>): Promise<Array<{ id: number; ids?: number[]; text: string }>> {
  const skips = notes.map((note) => ({ note, match: CURRENCY_SKIP.exec(note.text) })).filter((one) => one.match !== null);
  if (skips.length === 0) return notes;
  const answer = await readOrNothing(http, '/distributors', { number: '100', fields: 'id,name' });
  const ids = new Map<string, number[]>();
  for (const row of rows(Array.isArray(answer) ? answer : object(answer)?.items)) {
    const name = text(row.name);
    if (name !== '' && /^\d+$/.test(String(row.id))) ids.set(name, [...(ids.get(name) ?? []), Number(row.id)]);
  }
  const named = (name: string) => {
    const found = ids.get(name);
    return found === undefined || found.length !== 1 ? name : `${name} (distributor ${found[0]})`;
  };
  const bySale = new Map<string, Array<{ id: number; name: string }>>();
  for (const { note, match } of skips) bySale.set(match![1]!, [...(bySale.get(match![1]!) ?? []), { id: note.id, name: match![2]! }]);
  const folded = [...bySale].map(([sale, list]) => ({
    id: list[0]!.id,
    ids: list.map((one) => one.id),
    text:
      list.length === 1
        ? `Sale (${sale}) is in a currency that distributor ${named(list[0]!.name)} doesn't pay in, so Siren left those lines out of its pool. Siren doesn't convert currencies.`
        : `Sale (${sale}) is in a currency that ${list.length} distributors don't pay in: ${listed(list.map((one) => named(one.name)))}. Siren left those lines out of their pools, since it doesn't convert currencies.`,
  }));
  return [...notes.filter((note) => !CURRENCY_SKIP.test(note.text)), ...folded];
}

const CHAIN = { name: 'sale chains', route: '/notes/chain' };

/** `siren explain <type> <id> [--chain]`. */
export async function explainRecord(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  const { io, values } = input;
  const { type, id } = recordArgs(input.args, EXPLAIN_TYPES, 'siren explain') as { type: (typeof EXPLAIN_TYPES)[number]; id: string };
  const session = await run.signedIn();
  const scope = await orgScope(run, input, session, 'explain');
  let chain: unknown;
  try {
    chain = await parseJsonBody(await scope.http.request({ method: 'GET', path: '/notes/chain', query: { recordType: type, recordId: id }, retriable: true }));
  } catch (error) {
    if (error instanceof NotFoundError && !/^(?:siren: )?not found\.?$/i.test(error.message.trim())) {
      const plural = type === 'transaction' ? 'transactions' : `${type}s`;
      throw new CliRefusal(`Siren has no ${type} ${id} in ${clean(scope.orgSlug)}.`, { why: `It answered 404: ${clean(error.message.replace(/^Siren: /, ''))}`, fix: run.command(`${plural} list`), fixWords: 'to see them' });
    }
    throw gated(error, CHAIN);
  }
  // --json reads them too, so its money carries the text the terminal shows (review round 1, C4).
  const definitions = await currenciesFor(io.configDir, `${run.target.baseUrl} ${scope.orgId}`, io.now(), async () => parseJsonBody(await scope.http.request({ method: 'GET', path: '/registries/currencies', retriable: true }))).catch(() => undefined);
  const link = (recordType: string, recordId: unknown, extra: { fulfillmentId?: unknown } = {}) => recordLink(run.target.baseUrl, io.env, scope.orgSlug, recordType, String(recordId), extra);
  const plain = values.json === true || !styleFor(io, 'stdout', values).rich;
  const first = explain(chain, definitions, link, io.env.TZ, plain);
  const extras = await extrasFor(scope.http as unknown as Http, chain, first, definitions);
  // Again with the app names the reads found, so a sale an app decides names that app (review round 3, C3-1).
  const explained = first.appDecided.length === 0 ? first : explain(chain, definitions, link, io.env.TZ, plain, extras.appFor);
  const wantsChain = values.chain === true;
  const steps = explained.steps.filter((one) => wantsChain || !one.chainOnly);
  const url = link(type, id);
  const testSale = testSaleSummary(explained, extras.noted);
  if (testSale !== undefined) {
    explained.summary = testSale;
    explained.reason = 'test_sale_asks_no_app';
    // Review round 3, C3-12: the summary says it, so Siren's note on the sale isn't printed a second time.
    extras.noted = extras.noted.filter((note) => !TEST_SALE_ASKS_NO_APP.test(note.text));
  }

  if (values.json === true) {
    // Review round 2, C2-29: each sum names the rewards in it, and obligations lists each one with its collaborator and program ids.
    const sums = (list: Array<{ amount: number; currency: string }>, state?: RewardState) =>
      list.map((one) => ({
        ...moneyJson(one.amount, one.currency, definitions),
        obligationIds: explained.obligations.filter((o) => o.currency === one.currency && (state === undefined ? o.state !== 'rejected' : o.state === state)).map((o) => o.id),
      }));
    const obligations = explained.obligations.map((o) => ({ ...o, ...(o.amount === null || o.currency === null ? {} : { formatted: money(o.amount, o.currency, definitions) }), url: link('obligation', o.id) }));
    const sale = explained.sale === null ? null : { ...explained.sale, formatted: explained.sale.amount === null || explained.sale.currency === null ? null : money(explained.sale.amount, explained.sale.currency, definitions), url: link('transaction', explained.sale.id) };
    const rewards = Object.fromEntries(Object.entries(explained.rewards).map(([state, list]) => [state, sums(list, state as RewardState)]));
    run.print(
      JSON.stringify(
        { record: { type, id: Number(id), url }, sale, state: explained.state, summary: explained.summary, reason: explained.reason, earned: sums(explained.earned), rewards, obligations, rules: extras.rules, noted: extras.noted, requests: extras.requests, capped: explained.capped, steps: steps.map(({ chainOnly: _chainOnly, ...rest }) => rest) },
        null,
        2,
      ),
    );
    return 0;
  }

  const out = styleFor(io, 'stdout', values);
  const err = styleFor(io, 'stderr', values);
  const s = explained.sale;
  const saleWords = s === null ? '' : `${s.name === null ? 'a sale' : clean(s.name)}, ${s.amount === null ? 'no amount' : money(s.amount, s.currency, definitions)}`;
  const headline = s === null ? `${said(type)} ${id}` : type === 'transaction' && String(s.id) === id ? `${said(type)} ${id} · ${saleWords}` : `${said(type)} ${id} · sale ${s.id}, ${saleWords}`;
  const width = out.width;
  const para = (words: string, indent = '  ') => (out.rich ? hanging(indent, words, indent, width).split('\n') : [`${indent}${words}`]);
  const lines = [out.bold(out.rich ? hanging('', headline, '  ', width) : headline), '', ...para(explained.summary)];
  // Review round 1: the rule or rate behind each reward.
  for (const rule of extras.rules) lines.push(...para(rule.text));
  if (steps.length > 0) {
    const labels = steps.map((one) => (one.type === null ? 'note' : `${said(one.type)} ${one.id ?? ''}`.trim()));
    const labelWidth = Math.max(...labels.map((label) => label.length));
    const numberWidth = String(steps.length).length;
    lines.push('');
    for (const [at, one] of steps.entries()) {
      const lead = `  ${String(at + 1).padStart(numberWidth)}  ${labels[at]!.padEnd(labelWidth)}  `;
      if (!out.rich) {
        lines.push(`${lead}${one.text}`);
        continue;
      }
      const [first = '', ...rest] = wrapWords(one.text, Math.max(20, width - lead.length));
      lines.push(`  ${String(at + 1).padStart(numberWidth)}  ${out.bold(labels[at]!.padEnd(labelWidth))}  ${first}`, ...rest.map((line) => `${' '.repeat(lead.length)}${line}`));
    }
  }
  // Review round 1: Siren's notes on the sale, such as a distributor that left it out, which only siren activity showed before.
  if (extras.noted.length > 0) {
    lines.push('', out.bold('Siren noted on the sale'));
    for (const note of extras.noted) lines.push(...para(note.text));
  }
  // Review round 1: the app requests the sale caused, with the ids siren apps requests takes.
  if (extras.requests === null) {
    // Review round 2, C2-1: a read that failed, or came back in a shape the tool doesn't know, never reads as "none were sent".
    lines.push('', out.bold('Apps'), ...para(`The tool couldn't read Siren's app requests, so it can't say whether an app was told about this sale. ${run.command('apps requests')} lists them.`));
  } else {
    lines.push('', out.bold('Apps'));
    if (extras.requests.length === 0) {
      const pending = explained.steps.some((one) => one.type === 'conversion' && one.status === 'pending');
      lines.push(...para(`Siren sent no app a request about this sale.${pending ? ' A post-conversion action waits until the conversion is approved.' : ''}`));
    }
    for (const request of extras.requests) {
      // Review round 3, C3-n11: the app and the feature's key, the state word apps requests uses, and an ask about a reward as the sale it is for.
      const feature = request.featureKey === null ? request.feature : `${request.featureKey} (${request.feature})`;
      const words = [request.app ?? 'a deleted app', feature, request.kind === 'incentiveType' ? 'asks the reward' : kindName(request.kind), request.state, `about ${subjectWords(request.about) === `${request.about.type} ${request.about.id}` ? `${said(request.about.type)} ${request.about.id}` : subjectWords(request.about)}`].join(' · ');
      lines.push(...para(`${out.dim(shortId(request.id))}  ${clean(words)}`));
    }
    // One request is "it". With several, the line names the first and says it shows one of them.
    if (extras.requests.length > 0) lines.push(...para(out.dim(`${run.command(`apps requests ${shortId(extras.requests[0]!.id)}`)} shows ${extras.requests.length === 1 ? 'it' : 'the first'}.`)));
  }
  lines.push('', url);
  run.print(lines.join('\n'));
  const tip = (words: string) => io.stderr(`${err.rich ? err.dim(hanging('', words, '', err.width)) : words}\n`);
  if (explained.capped) tip('Siren cut this chain short, since the sale had more engagements than it reads at once.');
  if (!wantsChain && explained.steps.some((one) => one.chainOnly)) tip(`${run.command(`explain ${said(type)} ${id} --chain`)} shows the whole chain, from the sale and every engagement that competed for it to the payout.`);
  return 0;
}
