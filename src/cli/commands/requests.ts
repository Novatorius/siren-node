import { moneyText } from '../money';
import { readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { AppErrorCode, AppRequestNext, BadRequestError, ConflictError, ErrorCode, NotFoundError, SirenError, ValidationError, appErrorCode } from '../../errors';
import type { App, AppAnswer, AppRequestDetail, AppRequestListParams, AppRequestRecord } from '../../record-types';
import { MAX_APP_ANSWER_BYTES } from '../../resources/apps';
import { appKeyArgument, appKeyInFolder, orgNamed } from './apply';
import { APP_FILE_NAME } from '../app-file';
import { appIncentiveRef, askStanding, askStandingWords, cantPay, dropsAsk, groupedHeldAnswerWords, heldByPhrase, holdsHeldAnswer, groupedWhere, nextFor, nextOf, nextSays, nextSteps, programSteps } from '../feature-picks';
import type { AskStanding, GroupedWhere, Step } from '../feature-picks';
import { kindLabel, kindName } from '../app-kinds';
import { KNOWN_REFUSAL_CODES as KNOWN_CODES, unknownCodeWords } from '../refusal-fields';
import { contextOf } from '../context';
import { fieldProblems } from '../validation';
import type { CommandContext, CommandInput } from '../context';
import { clean, styleFor, unbroken, visibleLength, wrapWords } from '../style';
import { isoTime, withIsoTimes } from '../times';
import type { Style } from '../style';
import { CliRefusal, CliUsageError, hostName } from '../targets';

/*
 * `siren apps requests`, `answer` and `resend`: what Siren sent the
 * organization's apps and what came back. Contract:
 * docs/architecture/apps-cli.md, "The commands".
 */

/** How long `--follow` waits between reads, in milliseconds. */
const FOLLOW_EVERY_MS = 2000;

/** A request id: `apr_` and 32 lowercase hex characters. */
const REQUEST_ID = /^apr_[0-9a-f]{32}$/;

/** A request id or its start, as git takes a commit's: at least 4 hex characters after any `apr_`, which every id shares. */
const REQUEST_PREFIX = /^(?:apr_)?[0-9a-f]{4,32}$/;

/** How many characters of a request id the tool shows, and every command takes. */
const SHORT_ID = 8;

/** The most pages of 100 the attention list reads, so a broken cursor can't loop. */
const ATTENTION_PAGES = 10;

/**
 * Every request that needs attention, in `scope`, newest first. Siren pages
 * this list with limit and before from pkt/apps-attention-paging, so it reads
 * pages of 100 until one holds fewer. An older Siren ignores both and
 * answers its newest 50, which ends the loop after one call.
 */
async function attentionRows(siren: ReturnType<CommandContext['siren']>, scope: AppRequestListParams): Promise<AppRequestRecord[]> {
  const rows: AppRequestRecord[] = [];
  let before: string | undefined;
  for (let page = 0; page < ATTENTION_PAGES; page++) {
    const some = await siren.apps.requests.list({ ...scope, status: 'needs_attention', limit: PAGE_SIZE, ...(before === undefined ? {} : { before }) });
    rows.push(...some);
    if (some.length < PAGE_SIZE) break;
    before = some.at(-1)!.id;
  }
  return rows;
}

/**
 * The open asks the app still owes, `pending` or `sent`, whose program is in
 * the trash or off (review round 11, R11-1 and R11-2). Siren refuses every
 * answer to such an ask, the app's included, and every resend, until the
 * program is back on (PR 1188, f639f0922a), so the attention list holds them
 * beside the ones Siren gives a person. One page of each status is read,
 * and each program once. A read that fails adds none.
 */
async function stuckAsks(run: CommandContext, scope: AppRequestListParams): Promise<AppRequestRecord[]> {
  const siren = run.siren();
  try {
    const pages = await Promise.all(['pending', 'sent'].map((status) => siren.apps.requests.list({ ...scope, status: status as 'pending' | 'sent', limit: PAGE_SIZE })));
    const asks = pages.flat().filter((row) => row.kind === 'incentiveType' && row.mode !== 'tell');
    if (asks.length === 0) return [];
    const standings = await askStandingsOf(run, asks);
    return asks.filter((row) => cantPay(standings.get(row.id)?.standing));
  } catch {
    return [];
  }
}

/** A page of the request lists, the most Siren answers (ListAppRequests::MAX_LIMIT). */
const PAGE_SIZE = 100;

/** The most rows a terminal list shows, the newest. Piped and --json, the list is whole. */
const TERMINAL_ROWS = 20;


/** A whole request id's length: `apr_` and 32 hex characters. */
const APP_REQUEST_ID_LENGTH = 36;

/**
 * The request id or the start of one that a command line names, or
 * `CliUsageError` in the tool's words, so the command answers 2 and sends
 * nothing. {@link requestIdFor} finds the whole id for a start.
 */
export function requestIdArgument(id: string): string {
  const lower = id.toLowerCase();
  if (!REQUEST_PREFIX.test(lower)) {
    throw new CliUsageError(`${JSON.stringify(id)} isn't a request id. Request ids look like apr_ec16a240198d5bc956c9a55c01103dd4. Its first 4 or more characters after apr_ will do.`);
  }
  return lower;
}

/** A request's id as the list shows it: the first {@link SHORT_ID} hex characters. */
export function shortId(id: string): string {
  return id.replace(/^apr_/, '').slice(0, SHORT_ID);
}

/** The most matches Siren answers for `idPrefix` (ListAppRequests::PREFIX_LIMIT): two tell one from several. */
const PREFIX_LIMIT = 2;

/**
 * The ids of the requests that start with `start`, from one
 * `GET /apps/requests?idPrefix=` call, at most {@link PREFIX_LIMIT}. It
 * answers `undefined` for a Siren that doesn't read `idPrefix`, one from
 * before feat/apps 76d5bbdf83: it refuses the param with 400 or 422, or
 * ignores it and answers its latest requests, more than two or any that
 * don't start with `start`. Two or fewer that all match from such a Siren
 * are every request it holds, so they are the answer either way.
 */
async function requestsStartingWith(run: Pick<CommandContext, 'siren'>, start: string): Promise<string[] | undefined> {
  let rows: AppRequestRecord[];
  try {
    rows = await run.siren().apps.requests.list({ idPrefix: `apr_${start}` });
  } catch (error) {
    if (error instanceof BadRequestError || error instanceof ValidationError) return undefined;
    throw error;
  }
  if (rows.length > PREFIX_LIMIT || rows.some((row) => !row.id.startsWith(`apr_${start}`))) return undefined;
  return rows.map((row) => row.id);
}

/**
 * The whole id for `typed`, a whole id or its start. A start takes one
 * call, {@link requestsStartingWith}: one match is the request, none or
 * two are refused, and two are listed with "and maybe more", since Siren
 * answers two at most. A Siren that can't find a request by the start of
 * its id gets a refusal that asks for the whole id, which its list prints.
 */
async function requestIdFor(run: CommandContext, typed: string, org: string): Promise<string> {
  if (REQUEST_ID.test(typed)) return typed;
  const start = typed.replace(/^apr_/, '');
  const ids = await requestsStartingWith(run, start);
  if (ids === undefined) {
    throw new CliRefusal(`${hostName(run.target.baseUrl)} can't find a request by the start of its id.`, {
      why: 'Siren finds one that way from feat/apps 76d5bbdf83, and this one is older.',
      fixText: `Give the whole id, apr_ and 32 characters, which ${run.command('apps requests')} prints.`,
    });
  }
  if (ids.length > 1) {
    throw new CliRefusal(`${start} starts more than one request.`, {
      why: `It starts ${ids.map((id) => shortIdOf(id, start)).join(', ')} and maybe more, so nothing was sent.`,
      fixText: 'Give more of the id.',
    });
  }
  if (ids.length === 0) {
    throw new CliRefusal(`${org} has no request that starts with ${start}.`, { why: 'Siren found none, so nothing was sent.', fix: run.command('apps requests'), fixWords: 'to list the latest' });
  }
  return ids[0]!;
}

/** How a command prints a request id: short, or whole on a Siren that can't find a request by its start. */
export type IdLabel = (id: string) => string;

export const whole: IdLabel = (id) => id;

/**
 * How to print request ids against this Siren: {@link shortId} when one
 * `idPrefix` call for `sample`'s short id finds it, and whole ids when it
 * can't, so the tool never prints a short id that no command could find.
 * A start the person typed was found that way already, so it costs no call.
 */
export async function idLabelFor(run: Pick<CommandContext, 'siren'>, sample: string, typed?: string): Promise<IdLabel> {
  if (typed !== undefined && !REQUEST_ID.test(typed)) return shortId;
  const ids = await requestsStartingWith(run, shortId(sample)).catch(() => undefined);
  return ids?.length === 1 && ids[0] === sample ? shortId : whole;
}

/**
 * {@link idLabelFor} asked once per run, at the first request id, for a
 * command that prints ids as they come, such as `listen` and `logs tail`.
 * Every later id takes the same answer, so a run costs Siren one
 * `idPrefix` call at most.
 */
export function idLabeller(run: Pick<CommandContext, 'siren'>): (sample: string) => Promise<IdLabel> {
  let label: Promise<IdLabel> | undefined;
  return (sample) => (label ??= idLabelFor(run, sample).catch(() => whole));
}

/** Enough of `id` to tell it from the others that start with `start`. */
function shortIdOf(id: string, start: string): string {
  return id.replace(/^apr_/, '').slice(0, Math.max(start.length + 4, SHORT_ID));
}

/** One column of the requests table: its header, the most characters a cell takes, and its cell. */
interface Column {
  header: string;
  cap: number;
  cell: (row: AppRequestRecord) => string;
}

/**
 * `siren apps requests`: the latest requests, newest first, as a table, for
 * every app or the one `--app` names, and only those that need attention
 * with `--attention`, where the last column says why. In a terminal it
 * leaves out the sends, then the app, then what a request is about, until
 * the table fits. `--json` prints the rows Siren sent. `--follow` reads
 * again every 2 seconds and prints each new request or status change once,
 * until Ctrl-C, which ends it with exit code 130. Before each poll after
 * the first it reads the target's edition again, so a target that changed
 * edition stops the run with exit code 1 before the session is sent there.
 * With a request id or its start it shows that one request instead.
 */
export async function appsRequests(input: CommandInput): Promise<number> {
  const id = input.args[0];
  const { values } = input;
  if (id !== undefined) {
    if (values.app !== undefined || values.all === true || values.attention === true || values.follow === true) {
      const flag = values.app !== undefined ? '--app' : values.all === true ? '--all' : values.attention === true ? '--attention' : '--follow';
      throw new CliUsageError(`${flag} doesn't go with a request id, which shows that one request.`);
    }
    return showRequest(input, id);
  }

  const run = contextOf(input);
  const { io } = input;
  const json = values.json === true;
  const attention = values.attention === true;
  if (values.all === true && values.app !== undefined) throw new CliUsageError('--all lists every app, so it doesn\'t go with --app.');
  // CLI pass 3, should-fix 7: in an app's folder the list is that app's, unless --all asks for every app.
  const fromFile = values.app === undefined && values.all !== true ? await appKeyInFolder(run.appFilePath) : undefined;
  const appKey = typeof values.app === 'string' ? appKeyArgument(values.app) : fromFile;
  const session = await run.signedIn();
  const org = orgNamed(session);
  const siren = run.siren();
  const out = styleFor(io, 'stdout', values);
  const appsById = new Map<number, App>();
  const appOf = async (row: AppRequestRecord): Promise<App | undefined> => {
    if (!appsById.has(row.appId)) for (const app of await siren.apps.list()) appsById.set(app.id, app);
    return appsById.get(row.appId);
  };

  /** What `apps list` counts as needing attention, and how many of those the last read found, for {@link unlisted}. */
  let attentionFound = 0;
  let listedApp: App | undefined;
  const read = async (): Promise<AppRequestRecord[]> => {
    // The apps come first, once, for the APP column, --app and the counts.
    if (appsById.size === 0) for (const app of await siren.apps.list()) appsById.set(app.id, app);
    listedApp = appKey === undefined ? undefined : appNamed(appKey);
    // Siren keeps the list to one app with appId (pass 3 re-check, must-fix 1). Filtering here missed an app's
    // requests whenever the organization's newest 50 were another app's.
    const scope: AppRequestListParams = listedApp === undefined ? {} : { appId: listedApp.id };
    const rows = attention ? [] : [...(await siren.apps.requests.list(scope))];
    // The plain list is the latest 50. Every request that needs attention joins it, however old,
    // so an app's list never says it has none while `apps list` counts one.
    const needing = await attentionRows(siren, scope);
    attentionFound = needing.length;
    const held = new Set(rows.map((row) => row.id));
    rows.push(...needing.filter((row) => !held.has(row.id)));
    // Review round 11, R11-1 and R11-2: an ask the app still owes waits on the person too once its program can't pay,
    // since Siren then takes no answer for it, the app's included, until the program is back on.
    // Only an app that pays through an incentive structure has such asks, and --follow watches state changes alone.
    const pays = [...appsById.values()].some((app) => (listedApp === undefined || app.id === listedApp.id) && app.features.some((item) => item.kind === 'incentiveType'));
    if (attention && pays && values.follow !== true) for (const row of await stuckAsks(run, scope)) if (!rows.some((one) => one.id === row.id)) rows.push(row);
    rows.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
    return rows;
  };
  const appNamed = (key: string): App => {
    const app = [...appsById.values()].find((candidate) => candidate.key === key);
    if (app === undefined && fromFile !== undefined) {
      // Review round 8, C8-n7: the app may be one that was deleted, whose requests --all still lists.
      throw new CliRefusal(`${clean(session.orgName)} has no app ${appKey}.`, {
        why: `${basename(run.appFilePath)} names it, and Siren holds no app by that key. It isn't made yet, or it was deleted.`,
        fix: run.command('apps apply'),
        fixWords: 'to make it',
        note: `${run.command('apps requests --all')} lists every app's requests, a deleted app's too.`,
      });
    }
    if (app === undefined) throw new CliRefusal(`${clean(session.orgName)} has no app ${appKey}.`, { why: '--app names it.', fix: run.command('apps list'), fixWords: 'to list the apps' });
    return app;
  };
  /**
   * The warning when Siren counts more requests that need attention than
   * the list found, as an older Siren's attention list stops at its newest
   * 50, with the app list that shows the rest. Undefined when none is missing.
   */
  const unlisted = (): string[] => {
    const counted = listedApp?.needsAttention ?? [...appsById.values()].reduce((sum, app) => sum + (app.needsAttention ?? 0), 0);
    if (counted <= attentionFound) return [];
    const lines = [out.warning(`Siren counts ${counted} that ${counted === 1 ? 'needs' : 'need'} you, and this list holds ${attentionFound === 0 ? 'none' : attentionFound}.`)];
    if (listedApp === undefined) {
      // The app with the fewest, which a busier app's requests most likely crowded out.
      const quiet = [...appsById.values()].filter((app) => (app.needsAttention ?? 0) > 0).sort((a, b) => a.needsAttention - b.needsAttention)[0];
      if (quiet !== undefined) lines.push(out.next(`${out.command(run.command(`apps requests --app ${quiet.key} --attention`))} lists one app's.`));
    }
    return lines;
  };

  const zone = io.env.TZ;
  /** What the sends of an open ask whose latest try failed came to, read from the request itself (review round 6, C6-2). */
  const reaches = new Map<string, SendReach>();
  /** Where each open incentive ask stands by its program (review round 9, C9-1 and C9-2). */
  let standings = new Map<string, { program: number; standing: AskStanding; where?: GroupedWhere }>();
  /** The tool's own words for an ask whose program no longer pays through its app, in place of Siren's reason. */
  const standingWhy = (row: AppRequestRecord) => {
    const one = standings.get(row.id);
    return one === undefined ? undefined : askStandingWords(one.program, one.standing, row.status, one.where, holdsHeldAnswer(row));
  };
  // Short ids until a lookup shows this Siren can't find one, then whole ones.
  let label: IdLabel = shortId;
  const columns: Column[] = [
    { header: 'ID', cap: SHORT_ID, cell: (row) => out.dim(label(row.id)) },
    { header: 'WHEN', cap: out.rich ? 12 : 25, cell: (row) => when(row.createdAt, zone, out) },
    // One app's list leaves out APP, since every row is that app's.
    ...(appKey === undefined ? [{ header: 'APP', cap: 18, cell: (row: AppRequestRecord) => clean(appsById.get(row.appId)?.key ?? `app ${row.appId}`) }] : []),
    // Review round 3, C3-n10: the feature's key, so two features of one kind read apart, and a transaction as the Apps screen titles it.
    { header: 'FEATURE', cap: 18, cell: (row) => clean(appsById.get(row.appId)?.features.find((item) => item.ref === row.feature)?.key ?? row.feature ?? kindName(row.kind)) },
    { header: 'ABOUT', cap: 16, cell: (row) => (row.subject ? clean(subjectWords(row.subject)) : '') },
    { header: 'SENDS', cap: 5, cell: (row) => String(row.sendCount) },
    attention
      ? {
          header: 'WHY',
          cap: Number.POSITIVE_INFINITY,
          cell: (row) => {
            const why = standingWhy(row) ?? goneWords(appsById.get(row.appId), row) ?? heldWords(row);
            return why !== undefined ? out.amber(why) : row.lastError ? out.red(clean(row.lastError)) : out.amber('No answer');
          },
        }
      : { header: 'STATE', cap: 17, cell: (row) => stateCell(out, row, reaches.get(row.id), standings.get(row.id)?.standing) },
  ];
  const width = out.rich ? out.width : Number.POSITIVE_INFINITY;

  if (values.follow !== true) {
    const rows = await read();
    // Newest first, as every other list prints (review round 1, C26). --follow keeps the order they came in.
    const newestFirst = [...rows].reverse();
    if (json) {
      // Every list's --json puts its rows under items, as the record lists do (test agents, round 4).
      run.print(JSON.stringify({ items: withIsoTimes(newestFirst) }, null, 2));
      return 0;
    }
    const missing = unlisted();
    if (rows.length === 0 && missing.length > 0) {
      for (const line of missing) run.aside(out, line);
      return 0;
    }
    if (rows.length === 0) {
      if (appKey !== undefined) {
        run.aside(out, attention ? `No request of ${appKey} needs you.` : `No requests for ${appKey} yet.`);
        run.hint(out, `${out.command(run.command(`apps requests --app ${appKey} --follow`))} watches for them.`);
      } else run.aside(out, attention ? `Nothing needs you in ${org}.` : `No requests in ${org} yet.`);
      return 0;
    }
    label = await idLabelFor(run, rows.at(-1)!.id);
    if (label === whole) columns[0]!.cap = APP_REQUEST_ID_LENGTH;
    // A terminal shows the newest TERMINAL_ROWS. Piped and --json, the list is whole.
    const listed = out.rich ? newestFirst.slice(0, TERMINAL_ROWS) : newestFirst;
    standings = await askStandingsOf(run, listed.slice(0, TERMINAL_ROWS));
    // Review round 9, C9-1: an ask Siren drops needs no one, so the attention count leaves it out and says so.
    const dropping = attention ? listed.filter((row) => ['moved', 'deleted'].includes(standings.get(row.id)?.standing ?? '')).length : 0;
    const needing = rows.length - dropping;
    const counted = (n: number) => `${n} ${n === 1 ? 'request' : 'requests'}${appKey === undefined ? '' : ` for ${appKey}`}`;
    if (!attention) run.aside(out, `${out.bold(counted(rows.length))} in ${org}`);
    else if (dropping === 0) run.aside(out, `${out.bold(counted(rows.length))} ${out.amber(rows.length === 1 ? 'needs you' : 'need you')} in ${org}`);
    // The longer headlines wrap at the terminal's width.
    else if (needing === 0) run.aside(out, out.wrap('', `Siren drops ${dropping === 1 ? 'the' : `the ${dropping}`} ${out.bold(counted(dropping).replace(/^\d+ /, ''))} in ${org}, and none needs you`, ''));
    else run.aside(out, out.wrap('', `${out.bold(counted(needing))} ${out.amber(needing === 1 ? 'needs you' : 'need you')} in ${org}, and Siren drops ${dropping} more`, ''));
    if (out.rich) run.print('');
    // Review round 6, C6-2, and round 7: an open request's word comes from its sends, which only the request read
    // whole lists. An ask Siren sent reads "waiting" only once a send reached the app, so its sends are read. A tell
    // whose latest try failed is read too, so it says "send failed" in the list, the view and explain alike.
    await Promise.all(
      listed
        .filter(needsSends)
        .slice(0, TERMINAL_ROWS)
        .map(async (row) => {
          const reach = sendReach((await siren.apps.requests.retrieve(row.id).catch(() => undefined))?.attempts);
          if (reach !== undefined) reaches.set(row.id, reach);
        }),
    );
    const shown = fitting(columns, listed, width, false);
    for (const line of out.table(shown.map((column) => column.header), listed.map((row) => shown.map((column) => column.cell(row))), width)) run.print(line);
    const newest = label(rows.at(-1)!.id);
    if (out.rich) run.print('');
    const hidden = rows.length - listed.length;
    if (hidden > 0) run.aside(out, out.dim(`${hidden} older ${hidden === 1 ? 'request is' : 'requests are'} not shown. --json prints them all.`));
    const one = out.command(unbroken(run.command(`apps requests ${newest}`)));
    // Review round 5, C5-4: each command on its own line.
    run.hint(out, `${one} shows ${attention ? 'it' : 'one'}.`);
    const newestApp = appsById.get(rows.at(-1)!.appId);
    const resend = `${out.command(unbroken(run.command(`apps resend ${newest}`)))} ${rows.at(-1)!.sendCount === 0 ? 'sends it' : 'sends it again'}`;
    // Review round 8, C8-n3: Siren refuses to send an ask whose feature is archived, so the tip brings the feature back first.
    const archived = newestApp?.features.find((item) => item.ref === rows.at(-1)!.feature && item.status === 'archived');
    // Review round 9, C9-1 and C9-2: an ask whose program no longer pays through the app earns nothing, so no resend is offered.
    const newestStanding = ((standing) => (standing === 'pays' ? undefined : standing))(standings.get(rows.at(-1)!.id)?.standing);
    // Review round 10, C10-1: Siren can't send a request whose feature it deleted, so the tip closes it.
    const gone = attention && featureGone(newestApp, rows.at(-1)!);
    const offered = attention && newestStanding === undefined && !gone;
    // Review round 10, C10-2, and round 11, R11-1 and R11-2: Siren takes no answer while the program is in the trash or
    // off, so the tip brings it back, then answers only an ask that needs a person, as Siren's next code says.
    if (attention && cantPay(newestStanding)) {
      const next = nextFor(newestStanding, rows.at(-1)!.status, holdsHeldAnswer(rows.at(-1)!));
      for (const step of nextSteps(next, standings.get(rows.at(-1)!.id)!.program, newest, (words) => run.command(words), undefined, holdsHeldAnswer(rows.at(-1)!))) run.hint(out, stepLine(out, step));
    }
    if (attention && newestStanding === 'grouped' && holdsHeldAnswer(rows.at(-1)!)) run.hint(out, `${out.command(unbroken(run.command(`apps resend ${newest}`)))} applies the answer it holds now, or its refusal names the program to turn on.`);
    if (gone && sirenCloses(rows.at(-1)!)) run.hint(out, `${out.command(unbroken(run.command(`apps close ${newest} --yes`)))} closes it.`);
    if (offered && newestApp?.status === 'active' && archived !== undefined) {
      run.hint(out, `${out.command(unbroken(run.command('apps apply')))} brings back ${clean(archived.key)} once ${APP_FILE_NAME} names it again.`);
      run.hint(out, `Then ${resend}.`);
    } else if (offered && newestApp?.status === 'active') run.hint(out, `${resend}.`);
    if (fromFile !== undefined) run.hint(out, `${out.command(run.command('apps requests --all'))} lists every app's.`);
    if (missing.length > 0) run.aside(out, ['', ...missing].join('\n'));
    return 0;
  }

  const seen = new Map<string, string>();
  let header = false;
  // While following, Ctrl-C aborts the signal and the loop ends with 130.
  const following = () => undefined;
  io.signal?.addEventListener('abort', following);
  if (!json) {
    // Pass 3 re-check, must-fix 2: wrapped at a word in a terminal, with Ctrl-C on a line of its own.
    const err = styleFor(io, 'stderr', values);
    const watching = `Watching ${appKey === undefined ? '' : `${appKey} in `}${org}.`;
    io.stderr(err.rich ? `${err.dim(err.wrap('', watching))}\n${err.dim('› Ctrl-C stops.')}\n` : `${watching} Ctrl-C stops.\n`);
  }
  let shown: Column[] = [];
  try {
    for (let poll = 1; ; poll += 1) {
      if (poll > 1) await run.recheckEdition();
      for (const row of await read()) {
        // Review round 6, C6-2: a failed try changes the row's state word, so it prints again.
        const now = `${row.status}${sendFailed(row) ? ' failed' : ''}`;
        if (seen.get(row.id) === now) continue;
        seen.set(row.id, now);
        if (json) {
          run.print(JSON.stringify(withIsoTimes(row)));
          continue;
        }
        await appOf(row);
        if (!header) {
          label = await idLabelFor(run, row.id);
          if (label === whole) columns[0]!.cap = APP_REQUEST_ID_LENGTH;
          shown = fitting(columns, [], width, true);
          run.print(out.dim(padded(shown.map((column) => column.header), shown)));
          header = true;
        }
        run.print(padded(shown.map((column) => column.cell(row)), shown));
      }
      if (io.signal?.aborted) return 130;
      await io.sleep(FOLLOW_EVERY_MS);
      if (io.signal?.aborted) return 130;
    }
  } finally {
    io.signal?.removeEventListener('abort', following);
  }
}

/**
 * The columns that fit `width`: it leaves out the sends, then the app,
 * then what a request is about, until the widest row fits. A last column
 * of free text, the WHY, counts as 16 characters, since the table wraps it
 * under itself. No cell is cut. `fixed` measures each column at its cap,
 * for a table printed a row at a time.
 */
function fitting(columns: readonly Column[], rows: readonly AppRequestRecord[], width: number, fixed: boolean): Column[] {
  let shown = [...columns];
  const measure = (column: Column) => {
    const last = column === shown.at(-1);
    if (last && column.cap === Number.POSITIVE_INFINITY) return 16;
    if (fixed) return Math.max(column.header.length, column.cap);
    return Math.max(column.header.length, ...rows.map((row) => visibleLength(column.cell(row))));
  };
  const total = () => shown.reduce((sum, column) => sum + measure(column), 0) + 2 * (shown.length - 1);
  // ABOUT goes before APP, which says whose each request is (CLI pass 3, should-fix 7).
  for (const header of ['SENDS', 'ABOUT', 'APP']) {
    if (total() <= width) break;
    shown = shown.filter((column) => column.header !== header);
  }
  return shown;
}

/** `cells` padded to each column's cap, for `--follow`, which prints one row at a time. */
function padded(cells: readonly string[], columns: readonly Column[]): string {
  return cells.map((cell, at) => (at === cells.length - 1 ? cell : `${cell}${' '.repeat(Math.max(Math.max(columns[at]!.cap, columns[at]!.header.length) - visibleLength(cell), 0))}`)).join('  ');
}

/**
 * What a request is about, as the Apps screen titles it: an ask about a
 * transaction's obligation, whose subject is `award <opportunity>:<program>:t<transaction>`,
 * is `transaction 7605`, and any other subject is its type and id (review round 3,
 * C3-n10).
 */
export function subjectWords(subject: { type: string; id: string | number }): string {
  // Every-command run, round 2, B35: PR 1250 names the subject obligation, where older Sirens named it award.
  const transaction = subject.type === 'award' || subject.type === 'reward' || subject.type === 'obligation' ? /^\d+:\d+:t(\d+)$/.exec(String(subject.id)) : null;
  return transaction === null ? `${subject.type} ${String(subject.id)}` : `transaction ${transaction[1]}`;
}

/** A program as an ask's views read it, for where the ask stands (review round 9, C9-1 and C9-2). */
export interface AskProgramRead {
  id?: unknown;
  name?: unknown;
  status?: unknown;
  incentiveType?: unknown;
  programGroupId?: unknown;
}

/**
 * Each program by id, read once with the fields that say where an ask
 * about its transactions stands, and null for one Siren answers 404 for. A read
 * that fails for another reason leaves its id out, so no view guesses.
 */
export async function askProgramsOf(run: Pick<CommandContext, 'siren'>, ids: Iterable<number>): Promise<Map<number, AskProgramRead | null>> {
  const siren = run.siren();
  const found = new Map<number, AskProgramRead | null>();
  await Promise.all(
    [...new Set(ids)]
      .filter((id) => Number.isInteger(id) && id > 0)
      .slice(0, 20)
      .map(async (id) => {
        try {
          found.set(id, (await siren.programs.retrieve(id, { fields: ['id', 'name', 'status', 'incentiveType', 'programGroupId'] })) as AskProgramRead);
        } catch (error) {
          if (error instanceof NotFoundError) found.set(id, null);
        }
      }),
  );
  return found;
}

/** The program an incentive ask is about, from its `award` subject, else from the data Siren sent with it. */
export function askProgramId(request: Pick<AppRequestRecord, 'kind' | 'subject'> & { data?: unknown }): number | undefined {
  if (request.kind !== 'incentiveType') return undefined;
  const fromSubject = awardTransaction(request.subject)?.program;
  if (fromSubject !== undefined) return fromSubject;
  const id = Number((request.data as { program?: { id?: unknown } } | undefined)?.program?.id);
  return Number.isInteger(id) && id > 0 ? id : undefined;
}

/** The transaction an ask about an obligation is for, from its `award` or `obligation` subject, or undefined for any other request. */
export function awardTransaction(subject: { type: string; id: string | number } | null | undefined): { opportunity: number; program: number; transaction: number } | undefined {
  const match = subject?.type === 'award' || subject?.type === 'reward' || subject?.type === 'obligation' ? /^(\d+):(\d+):t(\d+)$/.exec(String(subject.id)) : null;
  return match === null || match === undefined ? undefined : { opportunity: Number(match[1]), program: Number(match[2]), transaction: Number(match[3]) };
}

/**
 * What a request's sends came to, from the `attempts` Siren lists on one
 * request, newest first (review round 6, C6-2). `delivered` once any send
 * reached the app, `failed` when no send did and at least one try failed,
 * and `untried` before any try ended. `error` is the newest failed try's
 * error, and only while no later send reached the app, so a send the app
 * took after it clears it (review round 7, C7-1). `nextTryAt` is when Siren
 * tries the newest failed send again. Undefined when Siren gave no list, as
 * an older Siren does.
 */
export interface SendReach {
  reach: 'delivered' | 'failed' | 'untried';
  error: string | null;
  nextTryAt: string | null;
}

export function sendReach(attempts: unknown): SendReach | undefined {
  if (!Array.isArray(attempts)) return undefined;
  const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : null);
  // Newest first by send number, as Siren lists them, whatever order they came in.
  const tries = attempts
    .filter((one): one is Record<string, unknown> => typeof one === 'object' && one !== null)
    .map((one, at) => ({ one, at, send: typeof one.send === 'number' ? one.send : Number.NaN }))
    .sort((a, b) => (Number.isNaN(a.send) || Number.isNaN(b.send) ? a.at - b.at : b.send - a.send))
    .map(({ one }) => one);
  const reached = (one: Record<string, unknown>) => one.status === 'delivered' || text(one.deliveredAt) !== null;
  const failed = tries.filter((one) => one.status === 'failed');
  const delivered = tries.some(reached);
  // Review round 7, C7-1: a failed try's error says why the app lacks the request only until a later send reaches it.
  const newestReached = tries.findIndex(reached);
  const current = newestReached === -1 ? tries : tries.slice(0, newestReached);
  const error = current.filter((one) => one.status === 'failed').map((one) => text(one.error)).find((one) => one !== null) ?? null;
  const reach = delivered ? 'delivered' : failed.length > 0 ? 'failed' : 'untried';
  return { reach, error, nextTryAt: reach === 'failed' ? text(failed[0]?.nextTryAt) : null };
}

/**
 * Why a request is in its state now, in Siren's words, or null when its
 * state needs no reason (review round 7, C7-1). A request that needs a
 * person reads Siren's own reason, `lastError`, which Siren writes when it
 * gives the request to a person: the app was off, its feature archived, no
 * answer came, or its last send failed. A request whose sends failed reads
 * the newest failed try's error, which a later send that reached the app
 * clears, and Siren's `lastError` when its sends weren't read. Any other
 * state gives no reason, so an old send's error never reads as the reason
 * now.
 */
export function stateReason(row: Pick<AppRequestRecord, 'status' | 'lastError'>, reach?: SendReach): string | null {
  const note = typeof row.lastError === 'string' && row.lastError !== '' ? row.lastError : null;
  if (row.status === 'needs_attention') return note;
  if (sendFailed(row, reach)) return reach?.error ?? note;
  return null;
}

/**
 * Whether a listed request's word depends on sends the list doesn't hold:
 * an open ask Siren sent, which may be queued, delivered or failed, and an
 * open tell whose latest try failed. Siren clears `lastError` when a send
 * reaches the app, so a tell without one is still sending.
 */
export function needsSends(row: Pick<AppRequestRecord, 'status' | 'mode' | 'sendCount' | 'lastError'>): boolean {
  if (row.status !== 'pending' && row.status !== 'sent') return false;
  if (row.mode === 'tell') return sendFailed(row);
  return row.sendCount > 0 || sendFailed(row);
}

/**
 * Whether an open request's sends failed, from its sends when they were
 * read, else from the list's fields: Siren clears `lastError` when a send
 * reaches the app (FollowAppRequestDelivery), so an open request that holds
 * one failed its latest try. Only an open request counts, since a closed or
 * held one keeps its own note there.
 */
function sendFailed(row: Pick<AppRequestRecord, 'status' | 'lastError'>, reach?: SendReach): boolean {
  if (row.status !== 'pending' && row.status !== 'sent') return false;
  return reach !== undefined ? reach.reach === 'failed' : typeof row.lastError === 'string' && row.lastError !== '';
}

/**
 * A request's state in a word, as the list prints it, so every view of one
 * request says the same word (review round 3, C3-n10). `reach` is what its
 * sends came to, when they were read (review round 6, C6-2).
 */
export function requestStateWord(row: Pick<AppRequestRecord, 'status' | 'mode'> & Partial<Pick<AppRequestRecord, 'lastError' | 'sendCount'>>, reach?: SendReach, standing?: AskStanding): string {
  return stateOf({ cyan: (text: string) => text, amber: (text: string) => text, green: (text: string) => text, dim: (text: string) => text, red: (text: string) => text } as unknown as Style, row as AppRequestRecord, reach, standing)[1];
}

/**
 * True when the request's app is there and no longer holds the request's
 * feature (review round 10, C10-1). Siren deletes a post-conversion action
 * nothing selects even while it holds a tell for it, and then refuses to
 * send that tell again with 409 `app_request_not_resendable`, so only a
 * close ends it. Read from the app's features, never from Siren's words.
 */
export function featureGone(app: Pick<App, 'features'> | undefined, row: Pick<AppRequestRecord, 'feature'>): boolean {
  return app !== undefined && Array.isArray(app.features) && typeof row.feature === 'string' && row.feature !== '' && !app.features.some((item) => item.ref === row.feature);
}

/**
 * True for a request Siren's close takes (review round 13): an open tell, or an open ask that holds no answer and isn't
 * a payout's. Siren refuses to close an ask holding an answer, one whose answer it is applying, and a payout's ask.
 */
export function sirenCloses(row: Pick<AppRequestRecord, 'mode' | 'kind' | 'status'> & { answeredBy?: string | null }): boolean {
  if (!['pending', 'sent', 'delivered', 'needs_attention'].includes(row.status)) return false;
  return row.mode === 'tell' || ((row.answeredBy === null || row.answeredBy === undefined) && row.kind !== 'payoutMethod' && row.kind !== 'fulfillmentMethod');
}

/**
 * The tool's words for an ask that holds an answer once its program can pay again, or undefined for any other (review
 * round 15, R15-n1). Siren's `lastError` then still says the program is off, from when it held the answer, so the
 * tool's words for where it stands now lead. They come after the program's own words, which cover a program that can't
 * pay.
 */
function heldWords(row: Pick<AppRequestRecord, 'mode' | 'status' | 'answeredBy' | 'lastError'>): string | undefined {
  // Every-command run, B38: an answer Siren refused, such as one for an obligation pool that changed since it asked, keeps
  // Siren's reason, which only an answer parked for its program lacks.
  if (typeof row.lastError === 'string' && row.lastError !== '' && !heldByPhrase(row.lastError)) return undefined;
  return holdsHeldAnswer(row) ? "It holds an answer Siren hasn't applied yet. Siren applies it within a few minutes, or a send applies it now." : undefined;
}

/** The tool's words for a request whose feature its app no longer holds, or undefined for any other. */
function goneWords(app: Pick<App, 'features'> | undefined, row: Pick<AppRequestRecord, 'feature' | 'mode' | 'kind' | 'status' | 'answeredBy'>): string | undefined {
  // Review round 13: only where Siren's close takes the request is a close offered.
  if (!featureGone(app, row)) return undefined;
  return sirenCloses(row) ? "Its feature is gone from the app, so Siren can't send it again. Close it to clear it." : "Its feature is gone from the app, so Siren can't send it again.";
}

/** One step as a line: its command, styled, then its words, or the words alone. */
function stepLine(out: Style, step: Step): string {
  return step.command === undefined ? step.words : `${out.command(unbroken(step.command))} ${step.words}`;
}

/** The statuses of an ask Siren may still answer or drop, for where its program stands. */
const STANDING_STATUSES: readonly string[] = ['pending', 'sent', 'needs_attention'];

/**
 * Where each open incentive ask in `rows` stands by its program (review
 * round 9, C9-1 and C9-2), by request id, read with one program read each.
 * An ask whose program the tool couldn't read is left out.
 */
export async function askStandingsOf(run: Pick<CommandContext, 'siren'>, rows: ReadonlyArray<Pick<AppRequestRecord, 'id' | 'kind' | 'mode' | 'status' | 'subject' | 'feature'>>): Promise<Map<string, { program: number; standing: AskStanding; where?: GroupedWhere }>> {
  const open = rows.filter((row) => row.kind === 'incentiveType' && row.mode !== 'tell' && STANDING_STATUSES.includes(row.status));
  const found = new Map<string, { program: number; standing: AskStanding; where?: GroupedWhere }>();
  if (open.length === 0) return found;
  const programs = await askProgramsOf(run, open.map(askProgramId).filter((id): id is number => id !== undefined));
  for (const row of open) {
    const program = askProgramId(row);
    if (program === undefined || !programs.has(program)) continue;
    const standing = askStanding(programs.get(program), row.feature);
    const where = groupedWhere(programs.get(program), row.feature);
    if (standing !== undefined) found.set(row.id, where === undefined ? { program, standing } : { program, standing, where });
  }
  return found;
}

/**
 * A request's state: its mark, its word, and the color it takes in a
 * terminal. An open ask reads "waiting" only once a send reached the app.
 * Before that it is "sending", and when every try failed it is "send
 * failed" (review round 6, C6-2).
 */
function stateOf(out: Style, row: AppRequestRecord, reach?: SendReach, standing?: AskStanding): [string, string, (text: string) => string] {
  // Review round 9, C9-1 and C9-2: Siren drops an open ask whose program pays another way now, or is deleted, within five
  // minutes, so it needs no one.
  if ((standing === 'moved' || standing === 'deleted') && STANDING_STATUSES.includes(row.status)) return ['○', 'dropping', (text) => out.amber(text)];
  if (sendFailed(row, reach)) return ['●', 'send failed', (text) => out.red(text)];
  if (row.mode !== 'tell' && (row.status === 'pending' || row.status === 'sent') && (reach?.reach === 'untried' || (reach === undefined && row.status === 'pending' && row.sendCount === 0))) {
    return ['●', 'sending', (text) => out.cyan(text)];
  }
  switch (row.status) {
    case 'needs_attention':
      return ['●', 'needs attention', (text) => out.amber(text)];
    case 'answered':
    case 'applied':
      return ['✓', row.status, (text) => out.green(text)];
    case 'dropped':
      return ['○', 'dropped', (text) => out.dim(text)];
    case 'delivered':
      return row.mode === 'tell' ? ['✓', 'delivered', (text) => out.green(text)] : ['●', 'waiting', (text) => out.cyan(text)];
    case 'pending':
    case 'sent':
      return ['●', row.mode === 'tell' ? 'sending' : 'waiting', (text) => out.cyan(text)];
    default:
      return ['●', clean(String(row.status)), (text) => text];
  }
}

/** A request's state in a word, with a mark and a color in a terminal. */
function stateCell(out: Style, row: AppRequestRecord, reach?: SendReach, standing?: AskStanding): string {
  const [mark, word, paint] = stateOf(out, row, reach, standing);
  return out.rich ? paint(`${mark} ${word}`) : word;
}

/**
 * `2026-11-17T09:14:03+00:00` as `Nov 17 09:14 UTC` in the person's time
 * zone, with the zone's short name so a reader never takes local time for
 * Siren's (review round 1, C25), or the text itself when it is not a time.
 */
function when(iso: string, zone: string | undefined, out?: { rich: boolean }): string {
  // Review round 2, C2-11: through a pipe a time is ISO 8601 with its offset, so a script can sort and compare it.
  if (out !== undefined && !out.rich) return isoTime(iso) ?? clean(iso);
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return clean(iso);
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short', timeZone: zone || undefined });
  } catch {
    format = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short' });
  }
  const parts = Object.fromEntries(format.formatToParts(date).map((part) => [part.type, part.value]));
  return `${parts.month} ${parts.day} ${parts.hour}:${parts.minute} ${parts.timeZoneName}`;
}

/**
 * `siren apps requests <id> --json`: Siren's whole request, with the keys
 * of its app and feature, which Siren's detail names only by id, and the
 * sends found for it among the app's latest deliveries. The SDKs' replay
 * helpers read this saved request. The keys are null and the sends empty
 * when the app is gone.
 */
async function printRequestJson(run: ReturnType<typeof contextOf>, request: AppRequestDetail): Promise<number> {
  const siren = run.siren();
  const app = (await siren.apps.list()).find((candidate) => candidate.id === request.appId);
  const feature = app?.features.find((item) => item.ref === request.feature);
  const sends =
    app === undefined || app.address === null
      ? []
      : (await siren.apps.deliveries(app.key)).filter((delivery) => delivery.eventId.startsWith(`${request.id}.`)).sort((a, b) => sendNumber(a.eventId) - sendNumber(b.eventId));
  // Review round 2, C2-11: every time in --json is ISO 8601 with its offset, the deliveries' too.
  run.print(JSON.stringify(withIsoTimes({ ...request, appKey: app?.key ?? null, featureKey: feature?.key ?? null, sends }), null, 2));
  return 0;
}

/**
 * `siren apps requests <id>`: reads the request with
 * `GET /apps/requests/{id}`, however old, and prints its line, the data
 * Siren sent, and the answer Siren took with who gave it. Then it finds the
 * app's deliveries, `GET /apps/{key}/deliveries`, whose event id is
 * `<id>.<send>` and prints each
 * send with its HTTP status and what the app said back. A request the
 * organization does not have is refused in one line that says where to see
 * the latest.
 */
async function showRequest(input: CommandInput, typed: string): Promise<number> {
  const start = requestIdArgument(typed);
  const run = contextOf(input);
  const session = await run.signedIn();
  const id = await requestIdFor(run, start, clean(session.orgName));
  const siren = run.siren();

  let request: AppRequestDetail;
  try {
    request = await siren.apps.requests.retrieve(id);
  } catch (error) {
    if (error instanceof NotFoundError && appErrorCode(error) === AppErrorCode.RequestNotFound) {
      throw new CliRefusal(`This organization has no request ${id}.`, { why: 'Siren found none with that id.', fix: run.command('apps requests'), fixWords: 'to list the latest' });
    }
    throw error;
  }
  if (input.values.json === true) return printRequestJson(run, request);

  const out = styleFor(input.io, 'stdout', input.values);
  const zone = input.io.env.TZ;
  const app = (await siren.apps.list()).find((candidate) => candidate.id === request.appId);
  const feature = app?.features.find((item) => item.ref === request.feature);
  // Review round 6, C6-2: the sends Siren lists on the request say whether any reached the app.
  const reach = sendReach(request.attempts);
  const failed = sendFailed(request, reach);
  // Review round 8, C8-n4: a send Siren queued and hasn't tried goes out on its own, and a resend then would send it twice.
  const queued = (request.status === 'pending' || request.status === 'sent') && (request.sendCount === 0 || reach?.reach === 'untried');
  // Review round 9, C9-1 and C9-2: an open ask whose program pays another way now or is deleted earns nothing from the
  // app, so the view says so in place of Siren's reason, which may still say to turn the app on and send it again.
  const standing = (await askStandingsOf(run, [request])).get(request.id);
  const lost = standing === undefined ? undefined : askStandingWords(standing.program, standing.standing, request.status, standing.where, holdsHeldAnswer(request));
  const [mark, word, paint] = stateOf(out, request, reach, standing?.standing);
  // Review round 10, C10-1: a request whose feature Siren deleted can't be sent, whatever Siren's note says.
  const gone = resendable(request) && request.status !== 'answered' && featureGone(app, request);
  const reason = lost ?? (gone ? goneWords(app, request) : undefined) ?? heldWords(request) ?? stateReason(request, reach);
  const state = reason === null ? word : `${word}: ${clean(reason)}`;
  const who =
    request.answeredByUser !== null && request.answeredByUser !== undefined
      ? clean(request.answeredByUser.email)
      : request.answeredBy?.startsWith('app:')
        ? 'the app'
        : clean(request.answeredBy ?? 'no one Siren names');
  const answer =
    request.answer !== null && request.answer !== undefined
      ? clean(JSON.stringify(request.answer))
      : request.mode === 'tell'
        ? 'a tell takes none'
        : // Review round 4, C4-n19: at answerBy Siren sends the ask again, or after its last send gives it to a person.
          `none yet${
            failed && reach?.nextTryAt
              ? `. Siren tries again at ${when(reach.nextTryAt, zone, out)}`
              : request.answerBy && ['pending', 'sent'].includes(request.status)
                ? `. Siren sends it again if none comes by ${when(request.answerBy, zone, out)}`
                : ''
          }`;
  // Review round 4, C4-n13: the words explain uses for an app that is gone.
  const appCell = app === undefined ? 'a deleted app' : clean(app.key);
  const featureCell = feature === undefined ? clean(request.feature) : `${clean(feature.key)} (${clean(request.feature)})`;
  // Review round 5, C5-n4: a request Siren closed takes no answer now, and its note, in Siren's own words, says who or what closed it.
  const closed = request.status === 'dropped';
  const rows: Array<readonly [string, string]> = [
    ['State', out.rich ? paint(`${mark} ${state}`) : state],
    ['Kind', `${clean(request.mode)} · ${clean(kindLabel(request.kind))}`],
    ['App', `${appCell} · ${featureCell}`],
    ...(request.subject ? [['About', clean(subjectWords(request.subject))] as const] : []),
    ['Created', when(request.createdAt, zone, out)],
    ['Answer', closed && (request.answer === null || request.answer === undefined) ? (request.mode === 'tell' ? 'a tell takes none' : 'none, and it takes none now') : answer],
    ...(closed && typeof request.lastError === 'string' && request.lastError !== '' ? [['Note', clean(request.lastError)] as const] : []),
    ...(request.answer !== null && request.answer !== undefined ? [['From', `${who}${request.answeredAt ? ` at ${when(request.answeredAt, zone, out)}` : ''}`] as const] : []),
  ];
  run.print(out.report({ headline: out.dim(request.id), rows, mark: false }).replace(/\n$/, ''));

  run.print('');
  run.print(out.bold('SENDS'));
  if (app === undefined) run.print('Its app is gone, so its sends cannot be shown.');
  else if (app.address === null) run.print('Its app has no address now, so its sends cannot be shown.');
  else {
    const sends = (await siren.apps.deliveries(app.key))
      .filter((delivery) => delivery.eventId.startsWith(`${id}.`))
      .sort((a, b) => sendNumber(a.eventId) - sendNumber(b.eventId));
    // Review round 6, C6-n7: a request Siren never sent says so.
    if (sends.length === 0) run.print(request.sendCount === 0 ? (queued ? "Siren hasn't sent it yet, and sends it on its own." : "Siren hasn't sent it yet.") : "Siren holds no send of it among the app's latest 50 deliveries.");
    else {
      const width = out.rich ? out.width : Number.POSITIVE_INFINITY;
      const table = sends.map((send) => [
        String(sendNumber(send.eventId)),
        clean(send.status),
        send.httpStatusCode === null ? '–' : String(send.httpStatusCode),
        clean(send.responseBody || send.errorMessage || ''),
      ]);
      // Review round 7, C7-n3: a failed try holds Siren's own error, such as a host that didn't resolve, which the app
      // never said, so the column says what came back without naming who said it. HTTP shows when the app answered.
      for (const line of out.table(['#', 'STATUS', 'HTTP', 'RESULT'], table, width)) run.print(line);
    }
  }

  run.print('');
  const data = Object.entries(request.data ?? {});
  if (data.length === 0) run.print('Siren sent no data.');
  else {
    run.print(out.bold('DATA'));
    // Review round 3, C3-12: the data in brief, one line a record, and --json gives it whole.
    for (const line of dataLines(out, briefData(data), 2)) run.print(line);
    // Only data the brief form shortened gets the line that says where the rest is.
    const shortened = data.some(([, value]) => typeof value === 'object' && value !== null && (!Array.isArray(value) || value.some((item) => typeof item === 'object' && item !== null)));
    const whole = `${run.command(`apps requests ${start} --json`)} prints all of it.`;
    if (shortened) run.aside(out, out.rich ? out.dim(out.wrap('  ', whole)) : whole);
  }

  // Review round 5, C5-3: the tip names resend only for a request Siren will send again (AppRequestService::resend
  // on Siren PR 1188), and only while its app and feature are there to take it. Every command sits on its own line.
  // An answered request is being applied, so it prints no tip, as before.
  if (gone && !sirenCloses(request)) return 0;
  if (gone) {
    const closing = (await idLabelFor(run, id, start))(id);
    run.print('');
    run.print(out.next(`${out.command(unbroken(run.command(`apps close ${closing} --yes`)))} closes it.`));
    return 0;
  }
  // Review round 10, C10-2, and round 11, R11-2: Siren takes no answer for a trashed or off program's ask until the
  // program is back and on, so those steps come first.
  // The steps are the ones Siren's next code names for the ask's status, and nothing else: an answer for an ask a person
  // answers, a send for one Siren sends again, and for one the app owes, only the program's steps.
  if (cantPay(standing?.standing) && STANDING_STATUSES.includes(request.status)) {
    const short = (await idLabelFor(run, id, start))(id);
    run.print('');
    for (const step of nextSteps(nextFor(standing!.standing as 'trashed' | 'inactive', request.status, holdsHeldAnswer(request)), standing!.program, short, (words) => run.command(words), undefined, holdsHeldAnswer(request))) run.print(out.next(stepLine(out, step)));
    return 0;
  }
  // Review round 12, R12-n1: Siren may pay a grouped program's transaction at another program in the group, and refuses every
  // answer and send while that one is off, so the state says so and no answer or send is offered.
  // Review round 16, R16-n1: an ask that already holds an answer gets the send, which applies it now, or whose refusal
  // names the program the group pays at.
  if (standing?.standing === 'grouped' && STANDING_STATUSES.includes(request.status)) {
    if (holdsHeldAnswer(request)) {
      const short = (await idLabelFor(run, id, start))(id);
      run.print('');
      run.print(out.next(`${out.command(unbroken(run.command(`apps resend ${short}`)))} applies it now, or its refusal names the program to turn on.`));
    }
    return 0;
  }
  if (request.status === 'answered' || !resendable(request) || app === undefined || standing?.standing === 'moved' || standing?.standing === 'deleted' || (queued && app.status === 'active' && feature?.status !== 'archived')) return 0;
  const short = (await idLabelFor(run, id, start))(id);
  run.print('');
  // Review round 9, C9-n1: Siren sends nothing while the feature is archived, so it comes back first, then the app goes
  // on if it is off, then the send. An archived feature takes no answer, so none is offered.
  if (feature?.status === 'archived') {
    run.print(out.next(`${out.command(unbroken(run.command('apps apply')))} brings back ${clean(feature.key)} once ${APP_FILE_NAME} names it again.`));
    if (app.status === 'inactive') run.print(out.next(`${out.command(unbroken(run.command(`apps on ${clean(app.key)}`)))} then turns ${clean(app.key)} on.`));
    run.print(out.next(`${out.command(unbroken(run.command(`apps resend ${short}`)))} then sends it${request.sendCount === 0 ? '' : ' again'}.`));
    return 0;
  }
  // A tell takes no answer, and Siren answers 422 to one (CLI pass 3, should-fix 8), so only an ask offers answer.
  // Review round 5, C5-4: the body is one Siren takes as it is printed. Only an incentive ask has one that needs no values of its own.
  if (request.status === 'needs_attention' && request.mode === 'ask' && request.kind === 'incentiveType' && (request.answer === null || request.answer === undefined)) {
    run.print(out.next(`${out.command(unbroken(run.command(`apps answer ${short} --body '{"outcome":"none"}'`)))} answers it with no obligation.`));
  }
  // Review round 14, R14-n1: Siren applies an answer it holds with the app off and sends the app nothing, so the send
  // needs no turn-on. From PR 1188's 7dfc4579b726 it applies the answer by itself within a few minutes of the program
  // coming on, and the send applies it now.
  if (holdsHeldAnswer(request)) {
    run.print(out.next(`${out.command(unbroken(run.command(`apps resend ${short}`)))} applies the answer it holds now, or Siren does within a few minutes.`));
    return 0;
  }
  const again = request.sendCount === 0 ? '' : ' again';
  if (app.status === 'inactive') {
    run.print(out.next(`${out.command(unbroken(run.command(`apps on ${clean(app.key)}`)))} turns ${clean(app.key)} on.`));
    run.print(out.next(`${out.command(unbroken(run.command(`apps resend ${short}`)))} then sends it${again}.`));
  } else run.print(out.next(`${out.command(unbroken(run.command(`apps resend ${short}`)))} sends it${again}.`));
  return 0;
}

/**
 * The statuses Siren sends again on a resend: `send()` moves pending, sent
 * and needs_attention, an apply that stopped is picked up from applying,
 * and an answered request that holds an answer is applied again.
 */
const RESENDABLE: readonly string[] = ['pending', 'sent', 'needs_attention', 'applying'];

/** True for a request a resend would send or apply again, by its status and whether it holds an answer. */
export function resendable(request: Pick<AppRequestDetail, 'status'> & { answer?: unknown }): boolean {
  return RESENDABLE.includes(request.status) || (request.status === 'answered' && request.answer !== null && request.answer !== undefined);
}

/**
 * `siren apps answer <id> (--body <json> | --file <path>)`: posts the
 * answer with the signed-in admin's session, once. Refuses an answer it
 * cannot read as a JSON object before sending.
 */
export async function appsAnswer(input: CommandInput): Promise<number> {
  const { io, values } = input;
  const start = requestIdArgument(input.args[0] ?? '');
  const body = typeof values.body === 'string' ? values.body : undefined;
  const file = typeof values.file === 'string' ? values.file : undefined;
  if ((body === undefined) === (file === undefined)) throw new CliUsageError('Give the answer with --body <json> or --file <path>, one of the two.');
  const text = body ?? (await readAnswerFile(resolve(io.cwd, file ?? '')));

  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    // CLI pass 3, should-fix 13: never Node's parser text, which names a character position no one counts.
    // Review round 9, C9-n4: the example is one an incentive ask takes, the ask a person answers by hand most.
    throw new CliUsageError('The answer isn\'t JSON. Keys and text need double quotes, as in {"outcome":"none"}.');
  }
  if (typeof answer !== 'object' || answer === null || Array.isArray(answer)) {
    throw new CliUsageError('The answer must be a JSON object, such as {"outcome":"none"}.');
  }
  const outcome = (answer as Record<string, unknown>).outcome;
  if (typeof outcome !== 'string' || outcome === '') throw new CliUsageError('The answer needs a text outcome, such as {"outcome":"none"}.');
  if (Buffer.byteLength(JSON.stringify(answer), 'utf8') > MAX_APP_ANSWER_BYTES) {
    throw new CliUsageError(`The answer is longer than ${MAX_APP_ANSWER_BYTES} bytes as JSON, which Siren refuses.`);
  }

  const run = contextOf(input);
  const session = await run.signedIn();
  const id = await requestIdFor(run, start, clean(session.orgName));
  let receipt;
  try {
    receipt = await run.siren().apps.requests.answer(id, answer as AppAnswer);
  } catch (error) {
    const tell = appErrorCode(error) === AppErrorCode.AnswerInvalid && (await run.siren().apps.requests.retrieve(id).catch(() => undefined))?.mode === 'tell';
    if (!tell) {
      const moved = await movedProgramRefusal(run, error, id);
      if (moved !== undefined) throw moved;
    }
    throw answerRefusal(run, error, id, tell);
  }
  const out = styleFor(io, 'stdout', values);
  const short = (await idLabelFor(run, id, start))(id);
  if (receipt.duplicate) {
    // Review round 14, R14-1: Siren takes a second answer as a duplicate, so an ask whose answer it holds and hasn't
    // applied is no nearer done. The refusal says why and gives the send that applies it.
    const now = await run.siren().apps.requests.retrieve(id).catch(() => undefined);
    if (now !== undefined && holdsHeldAnswer(now)) throw await heldAnswerRefusal(run, now, short);
    run.print(out.success(`Siren already had this answer for ${out.bold(short)}. Nothing changed.`));
    return 0;
  }
  // Review round 2, C2-17: through a pipe the tip goes to standard error.
  run.report(out, { headline: `Answered ${out.bold(short)}`, rows: [['Answer', JSON.stringify(answer)]], tips: [`${out.command(run.command(`apps requests ${short}`))} shows it.`] });
  return 0;
}

/**
 * The refusal of an answer to an ask that already holds one Siren hasn't applied (review round 14, R14-1): Siren took
 * it as a duplicate. A program that can't pay gets its steps, then the send, and one that can gets the send alone.
 */
async function heldAnswerRefusal(run: ReturnType<typeof contextOf>, request: AppRequestRecord, short: string): Promise<CliRefusal> {
  const standing = (await askStandingsOf(run, [request]).catch(() => new Map<string, { program: number; standing: AskStanding; where?: GroupedWhere }>())).get(request.id);
  const headline = `Siren already holds an answer for ${short} and hasn't applied it, so this answer changed nothing.`;
  if (cantPay(standing?.standing)) {
    const next = nextFor(standing!.standing as 'trashed' | 'inactive', request.status, true);
    const steps = nextSteps(next, standing!.program, short, (words) => run.command(words), undefined, true).map((step) => (step.command === undefined ? step.words : `${unbroken(step.command)} ${step.words}`));
    return new CliRefusal(headline, { why: `Program ${standing!.program} ${standing!.standing === 'trashed' ? 'is in the trash' : 'is off'}. ${nextSays(next, true)}`, steps, fix: run.command(`apps requests ${short}`), fixWords: 'to see where it stands' });
  }
  // Review round 16, R16-1: a grouped program's transaction is paid at another program in its group, which the tool can't
  // read, so the words say Siren applies the answer once that program is on, and the send's refusal names it.
  if (standing?.standing === 'grouped') return new CliRefusal(headline, { why: groupedHeldAnswerWords(standing.program, standing.where, false), fix: run.command(`apps resend ${short}`), fixWords: 'to send it' });
  // A program that pays another way now, or is deleted, drops the ask, so nothing applies the answer.
  if (dropsAsk(standing?.standing)) return new CliRefusal(headline, { why: askStandingWords(standing!.program, standing!.standing)!, fix: run.command(`apps requests ${short}`), fixWords: 'to see where it stands' });
  return new CliRefusal(headline, { why: 'Siren applies it within a few minutes, or a send applies it now.', fix: run.command(`apps resend ${short}`), fixWords: 'to apply it now' });
}

/** How many times, and how far apart, a resend of a held answer reads the request again for the apply Siren queued. */
const HELD_APPLY_READS = 5;
const HELD_APPLY_WAIT_MS = 600;

/** `siren apps resend <id>`: sends the request again and prints it as it now stands. */
export async function appsResend(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  const start = requestIdArgument(input.args[0] ?? '');
  const session = await run.signedIn();
  const id = await requestIdFor(run, start, clean(session.orgName));
  const siren = run.siren();
  let row: AppRequestRecord;
  try {
    row = await siren.apps.requests.resend(id);
  } catch (error) {
    if (error instanceof ConflictError && appErrorCode(error) === AppErrorCode.NotResendable) throw await notResendableRefusal(run, id, error);
    // Review round 11, S11-1: Siren sends nothing while the ask's program is in the trash or off.
    if (error instanceof SirenError) {
      const cannot = await cantPayRefusal(run, error, id, await siren.apps.requests.retrieve(id).catch(() => undefined), 'resend');
      if (cannot !== undefined) throw cannot;
    }
    throw error;
  }
  const out = styleFor(input.io, 'stdout', input.values);
  const short = (await idLabelFor(run, id, start))(id);
  // Review round 14, R14-n2: a resend of an ask that holds an answer sends the app nothing and applies the answer, so the
  // tool says so and reads the request again for where it stands.
  if (holdsHeldAnswer(row) || (row.mode === 'ask' && typeof row.answeredBy === 'string' && ['answered', 'applying', 'applied'].includes(row.status))) {
    // Siren queues the apply, so the read waits a moment for it, as the walk on 7dfc4579b726 saw it land within seconds.
    let now = await siren.apps.requests.retrieve(id).catch(() => row);
    for (let tries = 0; tries < HELD_APPLY_READS && holdsHeldAnswer(now); tries += 1) {
      await input.io.sleep(HELD_APPLY_WAIT_MS);
      now = await siren.apps.requests.retrieve(id).catch(() => now);
    }
    const said = now.status === 'applied' ? `Siren applied the answer ${out.bold(short)} held` : now.status === 'answered' || now.status === 'applying' ? `Siren is applying the answer ${out.bold(short)} holds` : `Siren queued the answer ${out.bold(short)} holds to apply, and hasn't applied it yet`;
    run.report(out, { headline: said, rows: [['State', stateCell(out, now)]], tips: [`${out.command(run.command(`apps requests ${short}`))} shows it.`] });
    return 0;
  }
  run.report(out, {
    // Review round 7, C7-n2: a request Siren never sent before is sent now, not again.
    headline: `Sent ${out.bold(short)}${row.sendCount > 1 ? ' again' : ''}`,
    rows: [
      // Review round 6 fix walk: the new send is queued, and Siren keeps the last try's error until it ends, so the
      // state reads as the new send stands, never "send failed" from the try before.
      ['State', stateCell(out, row, { reach: 'untried', error: null, nextTryAt: null })],
      ['Sends', String(row.sendCount)],
    ],
    tips: [`${out.command(run.command(`apps requests ${short}`))} shows each send.`],
  });
  return 0;
}

/**
 * `siren apps close <id>`: closes an open request by hand, earning nothing
 * from the app, as the dashboard's Close request does (review round 4,
 * C4-n6). A request Siren can't close says why, in Siren's words.
 */
export async function appsClose(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  const start = requestIdArgument(input.args[0] ?? '');
  const session = await run.signedIn();
  const id = await requestIdFor(run, start, clean(session.orgName));
  // Review round 5, C5-n3: a close can't be undone and an ask's transaction earns nothing from the app, so it asks first, as
  // apps off and apps delete do. --yes skips the question, and with no terminal and no --yes nothing is closed.
  if (input.values.yes !== true) {
    const short = shortId(id);
    if (!input.io.interactive) {
      throw new CliRefusal('Nothing was closed.', { why: `Closing ${short} can't be undone, and there is no terminal to ask in.`, fix: run.command(`apps close ${start} --yes`) });
    }
    const request = await run.siren().apps.requests.retrieve(id);
    const out = styleFor(input.io, 'stdout', input.values);
const cost = request.mode === 'ask' ? ' Its transaction creates no obligation from the app.' : '';
    run.print(out.warning(`Closing ${out.bold(short)} in ${orgNamed(session)} can't be undone.${cost}`));
    const typed = (await input.io.prompt(`Close ${short}? [y/N] `)).trim().toLowerCase();
    if (typed !== 'y' && typed !== 'yes') {
      const err = styleFor(input.io, 'stderr', input.values);
      input.io.stderr(err.rich ? `${err.dim('Nothing was closed.')}\n` : 'siren: Nothing was closed.\n');
      return 1;
    }
  }
  let row: AppRequestRecord;
  try {
    row = await run.siren().apps.requests.close(id);
  } catch (error) {
    if (error instanceof ConflictError && appErrorCode(error) === AppErrorCode.NotClosable) {
      throw new CliRefusal(`Siren can't close ${shortId(id)}.`, { why: clean(error.message), fix: run.command(`apps requests ${id}`), fixWords: 'to see where it stands' });
    }
    throw error;
  }
  const out = styleFor(input.io, 'stdout', input.values);
  const short = (await idLabelFor(run, id, start))(id);
  // Review round 6, C6-n8: the question already said what a close costs, so only an answer given without one says it.
const earns = row.mode === 'ask' && input.values.yes === true ? ' Its transaction creates no obligation from the app.' : '';
  run.print(out.success(`Closed ${out.bold(short)}.${earns}`));
  return 0;
}

/**
 * The data Siren sent as indented key and value lines, the keys dim and
 * aligned at each level. An object's entries go under its key, two spaces
 * further in, and so does each object in a list, under its number from 1.
 * A list of plain values is one line, joined with commas. In a terminal a
 * long value wraps under itself, so no line passes 80 columns. `--json`
 * prints the data whole.
 */
function dataLines(out: Style, entries: ReadonlyArray<readonly [string, unknown]>, indent: number): string[] {
  const lines: string[] = [];
  const pad = ' '.repeat(indent);
  const widest = Math.max(0, ...entries.map(([key]) => [...clean(key)].length));
  for (const [key, value] of entries) {
    const label = clean(key);
    const nested = nestedEntries(value);
    if (nested !== undefined) {
      lines.push(`${pad}${out.dim(label)}`);
      lines.push(...dataLines(out, nested, indent + 2));
      continue;
    }
    const at = indent + widest + 2;
    const shown = clean(scalarText(value));
    const [first = '', ...rest] = out.rich ? wrapWords(shown, Math.max(20, out.width - at)) : [shown];
    lines.push(`${pad}${out.dim(label)}${' '.repeat(widest - [...label].length + 2)}${first}`);
    for (const more of rest) lines.push(`${' '.repeat(at)}${more}`);
  }
  return lines;
}

/** The fields of an ask's data that hold an amount in the currency's smallest unit. */
const AMOUNT_WORDS = ['value', 'amount', 'total', 'subtotal', 'pool'];

/**
 * The data with each record on one line: an object under a top-level key
 * reads as `id 7605, status complete, total 2000`, a record inside it, such
 * as a currency, by its id, and a list inside it by how many it holds. A
 * list of records keeps a line for each, under its number. The ask about
 * one transaction printed 30 lines, down to its currency's symbol and position,
 * and now prints 9 (review round 3, C3-12).
 */
function briefData(entries: ReadonlyArray<readonly [string, unknown]>): Array<readonly [string, unknown]> {
  const short = (value: unknown): string => {
    if (Array.isArray(value)) return `(${value.length})`;
    if (typeof value === 'object' && value !== null) {
      const { id, amount, currency } = value as Record<string, unknown>;
      if (typeof amount === 'number' && typeof currency === 'string') return moneyText(amount, currency, undefined) ?? `${amount} ${currency}`;
      return typeof id === 'string' || typeof id === 'number' ? String(id) : `(${Object.keys(value).length} fields)`;
    }
    return scalarText(value);
  };
  // Every-command run, round 2, B7: an amount reads as money with its currency, as "value $22.35 USD", since a bare
  // 2235 reads as dollars. The fields that named the currency go, as the amount carries it.
  const codeOf = (record: Record<string, unknown>): string | undefined => {
    const named = record.currency ?? record.units;
    if (typeof named === 'string') return named;
    return typeof named === 'object' && named !== null && typeof (named as { id?: unknown }).id === 'string' ? (named as { id: string }).id : undefined;
  };
  const line = (record: Record<string, unknown>) => {
    const code = codeOf(record);
    const money = new Map(Object.entries(record).flatMap(([key, value]) => (AMOUNT_WORDS.includes(key) && code !== undefined ? [[key, moneyText(value, code, undefined)] as const] : [])).filter((entry): entry is readonly [string, string] => entry[1] !== undefined));
    return Object.entries(record)
      .filter(([key]) => money.size === 0 || (key !== 'currency' && key !== 'units'))
      .map(([key, value]) => `${key} ${money.get(key) ?? short(value)}`)
      .join(', ');
  };
  return entries.map(([key, value]) => {
    if (Array.isArray(value) && value.some((item) => typeof item === 'object' && item !== null && !Array.isArray(item))) {
      return [key, Object.fromEntries(value.map((item, at) => [String(at + 1), typeof item === 'object' && item !== null && !Array.isArray(item) ? line(item as Record<string, unknown>) : item]))] as const;
    }
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) return [key, line(value as Record<string, unknown>)] as const;
    return [key, value] as const;
  });
}

/** An object's entries, or a list's items under their numbers when one of them is an object or a list. Undefined for a value one line holds. */
function nestedEntries(value: unknown): Array<readonly [string, unknown]> | undefined {
  if (Array.isArray(value)) {
    return value.some((item) => typeof item === 'object' && item !== null) ? value.map((item, at) => [String(at + 1), item] as const) : undefined;
  }
  if (typeof value === 'object' && value !== null && Object.keys(value).length > 0) return Object.entries(value);
  return undefined;
}

/** A value one line holds: text as it is, a list of plain values joined with commas, and anything else as JSON. */
function scalarText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.length === 0 ? '[]' : value.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join(', ');
  return JSON.stringify(value) ?? String(value);
}

/**
 * What a resend Siren refused with 409 `app_request_not_resendable` says,
 * from the request's status in the refusal's context, never from Siren's
 * words (review round 5, C5-3). A closed, delivered or applied request has
 * nothing left to send. A request Siren would send again reads the request
 * and the apps: one whose app is gone, off, or whose feature is archived
 * says so, from their status. Anything else keeps Siren's own message, so a
 * refusal the tool doesn't know never reads as an app that is off.
 */
async function notResendableRefusal(run: ReturnType<typeof contextOf>, id: string, error: ConflictError): Promise<CliRefusal> {
  const data = (typeof error.data === 'object' && error.data !== null ? error.data : {}) as { status?: unknown };
  const status = typeof data.status === 'string' ? data.status : undefined;
  const short = shortId(id);
  const see = { fix: run.command(`apps requests ${id}`), fixWords: 'to see where it stands' };
  if (status === 'applied') return new CliRefusal(`${short} is applied, so Siren sent nothing.`, { why: 'Its answer already did its work.', fix: run.command(`apps requests ${id}`), fixWords: 'to see what it did' });
  if (status === 'dropped') return new CliRefusal(`${short} was closed, so it can't be sent again.`, { why: '', ...see });
  if (status === 'delivered') return new CliRefusal(`${short} reached its app, so Siren sent nothing.`, { why: '', ...see });
  const said = sentence(clean(error.message.replace(/^Siren: /, '')));
  const siren = run.siren();
  const found = await siren.apps.requests
    .retrieve(id)
    .then(async (request) => ({ request, app: (await siren.apps.list()).find((candidate) => candidate.id === request.appId) }))
    .catch(() => undefined);
  // The status the request holds now, read again, or the one the refusal named.
  const now = found?.request.status ?? status;
  if (now !== undefined && !resendable({ status: now, answer: found?.request.answer })) {
    return now === 'dropped' ? new CliRefusal(`${short} was closed, so it can't be sent again.`, { why: '', ...see }) : new CliRefusal('Siren sent nothing.', { why: said, ...see });
  }
  // Review round 4, C4-6: every hint runs as printed, so a request whose app is gone names no app to turn on, and no resend.
  if (found !== undefined && found.app === undefined) return new CliRefusal("Its app was deleted, so this request can't be sent again.", { why: '', ...see });
  const app = found?.app;
  const feature = app?.features.find((item) => item.ref === found?.request.feature);
  // Review round 10, C10-1: Siren deleted the request's feature, so no send can reach it, and a close ends it.
  if (found !== undefined && featureGone(app, found.request)) {
    if (!sirenCloses(found.request)) return new CliRefusal("Its feature is gone from the app, so this request can't be sent again.", { why: '', ...see });
    return new CliRefusal("Its feature is gone from the app, so this request can't be sent again.", { why: '', fix: run.command(`apps close ${id} --yes`), fixWords: 'to close it' });
  }
  if (app !== undefined && app.status === 'active' && feature?.status === 'archived') {
    return new CliRefusal(`Its feature ${clean(feature.key)} is archived, so Siren sent nothing.`, {
      why: `Name ${clean(feature.key)} in ${APP_FILE_NAME} again and apply it to bring it back.`,
      fixLead: `Run ${run.command('apps apply')}, then`,
      fix: run.command(`apps resend ${id}`),
    });
  }
  // Only an app whose status says it is off is called off.
  if (app !== undefined && app.status === 'inactive' && now !== undefined && RESENDABLE.includes(now)) {
    return new CliRefusal(`${clean(app.key)} is off, so Siren sent nothing.`, {
      why: '',
      fixLead: `Run ${run.command(`apps on ${clean(app.key)}`)}, then`,
      fix: run.command(`apps resend ${id}`),
    });
  }
  return new CliRefusal('Siren sent nothing.', { why: said, ...see });
}

/** The program a can't-pay refusal names in `data.program`, `{id, name, status}`, or undefined when it names none. */
function blockingProgramOf(data: unknown): { id: number; label: string; status: 'inactive' | 'trashed' } | undefined {
  const program = typeof data === 'object' && data !== null ? (data as { program?: unknown }).program : undefined;
  if (typeof program !== 'object' || program === null) return undefined;
  const { id, name, status } = program as { id?: unknown; name?: unknown; status?: unknown };
  if (typeof id !== 'number' || !Number.isInteger(id) || id < 1 || (status !== 'inactive' && status !== 'trashed')) return undefined;
  const named = typeof name === 'string' ? clean(name).trim() : '';
  return { id, label: named === '' ? `program ${id}` : `program ${id} · ${named}`, status };
}

/** The answer route's codes {@link answerRefusal} already words, which say nothing about the program. */
const WORDED_ANSWER_CODES: ReadonlySet<string> = new Set<string>([AppErrorCode.NotNeedingAttention, AppErrorCode.RequestClosed, AppErrorCode.FeatureArchived, AppErrorCode.AlreadyAnswered]);

/**
 * The refusal for an answer or a resend Siren turned down because the ask's
 * program can't pay (PR 1188, f639f0922a): 409 `app_request_program_trashed`
 * for a program in the trash, and `app_request_program_inactive` for one
 * that is off, as a restored program comes back. Siren's `data.next` says
 * what follows, and the steps are that code's, read from the code and never
 * from the message (review round 11, R11-1 and R11-2). An older Siren that
 * sends no `next` gets the one its refusal would have sent. Undefined for
 * any other error.
 */
async function cantPayRefusal(run: ReturnType<typeof contextOf>, error: SirenError, id: string, request: AppRequestRecord | undefined, action: 'answer' | 'resend'): Promise<CliRefusal | undefined> {
  const code = appErrorCode(error);
  if (code !== AppErrorCode.ProgramTrashed && code !== AppErrorCode.ProgramInactive) return undefined;
  const trashed = code === AppErrorCode.ProgramTrashed;
  // Review round 15, R15-1: Siren gives the resend codes to asks that hold no answer too, so the request read says
  // whether this one holds one, and only then do the words say Siren applies it by itself.
  const held = request !== undefined && holdsHeldAnswer(request);
  const status = typeof (error.data as { status?: unknown } | undefined)?.status === 'string' ? String((error.data as { status: string }).status) : (request?.status ?? 'needs_attention');
  const next =
    nextOf(error.data) ??
    (action === 'resend' ? (trashed ? AppRequestNext.RestoreTurnOnResend : AppRequestNext.TurnOnResend) : nextFor(trashed ? 'trashed' : 'inactive', status, held));
  // From PR 1188's bc8adf3bd3, `data.program` names the program that holds the transaction up. In a group it is the program
  // the award queue pays at, which may be another than the ask's own, so the steps are for that program.
  const holder = blockingProgramOf(error.data);
  const own = request === undefined ? undefined : askProgramId(request);
  const programId = holder?.id ?? own;
  const took = action === 'resend' ? 'sent nothing' : 'took no answer';
  let headline: string;
  if (holder === undefined) headline = `${programId === undefined ? 'The program this transaction waits on' : `Program ${programId}`} is ${trashed ? 'in the trash' : 'off'}, so Siren ${took} and keeps the ask open.`;
  else if (own === undefined || own === holder.id) headline = `P${holder.label.slice(1)} is ${holder.status === 'trashed' ? 'in the trash' : 'off'}, so Siren ${took} and keeps the ask open.`;
  else {
    // The ask's own program is passed by, so the words say why the transaction is paid at another one.
    // Its own program's status, read whole, since a grouped program's standing reads as unknown.
    const ownRow = (await askProgramsOf(run, [own]).catch(() => new Map<number, AskProgramRead | null>())).get(own);
    const passed = ownRow?.status === 'deleted' ? `Program ${own} is in the trash, so this transaction goes on to ${holder.label} in its group` : `Program ${own}'s group pays this transaction at ${holder.label}`;
    headline = `${passed}, and that program is ${holder.status === 'trashed' ? 'in the trash' : 'off'}, so Siren ${took} and keeps the ask open.`;
  }
  const short = shortId(id);
  const see = { fix: run.command(`apps requests ${short}`), fixWords: 'to see where it stands' };
  if (programId === undefined) return new CliRefusal(headline, { why: nextSays(next, held), ...see });
  // The program's steps print one to a line, and the answer or the send Siren then takes is the last line.
  const steps = programSteps(next, programId, (words) => run.command(words)).map((step) => (step.command === undefined ? step.words : `${unbroken(step.command)} ${step.words}`));
  // Review round 12, S12-2: a resend that would ask an app that is off gets `*_app_on_resend` from PR 1188's
  // b01ac33a3c, so the app's turn-on comes before the send.
  if (next.endsWith('_app_on_resend')) {
    const app = request === undefined ? undefined : (await run.siren().apps.list().catch(() => [] as App[])).find((one) => one.id === request.appId);
    steps.push(app === undefined ? 'Then turn the app on.' : `${unbroken(run.command(`apps on ${app.key}`))} then turns ${clean(app.key)} on.`);
  }
  if (next.endsWith('_answer')) return new CliRefusal(headline, { why: nextSays(next, held), steps, fixLead: 'Then run', fix: run.command(`apps answer ${short} --body '{"outcome":"none"}'`), fixWords: 'to answer it with no obligation, or put the award in --body' });
  if (next.endsWith('_resend')) return new CliRefusal(headline, { why: nextSays(next, held), steps, fixLead: 'Then run', fix: run.command(`apps resend ${short}`), fixWords: held ? 'to apply it now' : 'to send it again' });
  return new CliRefusal(headline, { why: nextSays(next, held), steps, ...see });
}

/**
 * The refusal for an answer Siren turned down because the ask's program no
 * longer pays through the ask's feature (review round 8, C8-2), or was
 * deleted (review round 9, C9-2), or undefined for any other refusal. Siren took such an answer before and
 * used the program's own rule in its place. From PR 1188's 289fa1603d it
 * answers 409 `app_request_dropped`, drops the ask, and sets the transaction
 * aside. That code also means the ask waited too long or its transaction was set
 * aside, so the tool reads the request and its program on that code, or
 * on a 409 or 422 whose code it doesn't word, and names the program only
 * when its incentive is another feature's or no app's.
 */
async function movedProgramRefusal(run: ReturnType<typeof contextOf>, error: unknown, id: string): Promise<CliRefusal | undefined> {
  if (!(error instanceof SirenError) || (error.statusCode !== 409 && error.statusCode !== 422)) return undefined;
  const code = appErrorCode(error);
  if (code !== undefined && WORDED_ANSWER_CODES.has(code)) return undefined;
  const siren = run.siren();
  const request = await siren.apps.requests.retrieve(id).catch(() => undefined);
  // Review round 10, C10-2, and round 11: Siren's code says the program is in the trash or off, and the ask still waits.
  const cannot = await cantPayRefusal(run, error, id, request, 'answer');
  if (cannot !== undefined) return cannot;
  if (request === undefined || request.kind !== 'incentiveType') return undefined;
  const programId = askProgramId(request);
  if (programId === undefined) return undefined;
  // Review round 9, C9-2: from the Siren fix on PR 1188, an answer to an ask whose program was deleted gets the same 409.
  const standing = askStanding((await askProgramsOf(run, [programId])).get(programId), request.feature);
  if (standing === undefined || standing === 'pays' || standing === 'grouped' || cantPay(standing)) return undefined;
  const said = sentence(clean(error.message.replace(/^Siren: /, '')));
  const headline = standing === 'deleted' ? `Program ${programId} is deleted, so Siren took no answer.` : `Program ${programId} no longer pays through ${clean(request.feature)}, so Siren took no answer.`;
  return new CliRefusal(headline, {
    why: `${said}${((words) => (words === undefined ? '' : ` ${words}`))(unknownCodeWords(code, error.data))}`,
    fix: run.command(`apps requests ${id}`),
    fixWords: 'to see where it stands',
  });
}

/** Text that ends in a full stop, so the tool's next words never run on from Siren's (review round 5, C5-n6). */
function sentence(text: string): string {
  const trimmed = text.trim();
  return trimmed === '' || /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}


/**
 * The refusal `apps answer` prints for an error from the answer route. A
 * person's answer to an ask that does not need attention says where to see
 * the ones that do. A refusal with a code this SDK does not know, such as
 * one a newer Siren sends, prints Siren's message and the code, and exits 1
 * like any other refusal. Anything else passes as it is.
 */
function answerRefusal(run: ReturnType<typeof contextOf>, error: unknown, id: string, tell = false): unknown {
  if (!(error instanceof SirenError) || error.statusCode === undefined) return error;
  // A validation failure prints one row a field, as every command prints it (run.ts asRefusal).
  if (fieldProblems(error).length > 0) return error;
  const code = appErrorCode(error);
  if (code === AppErrorCode.NotNeedingAttention) {
    return new CliRefusal("This request doesn't need an answer.", { why: error.message, fix: run.command('apps requests --attention'), fixWords: 'to list the ones that do' });
  }
  // Review round 4, C4-n7: a request Siren stopped waiting for, or one a person closed, takes no answer, so nothing
  // can be fixed and run again. The line says so and shows where the request stands.
  const settled: Partial<Record<string, string>> = {
    [AppErrorCode.Dropped]: 'Siren stopped waiting for this request, so it takes no answer.',
    [AppErrorCode.RequestClosed]: 'A person closed this request, so it takes no answer.',
    [AppErrorCode.FeatureArchived]: "This request's feature is archived, so Siren uses no answer to it.",
  };
  if (code !== undefined && settled[code] !== undefined) {
    return new CliRefusal(settled[code]!, { why: '', fix: run.command(`apps requests ${id}`), fixWords: 'to see where it stands' });
  }
  // Review round 7, C7-n4: Siren answers 422 app_answer_invalid to a tell, as to an answer it can't read, and a tell takes
  // no answer at all, so nothing can be fixed and run again.
  if (code === AppErrorCode.AnswerInvalid && tell) {
    return new CliRefusal('This request only told the app something, so it takes no answer.', { why: '', fix: run.command(`apps requests ${id}`), fixWords: 'to see where it stands' });
  }
  if (code !== undefined && !KNOWN_CODES.has(code)) {
    return new CliRefusal('Siren refused the answer.', { why: `${sentence(clean(error.message.replace(/^Siren: /, '')))} ${unknownCodeWords(code, error.data)!}`, fix: run.command(`apps requests ${id}`), fixWords: 'to see where it stands' });
  }
  return error;
}

/** The send number at the end of a delivery's event id, `<request id>.<n>`. */
function sendNumber(eventId: string): number {
  return Number(eventId.slice(eventId.lastIndexOf('.') + 1)) || 0;
}

/** The answer file's text, or a refusal naming it. */
async function readAnswerFile(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
    throw new CliRefusal(missing ? `There's no ${path} here.` : `The tool can't read ${path}.`, {
      why: '--file names the answer to send, so nothing was sent.',
      fixText: 'Give --file the path of a JSON file, or pass the answer with --body.',
    });
  }
}

/** What `apps requests` prints when it found nothing, naming the requests it looked through. */
function emptyLine(attention: boolean, appKey: string | undefined): string {
  if (attention) return appKey === undefined ? 'No request needs attention.' : `No request of ${appKey} needs attention.`;
  if (appKey === undefined) return 'No requests yet.';
  return `No requests for ${appKey} among the organization's latest 50, and none of its requests needs attention.`;
}
