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
 * conversion check then passes no sale, lead or renewal, so it never asks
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
 * and C9-2, and round 10, C10-2): `pays` while the program still pays
 * through the ask's feature, `moved` once it pays another way, `trashed`
 * while it sits in the trash, and `deleted` once it is purged. Siren drops a
 * moved program's ask within five minutes and sets its sale aside (PR
 * 1188's 289fa1603d). From PR 1188's 4ceacdc60d, Siren holds a trashed
 * program's ask until a restore or a purge, and refuses an answer to it with
 * 409 `app_request_program_trashed`. Only a purge drops it, with the
 * `dropReason` `program_deleted`. Read from the program's `status` and
 * `incentiveType` as `GET /programs/{id}` answers them: Siren serves a
 * trashed program with the status `deleted`, and answers 404 for a purged
 * one, which is null here. A program the tool couldn't read stands
 * undefined.
 */
export type AskStanding = 'pays' | 'moved' | 'trashed' | 'deleted';

export function askStanding(program: { status?: unknown; incentiveType?: unknown } | null | undefined, feature: string): AskStanding | undefined {
  if (program === undefined) return undefined;
  if (program === null) return 'deleted';
  if (program.status === 'deleted') return 'trashed';
  if (program.incentiveType === undefined) return undefined;
  return appIncentiveRef(program.incentiveType) === feature ? 'pays' : 'moved';
}

/** True for a standing Siren drops the ask for: a program that pays another way now, or one purged. */
export function dropsAsk(standing: AskStanding | undefined): standing is 'moved' | 'deleted' {
  return standing === 'moved' || standing === 'deleted';
}

/** What becomes of one ask whose program no longer pays through its app, or undefined for one that still does. */
export function askStandingWords(programId: number, standing: AskStanding | undefined): string | undefined {
  if (standing === 'moved') return `Program ${programId} pays another way now, so Siren drops this ask, and its sale earns nothing from the app.`;
  // Review round 10, C10-2: Siren holds a trashed program's ask, and a restored program comes back off, which pays nothing.
  if (standing === 'trashed') return `Program ${programId} is in the trash, so Siren holds this ask and takes no answer for it. Restore the program and turn it on, then answer it.`;
  // A purge drops the ask, as Siren's fix on PR 1188 (aefb664406) dropped a deleted program's, and refuses its answer.
  if (standing === 'deleted') return `Program ${programId} is deleted, so Siren drops this ask, and its sale earns nothing from the app.`;
  return undefined;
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
    { command: unbroken(command(`programs bulk restore ${programId} --yes`)), words: `restores program ${programId}.` },
    { command: unbroken(command(`programs update ${programId} -d status=active`)), words: 'then turns it on, since a restored program comes back off.' },
  ];
}
