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
 * The command that takes `feature` off `use`, as a sentence, or undefined
 * when this build has no command for that record. The feature's kind says
 * which of the record's fields picks it (Apps screen review, round 2, item 4). feat/apps has
 * no record commands, so it answers undefined. pkt/cli-lean, which adds
 * `siren programs update` and the other record commands, fills this in.
 * `command` turns words into a command line with the flags that reach the
 * same Siren, and `read` reads a record's fields from it, so the line can
 * keep the record's other picks.
 */
export async function unpickLine(
  use: PickingRecord,
  feature: { ref: string; kind: string },
  command: (words: string) => string,
  read?: (path: string, query: Record<string, string>) => Promise<unknown>,
): Promise<string | undefined> {
  void use;
  void feature;
  void command;
  void read;
  return Promise.resolve(undefined);
}

/** The records that pick `item`, from `usedBy` as `GET /apps/{key}` answers it. */
export function pickingRecords(item: AppFeature | undefined): PickingRecord[] {
  if (item === undefined || !Array.isArray(item.usedBy)) return [];
  return (item.usedBy as Array<{ record?: unknown; id?: unknown }>)
    .filter((use) => typeof use.record === 'string' && (typeof use.id === 'number' || typeof use.id === 'string'))
    .map((use) => ({ record: use.record as string, id: use.id as number | string }));
}
