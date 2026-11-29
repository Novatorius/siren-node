import type { AppFeature } from '../record-types';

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

/** One record that picks a feature, with its name and status when the tool could read them. */
export interface PickingRecord {
  record: string;
  id: number | string;
  name?: string;
  status?: string;
}

/**
 * A record that picks a feature in words, such as `program 26 · CLI review
 * r2` or `program 26 · CLI review r2, deleted`, so a view says where a pick
 * is and not only how many there are (review round 2, C2-4). An
 * autofulfiller is named by its currency, as Siren names it.
 */
export function pickingWords(use: PickingRecord): string {
  const named = use.name === undefined || use.name === '' ? '' : ` · ${use.name}`;
  const status = use.status === 'deleted' ? ', deleted' : '';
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

/**
 * The way to pay a program can move to when it stops paying through an
 * app's incentive structure. Siren ships it on every edition, and it takes
 * only its percentage (record-values.ts, `incentiveType`).
 */
const OTHER_WAY_TO_PAY = { incentiveType: 'saleTransactionPercentage', incentiveTypeArgs: { transactionPercent: 10 } };

/** A JSON value quoted for a shell, as the tool prints a --data line. */
const shellQuoted = (value: unknown): string => `'${JSON.stringify(value).replace(/'/g, `'\\''`)}'`;

/**
 * The sentence that takes `feature` off `use`, with the command that does
 * it, or undefined when there is no record command for that record or kind
 * (review round 2, C2-4). The feature's kind says which field picks it
 * (Apps screen review, round 2, item 4). An action is dropped from the
 * record's list: the line reads that list with `read`, so it keeps every
 * other pick, deleted records included, since a deleted program still holds
 * its picks. An incentive structure is the one way a program pays, so the
 * line names another way to pay and the command that lists the rest.
 * `command` turns words into a command line with the flags that reach the
 * same Siren.
 */
export async function unpickLine(
  use: PickingRecord,
  feature: { ref: string; kind: string },
  command: (words: string) => string,
  read?: (path: string, query: Record<string, string>) => Promise<unknown>,
): Promise<string | undefined> {
  const id = String(use.id);
  if (!/^\d+$/.test(id)) return undefined;
  const { ref, kind } = feature;
  if (kind === 'incentiveType' && use.record === 'program') {
    return `To take ${ref} off program ${id}, pick another way to pay on it, such as with ${command(`programs update ${id} --data ${shellQuoted(OTHER_WAY_TO_PAY)}`)}. ${command('get /incentives/types')} lists the others.`;
  }
  const pick = PICK_LISTS[kind];
  if (pick === undefined || pick.record !== use.record || read === undefined) return undefined;
  let current: unknown;
  try {
    current = await read(pick.path.replace('{id}', id), { fields: pick.field });
  } catch {
    return undefined;
  }
  const list = (current as Record<string, unknown> | null)?.[pick.field];
  if (!Array.isArray(list)) return undefined;
  const typeOf = (entry: unknown) => (typeof entry === 'string' ? entry : typeof entry === 'object' && entry !== null ? (entry as { type?: unknown }).type : undefined);
  const kept = list.filter((entry) => typeOf(entry) !== ref);
  const plural = use.record === 'program' ? 'programs' : 'distributors';
  return `To take ${ref} off ${use.record} ${id}, run ${command(`${plural} update ${id} --data ${shellQuoted({ [pick.field]: kept })}`)}.`;
}

/** The records that pick `item`, from `usedBy` as `GET /apps/{key}` answers it. */
export function pickingRecords(item: AppFeature | undefined): PickingRecord[] {
  if (item === undefined || !Array.isArray(item.usedBy)) return [];
  return (item.usedBy as Array<{ record?: unknown; id?: unknown }>)
    .filter((use) => typeof use.record === 'string' && (typeof use.id === 'number' || typeof use.id === 'string'))
    .map((use) => ({ record: use.record as string, id: use.id as number | string }));
}
