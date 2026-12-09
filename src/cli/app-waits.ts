import { AppErrorCode, AppRequestClearing, AppRequestNext, SirenError, appErrorCode } from '../errors';
import type { App, AppRequestRecord } from '../record-types';
import { askStandingsOf, shortId } from './commands/requests';
import type { CommandContext } from './context';
import { groupedHeldAnswerWords, groupedHeldWords, groupedWords, holdsHeldAnswer, nextFor, nextSays, nextSteps, restoresFirst } from './feature-picks';
import type { AskStanding, GroupedWhere } from './feature-picks';
import { clean, unbroken } from './style';
import { CliRefusal } from './targets';

/*
 * The open app requests Siren names when it refuses a change that would
 * strand them (PR 1188, 76a3212fa0, Alex's ruling of 2026-11-29): a program
 * moved off its app, a feature archived or deleted, a program purged, and an
 * app deleted. Each refusal is 409 `app_requests_waiting`, or `app_in_use`
 * for an app's delete, with `count` and `requests` in its context. The tool
 * reads those fields, never the message, and prints the command that clears
 * each request: an answer or a close for an ask, a send or a close for a
 * tell. The plan of `apps apply` reads the same requests before it sends,
 * so it says beforehand which removals Siren will refuse.
 */

/**
 * One request a refusal lists: its id, `ask` or `tell`, its feature's
 * `app:{id}`, the transaction it waits on, and from PR 1188's b01ac33a3c `next`,
 * Siren's code for how a person clears it (review round 12, S12-1).
 */
export interface WaitingRequest {
  id: string;
  mode: string;
  feature: string | null;
  saleId: number | null;
  next?: AppRequestNext | AppRequestClearing;
  /** False where Siren's close refuses the request, from PR 1188's f58dc03348: an ask holding an answer, one whose answer Siren is applying, and a payout's ask. */
  closable?: boolean;
  /** The program `next` turns on or restores, as Siren names it, from PR 1188's f58dc03348. For a grouped ask it is the group's fallback. */
  nextProgram?: { id: number; name?: string; status?: string };
}

const CLEARING_CODES: readonly string[] = [...Object.values(AppRequestNext), ...Object.values(AppRequestClearing)];

/** How many requests a refusal counts, and the ones it lists, the first 20 as Siren sends them. */
export interface Waiting {
  count: number;
  requests: WaitingRequest[];
}

/** The most requests a refusal or a plan prints a clearing line for. The rest are counted, with the list that shows them. */
export const SHOWN_REQUESTS = 5;

/** The statuses of a request Siren counts as open when it refuses a change (AppOpenRequests::OPEN_STATUSES). */
export const OPEN_STATUSES = ['pending', 'sent', 'answered', 'applying', 'needs_attention'] as const;

/** Siren finishes a split's ask itself, so no one can close it and it holds nothing back (AppAnswerHandlers::closable). */
const SIREN_FINISHES: readonly string[] = ['distributionResolver'];

/** A payout's ask is answered with what the app did, and Siren refuses to close one (AppRequestCloser::refusal). */
const ANSWER_ONLY: readonly string[] = ['payoutMethod', 'fulfillmentMethod'];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The requests a refusal names, read from its code and context: 409
 * `app_requests_waiting`, and `app_in_use` once it carries `requests`.
 * Undefined for any other error, and for an `app_in_use` that lists none,
 * which keeps its own words.
 */
export function waitingOf(error: unknown): Waiting | undefined {
  if (!(error instanceof SirenError) || error.statusCode !== 409) return undefined;
  const code = appErrorCode(error);
  if (code !== AppErrorCode.RequestsWaiting && code !== AppErrorCode.AppInUse) return undefined;
  const data = isObject(error.data) ? error.data : {};
  if (!Array.isArray(data.requests)) return undefined;
  const requests = data.requests
    .filter(isObject)
    .filter((one) => typeof one.id === 'string' && one.id !== '')
    .map((one) => ({
      id: one.id as string,
      mode: typeof one.mode === 'string' ? one.mode : 'ask',
      feature: typeof one.feature === 'string' && one.feature !== '' ? one.feature : null,
      saleId: typeof one.saleId === 'number' && Number.isInteger(one.saleId) && one.saleId > 0 ? one.saleId : null,
      ...(typeof one.next === 'string' && CLEARING_CODES.includes(one.next) ? { next: one.next as AppRequestNext | AppRequestClearing } : {}),
      ...(typeof one.closable === 'boolean' ? { closable: one.closable } : {}),
      ...programOf(one.program),
    }));
  // An app's delete counts them in `openRequests` (PR 1188, db8c05ef47), the guard in `count`.
  const counted = typeof data.count === 'number' ? data.count : typeof data.openRequests === 'number' ? data.openRequests : undefined;
  const count = counted !== undefined && counted >= requests.length ? counted : requests.length;
  if (code === AppErrorCode.AppInUse && requests.length === 0) return undefined;
  return { count, requests };
}

/** Siren's `program` on a listed request, `{id, name, status}` or null, as the request's `nextProgram`. */
function programOf(value: unknown): Pick<WaitingRequest, 'nextProgram'> {
  if (!isObject(value) || typeof value.id !== 'number' || !Number.isInteger(value.id) || value.id <= 0) return {};
  return { nextProgram: { id: value.id, ...(typeof value.name === 'string' && value.name !== '' ? { name: value.name } : {}), ...(typeof value.status === 'string' ? { status: value.status } : {}) } };
}

/** One open request with what the tool read of it: its status and kind, whether it holds an answer, and its program's standing. */
export interface OpenRequest extends WaitingRequest {
  status?: string;
  kind?: string;
  holdsAnswer?: boolean;
  program?: { id: number; standing: AskStanding; where?: GroupedWhere };
  /** The request's app, by its key, and whether it is off, so a tell's send comes after the app's turn-on (review round 12, R12-1). */
  app?: { key: string; off: boolean };
}

/** The transaction an ask about an obligation is for, from its `award` subject `<opportunity>:<program>:t<transaction>`. */
function saleOf(subject: unknown): number | null {
  const match = isObject(subject) && subject.type === 'award' ? /^\d+:\d+:t(\d+)$/.exec(String(subject.id)) : null;
  return match === null ? null : Number(match[1]);
}

/** An open request read from a request list or the request itself. */
export function openRequestOf(row: AppRequestRecord): OpenRequest {
  return {
    id: row.id,
    mode: row.mode,
    feature: row.feature === '' ? null : row.feature,
    saleId: saleOf(row.subject),
    status: row.status,
    kind: row.kind,
    holdsAnswer: row.status === 'answered' || row.status === 'applying' || (row.answeredBy !== null && row.answeredBy !== undefined) || holdsHeldAnswer(row),
  };
}

/**
 * The requests a refusal lists, each read whole with its program's
 * standing, the first {@link SHOWN_REQUESTS} of them, so each one's line
 * names a command Siren takes. A request the tool couldn't read keeps what
 * the refusal said of it.
 */
export async function readWaiting(run: Pick<CommandContext, 'siren'>, waiting: Waiting, apps?: readonly App[]): Promise<OpenRequest[]> {
  const siren = run.siren();
  const shown = waiting.requests.slice(0, SHOWN_REQUESTS);
  const rows = await Promise.all(shown.map(async (one) => siren.apps.requests.retrieve(one.id).catch(() => undefined)));
  // What Siren's guard says of each request, its code, whether it closes and the program to bring back, stays on it.
  const said = (one: WaitingRequest) => ({ ...(one.next === undefined ? {} : { next: one.next }), ...(one.closable === undefined ? {} : { closable: one.closable }), ...(one.nextProgram === undefined ? {} : { nextProgram: one.nextProgram }) });
  const read = shown.map((one, at) => (rows[at] === undefined ? { ...one } : { ...openRequestOf(rows[at]!), saleId: one.saleId ?? saleOf(rows[at]!.subject), ...said(one) }));
  // Review round 13, R13-n3: past the lines shown, the count line names the app, so the org's apps are read then too.
  return withStandings(run, read, rows.filter((row): row is NonNullable<typeof row> => row !== undefined), apps, waiting.count > SHOWN_REQUESTS);
}

/** The key of the one app every listed request is to, found by each request's feature, or undefined when they are to more than one or the tool can't tell. */
export function appOfAll(requests: readonly Pick<OpenRequest, 'feature' | 'app'>[]): string | undefined {
  const keys = new Set(requests.map((one) => one.app?.key));
  return keys.size === 1 ? [...keys][0] : undefined;
}

/**
 * The requests with each incentive ask's program standing, read once a
 * program, and each tell's app with whether it is off. `apps` are the apps
 * the caller already read. Without them the tool reads the org's apps, and
 * only when a tell is among the requests.
 */
export async function withStandings(run: Pick<CommandContext, 'siren'>, requests: OpenRequest[], rows: readonly AppRequestRecord[], apps?: readonly App[], readApps = false): Promise<OpenRequest[]> {
  const standings = rows.length === 0 ? new Map<string, { program: number; standing: AskStanding; where?: GroupedWhere }>() : await askStandingsOf(run, rows).catch(() => new Map<string, { program: number; standing: AskStanding; where?: GroupedWhere }>());
  const tells = requests.filter((one) => one.mode === 'tell');
  const known = apps ?? (tells.length === 0 && !readApps ? [] : await run.siren().apps.list().catch(() => [] as App[]));
  // A request read whole names its app, and one the tool couldn't read is found by its feature's `app:{id}`.
  const rowOf = new Map(rows.map((row) => [row.id, row] as const));
  const appFor = (one: OpenRequest): App | undefined => {
    const row = rowOf.get(one.id);
    if (row !== undefined) return known.find((app) => app.id === row.appId);
    return one.feature === null ? undefined : known.find((app) => app.features.some((item) => item.ref === one.feature));
  };
  return requests.map((one) => {
    const standing = standings.get(one.id);
    const app = appFor(one);
    const withApp = app === undefined ? one : { ...one, app: { key: app.key, off: app.status === 'inactive' } };
    return standing === undefined ? withApp : { ...withApp, program: { id: standing.program, standing: standing.standing, ...(standing.where === undefined ? {} : { where: standing.where }) } };
  });
}

/** True for a request Siren counts as holding a change back: an open tell, or an open ask a person can resolve. */
export function holdsBack(row: Pick<AppRequestRecord, 'mode' | 'kind' | 'status'>): boolean {
  if (!(OPEN_STATUSES as readonly string[]).includes(row.status)) return false;
  return row.mode === 'tell' || !SIREN_FINISHES.includes(row.kind);
}

/** ` about transaction 7794`, or nothing for a request that names no transaction. */
function about(one: OpenRequest): string {
  return one.saleId === null ? '' : ` about transaction ${one.saleId}`;
}

/**
 * The lines for an ask from Siren's `next` code for it (PR 1188, b01ac33a3c):
 * the program's steps for a program's code, named when the tool read the
 * ask's own program and words alone when the program is another in its group,
 * the answer for `answer`, the wait for `await_app` and `await_apply`, and the
 * send that applies a held answer for `resend`. Each but `await_apply` gives
 * the close as the other way. Undefined for a code this doesn't word.
 */
/**
 * The lines for an ask that holds an answer Siren hasn't applied (review round 16, R16-1). Siren applies it within a
 * few minutes only while the program that pays the transaction is on. Siren's row names that program with its status, so one
 * that is off or in the trash gets its steps first. A grouped ask with no program named gets the views' words, which
 * say Siren applies it once the group's paying program is on. Siren's `resend` code says the paying program can apply
 * it now, so with `resend` true a grouped ask gets the words of one whose own program is on (review round 17, R17-n1).
 */
function heldSendLines(one: OpenRequest, short: string, transaction: string, run: (words: string, build?: boolean) => string, command: (words: string) => string, resend = false): string[] {
  const payer = one.nextProgram;
  if (payer?.status !== undefined && payer.status !== 'active') {
    const trashed = payer.status === 'trashed' || payer.status === 'deleted';
    const next = trashed ? AppRequestNext.RestoreTurnOnResend : AppRequestNext.TurnOnResend;
    const named = `program ${payer.id}${payer.name === undefined ? '' : ` · ${clean(payer.name)}`}`;
    const lines = [`Ask ${short}${transaction} holds an answer, and Siren pays the transaction at ${named}, which ${trashed ? 'is in the trash' : 'is off'}, so Siren doesn't apply it until that program is on. ${nextSays(next, true).replace(/^Restore the program/, `Restore program ${payer.id}`).replace(/^Turn the program on/, `Turn program ${payer.id} on`).replace(/\.$/, ':')}`];
    for (const step of nextSteps(next, payer.id, short, command, one.app?.key, true)) lines.push(step.command === undefined ? `\u00a0\u00a0${step.words}` : run(step.command, false));
    return lines;
  }
  if (!resend && payer === undefined && one.program?.standing === 'grouped') return [`Ask ${short}${transaction}: ${groupedHeldAnswerWords(one.program.id, one.program.where).replace(/\.$/, ':')}`, run(`apps resend ${short}`)];
  return [`Ask ${short}${transaction} holds an answer, which Siren applies within a few minutes. Send it again to apply it now:`, run(`apps resend ${short}`)];
}

function codeLines(one: OpenRequest, code: AppRequestNext | AppRequestClearing, short: string, transaction: string, aside: string, close: string, run: (words: string, build?: boolean) => string, command: (words: string) => string): string[] | undefined {
  // Review round 13, R13-n1: from PR 1188's f58dc03348 Siren says whether its close takes the request, so a close is
  // offered only where it does.
  const closes = one.closable !== false;
  const orClose = closes ? [`Or close it, which can't be undone and ${aside.replace(/^which /, '')}:`, close] : [];
  // Review round 15, R15-1: Siren gives its resend codes to asks that hold no answer too, so only the request read says
  // whether this one holds one.
  const held = one.holdsAnswer === true && (code === AppRequestNext.TurnOnResend || code === AppRequestNext.RestoreTurnOnResend);
  const holding = held ? "keeps the answer it holds and doesn't apply it yet" : 'takes no answer for it yet';
  if ((Object.values(AppRequestNext) as string[]).includes(code)) {
    const next = code as AppRequestNext;
    const standing = one.program?.standing;
    const why = restoresFirst(next) ? 'is in the trash' : 'is off';
    // Review round 13, R13-n1: Siren names the program its code brings back, which for a grouped ask is the group's
    // fallback, so the steps turn that program on.
    const target = one.nextProgram;
    if (target !== undefined) {
      const named = `program ${target.id}${target.name === undefined ? '' : ` · ${clean(target.name)}`}`;
      const own = one.program === undefined || one.program.id === target.id;
      const ownWhy = one.program?.where === undefined ? (standing === 'trashed' ? 'is in the trash' : 'is off') : one.program.where.own === 'trashed' ? 'is in the trash' : 'is off';
      const group = one.program?.where === undefined ? 'its program group' : `program group ${one.program.where.group}`;
      const head = own
        ? `Ask ${short}${transaction} waits on ${named}, which ${why}, so Siren ${holding}.`
        : `Ask ${short}${transaction} waits on program ${one.program!.id}, which ${ownWhy}, so Siren pays the transaction at ${named}, the fallback in ${group}, which ${why} too. Siren ${held ? "keeps the answer it holds and doesn't apply it" : 'takes no answer for it'} until that program is on.`;
      const lines = [`${head} ${nextSays(next, held).replace(/^Restore the program/, `Restore program ${target.id}`).replace(/^Turn the program on/, `Turn program ${target.id} on`).replace(/\.$/, ':')}`];
      for (const step of nextSteps(next, target.id, short, command, one.app?.key, held)) lines.push(step.command === undefined ? `\u00a0\u00a0${step.words}` : run(step.command, false));
      return [...lines, ...orClose];
    }
    if (one.program !== undefined && (standing === 'trashed' || standing === 'inactive')) {
      const lines = [`Ask ${short}${transaction} waits on program ${one.program.id}, which ${standing === 'trashed' ? 'is in the trash' : 'is off'}, so Siren ${holding}. ${nextSays(next, held).replace(/\.$/, ':')}`];
      for (const step of nextSteps(next, one.program.id, short, command, one.app?.key, held)) lines.push(step.command === undefined ? `\u00a0\u00a0${step.words}` : run(step.command, false));
      return [...lines, ...orClose];
    }
    // The program that holds the transaction up is another in the ask's group, or one the tool couldn't read, and an older
    // guard doesn't name it. The refusal of an answer does.
    // Review round 16, R16-1: an ask that holds an answer says so, and the send, whose refusal names the program.
    const said = one.program !== undefined && standing === 'grouped' ? groupedHeldWords(one.program.id, one.program.where, next, held) : held ? `Siren says the program this transaction waits on ${why}, so it keeps the answer the ask holds and doesn't apply it yet, and a send it refuses names that program.` : `Siren says the program this transaction waits on ${why}, so it takes no answer for it yet, and an answer it refuses names that program.`;
    const send = held ? [`Ask ${short}${transaction}: ${said.replace(/\.$/, ':')}`, run(`apps resend ${short}`)] : [`Ask ${short}${transaction}: ${said}`];
    return closes ? [`${send[0]!.replace(/:$/, '.')} Close it to clear it now, which can't be undone and ${aside.replace(/^which /, '')}:`, close] : send;
  }
  const orCloseIt = closes ? `, or close it, ${aside}` : '';
  switch (code) {
    case AppRequestClearing.Answer:
      // Only an incentive ask takes an answer that needs no values of its own (review round 5, C5-4).
      return one.kind === 'incentiveType'
        ? [`Ask ${short}${transaction} needs you. Answer it, here with no obligation${orCloseIt}:`, run(`apps answer ${short} --body '{"outcome":"none"}'`), ...(closes ? [close] : [])]
        : [`Ask ${short}${transaction} needs you. Answer it by hand, as this shows${orCloseIt}:`, run(`apps requests ${short}`), ...(closes ? [close] : [])];
    case AppRequestClearing.AwaitApp:
      return closes ? [`Ask ${short}${transaction} waits for the app's answer. Close it, ${aside}, or wait for the app:`, close] : [`Ask ${short}${transaction} waits for the app's answer, and Siren takes no close for it. Wait for the app.`];
    case AppRequestClearing.AwaitApply:
      return [`Siren is applying the answer to ask ${short}${transaction}, which ends it.`];
    case AppRequestClearing.Resend:
      return heldSendLines(one, short, transaction, run, command, true);
    default:
      return undefined;
  }
}

/**
 * The lines that clear each request, a sentence that says where it stands
 * and what clears it, then each command on a line of its own, indented with
 * no-break spaces so it prints whole (review round 5, C5-4). An ask that
 * needs a person is answered or closed. An ask whose program is in the
 * trash or off takes no answer, so it is closed. An ask the app still owes
 * is closed, or Siren waits for the app. An ask that holds an answer is
 * sent again to apply it, and a payout's ask is answered with what the app
 * did, since Siren closes neither. A tell is sent again or closed. Past
 * {@link SHOWN_REQUESTS}, the rest are counted with the command that lists
 * them.
 */
export function clearingLines(requests: readonly OpenRequest[], count: number, command: (words: string) => string, appKey: string | undefined = appOfAll(requests)): string[] {
  const lines: string[] = [];
  // A command that is already whole, such as a program's step, takes the same indent (review round 12 fix walk).
  const run = (words: string, build = true) => `  ${unbroken(build ? command(words) : words)}`;
  for (const one of requests.slice(0, SHOWN_REQUESTS)) {
    const short = shortId(one.id);
    const close = run(`apps close ${short} --yes`);
    if (one.mode === 'tell') {
      const where = one.feature === null ? '' : ` to ${clean(one.feature)}`;
      // Review round 12, R12-1: Siren sends nothing while the app is off, so its turn-on comes first, as the tell's view says.
      // From PR 1188's b01ac33a3c Siren's own code says so, `app_on_resend`, and the app's state read here stands in for
      // an older Siren's.
      const tellClose = one.closable === false ? '' : ', or close it';
      const tellCloses = one.closable === false ? [] : [close];
      const off = one.next === undefined ? one.app?.off === true : one.next === AppRequestClearing.AppOnResend;
      if (off && one.app !== undefined) lines.push(`Tell ${short}${where} hasn't reached the app, and ${clean(one.app.key)} is off. Turn it on and send the tell again${tellClose}:`, run(`apps on ${one.app.key}`), run(`apps resend ${short}`), ...tellCloses);
      // Review round 13, R13-n2: Siren says the app is off, and the tool couldn't find it to name its turn-on, so the
      // list that names it comes first, and the send only after the turn-on.
      else if (off) lines.push(`Tell ${short}${where} hasn't reached the app, and Siren says its app is off. The first command lists the apps, so turn that one on with siren apps on and its key, then send the tell again${tellClose}:`, run('apps list'), run(`apps resend ${short}`), ...tellCloses);
      // With no code and no app found, the tool can't tell whether the app is on, so it says so.
      else if (one.next === undefined && one.app === undefined) lines.push(`Tell ${short}${where} hasn't reached the app. If its app is off, turn it on first. Send it again${tellClose}:`, run(`apps resend ${short}`), ...tellCloses);
      else lines.push(`Tell ${short}${where} hasn't reached the app. Send it again${tellClose}:`, run(`apps resend ${short}`), ...tellCloses);
      continue;
    }
    const transaction = about(one);
    const aside = one.saleId === null ? 'which sets aside what waits on it' : 'which sets the transaction aside';
    const standing = one.program?.standing;
    // A program that pays another way, or a row gone some other way than a purge, makes Siren drop the ask on its own.
    if (one.program !== undefined && (standing === 'moved' || standing === 'deleted')) {
      const why = standing === 'moved' ? 'pays another way now' : 'is deleted';
      if (one.closable === false) lines.push(`Ask ${short}${transaction} waits on program ${one.program.id}, which ${why}, so Siren drops it within five minutes.`);
      else lines.push(`Ask ${short}${transaction} waits on program ${one.program.id}, which ${why}, so Siren drops it within five minutes. Close it now, ${aside}:`, close);
      continue;
    }
    // Review round 12: from PR 1188's b01ac33a3c each listed request carries `next`, Siren's code for how a person clears
    // it, so the lines follow that code and the guard, the request's refusal and Siren's message agree. Without a code,
    // from an older Siren, the lines below read it from the request and its program.
    const fromCode = one.next === undefined || (one.kind !== undefined && ANSWER_ONLY.includes(one.kind)) ? undefined : codeLines(one, one.next, short, transaction, aside, close, run, command);
    if (fromCode !== undefined) {
      lines.push(...fromCode);
      continue;
    }
    // Without a code Siren's word on the close still holds: where it takes none, the lines below drop it.
    if (one.closable === false) {
      const ask = clearingLines([{ ...one, closable: undefined }], 1, command, appKey);
      lines.push(...ask.filter((line) => line !== close && !line.startsWith('Or close it')).map((line) => line.replace(/, or close it, which [^:]*:$/, ':').replace(/ Close it to clear it now, which [^:]*:$/, '').replace(/ Close it, which [^,]*, or wait for the app:$/, ' Wait for the app.')));
      continue;
    }
    if (one.program !== undefined && (standing === 'trashed' || standing === 'inactive')) {
      // Review round 12, R12-2: the program's steps come first, as every view gives them, and the close, which gives up
      // the transaction, is the other way.
      const why = standing === 'trashed' ? 'is in the trash' : 'is off';
      // The code its refusal would give, from the ask's status. An ask that holds an answer is sent again to apply it.
      const next = one.holdsAnswer === true ? (standing === 'trashed' ? AppRequestNext.RestoreTurnOnResend : AppRequestNext.TurnOnResend) : nextFor(standing, one.status ?? 'needs_attention');
      lines.push(`Ask ${short}${transaction} waits on program ${one.program.id}, which ${why}, so Siren ${one.holdsAnswer === true ? "keeps the answer it holds and doesn't apply it yet" : 'takes no answer for it yet'}. ${nextSays(next, one.holdsAnswer === true).replace(/\.$/, ':')}`);
      for (const step of nextSteps(next, one.program.id, short, command, one.app?.key, one.holdsAnswer === true)) lines.push(step.command === undefined ? `  ${step.words}` : run(step.command, false));
      lines.push(`Or close it, which can't be undone and ${aside.replace(/^which /, '')}:`, close);
      continue;
    }
    if (one.holdsAnswer === true && (one.status === 'answered' || one.status === 'applying')) {
      lines.push(`Siren is applying the answer to ask ${short}${transaction}, which ends it.`);
      continue;
    }
    if (one.holdsAnswer === true) {
      lines.push(...heldSendLines(one, short, transaction, run, command));
      continue;
    }
    if (one.kind !== undefined && ANSWER_ONLY.includes(one.kind)) {
      lines.push(`Ask ${short} is a payout's, which Siren can't close. Answer it by hand with what the app did, as this shows:`, run(`apps requests ${short}`));
      continue;
    }
    // Review round 12, R12-n1: Siren may pay a grouped program's transaction at another program in the group, and refuses every
    // answer while that one is off. Without Siren's code the tool can't tell whether it is, so it offers the close alone.
    if (one.program !== undefined && standing === 'grouped') {
      lines.push(`Ask ${short}${transaction}: ${groupedWords(one.program.id, one.program.where).replace('this transaction', 'the transaction').replace('this ask', 'it')} Close it to clear it now, which can't be undone and ${aside.replace(/^which /, '')}:`, close);
      continue;
    }
    if (one.status === 'needs_attention') {
      // Only an incentive ask takes an answer that needs no values of its own (review round 5, C5-4).
      if (one.kind === 'incentiveType') lines.push(`Ask ${short}${transaction} needs you. Answer it, here with no obligation, or close it, ${aside}:`, run(`apps answer ${short} --body '{"outcome":"none"}'`), close);
      else lines.push(`Ask ${short}${transaction} needs you. Answer it by hand, as this shows, or close it, ${aside}:`, run(`apps requests ${short}`), close);
      continue;
    }
    if (one.status === undefined) {
      lines.push(`Ask ${short}${transaction} is open. Answer it if it needs you, as this shows, or close it, ${aside}:`, run(`apps requests ${short}`), close);
      continue;
    }
    lines.push(`Ask ${short}${transaction} waits for the app's answer. Close it, ${aside}, or wait for the app:`, close);
  }
  const rest = Math.max(0, count - Math.min(requests.length, SHOWN_REQUESTS));
  // Review round 13, R13-n3: the list of the one app the requests are to finds the rest faster than every app's list.
  const listing = appKey === undefined ? 'apps requests --all' : `apps requests --app ${appKey}`;
  if (rest > 0) lines.push(`${rest} more ${rest === 1 ? 'request waits' : 'requests wait'}, which ${unbroken(command(listing))} lists.`);
  return lines;
}

/** True for an ask whose lines restore its own program from the trash: by Siren's restore code, or with no code, by its standing. */
function restoresProgram(one: OpenRequest): boolean {
  if (one.mode === 'tell' || one.program?.standing !== 'trashed') return false;
  return one.next === undefined || one.next.startsWith('restore_');
}

/** `1 app request is`, `3 app requests are`. */
export function requestsAre(count: number): string {
  return count === 1 ? '1 app request is' : `${count} app requests are`;
}

/**
 * The refusal for a change Siren turned down because open requests wait on
 * what it would remove: Siren's message, then the line that clears each
 * request, then the command to run again. `again` is that command, or
 * undefined for words that say to run it again.
 */
/**
 * Siren's strand guard refusal, with the lines that clear each request and the command to run again. `purges` names the
 * program the command deletes for good, when it does.
 */
export async function waitingRefusal(run: Pick<CommandContext, 'siren' | 'command'>, error: SirenError, waiting: Waiting, again?: string, purges?: number): Promise<CliRefusal> {
  const read = await readWaiting(run, waiting).catch(() => waiting.requests.map((one) => ({ ...one }) as OpenRequest));
  const said = clean(error.message.replace(/^Siren: /, '')).trim();
  const headline = said === '' ? `Siren refused it, since ${requestsAre(waiting.count)} still open.` : /[.!?]$/.test(said) ? said : `${said}.`;
  const steps = clearingLines(read, waiting.count, (words) => run.command(words));
  const why = `Nothing changed. Clear ${waiting.count === 1 ? 'it' : 'each one'} first:`;
  // Review round 12, R12-n2: past the lines shown, the run again waits for the rest too.
  const rest = Math.max(0, waiting.count - Math.min(read.length, SHOWN_REQUESTS));
  const once = rest === 0 ? 'Then run' : `Once ${rest === 1 ? 'that one is' : `those ${rest} are`} cleared too, run`;
  // Review round 13, R13-1: a purge's lines may restore the program it deletes, and the delete of a restored program
  // only moves it back to the trash, so a note says to run the delete twice then. Siren's context gives no reason that
  // names a purge, so the command says which program it deletes for good.
  const restores = purges !== undefined && read.some((one) => restoresProgram(one) && one.program!.id === purges);
  // It comes before the command, so it is read before the command runs.
  const shown = !restores ? steps : [...steps, `If you restore program ${purges}, run the delete below twice: the first run moves it back to the trash, and the second deletes it for good.`];
  if (again === undefined) return new CliRefusal(headline, { why, steps: shown, fixText: `${once} the command again.` });
  return new CliRefusal(headline, { why, steps: shown, fixLead: once, fix: again, fixWords: 'again' });
}
