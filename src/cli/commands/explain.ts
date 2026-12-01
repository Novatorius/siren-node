import { NotFoundError } from '../../errors';
import { parseJsonBody } from '../../http';
import { contextOf } from '../context';
import type { CommandInput } from '../context';
import { recordLink } from '../links';
import { currenciesFor, currencyDecimalPlaces, moneyText, resolveCurrencyDefinition, toShownAmount } from '../money';
import type { CurrencyDefinitions } from '../money';
import { orgScope } from '../org';
import { day, minute, sirenDate, zoneName } from '../record-view';
import { clean, hanging, styleFor, wrapWords } from '../style';
import { isoTime } from '../times';
import { CliRefusal } from '../targets';
import { gated } from './condition-sets';
import { recordArgs } from './open';
import { awardSale, needsSends, requestStateWord, sendReach, shortId, subjectWords } from './requests';
import type { SendReach } from './requests';
import { askStanding, cantPay, groupedWhere, holdsHeldAnswer, nextFor, nextSays, nextSteps } from '../feature-picks';
import type { GroupedWhere } from '../feature-picks';
import type { AppRequestNext } from '../../errors';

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

/**
 * A reward's state in words, for its step, with the payout it sits in. The
 * summary says what each state means, so the step only names it (review
 * round 4, C4-7).
 */
function stateWords(state: RewardState, payoutId: unknown): string {
  const payout = payoutId == null ? 'a payout' : `payout ${clean(String(payoutId))}`;
  switch (state) {
    case 'paid':
      return `paid in ${payout}`;
    case 'inPayout':
      return `in ${payout}, not paid yet`;
    case 'owed':
      return 'owed';
    case 'draft':
      return 'a draft';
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
  test_sale_asks_no_app: 'it is a test sale, and Siren asks no app about a test sale',
};

/**
 * The key of Siren's note on a test sale that a program an app pays would
 * have paid (CreateNoteForSaleEarnedNothing::TEST_SALE_ASKS_NO_APP). The
 * chain gives it as a path's `reason.key`, and GET /notes as a note's
 * `content`. Review round 5, C5-1: the tool reads this key and the sale's
 * `isTest`, never the note's words, which Siren rewords.
 */
export const TEST_SALE_NOTE_KEY = 'sale_earned_nothing_test_sale_asks_no_app';

/** The key of Siren's note for a distributor that left a sale out for its currency (RegisterInboundNoteBlueprints::FOREIGN_CURRENCY_LINES_LEFT_OUT_OF_POOL). */
export const CURRENCY_SKIP_NOTE_KEY = 'foreign_currency_lines_left_out_of_pool';

/** A note's blueprint key, from its `content`, which may carry the note's data after a `?`. */
export const noteKey = (content: unknown): string | undefined => (typeof content === 'string' && content !== '' ? content.split('?')[0] : undefined);

/** A note on the sale as explain prints it: Siren's words, and the key and data the tool reads. */
export interface SaleNote {
  id: number;
  /** Every note a folded line stands for. */
  ids?: number[];
  text: string;
  /** Siren's blueprint key for the note, such as `foreign_currency_lines_left_out_of_pool`. */
  key?: string;
  /** The records Siren filled the note from, such as `distributorName`. */
  data?: Record<string, unknown>;
}

/**
 * The summary for a test sale that a program an app pays would have paid,
 * or undefined (Apps screen review, round 2, A2-9 and item 6). Siren asks no
 * app about a test sale, so the program awards nothing, and the summary says
 * why instead of that no engagement won it. It reads the sale's `isTest` and
 * the key of Siren's note, from the chain or the sale's notes (review round
 * 5, C5-1).
 */
export function testSaleSummary(explained: Pick<Explanation, 'earned' | 'testSale' | 'testAsksNoApp'>, noted: ReadonlyArray<{ key?: string }>): string | undefined {
  if (explained.earned.length > 0 || !explained.testSale) return undefined;
  if (!explained.testAsksNoApp && !noted.some((note) => note.key === TEST_SALE_NOTE_KEY)) return undefined;
  return 'This test sale earned no reward, since Siren asks no app about a test sale.';
}

/**
 * The command that sends a real sale on the test sale's visit, which asks
 * the app (review round 5, C5-5). Siren's sale route takes a source, the
 * order's id, the total in whole units and the opportunity to credit, as
 * its TriggerCatalog shows (`trackingId` is the opportunity id).
 */
export function realSaleCommand(sale: { id: number; amount: number | null; currency: string | null }, opportunityId: number, definitions: CurrencyDefinitions): string {
  const definition = resolveCurrencyDefinition(sale.currency, definitions);
  // The same command test-sales create prints, which the round 5 fix walk ran as printed on PR 1188's preview.
  const total = (sale.amount === null ? 10 : toShownAmount(sale.amount, definition)).toFixed(currencyDecimalPlaces(definition));
  const currency = sale.currency ?? definition?.code;
  return `post /event/sale -d source=siren-cli -d externalId=real-sale-${sale.id} -d total=${total}${currency === undefined || currency === '' ? '' : ` -d currency=${clean(currency)}`} -d trackingId=${opportunityId}`;
}

/**
 * The app that decides a program's rewards, by name, for the words below,
 * or undefined when the tool can't tell which app it is (it was deleted, or
 * the requests couldn't be read).
 */
export type AppFor = (programId: number | null) => string | undefined;

/** How a sale an app decides waits on it, for one program (review round 4, C4-3). */
export interface AppWait {
  /** `off` while the app is off, `archived` while its feature is, when Siren holds the request for that. */
  held?: 'off' | 'archived';
  /** The sale ahead of this one in the app's queue, which Siren settles first. */
  behind?: number;
  /** True when Siren sent an ask about this sale itself. */
  asked: boolean;
  /**
   * The sale's own ask needs a person, from its status `needs_attention`,
   * with how many times Siren sent it (review round 5, C5-2). Siren sends
   * such an ask again only when a person resends it, whatever the chain says.
   */
  attention?: { sends: number; heldAnswer?: boolean };
  /** The app answered, and Siren is applying its answer. */
  answered?: boolean;
  /** Siren applied the answer, though the chain read just before still said the app decides (review round 6, C6-n2). */
  applied?: boolean;
  /**
   * Every send of the sale's ask failed, with the newest try's error and
   * when Siren tries again, as the time prints (review round 6, C6-2).
   */
  failed?: { error: string | null; nextTry: string | null };
  /** A person answered the sale's ask by hand, with their email when Siren names it (review round 6, C6-1). */
  byHand?: { person: string | null };
  /**
   * The sale's own ask is open, and its program no longer pays through the
   * ask's feature (review round 9, C9-1 and C9-2): it pays another way now,
   * and Siren drops the ask, or it is deleted, and the sale earns nothing
   * from the app whatever the answer.
   */
  lost?: { standing: 'moved' | 'deleted'; program: { id: number; name: string } };
  /**
   * The sale's own ask is open and its program can't pay: it is in the
   * trash (review round 10, C10-2) or off (round 11, R11-2). Siren holds the
   * ask and takes no answer for it, and `next` is the code Siren sends with
   * that refusal for the ask's status (PR 1188, f639f0922a), which names
   * what follows the program's steps. With the short id of the request and
   * the program.
   */
  cantPay?: { standing: 'trashed' | 'inactive'; next: AppRequestNext; request: string; program: { id: number; name: string }; held?: boolean };
  /**
   * The sale's own ask is open, and its program sits in a program group and
   * is in the trash or off (review round 12, R12-n1). Siren may pay the sale
   * at another program in the group and refuses every answer and send while
   * that one is off, and only its refusal names it, so no step is offered.
   */
  grouped?: GroupedWhere & { program: { id: number; name: string } };
  /** The app is off and the ask's feature archived at once, so both come back before a send (review round 9, C9-n1). */
  archivedToo?: boolean;
  /**
   * The sale's own ask was answered with an amount and applied, and the
   * sale holds no reward (review round 9, C9-2): who answered, the amount
   * as it prints, the request's short id, and its program with where it
   * stands now, when the tool could tell.
   */
  setAside?: { by: string; byHand: boolean; amount: string; request: string; program: { id: number; name: string }; standing?: 'moved' | 'deleted' | 'inactive' };
  /**
   * The sale's own ask dropped because its program was deleted or moved off the app, by Siren's `dropReason` code
   * (review round 9 fix walk), so the summary never says Siren stopped waiting.
   */
  droppedFor?: { reason: 'program_deleted' | 'program_moved'; request: string; program: { id: number; name: string } };
}

/** A program that pays no conversion type the sale is, so Siren never asks its app (review round 4, C4-1). */
export interface PaysNothing {
  /** The conversion type the sale is, such as `sale`. */
  type: string;
  /** The conversion types the program pays now. */
  types: string[];
  /** The app its incentive names, when it is an app's. */
  app?: string;
}

/** What explain knows about a program beyond the chain, for the words of its steps. */
export interface ExplainAbout {
  appFor: AppFor;
  waitFor?: (programId: number | null) => AppWait | undefined;
  paysNothing?: (programId: number | null) => PaysNothing | undefined;
}

/** Siren's `notCredited` codes for a sale whose reward an app decides (Siren PR 1188), in the Apps screen's words. */
export const APP_DECIDED = ['app_deciding', 'app_gave_nothing', 'app_set_aside', 'app_closed'] as const;
type AppDecided = (typeof APP_DECIDED)[number];
const isAppDecided = (code: unknown): code is AppDecided => (APP_DECIDED as readonly unknown[]).includes(code);

/**
 * Siren's other `notCredited` codes (RecordChainBuilder's NOT_CREDITED_*
 * and SaleIngestion's reasons), each as the summary's sentence and the
 * engagement step's outcome (review round 4, C4-2). A code the tool doesn't
 * know gets a neutral line that names it, never "lost".
 */
export const NOT_CREDITED: Readonly<Record<string, { summary: string; outcome: string }>> = {
  engagement_used: { summary: 'Its engagement was already credited on an earlier sale, whose reward stands.', outcome: 'already credited on an earlier sale, whose reward stands' },
  engagement_used_reward_ended: { summary: 'Its engagement was credited on an earlier sale, whose reward no longer stands.', outcome: 'credited on an earlier sale, whose reward no longer stands' },
  engagement_used_no_reward: { summary: 'Its engagement was credited on an earlier sale, which came to no reward.', outcome: 'credited on an earlier sale, which came to no reward' },
  engagement_used_later: { summary: 'Its engagement was credited only on later sales.', outcome: 'credited only on later sales' },
  engagement_ended: { summary: 'Its engagement is no longer active.', outcome: 'no longer active' },
  not_awarded: { summary: 'Its engagement is active, but no program awarded it a conversion.', outcome: 'active, but no program awarded it a conversion' },
};

/** Every `notCredited` code explain has words for, for the drift test against Siren's source. */
export const KNOWN_NOT_CREDITED: readonly string[] = [...Object.keys(NOT_CREDITED), ...APP_DECIDED];

/** Every empty sale reason explain has words for, for the same test. */
export const KNOWN_EMPTY_SALE = (): readonly string[] => Object.keys(EMPTY_SALE);

/** A code the tool has no words for, named so a person can look it up. */
const unknownCode = (code: string): string => `not credited, for a reason Siren calls ${clean(code)}`;

/**
 * The summary for a sale an app decides, review rounds 3 to 5. The words
 * follow the Apps screen's chart: the app is asked and Siren waits, it is
 * off or its feature archived so the request is held, the request needs a
 * person, the sale waits behind another, the app gave nothing, a person
 * closed its request, or Siren stopped waiting and set the sale aside. Each
 * reads Siren's codes and statuses, never the words of a request's note
 * (review round 5, C5-1).
 */
export function appDecidedSummary(code: AppDecided, app: string | undefined, wait?: AppWait): string {
  const who = app ?? 'An app';
  switch (code) {
    case 'app_deciding':
      // Review round 6, C6-n2: Siren applied the answer after the chain was read, so the request is newer than the chain.
      // The fix walk saw this right after a hand answer while the app was off, so it comes before the app's state.
      if (wait?.applied === true) return `${who} decides this sale's reward. Its request was answered, and Siren applied the answer a moment ago, so the reward shows when you run this again.`;
      // Review round 9, C9-1: Siren drops the ask of a program that pays another way now, so no one is waited on. The
      // rule line names the program and what it pays now. C9-2: Siren's fix on PR 1188 drops a deleted program's ask too.
      if (wait?.lost?.standing === 'moved') return `${who} was to decide this sale's reward, but its program pays another way now, so Siren drops the request, and the sale earns nothing from the app.`;
      // Review round 10, C10-2, and round 11, R11-1 and R11-2: Siren holds the ask of a program in the trash or off, and
      // the last sentence is what Siren's next code names for the ask's status.
      if (wait?.cantPay !== undefined) {
        const where = wait.cantPay.standing === 'trashed' ? 'is in the trash' : 'is off';
        // Review round 14, R14-1: a request that holds an answer has had it, and Siren keeps it unapplied.
        const holds = wait.cantPay.held === true ? 'so Siren keeps the answer the request holds and doesn\'t apply it' : 'so Siren holds the request and takes no answer for it';
        return `${who} decides this sale's reward, but ${clean(wait.cantPay.program.name) || 'its program'} (program ${wait.cantPay.program.id}) ${where}, ${holds}. ${nextSays(wait.cantPay.next, wait.cantPay.held === true)}`;
      }
      // Review round 12, R12-n1: a grouped program's sale may be paid at another program in its group, which may be off.
      if (wait?.grouped !== undefined) {
        const { own, group, program } = wait.grouped;
        // Review round 16, R16-n1: a request that already holds an answer says so, and Siren applies it once the program
        // the group pays at is on.
        if (wait.attention?.heldAnswer === true) return `${who} decides this sale's reward, but ${clean(program.name) || 'its program'} (program ${program.id}) ${own === 'trashed' ? 'is in the trash' : 'is off'}, and it sits in program group ${group}, so Siren may pay this sale at another program in that group. Its request already holds an answer, which Siren applies once that program is on. A send applies it now, or its refusal names the program to turn on.`;
        return `${who} decides this sale's reward, but ${clean(program.name) || 'its program'} (program ${program.id}) ${own === 'trashed' ? 'is in the trash' : 'is off'}, and it sits in program group ${group}, so Siren may pay this sale at another program in that group. If that program is off too, Siren takes no answer for the request, the app's included, and sends nothing, and an answer it refuses names the program to turn on.`;
      }
      if (wait?.lost?.standing === 'deleted') return `${who} was to decide this sale's reward, but ${clean(wait.lost.program.name) || 'its program'} (program ${wait.lost.program.id}) is deleted, so Siren drops the request, and the sale earns nothing from the app.`;
      // Review round 9, C9-n3: Siren applies an answer while the app is off, so the app's state is beside the point.
      if (wait?.answered === true && wait.byHand !== undefined) return `${who} decides this sale's reward. ${wait.byHand.person === null ? 'A person' : clean(wait.byHand.person)} answered its request by hand, and Siren is applying the answer.`;
      if (wait?.answered === true) return `${who} decides this sale's reward. It answered, and Siren is applying its answer.`;
      if (wait?.attention?.heldAnswer === true) return `${who} decides this sale's reward. Its request holds an answer Siren hasn't applied, and Siren applies it within a few minutes, or a send applies it now.`;
      if (wait?.attention !== undefined && wait.held === 'off' && wait.archivedToo === true) {
        return `${who} decides this sale's reward, but it is off and its feature is archived, so Siren holds the request for you. Bring the feature back and turn the app on, then send the request again.`;
      }
      // Review round 5, C5-2: an ask that needs a person is never sent again by itself, so explain never says Siren waits for its answer.
      // Review round 8, C8-n3: an ask held because its feature is archived goes out only once the feature is back.
      if (wait?.attention !== undefined && wait.held === 'archived') return `${who} decides this sale's reward, but its feature is archived, so Siren holds the request for you. Bring the feature back, then send the request again.`;
      if (wait?.attention !== undefined) {
        const off = wait.held === 'off';
        const held = wait.attention.sends === 0 ? "Siren holds its request for you, so it hasn't asked it." : "Siren holds its request for you, so it won't ask it again until you send it.";
        return `${who} decides this sale's reward${off ? ', but it is off' : ''}. ${held}${off ? " The sale's wait is paused while it's off." : ''}`;
      }
      // The live walk of round 4's fixes: sale 7633 waited behind 7632 while the app was off, and said only the second half.
      if (wait?.held === 'off' && !wait.asked && wait.behind !== undefined) return `${who} decides this sale's reward, but it is off. Siren asks it once sale ${wait.behind} is settled, and the sale's wait is paused while it's off.`;
      if (wait?.held === 'off') return wait.asked ? `${who} decides this sale's reward, but it is off. Siren holds its request, and the sale's wait is paused while it's off.` : `${who} decides this sale's reward, but it is off, so Siren hasn't asked it. The sale's wait is paused while it's off.`;
      if (wait?.held === 'archived') return `${who} decides this sale's reward, but its feature is archived, so Siren holds the request. Bring the feature back, then send the request again.`;
      // Review round 6, C6-2: every send failed, so the app never had the question, and Siren says why.
      if (wait?.failed !== undefined) {
        const why = wait.failed.error === null ? '' : `: ${clean(wait.failed.error).replace(/([^.!?])$/, '$1.')}`;
        return `${who} decides this sale's reward. Siren couldn't reach the app${why === '' ? '.' : why}${wait.failed.nextTry === null ? '' : ` It tries again at ${wait.failed.nextTry}.`}`;
      }
      if (wait?.behind !== undefined) return `${who} decides this sale's reward. Siren asks it once sale ${wait.behind} is settled.`;
      if (wait !== undefined && !wait.asked) return `${who} decides this sale's reward. Siren hasn't asked it about this sale yet.`;
      return `${who} decides this sale's reward. Siren asked it and waits for its answer.`;
    case 'app_gave_nothing':
      // Review round 6, C6-1: a person who answered by hand is named, never the app.
      if (wait?.byHand !== undefined) return `This sale earned no reward. ${wait.byHand.person === null ? 'A person' : clean(wait.byHand.person)} answered ${app === undefined ? "the app's request" : `${app}'s request`} by hand with no reward.`;
      return `This sale earned no reward. ${app === undefined ? "The app that decides this program's rewards" : `${app}, which decides this program's rewards,`} gave it nothing.`;
    case 'app_closed':
      // Review round 5, C5-1 and C5-n2: the code says a person closed it. The tool reads no name out of Siren's note, so the words stay the same after the app is gone.
      return `This sale earned no reward. A person closed ${app === undefined ? "the app's request" : `${app}'s request`} without a reward.`;
    default: {
      // Review round 9, C9-2: an answer Siren took and then set the sale aside, as for a program deleted before the Siren
      // fix on PR 1188, is said as it happened, never as Siren stopped waiting.
      const aside = wait?.setAside;
      if (aside !== undefined) return setAsideSummary(aside);
      const dropped = wait?.droppedFor;
      if (dropped !== undefined) {
        const program = `${clean(dropped.program.name) || 'its program'} (program ${dropped.program.id})`;
        const why = dropped.reason === 'program_deleted' ? `${program} was deleted` : `${program} stopped paying through ${app ?? 'the app'}`;
        return `This sale earned no reward. Siren dropped request ${dropped.request} when ${why}, so it set the sale aside.`;
      }
      return `This sale earned no reward. Siren stopped waiting for ${app ?? "the app that decides this program's rewards"}, so it set the sale aside.`;
    }
  }
}

/**
 * The summary for a sale whose ask was answered with an amount and applied,
 * which holds no reward, by where its program stands now (review round 9,
 * C9-2). Round 11, R11-2: an answer to an off program's ask pays nothing,
 * so the program is named as the cause.
 */
export function setAsideSummary(aside: NonNullable<AppWait['setAside']>): string {
  const program = `${clean(aside.program.name) || 'its program'} (program ${aside.program.id})`;
  const answered = `This sale earned no reward. ${clean(aside.by)} answered ${aside.amount}${aside.byHand ? ' by hand' : ''} in request ${aside.request}`;
  if (aside.standing === 'inactive') return `${answered}, but ${program} is off, so the answer paid nothing.`;
  const why = aside.standing === 'deleted' ? `${program} is deleted, so Siren` : aside.standing === 'moved' ? `${program} pays another way now, so Siren` : 'Siren';
  return `${answered}, but ${why} set the sale aside and paid nothing.`;
}

/**
 * An engagement's outcome when an app decides the sale, for its step. The
 * summary says what Siren waits for, so the step doesn't say it again
 * (review round 5, C5-6).
 */
function appDecidedOutcome(code: AppDecided): string {
  // The summary says whether the app is off, gave nothing, a person closed its ask or Siren stopped waiting (review round 5 fix walk).
  return code === 'app_deciding' ? 'not credited yet' : 'not credited';
}

/** The summary for a sale whose program pays no conversion type the sale is, review round 4, C4-1. The fix line is added where the command is built. */
export function paysNothingSummary(program: string, pays: PaysNothing): string {
  const what = pays.types.length === 0 ? 'no conversion type' : `no ${pays.type === 'sale' ? 'sales' : `${pays.type} conversions`}`;
  return `This sale earned no reward. ${program} pays ${what}, so Siren ${pays.app === undefined ? 'gave it no conversion' : `didn't ask ${pays.app}`}.`;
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
  /** The sale, with the opportunity it is on, which a real sale on the same visit names as its trackingId. */
  sale: { id: number; name: string | null; amount: number | null; currency: string | null; status: string | null; opportunityId: number | null } | null;
  /** True when Siren's chain marks the sale `isTest`. */
  testSale: boolean;
  /** True when a path's reason carries Siren's key for a test sale that asks no app (review round 5, C5-1). */
  testAsksNoApp: boolean;
  /** The ids of Siren's notes behind those reasons, which the summary says in place of the notes. */
  testNoteIds: number[];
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
  /** The programs that pay no conversion type the sale is, so Siren never asked their app, review round 4, C4-1. */
  paysNothing: Array<PaysNothing & { programId: number; program: string }>;
}

/** The explanation of Siren's chain answer. `link` builds a record's address in the app. */
export function explain(chain: unknown, definitions: CurrencyDefinitions, link: (type: string, id: unknown, extra?: { fulfillmentId?: unknown }) => string, zone: string | undefined, plain = false, about: AppFor | ExplainAbout = () => undefined): Explanation {
  const { appFor, waitFor = () => undefined, paysNothing: paysNothingFor = () => undefined } = typeof about === 'function' ? { appFor: about } : about;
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
  const paysNothing: Explanation['paysNothing'] = [];
  /** The `notCredited` code of each path that neither won nor waits on an app, null where Siren gave none. */
  const codes: Array<string | null> = [];
  let sale: Explanation['sale'] = null;
  let testSale = false;
  let testAsksNoApp = false;
  const testNoteIds: number[] = [];
  const stepped = new Set<string>();
  const step = (type: string | null, id: unknown, status: string | null, words: string, chainOnly: boolean, extra: { fulfillmentId?: unknown } = {}) => {
    const shown = typeof id === 'number' || (typeof id === 'string' && id !== '') ? Number(id) : null;
    // Review round 4, C4-n4: the sale an empty chain names is the one its chain lists, so it is one step.
    if (type === 'transaction' && shown !== null) {
      if (stepped.has(`transaction ${shown}`)) return;
      stepped.add(`transaction ${shown}`);
    }
    steps.push({ type, id: shown, status, text: words, url: type === null || shown === null ? null : link(type, shown, extra), chainOnly });
  };
  // Review round 3, C3-n13 and round 4, C4-n2: a test sale's chain row has an empty currency, which Siren reads as the organization's own, as the money text does.
  const currencyOf = (t: Row): string | null =>
    typeof t.currency === 'string' && t.currency !== '' ? t.currency : (/\b([A-Z]{3})$/.exec(text(t.amountFormatted))?.[1] ?? (t.amount == null ? null : resolveCurrencyDefinition(null, definitions)?.code ?? null));
  const saleOf = (t: Row, opportunity?: unknown): NonNullable<Explanation['sale']> => {
    if (t.isTest === true) testSale = true;
    return { id: Number(t.id), name: typeof t.name === 'string' ? t.name : null, amount: typeof t.amount === 'number' ? t.amount : null, currency: currencyOf(t), status: typeof t.status === 'string' ? t.status : null, opportunityId: idOf(t.opportunityId) ?? idOf(opportunity) };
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
      sale ??= saleOf(t, opportunity?.id);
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
      // Review round 5, C5-1: the sale's isTest and the reason's key say so, never the reason's words.
      const reasonText = reason !== undefined && typeof reason.text === 'string' ? reason.text : '';
      const asksNoApp = testSale && reason?.key === TEST_SALE_NOTE_KEY;
      if (asksNoApp) {
        testAsksNoApp = true;
        if (idOf(reason?.noteId) !== null) testNoteIds.push(idOf(reason?.noteId)!);
      }
      const code = typeof p.notCredited === 'string' && p.notCredited !== '' ? p.notCredited : null;
      // Review round 4, C4-1: an active engagement whose program pays no conversion type the sale is never asked its app.
      const pays = code === 'not_awarded' && programId !== null ? paysNothingFor(programId) : undefined;
      if (pays !== undefined) paysNothing.push({ ...pays, programId: programId!, program: named(program, 'program') });
      if (!won && decided === undefined && !asksNoApp && state !== 'open' && state !== 'reversed') codes.push(code);
      const outcome = won
        ? 'won the sale'
        : decided !== undefined
          ? appDecidedOutcome(decided)
          : asksNoApp
            ? 'earned nothing, as this is a test sale'
            : state === 'open'
              ? 'still open, the sale may not have happened yet'
              : state === 'reversed'
                ? `won, then ${ending ?? 'reversed'}`
                : pays !== undefined
                  ? `active, but its program pays no ${pays.types.length === 0 ? 'conversion type' : pays.type === 'sale' ? 'sales' : `${pays.type} conversions`}`
                  : code !== null
                    ? NOT_CREDITED[code]?.outcome ?? unknownCode(code)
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
        !won && decided === undefined && pays === undefined,
      );
      for (const v of rows(p.conversions)) {
        const decided = object(v.decidedBy);
        const status = text(v.status);
        const words = [
          // Review round 4, C4-7: the summary says what a pending conversion holds up, so the step only names it.
          `${text(v.type) || 'a'} conversion, ${status === 'pending' ? 'pending approval' : status}`,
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
  const record = object(answer.record);
  if (empty === undefined && rows(answer.chains).length === 0 && answer.scopeTransactionId == null && record !== undefined && record.type !== 'transaction') {
    // Every-command run, B20: a record no sale made, such as a reward made by hand, has no chain, so the summary says
    // that, never that a sale earned nothing.
    const named = `${said(text(record.type))} ${text(record.id)}`;
    reason = 'no_sale';
    summary = `${named.replace(/^./, (first) => first.toUpperCase())} comes from no sale Siren holds, such as one made by hand, so there is no chain of sales to explain.`;
  } else if (empty !== undefined) {
    reason = text(empty.reason);
    if (reason === 'test_sale_asks_no_app') testAsksNoApp = true;
    // Review round 4, C4-2: a reason the tool doesn't know is named as Siren's code.
    summary = EMPTY_SALE[reason] !== undefined ? `This sale earned no reward, because ${EMPTY_SALE[reason]}.` : `This sale earned no reward. Siren gives the reason as ${clean(reason)}.`;
  } else if (earned.size === 0 && appDecided.length > 0) {
    const first = appDecided.find((one) => one.code === 'app_deciding') ?? appDecided[0]!;
    reason = first.code;
    summary = appDecidedSummary(first.code, appFor(first.programId), waitFor(first.programId));
  } else if (earned.size === 0 && paysNothing.length > 0 && winners.length === 0) {
    reason = 'program_pays_no_conversion_type';
    summary = paysNothingSummary(paysNothing[0]!.program, paysNothing[0]!);
  } else if (earned.size === 0) {
    const rejected = by.rejected.size > 0;
    const known = [...new Set(codes)];
    // Review round 11, R11-2: an answer applied to an off program's ask pays nothing, and no engagement wins then.
    const offAside = winners.length === 0 && !rejected ? waitFor?.(null)?.setAside : undefined;
    // Review round 4, C4-2: Siren's code for why the engagement earned nothing, in words, where it gave one.
    const code = winners.length === 0 && known.length === 1 && known[0] !== null ? known[0]! : undefined;
    if (code !== undefined) reason = code;
    summary = offAside?.standing === 'inactive'
      ? setAsideSummary(offAside)
      : rejected
      ? `This sale's rewards were rejected, so it pays nothing.`
      : code !== undefined
        ? `This sale earned no reward. ${NOT_CREDITED[code]?.summary ?? `Siren gives the reason as ${clean(code)}.`}`
        : winners.length === 0 && known.some((one) => one !== null)
          ? 'This sale earned no reward. The steps say why.'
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
    testSale,
    testAsksNoApp,
    testNoteIds,
    state,
    summary,
    reason: reason === '' ? null : reason,
    earned: list(earned),
    rewards: { paid: list(by.paid), inPayout: list(by.inPayout), owed: list(by.owed), draft: list(by.draft) },
    obligations,
    steps,
    capped: answer.capped === true,
    appDecided,
    paysNothing,
  };
}

/** The words a person reads for a record type: a transaction is a sale and an obligation a reward, as the summary and the help say (review round 1, C27). */
const SAID: Readonly<Record<string, string>> = { transaction: 'sale', obligation: 'reward' };
const said = (type: string): string => SAID[type] ?? type;

/** Money as --json gives it: the stored integer, its code, and the text the tool prints (review round 1, C4). */
function moneyJson(amount: number, currency: string, definitions: CurrencyDefinitions): { amount: number; currency: string; formatted: string } {
  return { amount, currency, formatted: money(amount, currency, definitions) };
}

/** True for the id of an app's incentive structure, such as `app:70`. */
const isAppIncentive = (id: string): boolean => /^app:\d+$/.test(id);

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
  /** `ask` or `tell`, as the request view's Kind line names it (review round 4, C4-n13). */
  mode: string;
  /** Siren's status code, such as `needs_attention`. */
  status: string;
  /** How many times Siren sent it, from its `sendCount`, or null when Siren gives none. */
  sends: number | null;
  /** The state in the word apps requests prints, such as `waiting` (review round 3, C3-n10). */
  state: string;
  about: { type: string; id: string };
  /** The sale an ask about a reward is for, from its `award` subject, review round 3, C3-1. */
  saleId: number | null;
  /** The program an ask about a reward is for. */
  programId: number | null;
  /** Who answered: `app:{id}` for the app, `user:{id}` for a person by hand, or null (review round 6, C6-1). */
  answeredBy: string | null;
  /** The person who answered by hand, from the request read whole, or null when Siren names none. Only for `user:` answers. */
  person?: string | null;
  /**
   * The reward the answer named, its `pool` in its `units`, from the request read whole, or null for an answer that
   * names none (review round 8, C8-2). Siren may apply another amount, so explain never takes this for the reward.
   */
  answered?: { amount: number; currency: string } | null;
  /** Siren's note on the request, such as the error of the latest failed try. */
  lastError: string | null;
  /** Why a dropped request dropped, Siren's code such as `program_moved`, when it gives one (review round 9 fix walk). */
  dropReason?: string;
  /** What the sends of the sale's own open ask came to, from the request read whole (review round 6, C6-2). */
  sendsReached?: SendReach['reach'];
  /** The newest failed try's error, and when Siren tries again, when every send failed. */
  sendError?: string | null;
  nextTryAt?: string | null;
}

/** What explain reads beside the chain: the rules behind the amounts, Siren's notes on the sale, and the app requests the sale caused. */
export interface ExplainExtras {
  rules: ExplainRule[];
  /** Siren's notes on the sale. `ids` lists every note a folded line stands for. */
  noted: SaleNote[];
  /** Null when the requests could not be read, so no line claims none were sent. */
  requests: ExplainRequest[] | null;
  /** The app that decides a program's rewards, by name, review round 3, C3-1. */
  appFor: AppFor;
  /** The rest of what the words need: how a sale waits on its app, how its ask ended, and a program that pays no conversion type (review round 4). */
  about: ExplainAbout;
  /** The key of the app that decides a program's rewards, for a hint that names it. */
  appKeyFor: (programId: number | null) => string | undefined;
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

/**
 * A program as `GET /programs/{id}` answers it, null when Siren answers 404,
 * which it does for a purged program (review round 10, C10-2), or undefined
 * when the read fails any other way.
 */
/**
 * Every field `GET /programs/{id}` answers by default, and `programGroupId`, which it names only when asked. A program
 * in a group may not be the one that pays its sale, so its standing is read as unknown (PR 1188, bc8adf3bd3).
 */
const PROGRAM_FIELDS = 'id,name,description,status,incentiveType,incentiveTypeArgs,incentiveResolverType,units,createdDate,modifiedDate,programGroupId';

async function readProgram(http: Http, id: string): Promise<unknown> {
  try {
    return await parseJsonBody(await http.request({ method: 'GET', path: `/programs/${id}`, query: { fields: PROGRAM_FIELDS }, retriable: true }));
  } catch (error) {
    return error instanceof NotFoundError ? null : undefined;
  }
}

/** A setting as a number, from Siren's strings or numbers, or undefined. */
const numberOf = (value: unknown): number | undefined => (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '') ? (Number.isFinite(Number(value)) ? Number(value) : undefined) : undefined);

/** The reward a program gave the sale, for its rule line: the amount, and the app's ask that decided it when one did (review round 4, C4-4). */
export interface RuleReward {
  amount: number;
  currency: string;
  /** The applied ask about this sale that set the amount, with its app's name when the app still exists. */
  decidedBy?: {
    id: string;
    app: string | null;
    byHand?: { person: string | null };
    /** The ask's feature, such as `app:85`, to tell whether the program still pays through it. */
    feature?: string;
    /** The amount the answer named, when the request was read whole, or null when it named none (review round 8, C8-2). */
    answered?: { amount: number; currency: string } | null;
  };
}

/**
 * The rule a program pays by, in words. A percentage of the sale names the
 * rate, and a fixed amount names the amount. Any other incentive names its
 * type and settings, in Siren's words.
 *
 * Siren keeps no rate on a reward, and the program read is the program as
 * it stands now, so the line never works out an amount that contradicts the
 * reward (review round 4, C4-4). "18% of €109.00 is €19.62" shows only when
 * it is the reward this sale earned. When the program pays another amount
 * now, the line says what it pays now and names the reward. A reward an
 * app's ask decided names the app and the request, whatever the program
 * pays today.
 */
export function ruleText(program: Row, sale: Explanation['sale'], definitions: CurrencyDefinitions, feature?: (ref: string) => { app: string; key: string } | undefined, asked?: string, reward?: RuleReward): string {
  const incentive = object(program.incentiveType) ?? {};
  const args = object(program.incentiveTypeArgs) ?? {};
  const name = `${text(program.name) || 'The program'} (program ${text(program.id)})`;
  const earned = reward === undefined ? undefined : money(reward.amount, reward.currency, definitions);
  const decided = reward?.decidedBy;
  const who = decided === undefined ? '' : decided.byHand !== undefined ? (decided.byHand.person === null ? 'A person' : clean(decided.byHand.person)) : decided.app === null ? 'An app' : clean(decided.app);
  const named = decided?.answered === undefined || decided.answered === null ? undefined : decided.answered;
  // Review round 8, C8-2: the answer set the reward only when Siren applied the amount it named. A program that moved
  // off the app before Siren applied it pays by its own rule, so the line then says what was answered and what Siren
  // did. One that moved after keeps the answer's reward (review round 4, C4-4), and the amounts match.
  const stillAsks = decided !== undefined && (decided.feature === undefined || text(incentive.id) === decided.feature);
  const sameAmount = named === undefined || (reward !== undefined && named.amount === reward.amount && named.currency === reward.currency);
  if (decided !== undefined && sameAmount) {
    // Review round 6, C6-1: a person's answer by hand names the person, as the request view does, never the app.
    if (decided.byHand !== undefined) return `${who} set ${earned} by hand for ${name} in request ${shortId(decided.id)}.`;
    return `${who} decided ${earned} for ${name} in request ${shortId(decided.id)}.`;
  }
  const answeredWords =
    decided === undefined
      ? ''
      : `${who} answered ${named === undefined ? '' : `${money(named.amount, named.currency, definitions)} `}${decided.byHand !== undefined ? 'by hand ' : ''}in request ${shortId(decided.id)}.`;
  if (decided !== undefined && stillAsks) return `${answeredWords} Siren's reward for ${name} is ${earned}.`;
  // Review round 3, C3-1: an app's incentive structure names the app and its feature, never "Your apps".
  // Review round 5, C5-1: the incentive's app:N id says it is an app's, never its name in Siren's words.
  const through = (ref: string) => {
    const found = feature?.(ref);
    return found === undefined ? { app: 'an app', words: `through ${ref}` } : { app: found.app, words: `through feature ${found.key} (${ref})` };
  };
  if (isAppIncentive(text(incentive.id))) {
    const { app, words } = through(text(incentive.id));
    // Review round 8, C8-2: the program pays through another feature now, so the answer to the old one set no amount Siren names.
    if (decided !== undefined) return `${answeredWords} Siren's reward for ${name} is ${earned}, and the program pays what ${app} decides, ${words}, now.`;
    return `${name} pays what ${app} decides, ${words}.`;
  }
  const units = typeof program.units === 'string' ? program.units : sale?.currency ?? null;
  const percent = numberOf(args.transactionPercent);
  const fixed = Object.entries(args).find(([key]) => /^payoutPer/.test(key));
  let pays: string;
  let amount: number | undefined;
  let sum = '';
  if (percent !== undefined) {
    pays = `pays ${percent}% of each sale`;
    if (sale !== null && sale.amount !== null && sale.currency !== null) {
      amount = Math.round((sale.amount * percent) / 100);
      sum = `, and ${percent}% of ${money(sale.amount, sale.currency, definitions)} is ${money(amount, sale.currency, definitions)}`;
    }
  } else if (fixed !== undefined && numberOf(fixed[1]) !== undefined) {
    const per = fixed[0].replace(/^payoutPer/, '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase() || 'sale';
    amount = numberOf(fixed[1]);
    pays = `pays ${money(amount, units, definitions)} for each ${per === 'transaction' ? 'sale' : per}`;
  } else {
    const settings = Object.entries(args)
      .filter(([key]) => key !== 'activeConversionTypes' && key !== 'autoApprove')
      .map(([key, value]) => `${clean(key)} ${clean(String(value))}`);
    pays = `pays by ${text(incentive.name) || text(incentive.id) || 'its incentive'}${settings.length === 0 ? '' : `, with ${settings.join(', ')}`}`;
  }
  // Review round 8, C8-2: the program left the app before the answer was applied, so Siren paid by the program's own rule.
  if (decided !== undefined) return `${answeredWords} Siren gave ${earned}, since ${name} ${pays} now and no longer pays through the app.`;
  // An app's ask about this sale for a program that pays another way now: the app decided this sale, not today's rule.
  if (asked !== undefined) {
    const { app, words } = through(asked);
    return `${name} left this sale's reward to ${app}, ${words}. It ${pays} now.`;
  }
  if (reward === undefined) return `${name} ${pays}.`;
  if (amount !== undefined && reward.amount === amount && (units === null || reward.currency === units || reward.currency === sale?.currency)) return `${name} ${pays}${sum}.`;
  return `${name} ${pays} now. This sale's reward is ${earned}.`;
}

/**
 * Reads what the chain leaves out (review round 1, the ruling on explain):
 * each winning program, for the rule behind its reward; Siren's own notes
 * on the sale, such as a distributor that left it out for its currency,
 * which only siren activity showed before; and the organization's latest
 * 100 app requests, kept to those about the sale, its conversions or its
 * rewards. Each read that fails leaves its part out.
 */
async function extrasFor(http: Http, chain: unknown, explained: Explanation, definitions: CurrencyDefinitions, dated: (iso: string) => string = (iso) => iso): Promise<ExplainExtras> {
  const answer = object(chain) ?? {};
  const programs = new Map<string, Row>();
  const about = new Set<string>();
  const opportunities = new Set<number>();
  /** The programs an app decides this sale for. */
  const decidedBy = new Set<number>();
  /** The programs whose rule the explanation shows: each that won, and each an app decides. */
  const ruled = new Set<number>();
  let renewal = false;
  for (const c of rows(answer.chains)) {
    const opportunity = object(c.opportunity);
    if (opportunity !== undefined && /^\d+$/.test(String(opportunity.id))) opportunities.add(Number(opportunity.id));
    for (const t of rows(c.transactions)) {
      about.add(`transaction ${text(t.id)}`);
      if (explained.sale !== null && Number(t.id) === explained.sale.id && t.renewalOf != null) renewal = true;
    }
    for (const p of rows(c.paths)) {
      const program = object(object(p.engagement)?.program);
      // The program an app decides is read too, for the rule that names the app (review round 3, C3-1), and so is
      // the program of an engagement no program awarded, for the conversion types it pays (review round 4, C4-1).
      if ((text(p.state) === 'won' || isAppDecided(p.notCredited) || p.notCredited === 'not_awarded') && program !== undefined && program.id != null) programs.set(String(program.id), program);
      if ((text(p.state) === 'won' || isAppDecided(p.notCredited)) && program !== undefined && program.id != null) ruled.add(Number(program.id));
      if (isAppDecided(p.notCredited) && program !== undefined && /^\d+$/.test(String(program.id))) decidedBy.add(Number(program.id));
      for (const v of rows(p.conversions)) about.add(`conversion ${text(v.id)}`);
      for (const o of rows(p.obligations)) about.add(`obligation ${text(o.id)}`);
    }
  }
  if (explained.sale !== null) about.add(`transaction ${explained.sale.id}`);
  const saleId = explained.sale?.id;
  const [read, notes, requests, apps] = await Promise.all([
    Promise.all([...programs.keys()].slice(0, 5).map((id) => readProgram(http, id))),
    saleId === undefined ? undefined : readOrNothing(http, '/notes', { sourceType: 'transaction', sourceId: String(saleId), number: '20', order: 'desc', fields: 'id,renderedContent,creationSource,content,sourceData' }),
    readOrNothing(http, '/apps/requests', { limit: '100' }),
    readOrNothing(http, '/apps'),
  ]);
  // Review round 4, C4-3: Siren PR 1188 says which sales wait behind another and which are paused while their app is off. An older Siren has no such route, and the read is let go.
  const waits = saleId !== undefined && explained.appDecided.some((one) => one.code === 'app_deciding') ? rows(object(await readOrNothing(http, '/apps/award-waits', { transactionId: String(saleId) }))?.data) : [];
  const appRows = rows(Array.isArray(apps) ? apps : object(apps)?.items);
  const appsById = new Map(appRows.map((app) => [String(app.id), app]));
  /** The app and feature key behind a feature's ref, such as app:47, from GET /apps. */
  const feature = (ref: string): { app: string; key: string; appKey: string; status: string; featureStatus: string } | undefined => {
    for (const app of appRows) {
      const item = rows(app.features).find((one) => text(one.ref) === ref);
      if (item !== undefined) return { app: text(app.name) || text(app.key), key: text(item.key), appKey: text(app.key), status: text(app.status), featureStatus: text(item.status) };
    }
    return undefined;
  };
  // Siren answers GET /apps/requests as {"requests": [...]} (review round 2, C2-1). Any other shape, or a failed
  // read, is null, so explain says it couldn't read them rather than that none were sent.
  const listed = requestsIn(requests);
  const awardOf = (request: Row) => {
    const subject = object(request.subject);
    return subject === undefined ? undefined : awardSale({ type: text(subject.type), id: text(subject.id) });
  };
  // Review round 4, C4-3: a sale with no ask of its own about a program an app decides shares the ask of a sale on the same visit, which this lists.
  const own = new Set((listed ?? []).map(awardOf).filter((award) => award !== undefined && award.sale === saleId).map((award) => award!.program));
  const found: ExplainRequest[] | null =
    listed === null
      ? null
      : listed
          .filter((request) => {
            const subject = object(request.subject);
            if (subject === undefined) return false;
            // Review round 3, C3-1: an ask about a sale's reward names it as award <opportunity>:<program>:t<sale>.
            const award = awardOf(request);
            if (award !== undefined) return saleId !== undefined && (award.sale === saleId || (opportunities.has(award.opportunity) && decidedBy.has(award.program) && !own.has(award.program)));
            return about.has(`${text(subject.type)} ${text(subject.id)}`);
          })
          .map((request) => {
            const subject = object(request.subject) ?? {};
            const app = appsById.get(String(request.appId));
            const award = awardOf(request);
            const item = app === undefined ? undefined : rows(app.features).find((one) => text(one.ref) === text(request.feature));
            return {
              id: text(request.id),
              app: app === undefined ? null : text(app.key),
              appName: app === undefined ? null : text(app.name) || null,
              feature: text(request.feature),
              featureKey: item === undefined ? null : text(item.key),
              kind: text(request.kind),
              mode: text(request.mode) || (text(request.kind) === 'incentiveType' ? 'ask' : 'tell'),
              status: text(request.status),
              sends: typeof request.sendCount === 'number' ? request.sendCount : null,
              // Review round 6, C6-2: a resent ask keeps its old note while its new send waits, so explain says a send
              // failed only from the sends themselves, read below, never from lastError alone.
              state: requestStateWord({ status: text(request.status) as never, mode: text(request.mode) as never, ...(typeof request.sendCount === 'number' ? { sendCount: request.sendCount } : {}) }),
              about: { type: text(subject.type), id: text(subject.id) },
              saleId: award?.sale ?? null,
              programId: award?.program ?? null,
              answeredBy: typeof request.answeredBy === 'string' && request.answeredBy !== '' ? request.answeredBy : null,
              lastError: typeof request.lastError === 'string' && request.lastError !== '' ? request.lastError : null,
              ...(typeof (request as { dropReason?: unknown }).dropReason === 'string' ? { dropReason: String((request as { dropReason?: unknown }).dropReason) } : {}),
            };
          });
  // Review round 6, C6-1 and C6-2: the list holds no sends and no person, so the sale's own ask is read whole when it
  // is open, for what its sends came to, or when a person answered it, for who. A read that fails leaves the list's fields.
  if (found !== null && saleId !== undefined) {
    // Review round 7, C7-n1: any open request whose word hangs on its sends is read too, as the request list reads it,
    // so a tell whose try failed reads "send failed" here as well, never "sending".
    const opened = (request: ExplainRequest) => needsSends({ status: request.status, mode: request.mode, sendCount: request.sends ?? 0, lastError: request.lastError });
    const ownAsk = (request: ExplainRequest) => request.kind === 'incentiveType' && request.saleId === saleId;
    // Review round 8, C8-2: an applied ask is read too, for the amount its answer named, which Siren may not have applied.
    const whole = [...found.filter((request) => ownAsk(request) && (request.status === 'pending' || request.status === 'sent' || request.status === 'applied' || request.answeredBy?.startsWith('user:') === true)), ...found.filter((request) => !ownAsk(request) && opened(request))];
    await Promise.all(
      whole.slice(0, 5).map(async (request) => {
        const read = object(await readOrNothing(http, `/apps/requests/${encodeURIComponent(request.id)}`));
        if (read === undefined || text(read.id) !== request.id) return;
        if (request.answeredBy?.startsWith('user:') === true) {
          const email = object(read.answeredByUser)?.email;
          request.person = typeof email === 'string' && email !== '' ? email : null;
        }
        const answer = object(read.answer);
        if (answer !== undefined) {
          const pool = numberOf(answer.pool);
          const units = text(answer.units);
          request.answered = pool !== undefined && units !== '' ? { amount: pool, currency: units } : null;
        }
        const reach = sendReach(read.attempts);
        if (reach === undefined || (request.status !== 'pending' && request.status !== 'sent')) return;
        request.sendsReached = reach.reach;
        request.sendError = reach.error;
        request.nextTryAt = reach.nextTryAt;
        request.state = requestStateWord({ status: request.status as never, mode: request.mode as never, sendCount: request.sends ?? 0 }, reach);
      }),
    );
  }
  // Review round 9, C9-1: each program read, by id, for where its open asks stand. An open ask whose program pays
  // another way now reads "dropping", as the request list and view say it, since Siren drops it.
  // Review round 10, C10-2: Siren answers 404 for a purged program, which drops its asks, while a trashed one reads with
  // the status `deleted`, and Siren holds its asks.
  const purged = new Set([...programs.keys()].slice(0, 5).filter((_, at) => read[at] === null).map(Number));
  // Review round 11, R11-2: a sale that earned nothing after a hand answer reads the answered ask's program too, since
  // an off program's engagement loses and the chain names it nowhere else. The summary then names the program as cause.
  const answeredOn =
    explained.state === 'none'
      ? [...new Set((found ?? []).filter((request) => request.kind === 'incentiveType' && request.saleId === saleId && request.status === 'applied' && request.programId !== null && !programs.has(String(request.programId))).map((request) => request.programId!))].slice(0, 2)
      : [];
  const alsoRead = await Promise.all(answeredOn.map((programId) => readProgram(http, String(programId))));
  const programRows = new Map(
    [...read, ...alsoRead]
      .map(object)
      .filter((program): program is Row => program !== undefined && /^\d+$/.test(String(program.id)))
      .map((program) => [Number(program.id), program] as const),
  );
  for (const request of found ?? []) {
    const program = request.programId === null ? undefined : (programRows.get(request.programId) ?? (purged.has(request.programId) ? null : undefined));
    if (request.kind !== 'incentiveType' || program === undefined || !['pending', 'sent', 'needs_attention'].includes(request.status)) continue;
    // Review round 10, C10-n1: a purged program's ask drops too, so its row says so, as the summary does.
    const standing = askStanding(program, request.feature);
    if (standing === 'moved' || standing === 'deleted') request.state = requestStateWord({ status: request.status as never, mode: request.mode as never, sendCount: request.sends ?? 0 }, undefined, standing);
  }
  /** The ask about this sale itself for a program, if Siren sent one. */
  const askOf = (programId: number | null) => found?.find((request) => request.kind === 'incentiveType' && request.saleId === saleId && (programId === null || request.programId === programId));
  const rules = read
    .map(object)
    .filter((program): program is Row => program !== undefined)
    .map((program) => {
      const id = Number(program.id);
      const ask = askOf(id);
      const mine = explained.obligations.filter((o) => o.program?.id === id && o.amount !== null && o.currency !== null);
      const standing = mine.some((o) => o.state !== 'rejected') ? mine.filter((o) => o.state !== 'rejected') : mine;
      const currencies = new Set(standing.map((o) => o.currency));
      const reward: RuleReward | undefined =
        standing.length === 0 || currencies.size !== 1
          ? undefined
          : {
              amount: standing.reduce((total, o) => total + o.amount!, 0),
              currency: standing[0]!.currency!,
              ...(ask !== undefined && (ask.status === 'applied' || ask.status === 'answered')
                ? {
                    decidedBy: {
                      id: ask.id,
                      app: ask.appName,
                      ...(ask.feature === '' ? {} : { feature: ask.feature }),
                      ...(ask.answered === undefined ? {} : { answered: ask.answered }),
                      ...(ask.answeredBy?.startsWith('user:') === true ? { byHand: { person: ask.person ?? null } } : {}),
                    },
                  }
                : {}),
            };
      return {
        program: { id, name: text(program.name) },
        incentive: { id: text(object(program.incentiveType)?.id), name: text(object(program.incentiveType)?.name) },
        args: object(program.incentiveTypeArgs) ?? {},
        // A sale with no ask of its own that an app decided reads the ask it shared with a sale on the same visit.
        text: ruleText(program, explained.sale, definitions, feature, ask?.feature ?? (decidedBy.has(id) ? found?.find((request) => request.kind === 'incentiveType' && request.programId === id)?.feature : undefined), reward),
      };
    });
  const noteRows = Array.isArray(notes) ? rows(notes) : rows(object(notes)?.items);
  // Siren's notes from the sale itself, such as a distributor that left it out. The conversion and reward notes repeat the steps.
  const saleNotes = noteRows
    .filter((note) => note.creationSource === 'transaction' && typeof note.renderedContent === 'string' && note.renderedContent !== '')
    .map((note): SaleNote => {
      const key = noteKey(note.content);
      const data = object(note.sourceData);
      return { id: Number(note.id), text: clean(String(note.renderedContent)), ...(key === undefined ? {} : { key }), ...(data === undefined ? {} : { data }) };
    });
  const noted = foldCurrencyNotes(saleNotes);
  /** The app behind a program: the one its ask about this sale, or a sale on the same visit, went to, else the one its incentive names. */
  const appOf = (programId: number | null): { name: string; key: string; status: string; featureStatus: string } | undefined => {
    const ask = askOf(programId) ?? found?.find((request) => request.kind === 'incentiveType' && (programId === null || request.programId === programId));
    if (ask !== undefined) {
      const app = appRows.find((one) => text(one.key) === ask.app);
      if (app !== undefined) return { name: text(app.name) || text(app.key), key: text(app.key), status: text(app.status), featureStatus: text(rows(app.features).find((one) => text(one.ref) === ask.feature)?.status) };
    }
    const rule = rules.find((one) => one.program.id === programId);
    const found2 = rule !== undefined && /^app:\d+$/.test(rule.incentive.id) ? feature(rule.incentive.id) : undefined;
    return found2 === undefined ? undefined : { name: found2.app, key: found2.appKey, status: found2.status, featureStatus: found2.featureStatus };
  };
  // The app that decides a program's rewards: the one its ask about this sale went to, else the one its incentive names.
  const appFor: AppFor = (programId) => askOf(programId)?.appName ?? appOf(programId)?.name;
  const waitFor = (programId: number | null): AppWait | undefined => {
    const entry = waits.find((one) => programId === null || Number(one.programId) === programId);
    const ask = askOf(programId);
    const paused = text(object(entry?.paused)?.reason);
    const app = appOf(programId);
    // Review round 5, C5-1: the app's status and Siren's pause reason say it is off, never the words of the request's note.
    const held = paused === 'off' || paused === 'archived' ? paused : app?.status === 'inactive' ? 'off' : app?.featureStatus === 'archived' ? 'archived' : undefined;
    // Review round 5, C5-2: an ask that needs a person stays held until a person sends it, whatever the chain says.
    // Review round 14, R14-1: an ask that holds an answer Siren kept needs a send, not an answer, and from PR 1188's
    // 7dfc4579b726 Siren applies it by itself within a few minutes of the program coming on.
    const keptAnswer = ask !== undefined && holdsHeldAnswer({ mode: 'ask', status: ask.status, answeredBy: ask.answeredBy ?? null, lastError: ask.lastError ?? null });
    const attention = ask?.status === 'needs_attention' ? { attention: { sends: ask.sends ?? 0, ...(keptAnswer ? { heldAnswer: true } : {}) } } : {};
    const answered = ask?.status === 'answered' || ask?.status === 'applying' ? { answered: true } : ask?.status === 'applied' ? { applied: true } : {};
    // Review round 6, C6-2: an open ask whose every send failed never reached the app, as its sends say. A resend leaves
    // the old lastError in place until the new send's try ends, so lastError alone never says a send failed.
    const failing = ask !== undefined && (ask.status === 'pending' || ask.status === 'sent') && ask.sendsReached === 'failed';
    const failed = failing ? { failed: { error: ask.sendError ?? ask.lastError, nextTry: ask.nextTryAt ? dated(ask.nextTryAt) : null } } : {};
    const byHand = ask?.answeredBy?.startsWith('user:') === true ? { byHand: { person: ask.person ?? null } } : {};
    // Review round 9, C9-1 and C9-2: where the sale's own ask stands by its program, read whole above.
    // With no program named, the ask's own program, so the words name the one it waits on (review round 11, R11-2).
    const pid = programId ?? ask?.programId ?? null;
    const program = pid === null ? undefined : (programRows.get(pid) ?? (purged.has(pid) ? null : undefined));
    // A purged program reads 404, so its name comes from the chain, which still names it.
    const programWords = { id: pid ?? 0, name: text(program?.name) || (pid === null ? '' : text(object(programs.get(String(pid)))?.name)) };
    const standing = ask === undefined || program === undefined ? undefined : askStanding(program, ask.feature);
    const open = ask !== undefined && ['pending', 'sent', 'needs_attention'].includes(ask.status);
    const lost = open && (standing === 'moved' || standing === 'deleted') ? { lost: { standing, program: programWords } } : {};
    // Review round 14, R14-1: an ask that holds an answer Siren kept is sent again, never answered again.
    const heldAnswer = ask !== undefined && holdsHeldAnswer({ mode: 'ask', status: ask.status, answeredBy: ask.answeredBy ?? null, lastError: ask.lastError ?? null });
    const unpaid = open && cantPay(standing) ? { cantPay: { standing, next: nextFor(standing, ask.status, heldAnswer), request: shortId(ask.id), program: programWords, ...(heldAnswer ? { held: true } : {}) } } : {};
    const where = open && standing === 'grouped' ? groupedWhere(program, ask.feature) : undefined;
    const grouped = where === undefined ? {} : { grouped: { ...where, program: programWords } };
    const archivedToo = held === 'off' && app?.featureStatus === 'archived' ? { archivedToo: true } : {};
    const by = ask?.answeredBy?.startsWith('user:') === true ? (ask.person ?? 'A person') : (ask?.appName ?? 'The app');
    const setAside =
      ask !== undefined && ask.status === 'applied' && ask.answered !== undefined && ask.answered !== null && !explained.obligations.some((o) => o.program?.id === programId && o.state !== 'rejected')
        ? {
            setAside: {
              by,
              byHand: ask.answeredBy?.startsWith('user:') === true,
              amount: money(ask.answered.amount, ask.answered.currency, definitions),
              request: shortId(ask.id),
              program: programWords,
              // A sale set aside after its program's delete, to the trash or a purge, reads as deleted, as round 9 said.
              ...(standing === 'moved' || standing === 'inactive' ? { standing } : standing === 'trashed' || standing === 'deleted' ? { standing: 'deleted' as const } : {}),
            },
          }
        : {};
    const droppedFor =
      ask !== undefined && ask.status === 'dropped' && (ask.dropReason === 'program_deleted' || ask.dropReason === 'program_moved')
        ? { droppedFor: { reason: ask.dropReason as 'program_deleted' | 'program_moved', request: shortId(ask.id), program: programWords } }
        : {};
    // Siren names the sale ahead. An older Siren doesn't, so a sale with no ask of its own reads the open ask of the sale on the same visit.
    const ahead = found?.find((request) => request.kind === 'incentiveType' && request.saleId !== saleId && request.programId === programId && ['pending', 'sent', 'needs_attention'].includes(request.status));
    const behind = /^\d+$/.test(String(entry?.behind ?? '')) ? Number(entry!.behind) : ask === undefined ? ahead?.saleId ?? undefined : undefined;
    // Review round 6, C6-2: Siren asked the app only once a send reached it.
    const asked = ask !== undefined && ask.status !== 'pending' && ask.sendsReached !== 'untried' && !failing;
    return { ...(held === undefined ? {} : { held }), ...(behind === undefined || behind === null ? {} : { behind }), asked, ...attention, ...answered, ...failed, ...byHand, ...lost, ...unpaid, ...grouped, ...archivedToo, ...setAside, ...droppedFor };
  };
  const type = renewal ? 'renewal' : 'sale';
  const paysNothing = (programId: number | null): PaysNothing | undefined => {
    const rule = rules.find((one) => one.program.id === programId);
    if (rule === undefined) return undefined;
    const types = conversionTypes(rule.args.activeConversionTypes);
    if (types === undefined || types.includes(type)) return undefined;
    const app = isAppIncentive(rule.incentive.id) ? feature(rule.incentive.id)?.app ?? 'its app' : undefined;
    return { type, types, ...(app === undefined ? {} : { app }) };
  };
  // A program read only for its conversion types shows its rule when it pays none of the sale's.
  const shown = rules.filter((rule) => ruled.has(rule.program.id) || paysNothing(rule.program.id) !== undefined);
  return { rules: shown, noted, requests: found, appFor, about: { appFor, waitFor, paysNothing }, appKeyFor: (programId) => appOf(programId)?.key };
}

/**
 * A program's `activeConversionTypes`, which Siren gives as a list, as a
 * JSON string of one, or as null or nothing when the program pays none
 * (review round 4, C4-1). Undefined for a shape the tool can't read, so it
 * never claims a program pays nothing when it can't tell.
 */
export function conversionTypes(value: unknown): string[] | undefined {
  let list = value;
  if (value === undefined || value === null || value === '') return [];
  if (typeof value === 'string') {
    try {
      list = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (list === null) return [];
  return Array.isArray(list) && list.every((one) => typeof one === 'string') ? (list as string[]) : undefined;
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

/** `a`, `a and b`, `a, b and c`. */
const listed = (words: string[]): string => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`);

/**
 * Siren's notes on a sale, with its currency notes for distributors folded
 * into one, and each distributor named with its id (review round 2, C2-30).
 * Siren writes one near-identical note per distributor. The tool knows such
 * a note by its key and reads the sale and the distributor from the note's
 * `sourceData`, never from its words (review round 5, C5-1). When a note
 * lacks those fields, every note keeps Siren's own words. The note ids
 * stay, so --json still points at each of Siren's notes.
 */
export function foldCurrencyNotes(notes: SaleNote[]): SaleNote[] {
  const skips = notes.filter((note) => note.key === CURRENCY_SKIP_NOTE_KEY);
  if (skips.length === 0) return notes;
  const read = skips.map((note) => ({ note, sale: note.data?.transactionName, name: note.data?.distributorName, id: note.data?.distributorId }));
  if (read.some((one) => typeof one.sale !== 'string' || one.sale === '' || typeof one.name !== 'string' || one.name === '')) return notes;
  const named = (one: (typeof read)[number]) => `${clean(String(one.name))}${/^\d+$/.test(String(one.id ?? '')) ? ` (distributor ${String(one.id)})` : ''}`;
  const bySale = new Map<string, typeof read>();
  for (const one of read) bySale.set(String(one.sale), [...(bySale.get(String(one.sale)) ?? []), one]);
  const folded = [...bySale].map(([name, list]): SaleNote => {
    const sale = clean(name).replace(/^./, (first) => first.toUpperCase());
    return {
      id: list[0]!.note.id,
      ids: list.map((one) => one.note.id),
      key: CURRENCY_SKIP_NOTE_KEY,
      text:
        list.length === 1
          ? `${sale} is in a currency that distributor ${named(list[0]!)} doesn't pay in, so Siren left those lines out of its pool. Siren doesn't convert currencies.`
          : `${sale} is in a currency that ${list.length} distributors don't pay in: ${listed(list.map(named))}. Siren left those lines out of their pools, since it doesn't convert currencies.`,
    };
  });
  return [...notes.filter((note) => note.key !== CURRENCY_SKIP_NOTE_KEY), ...folded];
}

const CHAIN = { name: 'sale chains', route: '/notes/chain' };

/** `siren explain <type> <id> [--chain]`. */
export async function explainRecord(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  const { io, values } = input;
  // Every-command run, B16: the refusal names sale and reward, as explain's help does.
  const { type, id } = recordArgs(input.args, EXPLAIN_TYPES, 'siren explain', [], said) as { type: (typeof EXPLAIN_TYPES)[number]; id: string };
  const session = await run.signedIn();
  const scope = await orgScope(run, input, session, 'explain');
  let chain: unknown;
  try {
    chain = await parseJsonBody(await scope.http.request({ method: 'GET', path: '/notes/chain', query: { recordType: type, recordId: id }, retriable: true }));
  } catch (error) {
    if (error instanceof NotFoundError && !/^(?:siren: )?not found\.?$/i.test(error.message.trim())) {
      const plural = type === 'transaction' ? 'transactions' : `${type}s`;
      // Review round 4, C4-n10: the word the person typed, so `explain sale 999999` says sale, as the no-id case does.
      const typed = clean((/^([^:]+)/.exec(input.args[0] ?? '')?.[1] ?? said(type)).toLowerCase().replace(/[_-]/g, ' '));
      const them = typed === 'sale' || typed === 'transaction' ? 'the sales' : typed === 'reward' || typed === 'obligation' ? 'the rewards' : 'them';
      throw new CliRefusal(`Siren has no ${typed} ${id} in ${clean(scope.orgSlug)}.`, { why: `It answered 404: ${clean(error.message.replace(/^Siren: /, ''))}`, fix: run.command(`${plural} list`), fixWords: `to see ${them}` });
    }
    throw gated(error, CHAIN);
  }
  // --json reads them too, so its money carries the text the terminal shows (review round 1, C4).
  const definitions = await currenciesFor(io.configDir, `${run.target.baseUrl} ${scope.orgId}`, io.now(), async () => parseJsonBody(await scope.http.request({ method: 'GET', path: '/registries/currencies', retriable: true }))).catch(() => undefined);
  const link = (recordType: string, recordId: unknown, extra: { fulfillmentId?: unknown } = {}) => recordLink(run.target.baseUrl, io.env, scope.orgSlug, recordType, String(recordId), extra);
  const plain = values.json === true || !styleFor(io, 'stdout', values).rich;
  const first = explain(chain, definitions, link, io.env.TZ, plain);
  const extras = await extrasFor(scope.http as unknown as Http, chain, first, definitions, (iso) => (plain ? isoTime(iso) ?? clean(iso) : `${minute(iso, io.env.TZ)} ${zoneName(io.env.TZ, sirenDate(iso))}`));
  // Again with what the reads found, so a sale an app decides names that app (review round 3, C3-1), says whether it is
  // off or waits behind another sale, and a program that pays no conversion type says so (review round 4, C4-1 and C4-3).
  const explained = explain(chain, definitions, link, io.env.TZ, plain, extras.about);
  // The commands that fix what the summary names, built with the flags that reach this Siren. Review round 5,
  // C5-4: each prints on a line of its own, whole, after a sentence that says what it does.
  const next: NextStep[] = [];
  const pays = explained.paysNothing[0];
  if (pays !== undefined && explained.reason === 'program_pays_no_conversion_type') {
    const list = JSON.stringify([...pays.types, pays.type]);
    next.push({ lead: `Make program ${pays.programId} pay ${pays.type === 'sale' ? 'sales' : `${pays.type} conversions`}:`, commands: [run.command(`programs update ${pays.programId} -d 'incentiveTypeArgs[activeConversionTypes]=${list}'`)] });
  }
  const deciding = explained.appDecided.find((one) => one.code === 'app_deciding');
  const wait = deciding === undefined ? undefined : extras.about.waitFor?.(deciding.programId);
  const key = deciding === undefined ? undefined : extras.appKeyFor(deciding.programId);
  // Review round 5, C5-2 and C5-3: only an ask that needs a person is sent again, and only while its app exists.
  const held = deciding === undefined ? undefined : extras.requests?.find((request) => request.kind === 'incentiveType' && request.saleId === explained.sale?.id && request.status === 'needs_attention' && request.app !== null);
  if (wait?.cantPay !== undefined) {
    // Review round 10, C10-2, and round 11: the steps of Siren's next code, the program's first. The summary already
    // says them in words, so the lead doesn't again (R11-n1).
    const { next: code, program, request } = wait.cantPay;
    const commands = nextSteps(code, program.id, request, (words) => run.command(words), undefined, wait.cantPay.held === true).flatMap((step) => (step.command === undefined ? [] : [step.command]));
    // Review round 12, R12-n3: the summary says Siren then waits for the app, so the lead doesn't, and one command is
    // run, not run in turn.
    const run1 = commands.length === 1 ? 'Run this' : 'Run these in turn';
    const lead = code.endsWith('_answer') ? `${run1}. The answer gives no reward, so put the award in --body to pay one:` : `${run1}:`;
    next.push({ lead, commands });
  } else if (wait?.grouped !== undefined && held !== undefined && wait.attention?.heldAnswer === true) {
    // Review round 16, R16-n1: the send applies a grouped request's answer now, or its refusal names the program the
    // group pays at.
    next.push({ lead: 'Send it to apply the answer now, or to see which program to turn on:', commands: [run.command(`apps resend ${shortId(held.id)}`)] });
  } else if (wait?.lost !== undefined || wait?.answered === true || wait?.grouped !== undefined) {
    // Review round 9, C9-1, C9-2 and C9-n3: an ask whose program no longer pays through the app earns nothing, and an
    // answer is applied with the app off, so neither turning the app on nor a resend helps. Siren drops a moved or
    // deleted program's ask on its own, so no step is printed. Round 12, R12-n1: Siren may refuse every step for a
    // grouped program's ask until the program its refusal names is on, so none is printed there either.
  } else if (key !== undefined && wait?.held === 'off' && held !== undefined && wait.archivedToo === true) {
    // Review round 9, C9-n1: Siren refuses to send it while the feature is archived, and the app is off too.
    next.push({ lead: 'Name the feature in siren.app.json again and apply it, turn the app on, then send the request:', commands: [run.command('apps apply'), run.command(`apps on ${key}`), run.command(`apps resend ${shortId(held.id)}`)] });
  } else if (held !== undefined && wait?.attention?.heldAnswer === true) {
    // Review round 14, R14-n1: Siren applies a stored answer with the app off, so the send needs no turn-on.
    next.push({ lead: 'Send it to apply the answer now:', commands: [run.command(`apps resend ${shortId(held.id)}`)] });
  } else if (key !== undefined && wait?.held === 'off') {
    next.push(held === undefined ? { lead: 'Turn it on:', commands: [run.command(`apps on ${key}`)] } : { lead: 'Turn it on, then send the request:', commands: [run.command(`apps on ${key}`), run.command(`apps resend ${shortId(held.id)}`)] });
  } else if (held !== undefined && wait?.attention !== undefined && wait.held === 'archived') {
    // Review round 8, C8-n3: Siren refuses to send it while the feature is archived, so the feature comes back first.
    next.push({ lead: 'Name the feature in siren.app.json again and apply it, then send the request:', commands: [run.command('apps apply'), run.command(`apps resend ${shortId(held.id)}`)] });
  } else if (held !== undefined && wait?.attention !== undefined) {
    next.push({ lead: 'Send it:', commands: [run.command(`apps resend ${shortId(held.id)}`)] });
  } else if (wait?.failed !== undefined) {
    // Review round 6, C6-2: one hint, which runs as printed once the app's address answers.
    const failing = extras.requests?.find((request) => request.kind === 'incentiveType' && request.saleId === explained.sale?.id && (request.status === 'pending' || request.status === 'sent') && request.app !== null);
    if (failing !== undefined) next.push({ lead: "Once the app's address answers, send the request again:", commands: [run.command(`apps resend ${shortId(failing.id)}`)] });
  }
  // Review round 6, C6-n1: a draft reward waits for its conversion's approval, and this approves it.
  const drafts = [...new Set(explained.obligations.filter((o) => o.state === 'draft' && o.conversionId !== null).map((o) => o.conversionId!))];
  if (drafts.length > 0 && explained.state !== 'none') {
    next.push({ lead: drafts.length === 1 ? 'Approve its conversion to make the reward owed:' : 'Approve its conversions to make the rewards owed:', commands: drafts.slice(0, 3).map((one) => run.command(`conversions update ${one} -d status=approved`)) });
  }
  const wantsChain = values.chain === true;
  const steps = explained.steps.filter((one) => wantsChain || !one.chainOnly);
  const url = link(type, id);
  const testSale = testSaleSummary(explained, extras.noted);
  if (testSale !== undefined) {
    explained.summary = testSale;
    explained.reason = 'test_sale_asks_no_app';
    // Review round 3, C3-12: the summary says it, so Siren's note on the sale isn't printed a second time.
    extras.noted = extras.noted.filter((note) => note.key !== TEST_SALE_NOTE_KEY && !explained.testNoteIds.includes(note.id));
    // Review round 5, C5-5: a real sale on the same visit asks the app, and this is the way to send one here.
    // Review round 6, C6-n3: once a real sale used the test sale's visit, the command would only send that sale again.
    if (explained.sale?.opportunityId != null && !visitUsedLater(chain)) next.push({ lead: 'A real sale on the same visit asks the app:', commands: [run.command(realSaleCommand(explained.sale, explained.sale.opportunityId, definitions))] });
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
    const noted = extras.noted.map(({ data: _data, ...rest }) => rest);
    run.print(
      JSON.stringify(
        { record: { type, id: Number(id), url }, sale, state: explained.state, summary: explained.summary, reason: explained.reason, next: next.flatMap((one) => one.commands), earned: sums(explained.earned), rewards, obligations, rules: extras.rules, noted, requests: extras.requests, capped: explained.capped, steps: steps.map(({ chainOnly: _chainOnly, ...rest }) => rest) },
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
  // Review round 5, C5-4: a command is never wrapped, so a copy of its line runs it as printed.
  const commandLine = (command: string) => (out.rich ? `  ${out.dim('›')} ${command}` : `  ${command}`);
  const nextLines = (step: NextStep) => [...para(step.lead), ...step.commands.map(commandLine)];
  const lines = [out.bold(out.rich ? hanging('', headline, '  ', width) : headline), '', ...para(explained.summary)];
  // Review round 1: the rule or rate behind each reward. Review round 5, C5-6: while an app decides, and once it decided
  // nothing, the summary already names the app, so its rule line isn't printed again.
  const deciding2 = new Set(explained.appDecided.filter((one) => one.programId !== null).map((one) => one.programId));
  for (const rule of extras.rules) {
    if (explained.earned.length === 0 && deciding2.has(rule.program.id) && isAppIncentive(rule.incentive.id)) continue;
    lines.push(...para(rule.text));
  }
  for (const step of next) lines.push(...nextLines(step));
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
    lines.push('', out.bold('Apps'), ...para("The tool couldn't read Siren's app requests, so it can't say whether an app was told about this sale. This lists them:"), commandLine(run.command('apps requests')));
  } else if (extras.requests.length > 0 || (testSale === undefined && explained.appDecided.length === 0 && explained.reason !== 'program_pays_no_conversion_type' && explained.reason !== 'no_sale')) {
    // Review round 4, C4-3 and C4-7: the summary of a test sale, a sale an app decides and a program that pays no
    // conversion type already says whether Siren asked an app, so an empty Apps part would only say it again.
    lines.push('', out.bold('Apps'));
    if (extras.requests.length === 0) {
      const pending = explained.steps.some((one) => one.type === 'conversion' && one.status === 'pending');
      // Review round 8, C8-n5: the tool doesn't read which programs pick a post-conversion action, so the line says when one would be told.
      lines.push(...para(`Siren sent no app a request about this sale.${pending ? " If its program picks an app's post-conversion action, Siren tells that app once the conversion is approved." : ''}`));
    }
    for (const request of extras.requests) {
      // Review round 3, C3-n11: the app and the feature's key, the state word apps requests uses, and an ask about a reward as the sale it is for.
      // Review round 4, C4-n13: each request is named an ask or a tell, as the request view's Kind line names it.
      const feature = request.featureKey === null ? request.feature : `${request.featureKey} (${request.feature})`;
      const words = [request.app ?? 'a deleted app', feature, request.mode === 'tell' ? 'tell' : 'ask', request.state, `about ${subjectWords(request.about) === `${request.about.type} ${request.about.id}` ? `${said(request.about.type)} ${request.about.id}` : subjectWords(request.about)}`].join(' · ');
      // Review round 5, C5-n5: a long row wraps under its words, not under its id.
      const lead = `  ${shortId(request.id)}  `;
      lines.push(out.rich ? hanging(`  ${out.dim(shortId(request.id))}  `, clean(words), ' '.repeat(lead.length), width) : `${lead}${clean(words)}`);
    }
    // Review round 5, C5-n13: the command that shows the first request in full, on its own line under the rows.
    if (extras.requests.length > 0) lines.push(commandLine(run.command(`apps requests ${shortId(extras.requests[0]!.id)}`)));
  }
  lines.push('', url);
  run.print(lines.join('\n'));
  const tip = (words: string) => io.stderr(`${err.rich ? err.dim(hanging('', words, '', err.width)) : words}\n`);
  if (explained.capped) tip('Siren cut this chain short, since the sale had more engagements than it reads at once.');
  // Review round 5, C5-4: the tip holds a command, so it prints whole and never wraps.
  if (!wantsChain && explained.steps.some((one) => one.chainOnly)) io.stderr(`${err.rich ? err.dim(`${run.command(`explain ${said(type)} ${id} --chain`)} shows every step.`) : `${run.command(`explain ${said(type)} ${id} --chain`)} shows every step.`}\n`);
  return 0;
}

/** True when the chain marks an engagement credited only on later sales, so the visit is already used (review round 6, C6-n3). */
function visitUsedLater(chain: unknown): boolean {
  return rows(object(chain)?.chains).some((c) => rows(c.paths).some((p) => p.notCredited === 'engagement_used_later'));
}

/** A sentence that says what its commands do, and the commands, each printed whole on a line of its own (review round 5, C5-4). */
interface NextStep {
  lead: string;
  commands: string[];
}
