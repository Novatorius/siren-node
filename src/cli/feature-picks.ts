import { AppRequestNext } from '../errors';
import type { AppFeature } from '../record-types';
import { unbroken } from './style';

/**
 * Where an organization picks each feature kind, and the recipe field that
 * picks it, so `apps apply` can say what makes a new feature fire (review
 * round 1, C3). Siren calls a feature only for a record that selects its
 * `app:{id}`: a post-conversion action does nothing until a program lists
 * it. `field` is the recipe's key on that record (lib/Recipes/Core/
 * recipe.schema.json) and `value` the shape it takes there, given only
 * where the schema says plainly how a ref goes in.
 */
const PICKS: Record<string, { on: string; field?: string; value?: (ref: string) => string }> = {
  postConversionAction: { on: 'a program', field: 'postConversionActions', value: (ref) => `[{"type":"${ref}"}]` },
  postAllocationAction: { on: 'a distributor', field: 'postAllocationActions', value: (ref) => `[{"type":"${ref}"}]` },
  payoutMethod: { on: 'an autofulfiller', field: 'method', value: (ref) => `"${ref}"` },
  distributionResolver: { on: 'a distributor', field: 'distributionResolver', value: (ref) => `"${ref}"` },
  incentiveResolver: { on: 'a program', field: 'incentiveResolverType', value: (ref) => `"${ref}"` },
  incentiveType: { on: 'a program', field: 'incentiveType', value: (ref) => `"${ref}"` },
  engagementFilter: { on: 'a program', field: 'engagementFilters', value: (ref) => `["${ref}"]` },
  metricFilter: { on: 'a distributor', field: 'metricFilters', value: (ref) => `["${ref}"]` },
  programGroupSorter: { on: 'a program group', field: 'sorter', value: (ref) => `"${ref}"` },
  collaboratorGroupStructure: { on: 'a collaborator group', field: 'structure', value: (ref) => `"${ref}"` },
  engagementCalculation: { on: "a program's engagement type" },
  metricCalculation: { on: "a distributor's metric type" },
  transactionFilter: { on: 'a program or a distributor' },
  customEvent: { on: 'a program or a distributor' },
};

/** The record command that picks a feature on each place {@link PICKS} names. */
const UPDATES: Readonly<Record<string, string>> = { 'a program': 'programs update', 'a distributor': 'distributors update' };

/** How many records select `item`, from `usedBy` or `uses` as `GET /apps/{key}` answers them, and 0 for a feature Siren just made. */
export function recordsPicking(item: AppFeature | undefined): number {
  if (item === undefined) return 0;
  if (Array.isArray(item.usedBy)) return item.usedBy.length;
  const uses = typeof item.uses === 'number' ? item.uses : 0;
  const open = typeof item.openRequests === 'number' ? item.openRequests : 0;
  return Math.max(0, uses - open);
}

/**
 * The line that says an active feature no record picks yet never fires,
 * and how to pick it, or undefined for a kind the tool knows no picker for.
 * A custom event is sent by the app, so it waits on nothing Siren calls.
 */
export function unpickedLine(item: AppFeature): string | undefined {
  const pick = PICKS[item.kind];
  if (pick === undefined) return undefined;
  const who = pick.on.replace(/^(a|an) /, '');
  if (item.kind === 'customEvent') {
    return `No ${who} listens to ${item.key} yet, so its events earn nothing. Pick it on ${pick.on} in the dashboard.`;
  }
  // Compact, with no space, so a wrapped line never splits the snippet a person copies.
  const recipe = pick.field !== undefined && pick.value !== undefined ? `, or in a recipe with "${pick.field}":${pick.value(item.ref)}` : '';
  return `No ${who} picks ${item.key} yet, so Siren never sends it. Pick it on ${pick.on} in the dashboard${recipe}.`;
}

/** `a`, `a and b`, `a, b and c`. */
function listed(words: readonly string[]): string {
  return words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)!}`;
}

/**
 * One line for every active feature no record picks yet, or undefined when
 * the tool knows no picker for any of them (review round 3, C3-12). It
 * replaced a line per feature, which printed three long lines in one
 * apply. Features picked in different places say where each one goes.
 */
export function unpickedSummary(items: readonly AppFeature[]): string | undefined {
  const known = items.filter((item) => PICKS[item.kind] !== undefined);
  if (known.length === 0) return undefined;
  const places = new Map<string, string[]>();
  for (const item of known) places.set(PICKS[item.kind]!.on, [...(places.get(PICKS[item.kind]!.on) ?? []), item.key]);
  const one = known.length === 1;
  const where = places.size === 1 ? `${one ? 'it' : 'them'} on ${[...places.keys()][0]!}` : listed([...places].map(([on, keys]) => `${listed(keys)} on ${on}`));
  // Review round 4, C4-7: the line names the record command too, where there is one.
  const commands = [...new Set([...places.keys()].map((on) => UPDATES[on]))];
  const tool = commands.every((command) => command !== undefined) ? ` or with ${listed(commands.map((command) => `siren ${command!}`))}` : '';
  return `Nothing picks ${listed(known.map((item) => item.key))} yet, so Siren never calls ${one ? 'it' : 'them'}. Pick ${where} in the dashboard${tool}.`;
}

/** One record that picks a feature, with its name and status when the tool could read them. */
export interface PickingRecord {
  record: string;
  id: number | string;
  name?: string;
  status?: string;
  /**
   * True for a program that pays through an app's incentive structure and
   * names no conversion type to pay, so Siren never asks the app (review
   * round 4, C4-1).
   */
  paysNothing?: boolean;
}

/**
 * True when `program`, as `GET /programs/{id}` answers it, pays through an
 * app's incentive structure (`app:{id}`) and its
 * `incentiveTypeArgs.activeConversionTypes` is empty or unset. Siren's
 * conversion check then passes no transaction, lead or renewal, so it never asks
 * the app (review round 4, C4-1). Siren's dashboard fills the list when a
 * program is set up, and `POST /programs` does not.
 */
export function paysNoConversionType(program: { incentiveType?: unknown; incentiveTypeArgs?: unknown } | null | undefined): boolean {
  if (program === null || program === undefined || appIncentiveRef(program.incentiveType) === undefined) return false;
  return conversionTypesOf(program.incentiveTypeArgs) === undefined;
}

/**
 * The `app:{id}` a program's incentive type names, or undefined for one that
 * is no app's: Siren's `{"id": "app:61", "name": "Your apps"}`, the bare
 * `app:61` a write takes, or a label such as `Your apps (app:61)`.
 */
export function appIncentiveRef(value: unknown): string | undefined {
  const id = typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>).id : value;
  return typeof id === 'string' ? /\b(app:\d+)\b/.exec(id)?.[1] : undefined;
}

/**
 * The conversion types a program's incentiveTypeArgs names, or undefined
 * when it names none. Siren answers the list as JSON text, such as
 * `"[\"sale\"]"`, and a write takes a list.
 */
export function conversionTypesOf(args: unknown): string[] | undefined {
  let types = typeof args === 'object' && args !== null && !Array.isArray(args) ? (args as Record<string, unknown>).activeConversionTypes : undefined;
  if (typeof types === 'string') {
    try {
      types = JSON.parse(types) as unknown;
    } catch {
      types = undefined;
    }
  }
  return Array.isArray(types) && types.length > 0 ? types.map(String) : undefined;
}

/**
 * A record that picks a feature in words, such as `program 26 · CLI review
 * r2` or `program 26 · CLI review r2, deleted`, so a view says where a pick
 * is and not only how many there are (review round 2, C2-4). An
 * autofulfiller is named by its currency, as Siren names it.
 */
export function pickingWords(use: PickingRecord): string {
  const named = use.name === undefined || use.name === '' ? '' : ` · ${use.name}`;
  const status = use.status === 'deleted' ? ', deleted' : use.paysNothing === true ? ', pays no conversion type' : '';
  const record = use.record.replace(/[A-Z]/g, (letter) => ` ${letter.toLowerCase()}`).replace(/_/g, ' ');
  return `${record} ${String(use.id)}${named}${status}`;
}

/**
 * The list field each kind of feature is picked in, on the record that
 * picks it: a program picks post-conversion actions, a distributor
 * post-allocation actions. Each holds entries such as `{"type": "app:6"}`.
 */
const PICK_LISTS: Readonly<Record<string, { record: string; path: string; field: string }>> = {
  postConversionAction: { record: 'program', path: '/programs/{id}', field: 'postConversionActions' },
  postAllocationAction: { record: 'distributor', path: '/distributors/{id}', field: 'postAllocationActions' },
};

/** One `-d field=value` pair, quoted for a shell, with the value as JSON. */
const dPair = (field: string, value: unknown): string => {
  const pair = `${field}=${typeof value === 'string' ? value : JSON.stringify(value)}`;
  return /^[\w@%+=:,./-]+$/.test(pair) ? `-d ${pair}` : `-d '${pair.replace(/'/g, `'\\''`)}'`;
};

/**
 * The lines that take every one of `features` off `use`, or undefined when
 * there is no record command for that record or kind. One line per record
 * clears its actions at once, since a line per feature that kept the
 * record's other picks as they stood put back what the line before took off
 * (review round 3, C3-3). The features' kinds say which of the record's
 * fields pick them (Apps screen review, round 2, item 4). An action is
 * dropped from the record's list: the line reads that list with `read`, so
 * it keeps every other pick, deleted records included, since a deleted
 * program still holds its picks.
 *
 * An incentive structure is the one way a program pays, and the tool never
 * picks another for the person (review round 4, C4-5). The line pauses an
 * active program instead, with `status`, and a second line says it still
 * pays through the app until the person picks another way to pay, and
 * where the choices are. Each command is a line of its own (review round 5,
 * C5-4). Every field the line sets is one `programs update
 * --help` lists, and the command ends its line, so a copy takes no comma.
 * `command` turns words into a command line with the flags that reach the
 * same Siren.
 */
export async function unpickLines(
  use: PickingRecord,
  features: ReadonlyArray<{ ref: string; kind: string }>,
  command: (words: string) => string,
  read?: (path: string, query: Record<string, string>) => Promise<unknown>,
): Promise<string[] | undefined> {
  const id = String(use.id);
  if (!/^\d+$/.test(id) || features.length === 0) return undefined;
  const data: Array<[string, unknown]> = [];
  const paying: string[] = [];
  const lists = new Map<string, Set<string>>();
  for (const { ref, kind } of features) {
    if (kind === 'incentiveType' && use.record === 'program') {
      paying.push(ref);
      continue;
    }
    const pick = PICK_LISTS[kind];
    if (pick === undefined || pick.record !== use.record || read === undefined) return undefined;
    lists.set(pick.field, (lists.get(pick.field) ?? new Set()).add(ref));
  }
  const typeOf = (entry: unknown) => (typeof entry === 'string' ? entry : typeof entry === 'object' && entry !== null ? (entry as { type?: unknown }).type : undefined);
  for (const [field, refs] of lists) {
    const path = Object.values(PICK_LISTS).find((pick) => pick.field === field)!.path.replace('{id}', id);
    let current: unknown;
    try {
      current = await read!(path, { fields: field });
    } catch {
      return undefined;
    }
    const list = (current as Record<string, unknown> | null)?.[field];
    if (!Array.isArray(list)) return undefined;
    data.push([field, list.filter((entry) => !refs.has(String(typeOf(entry))))]);
  }
  const pauses = paying.length > 0 && use.status === 'active';
  if (pauses) data.unshift(['status', 'inactive']);
  const listed = (refs: readonly string[]) => (refs.length === 1 ? refs[0]! : `${refs.slice(0, -1).join(', ')} and ${refs.at(-1)!}`);
  const plural = use.record === 'program' ? 'programs' : 'distributors';
  const taken = features.map((feature) => feature.ref).filter((ref) => !paying.includes(ref));
  const lines: string[] = [];
  // Review round 5, C5-4 and C5-6: each command sits on a line of its own, so a copy of one line is the whole
  // command, and each sentence is short enough to stay on one line at 80 columns.
  if (data.length > 0) {
    const what = taken.length === 0 ? `pause ${use.record} ${id}` : `take ${listed(taken)} off ${use.record} ${id}${pauses ? ' and pause it' : ''}`;
    lines.push(`To ${what}, run`, unbroken(command(`${plural} update ${id} ${data.map(([field, value]) => dPair(field, value)).join(' ')}`)));
  }
  if (paying.length > 0) {
    // Review round 9, C9-n5: a deleted program pays no one either way, but it keeps the feature until it selects another.
    const lead = use.status === 'deleted' ? `Program ${id} is deleted, and still selects ${listed(paying)} until you give it another incentiveType from` : `Program ${id} still pays through ${listed(paying)}. Give it another incentiveType from`;
    lines.push(lead, unbroken(command('get /incentives/types')));
  }
  return lines;
}

/** The records that pick `item`, from `usedBy` as `GET /apps/{key}` answers it. */
export function pickingRecords(item: AppFeature | undefined): PickingRecord[] {
  if (item === undefined || !Array.isArray(item.usedBy)) return [];
  return (item.usedBy as Array<{ record?: unknown; id?: unknown }>)
    .filter((use) => typeof use.record === 'string' && (typeof use.id === 'number' || typeof use.id === 'string'))
    .map((use) => ({ record: use.record as string, id: use.id as number | string }));
}

/**
 * Where an app's incentive ask stands by its program (review round 9, C9-1
 * and C9-2, round 10, C10-2, and round 11, R11-2): `pays` while the program
 * still pays through the ask's feature and is on, `inactive` while it pays
 * through it and is off, `moved` once it pays another way, `trashed` while
 * it sits in the trash, and `deleted` once it is purged. From PR 1188's
 * f639f0922a Siren refuses every answer and resend for a trashed program's
 * ask with 409 `app_request_program_trashed`, and for an off program's with
 * `app_request_program_inactive`, the app's answer too, and the ask keeps
 * waiting. A program restored from the trash comes back off. Siren refuses
 * to move a program off its app or purge it while an ask waits (76a3212fa0),
 * so `moved` and `deleted` come only from a save that raced a new ask, or a
 * program row removed some other way, and Siren then drops the ask. Read
 * from the program's `status` and `incentiveType` as `GET /programs/{id}`
 * answers them: Siren serves a trashed program with the status `deleted`,
 * and answers 404 for a purged one, which is null here. A program the tool
 * couldn't read stands undefined.
 *
 * A program in a program group that is in the trash or off stands
 * `grouped`. Siren's award queue pays a group's transaction at the program its
 * group order reaches, which may be another program in the group, and only
 * the refusal of an answer or a send names it, in `context.program`
 * (PR 1188, bc8adf3bd3). So the tool names no steps for the ask's own
 * program there, and offers no answer, send or wait that Siren may refuse
 * (review round 12, R12-n1). {@link groupedWhere} says which group, and
 * whether the program is in the trash or off.
 */
export type AskStanding = 'pays' | 'inactive' | 'moved' | 'trashed' | 'deleted' | 'grouped';

/** Where a `grouped` ask's program stands: its group, and whether it is in the trash or off. */
export interface GroupedWhere {
  group: number;
  own: 'trashed' | 'inactive';
}

/** The group and own standing of a program that stands `grouped`, or undefined for any other. */
export function groupedWhere(program: { status?: unknown; incentiveType?: unknown; programGroupId?: unknown } | null | undefined, feature: string): GroupedWhere | undefined {
  if (askStanding(program, feature) !== 'grouped') return undefined;
  return { group: program!.programGroupId as number, own: program!.status === 'deleted' ? 'trashed' : 'inactive' };
}

export function askStanding(program: { status?: unknown; incentiveType?: unknown; programGroupId?: unknown } | null | undefined, feature: string): AskStanding | undefined {
  if (program === undefined) return undefined;
  if (program === null) return 'deleted';
  const grouped = typeof program.programGroupId === 'number' && program.programGroupId > 0;
  if (program.status === 'deleted') return grouped ? 'grouped' : 'trashed';
  if (program.incentiveType === undefined) return undefined;
  if (appIncentiveRef(program.incentiveType) !== feature) return 'moved';
  if (program.status === 'inactive') return grouped ? 'grouped' : 'inactive';
  return 'pays';
}

/** True for a standing Siren drops the ask for: a program that pays another way now, or one purged. */
export function dropsAsk(standing: AskStanding | undefined): standing is 'moved' | 'deleted' {
  return standing === 'moved' || standing === 'deleted';
}

/** True for a standing whose program can't pay, so Siren takes no answer and sends nothing until the program is back on. */
export function cantPay(standing: AskStanding | undefined): standing is 'trashed' | 'inactive' {
  return standing === 'trashed' || standing === 'inactive';
}

/**
 * The `next` code Siren gives an answer to an open ask whose program can't
 * pay (AppRequestService::programRefusal on PR 1188, f639f0922a), worked out
 * from the program's standing and the ask's status, so a view says before
 * any answer what Siren's refusal would say after one. An ask that needs
 * attention is the person's to answer, and any other open ask is the app's.
 */
export function nextFor(standing: 'trashed' | 'inactive', status: string, held = false): AppRequestNext {
  // Review round 14, R14-1: an ask that holds an answer is sent again to apply it, as Siren's guard and refusal say.
  if (held) return standing === 'trashed' ? AppRequestNext.RestoreTurnOnResend : AppRequestNext.TurnOnResend;
  const person = status === 'needs_attention';
  if (standing === 'trashed') return person ? AppRequestNext.RestoreTurnOnAnswer : AppRequestNext.RestoreTurnOnAwaitApp;
  return person ? AppRequestNext.TurnOnAnswer : AppRequestNext.TurnOnAwaitApp;
}

/** Each `next` code as the sentence a view or a refusal says, so the two say the same. */
const NEXT_SAYS: Readonly<Record<AppRequestNext, string>> = {
  [AppRequestNext.RestoreTurnOnAnswer]: 'Restore the program and turn it on, then answer it.',
  [AppRequestNext.RestoreTurnOnAwaitApp]: "Restore the program and turn it on. Siren then waits for the app's answer.",
  [AppRequestNext.RestoreTurnOnResend]: 'Restore the program and turn it on, then send it again.',
  [AppRequestNext.RestoreTurnOnAppOnResend]: 'Restore the program and turn it on, turn the app on, then send it again.',
  [AppRequestNext.TurnOnAnswer]: 'Turn the program on, then answer it.',
  [AppRequestNext.TurnOnAwaitApp]: "Turn the program on. Siren then waits for the app's answer.",
  [AppRequestNext.TurnOnResend]: 'Turn the program on, then send it again.',
  [AppRequestNext.TurnOnAppOnResend]: 'Turn the program on, turn the app on, then send it again.',
};

/**
 * The sentence for a `next` code. Siren gives the resend codes to an ask that holds an answer and to one that holds
 * none alike, so `held` says which (review round 15, R15-1). Only for a held answer, from PR 1188's 7dfc4579b726, does
 * Siren apply it by itself a few minutes after the program is on, so the send only makes it happen now (round 14).
 */
export function nextSays(next: AppRequestNext, held = false): string {
  if (held && next === AppRequestNext.TurnOnResend) return 'Turn the program on. Siren then applies the answer it holds within a few minutes, or send it again to apply it now.';
  if (held && next === AppRequestNext.RestoreTurnOnResend) return 'Restore the program and turn it on. Siren then applies the answer it holds within a few minutes, or send it again to apply it now.';
  return NEXT_SAYS[next];
}

/** The `next` code a refusal carries in `data.next`, or undefined when it carries none this build knows. */
export function nextOf(data: unknown): AppRequestNext | undefined {
  const next = typeof data === 'object' && data !== null && !Array.isArray(data) ? (data as { next?: unknown }).next : undefined;
  return typeof next === 'string' && (Object.values(AppRequestNext) as string[]).includes(next) ? (next as AppRequestNext) : undefined;
}

/** True for a `next` code whose program is in the trash, so it comes back with a restore first. */
export function restoresFirst(next: AppRequestNext): boolean {
  return next.startsWith('restore_');
}

/** Why Siren holds an ask whose program can't pay, as the views' reason says it. */
function cantPayCause(programId: number, standing: 'trashed' | 'inactive', held = false): string {
  // Review round 14, R14-1: an ask that already holds an answer has had its answer, which Siren keeps and doesn't apply.
  if (held) return standing === 'trashed' ? `Program ${programId} is in the trash, so Siren keeps the answer this ask holds and doesn't apply it.` : `Program ${programId} is off, so Siren keeps the answer this ask holds and doesn't apply it, since it would pay nothing.`;
  return standing === 'trashed'
    ? `Program ${programId} is in the trash, so Siren holds this ask and takes no answer for it.`
    : `Program ${programId} is off, so Siren holds this ask and takes no answer for it, since an answer would pay nothing.`;
}

/**
 * True for an open ask that already holds an answer Siren hasn't applied (review round 14, R14-1): its read names who
 * answered it while it is still open. Siren's job parks such an answer at needs_attention while its program can't pay,
 * and takes a second answer as a duplicate, so the step is a send, never an answer. A request read carries no `next`,
 * so this is read from its status and `answeredBy`.
 */
export function holdsHeldAnswer(row: { mode?: string; status: string; answeredBy?: string | null; lastError?: string | null }): boolean {
  if (row.mode === 'tell' || !['pending', 'sent', 'needs_attention'].includes(row.status)) return false;
  return (typeof row.answeredBy === 'string' && row.answeredBy !== '') || heldByPhrase(row.lastError);
}

/**
 * Siren's own mark of an answer it parked for its program, from PR 1188's 7dfc4579b726: its sweep finds held answers by
 * this phrase in `lastError` (`AppRequestService::HELD_FOR_PROGRAM`). It is the one place the tool reads Siren's words
 * for this, and only where the read names no one who answered. Replace it with Siren's field once one exists.
 */
const HELD_FOR_PROGRAM = "Siren didn't apply this answer";

export function heldByPhrase(lastError: string | null | undefined): boolean {
  return typeof lastError === 'string' && lastError.includes(HELD_FOR_PROGRAM);
}

/**
 * What becomes of one ask whose program no longer pays through its app, or
 * can't pay now, or undefined for one that pays. `status` is the ask's,
 * which says whose answer Siren waits for once the program can pay again
 * (review round 11, R11-1).
 */
export function askStandingWords(programId: number, standing: AskStanding | undefined, status = 'needs_attention', where?: GroupedWhere, held = false): string | undefined {
  if (standing === 'grouped') return held ? groupedHeldAnswerWords(programId, where) : groupedWords(programId, where);
  if (standing === 'moved') return `Program ${programId} pays another way now, so Siren drops this ask, and its transaction creates no obligation from the app.`;
  if (cantPay(standing)) return `${cantPayCause(programId, standing, held)} ${nextSays(nextFor(standing, status, held), held)}`;
  // A program row gone some other way than a purge, which Siren refuses while an ask waits, drops the ask.
  if (standing === 'deleted') return `Program ${programId} is deleted, so Siren drops this ask, and its transaction creates no obligation from the app.`;
  return undefined;
}

/**
 * What a view says of an open ask whose program is in a group and in the
 * trash or off (review round 12, R12-n1). Siren may pay the transaction at another
 * program in the group, and while that program is off it refuses every
 * answer, the app's too, and every send, and names the program in the
 * refusal. The tool can't tell which program that is, so it says so and
 * offers no answer, send or wait.
 */
export function groupedWords(programId: number, where: GroupedWhere | undefined): string {
  const own = where === undefined ? 'is in the trash or off' : where.own === 'trashed' ? 'is in the trash' : 'is off';
  const group = where === undefined ? 'a program group' : `program group ${where.group}`;
  return `Program ${programId} ${own}, and it sits in ${group}, so Siren may pay this transaction at another program in that group. If that program is off too, Siren takes no answer for this ask, the app's included, and sends nothing, and an answer it refuses names the program to turn on.`;
}

/**
 * What a view says of a grouped ask that already holds an answer (review round 16, R16-n1 and R16-1). Siren applies it
 * only once the program the group pays the transaction at is on, and nothing the tool reads names that program, so the words
 * say so, and that a send applies it now or its refusal names the program. `named` false leaves out that the ask
 * holds an answer, for a line that already says so.
 */
export function groupedHeldAnswerWords(programId: number, where: GroupedWhere | undefined, named = true): string {
  const own = where === undefined ? 'is in the trash or off' : where.own === 'trashed' ? 'is in the trash' : 'is off';
  const group = where === undefined ? 'a program group' : `program group ${where.group}`;
  return `Program ${programId} ${own}, and it sits in ${group}, so Siren may pay this transaction at another program in that group. ${named ? 'The ask already holds an answer, which Siren applies' : 'Siren applies the answer'} once that program is on. A send applies it now, or its refusal names the program to turn on.`;
}

/**
 * What the strand guard says of a grouped program's ask when Siren's code
 * for it, from PR 1188's b01ac33a3c, is a program's: the program its group
 * pays the transaction at is off or in the trash. The guard lists no program, so
 * the words name the group, and the answer's refusal names the program.
 */
export function groupedHeldWords(programId: number, where: GroupedWhere | undefined, next: AppRequestNext, held = false): string {
  const own = where === undefined ? 'is in the trash or off' : where.own === 'trashed' ? 'is in the trash' : 'is off';
  const group = where === undefined ? 'its program group' : `program group ${where.group}`;
  const at = restoresFirst(next) ? 'in the trash' : 'off';
  const kept = held ? "keeps the answer it holds and doesn't apply it until that program is on, and a send it refuses names that program" : 'takes no answer for it until that program is on, and an answer it refuses names that program';
  return `Program ${programId} ${own}, so Siren pays the transaction at another program in ${group}, and that program is ${at} too. Siren ${kept}.`;
}

/** One step a view prints: a command with the words after it, or words alone where there is no command. */
export interface Step {
  command?: string;
  words: string;
}

/**
 * The steps that bring a trashed program back so its held ask can be
 * answered (review round 10, C10-2): a restore with `siren programs bulk
 * restore`, then `status=active`, since Siren restores a program as
 * `inactive` and an answer to an inactive program's ask pays nothing.
 * `command` turns words into a command line with the flags that reach the
 * same Siren.
 */
export function restoreSteps(programId: number, command: (words: string) => string): Step[] {
  return [
    { command: command(`programs bulk restore ${programId} --yes`), words: `restores program ${programId}.` },
    { command: command(`programs update ${programId} -d status=active`), words: 'then turns it on, since a restored program comes back off.' },
  ];
}

/**
 * The step that turns an off program on, so Siren takes an answer for its
 * ask again (review round 11, R11-2). feat/apps does it in the dashboard,
 * and pkt/cli-lean gives the command.
 */
export function turnOnSteps(programId: number, command: (words: string) => string): Step[] {
  return [{ command: command(`programs update ${programId} -d status=active`), words: 'turns it on.' }];
}

/** The steps that let a program pay again for a `next` code: a restore and a turn-on, or a turn-on alone. */
export function programSteps(next: AppRequestNext, programId: number, command: (words: string) => string): Step[] {
  return restoresFirst(next) ? restoreSteps(programId, command) : turnOnSteps(programId, command);
}

/**
 * Every step for a `next` code: the program's, then the answer or the send
 * when the person gives it. Siren waits for the app's own answer after an
 * `*_await_app` code, so none is offered then. An `*_app_on_resend` code
 * turns the app on before the send (review round 12, R12-1 and S12-2), by
 * `appKey` when the tool knows it. `short` is the request's id as the
 * commands take it.
 */
export function nextSteps(next: AppRequestNext, programId: number, short: string, command: (words: string) => string, appKey?: string, held = false): Step[] {
  const steps = programSteps(next, programId, command);
  if (next.endsWith('_app_on_resend')) steps.push(appKey === undefined ? { words: 'Then turn the app on.' } : { command: command(`apps on ${appKey}`), words: 'then turns the app on.' });
  if (next.endsWith('_answer')) steps.push({ command: command(`apps answer ${short} --body '{"outcome":"none"}'`), words: 'then answers it with no obligation. Put an obligation in --body to pay one.' });
  if (held && (next === AppRequestNext.TurnOnResend || next === AppRequestNext.RestoreTurnOnResend)) steps.push({ command: command(`apps resend ${short}`), words: 'then applies the answer it holds now.' });
  else if (next.endsWith('_resend')) steps.push({ command: command(`apps resend ${short}`), words: 'then sends it again.' });
  return steps;
}
