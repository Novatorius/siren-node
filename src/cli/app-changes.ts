import type { App, AppFeature, AppFeatureDeclaration, DeclareAppParams } from '../record-types';
import { API_KEY_RECORD_SCOPES } from '../api-key-scopes';
import { FeatureKind } from '../taxonomy';
import { storedContacts } from './app-file';

/*
 * What `siren apps apply` would change: the app file's declaration held
 * against the app as Siren holds it now, read with `GET /apps/{key}`.
 * Contract: docs/architecture/apps-sdk-container.md, "Apply shows what it
 * will change". Siren compares the same way when it applies a declaration
 * (AppService on Siren's int/preview-apps at a22547327): names trimmed,
 * a description as it is with `''` for none, events and scopes as sets, the
 * scopes first reduced as Siren stores them ({@link storedScopes}),
 * currencies upper-cased in the declared order, problem contacts
 * lowercased and as a set, compared only when the file names them, and a
 * feature matched by its kind and key, which never change. A person may have changed the app
 * in the dashboard since the last apply, so a difference may be theirs.
 */

/** One feature the file leaves out that Siren still holds active. Apply reads how many records select it. */
export interface DroppedFeature {
  item: AppFeature;
}

/** The feature a plan line is about, for `--json`, so a script never reads it out of the words (review round 3, C3-n8). */
export interface ChangeFeature {
  key: string;
  kind: string;
  /** The ref records pick it by, such as `app:12`, or null for a feature Siren doesn't hold yet. */
  ref: string | null;
  /** `dashboard` for one an admin made there, `file` for one a file declared, or null when Siren doesn't say. */
  origin: string | null;
}

/** A held feature as {@link ChangeFeature} gives it. */
export function changeFeature(item: Pick<AppFeature, 'key' | 'kind' | 'ref'> & { origin?: unknown }): ChangeFeature {
  return { key: item.key, kind: item.kind, ref: typeof item.ref === 'string' ? item.ref : null, origin: typeof item.origin === 'string' ? item.origin : null };
}

/** The changes, in the order they print. Empty `lines` and `dropped` mean the app matches the file. */
export interface AppChanges {
  /** True when Siren holds no app with this key, so apply makes one. */
  isNew: boolean;
  lines: string[];
  /** Beside each of `lines`, the feature it is about, or null for a line about the app. */
  lineFeatures: Array<ChangeFeature | null>;
  dropped: DroppedFeature[];
  /**
   * A line for each feature made in the dashboard that the file leaves out.
   * Siren keeps such a feature on apply, so it is no change and the file
   * still matches (Apps screen review, round 2, A2-3).
   */
  kept: string[];
  /** Beside each of `kept`, the feature it keeps. */
  keptFeatures: ChangeFeature[];
}

/** True for a feature an admin made in the dashboard, which no file has named yet. One Siren made before it kept an origin is the file's. */
export function madeInDashboard(item: AppFeature): boolean {
  return item.origin === 'dashboard';
}

/**
 * A feature in a line: its key and its kind, as `acme-ledger (payoutMethod)`.
 * Review round 5, C5-6: a line gave each feature three names, its key, its
 * kind's readable name and the name it shows in the dashboard. The key and
 * the kind are the two the file holds and a person types.
 */
function featureName(kind: string, key: string): string {
  return `${key} (${kind})`;
}

/**
 * A scope list as Siren stores it: each scope once, in the order given, and
 * when `*` is in it, `*` first with only the record scopes beside it, since
 * the wildcard already grants every event. ApiKeyService::normalizeScopes()
 * (lib/ApiKeys/Service/Services/ApiKeyService.php line 51 on Siren's
 * feat/apps at c8dbb1ab3), which AppService applies to an app key's scopes
 * (lib/Apps/Service/Services/AppService.php line 1764). Without it a file
 * that names `*` beside an event scope would show a change on every apply.
 */
export function storedScopes(scopes: readonly string[]): string[] {
  const unique = [...new Set(scopes)];
  if (!unique.includes('*')) return unique;
  return ['*', ...unique.filter((scope) => (API_KEY_RECORD_SCOPES as readonly string[]).includes(scope))];
}

/** What is in `want` and not in `have`, and what is in `have` and not in `want`. */
function setChange(have: readonly string[], want: readonly string[]): { added: string[]; removed: string[] } {
  return { added: want.filter((entry) => !have.includes(entry)), removed: have.filter((entry) => !want.includes(entry)) };
}

/** `adds a, b, removes c`, or undefined when nothing changed. */
function setLine(label: string, have: readonly string[], want: readonly string[]): string | undefined {
  const { added, removed } = setChange(have, want);
  if (added.length === 0 && removed.length === 0) return undefined;
  const parts = [...(added.length > 0 ? [`adds ${added.join(', ')}`] : []), ...(removed.length > 0 ? [`removes ${removed.join(', ')}`] : [])];
  return `${label}: ${parts.join(', ')}`;
}

/**
 * Text for a plan line, in quotes and cut at 40 characters, or `none` when
 * empty (CLI pass 2, finding 3: old and new values, not only the field).
 */
function quoted(text: string | undefined): string {
  if (text === undefined || text === '') return 'none';
  const chars = [...text];
  return `"${chars.length > 40 ? `${chars.slice(0, 39).join('')}…` : text}"`;
}

/** `(adds a, removes b)` for a set that changed, or undefined when it holds the same values. */
function setParts(have: readonly string[], want: readonly string[]): string | undefined {
  const { added, removed } = setChange(have, want);
  if (added.length === 0 && removed.length === 0) return undefined;
  return `(${[...(added.length > 0 ? [`adds ${added.join(', ')}`] : []), ...(removed.length > 0 ? [`removes ${removed.join(', ')}`] : [])].join(', ')})`;
}

/** `5 minutes`, `1 minute` or `none`. */
function minutes(value: number | undefined): string {
  return value === undefined ? 'none' : `${value} ${value === 1 ? 'minute' : 'minutes'}`;
}

/** The fields of a feature that differ from what Siren holds, each with its old and new value. */
function featureDifferences(held: AppFeature, want: AppFeatureDeclaration): string[] {
  // A feature with no settings of its own, such as a post-conversion action, may hold null.
  const have = { ...held, settings: held.settings ?? {} };
  const differences: string[] = [];
  if (want.name.trim() !== have.name) differences.push(`name ${quoted(have.name)} becomes ${quoted(want.name.trim())}`);
  if ((want.description ?? '') !== have.description) differences.push(`description ${quoted(have.description)} becomes ${quoted(want.description)}`);
  const wantCurrencies = (want.currencies ?? []).map((code) => code.toUpperCase());
  const haveCurrencies = have.settings.currencies ?? [];
  if (wantCurrencies.join(',') !== haveCurrencies.join(',')) {
    differences.push(`currencies ${setParts(haveCurrencies, wantCurrencies) ?? `${haveCurrencies.join(', ')} becomes ${wantCurrencies.join(', ')}`}`);
  }
  if (want.answerWindowMinutes !== have.settings.answerWindowMinutes) {
    const was = have.settings.answerWindowMinutes;
    const now = want.answerWindowMinutes;
    differences.push(`answer window ${was !== undefined && now !== undefined ? `${was} becomes ${minutes(now)}` : `${minutes(was)} becomes ${minutes(now)}`}`);
  }
  if (want.kind === FeatureKind.MetricCalculation && (want.scoresMoney === true) !== (have.settings.scoresMoney === true)) {
    differences.push(`scores money ${have.settings.scoresMoney === true ? 'yes becomes no' : 'no becomes yes'}`);
  }
  if (want.kind === FeatureKind.IncentiveType) {
    const pays = setParts(have.settings.conversionTypes ?? [], want.conversionTypes ?? []);
    if (pays !== undefined) differences.push(`conversions it pays ${pays}`);
  }
  if (want.kind === FeatureKind.CustomEvent) {
    if (fieldsText(want.fields) !== fieldsText(have.settings.fields)) {
      const haveFields = have.settings.fields ?? {};
      const wantFields = want.fields ?? {};
      const changed = Object.keys(wantFields).filter((name) => name in haveFields && fieldsText({ [name]: wantFields[name]! }) !== fieldsText({ [name]: haveFields[name]! }));
      const parts = setChange(Object.keys(haveFields), Object.keys(wantFields));
      const words = [
        ...(parts.added.length > 0 ? [`adds ${parts.added.join(', ')}`] : []),
        ...(parts.removed.length > 0 ? [`removes ${parts.removed.join(', ')}`] : []),
        ...(changed.length > 0 ? [`changes ${changed.join(', ')}`] : []),
      ];
      differences.push(`fields (${words.join(', ')})`);
    }
    const domains = setParts(storedDomains(have.settings.domains ?? []), storedDomains(want.domains ?? []));
    if (domains !== undefined) differences.push(`allowed domains ${domains}`);
  }
  return differences;
}

/** The host of `url`, or `another address` when it is no url. */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'another address';
  }
}

/** Allowed domains as Siren stores them: trimmed, lowercased, each once. */
function storedDomains(domains: readonly string[]): string[] {
  return [...new Set(domains.map((domain) => domain.trim().toLowerCase()))];
}

/** A custom event's fields in one comparable text, keys sorted, `required` false when left out. */
function fieldsText(fields: Record<string, { type: string; required?: boolean }> | undefined): string {
  const entries = Object.entries(fields ?? {})
    .map(([name, field]) => `${name}:${field.type}:${field.required === true ? 1 : 0}`)
    .sort();
  return entries.join(',');
}

/** `, allowing a, b` for a new custom event that names domains, else nothing. */
function allowing(feature: AppFeatureDeclaration): string {
  if (feature.kind !== FeatureKind.CustomEvent) return '';
  const domains = storedDomains(feature.domains ?? []);
  return domains.length > 0 ? `, allowing ${domains.join(', ')}` : ', from the app\'s server only';
}

/**
 * The changes applying `want` to `have` would make, or, when `have` is
 * undefined, what applying it makes. Never names the app's url, which may
 * have come from the environment, nor any secret.
 */
export function appChanges(have: App | undefined, want: DeclareAppParams): AppChanges {
  const features = want.features ?? [];
  if (have === undefined) {
    const parts = ['a key', ...(want.url != null ? ['an address'] : []), ...(features.length > 0 ? [`${features.length} ${features.length === 1 ? 'feature' : 'features'}`] : [])];
    const lines = [`makes the app with ${parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`}`];
    for (const feature of features) lines.push(`adds feature ${featureName(feature.kind, feature.key)}${allowing(feature)}`);
    const lineFeatures = [null, ...features.map((feature) => ({ key: feature.key, kind: feature.kind, ref: null, origin: null }))];
    return { isNew: true, lines, lineFeatures, dropped: [], kept: [], keptFeatures: [] };
  }

  const lines: string[] = [];
  if (want.name.trim() !== have.name) lines.push(`name: ${have.name} becomes ${want.name.trim()}`);
  if ((want.description ?? '') !== have.description) lines.push(`description: ${quoted(have.description)} becomes ${quoted(want.description)}`);

  const hasAddress = have.address !== null && have.address !== undefined;
  if (want.url == null) {
    if (hasAddress) lines.push('removes the address and its delivery log, since the file names no url');
  } else if (!hasAddress) {
    lines.push('adds an address, with a new signing secret');
  } else if (want.url !== have.url) {
    // The hosts only: the url may come from the environment, and the plan never names it.
    const was = hostOf(have.url ?? '');
    const now = hostOf(want.url);
    lines.push(was === now ? `moves the address to another path on ${now}, keeping its signing secret` : `moves the address from ${was} to ${now}, keeping its signing secret`);
  }
  if (want.url != null) {
    const events = setLine('events', hasAddress ? have.events : [], want.events ?? []);
    if (events !== undefined) lines.push(events);
  }
  if (have.apiKey !== null && have.apiKey !== undefined) {
    const scopes = setLine('key scopes', storedScopes(have.apiKey.scopes ?? have.scopes), storedScopes(want.scopes ?? []));
    if (scopes !== undefined) lines.push(scopes);
  }
  // Only a file that names contacts changes them. One that names none keeps the app's own.
  if (want.contacts !== undefined) {
    const contacts = setLine('problem contacts', have.contacts ?? [], storedContacts(want.contacts));
    if (contacts !== undefined) lines.push(contacts);
  }

  const dropped: DroppedFeature[] = [];
  const lineFeatures: Array<ChangeFeature | null> = lines.map(() => null);
  const named = new Set(features.map((feature) => `${feature.kind} ${feature.key}`));
  for (const feature of features) {
    const held = have.features.find((item) => item.kind === feature.kind && item.key === feature.key);
    const name = featureName(feature.kind, feature.key);
    const before = lines.length;
    if (held === undefined) {
      lines.push(`adds feature ${name}${allowing(feature)}`);
      lineFeatures.push({ key: feature.key, kind: feature.kind, ref: null, origin: null });
      continue;
    }
    const differences = featureDifferences(held, feature);
    if (held.status === 'archived') {
      // Siren makes a named archived feature active again every time, and one made in the dashboard becomes the file's.
      const adopted = madeInDashboard(held) ? ', made in the dashboard, and adopts it' : '';
      lines.push(`brings back the archived feature ${name}${adopted}${differences.length > 0 ? `, with a new ${differences.join(', ')}` : ''}`);
    } else if (madeInDashboard(held)) {
      // Siren hands the feature to the file once the file names it, so this is a change even when nothing else differs.
      lines.push(`adopts feature ${name}, made in the dashboard${differences.length > 0 ? `, with a new ${differences.join(', ')}` : ''}`);
    } else if (differences.length > 0) {
      lines.push(`changes feature ${name}: ${differences.join(', ')}`);
    }
    if (lines.length > before) lineFeatures.push(changeFeature(held));
  }
  const kept: string[] = [];
  const keptFeatures: ChangeFeature[] = [];
  for (const item of have.features) {
    if (named.has(`${item.kind} ${item.key}`)) continue;
    // An archived feature the file leaves out stays as it is, so the plan names none.
    if (item.status === 'archived') continue;
    if (madeInDashboard(item)) {
      // Apps screen review, round 3, CLI list item 1: Siren keeps it, and says so in the PUT answer's `kept`.
      // Review round 3, C3-4: the hint runs as printed, so it names the app, and --yes replaces the file.
      // Review round 4, C4-7: the key alone, since the kind made the line three lines long on every diff.
      kept.push(`keeps ${item.key} from the dashboard. siren apps pull ${have.key} --yes adds it to the file.`);
      keptFeatures.push(changeFeature(item));
      continue;
    }
    dropped.push({ item });
  }
  return { isNew: false, lines, lineFeatures, dropped, kept, keptFeatures };
}

/** One record that selects a dropped feature, named, with its page in the app when the tool knows the organization. */
export interface DroppedRecord {
  record: string;
  id: number | string;
  name?: string;
  trashed?: boolean;
  url?: string;
}

/**
 * What archiving a feature costs the records that select it, in the
 * dashboard's words, which lead into the list of those records (Siren's
 * frontend/src/platform/saas/apps/apps.ts, `archiveWords`, review round 2,
 * A2-1). Siren never calls an archived feature, so each kind says what its
 * records get instead.
 */
export function archiveWords(kind: string, appName: string, one = false): string {
  // Review round 4, C4-n15: one record reads as one, not as "these programs".
  const pick = (many: string, single: string) => (one ? single : many);
  switch (kind) {
    case FeatureKind.IncentiveType:
      return `Siren stops asking ${appName}. ${pick('These programs earn', 'This program earns')} no reward from it until you pick another way to pay on ${pick('each', 'it')}:`;
    case FeatureKind.PostConversionAction:
      return `Siren stops telling ${appName} about approved conversions in ${pick('these programs', 'this program')}:`;
    case FeatureKind.PostAllocationAction:
      return `Siren stops telling ${appName} about ${pick("these distributors'", "this distributor's")} allocations:`;
    case FeatureKind.PayoutMethod:
      return `Siren stops paying through ${appName}. Payouts ${pick('these autofulfillers', 'this autofulfiller')} would send stay unpaid until you pick another way to pay:`;
    case FeatureKind.ProgramGroupSorter:
      return `Siren stops asking ${appName}. Sales in ${pick('these groups', 'this group')} wait in Needs attention, and ${pick('their', 'its')} programs pay nothing, until you pick another structure on ${pick('each', 'it')}:`;
    default:
      return `Siren stops asking ${appName}. Work on ${pick('these', 'this record')} that needs its answer waits in Needs attention until you pick something else on ${pick('each', 'it')}:`;
  }
}

/** The record kinds `usedBy` names, as the words a person reads. */
const RECORD_WORDS: Readonly<Record<string, string>> = {
  program: 'program',
  distributor: 'distributor',
  programGroup: 'program group',
  collaboratorGroup: 'collaborator group',
  autofulfiller: 'autofulfiller',
  distribution: 'distribution',
};

/** A record in a plan line, as `program 26 · Spring partners, in the trash`, then its page. */
export function droppedRecordWords(use: DroppedRecord): string {
  const named = use.name === undefined || use.name === '' ? '' : ` · ${use.name}`;
  const trashed = use.trashed === true ? ', in the trash' : '';
  return `${RECORD_WORDS[use.record] ?? use.record} ${String(use.id)}${named}${trashed}${use.url === undefined ? '' : ` ${use.url}`}`;
}

/** The records that select `item`, from `usedBy` as `GET /apps/{key}` answers it, with the names Siren gave them. */
export function droppedRecords(item: AppFeature): DroppedRecord[] {
  if (!Array.isArray(item.usedBy)) return [];
  return (item.usedBy as Array<Record<string, unknown>>)
    .filter((use) => typeof use.record === 'string' && (typeof use.id === 'number' || typeof use.id === 'string'))
    .map((use) => ({
      record: use.record as string,
      id: use.id as number | string,
      ...(typeof use.name === 'string' && use.name !== '' ? { name: use.name } : typeof use.distributorName === 'string' && use.distributorName !== '' ? { name: use.distributorName } : {}),
      ...(use.trashed === true ? { trashed: true } : {}),
    }));
}

/** What an archived feature's open asks are about, by its kind, for the line that counts them. */
function openAskNoun(kind: string, one: boolean): string {
  switch (kind) {
    case FeatureKind.IncentiveType:
    case FeatureKind.IncentiveResolver:
    case FeatureKind.ProgramGroupSorter:
      return one ? 'sale waits' : 'sales wait';
    case FeatureKind.PayoutMethod:
      return one ? 'payout waits' : 'payouts wait';
    default:
      return one ? 'open ask waits' : 'open asks wait';
  }
}

/** A dropped feature's line in the plan, the records it names, how many more `usedBy` left out, and what waits on a person after it. */
export interface DroppedLine {
  line: string;
  records: DroppedRecord[];
  more: number;
  /** How many open asks the feature has, from `openRequests`. */
  openAsks: number;
  /** How many of them Siren holds for a person once it is archived, when the tool read each ask's program. */
  waitingAsks?: number;
  /** How many of them Siren drops or pays nothing for, since their program no longer pays through the feature. */
  droppedAsks?: number;
  /** How many of them Siren holds while their program is in the trash (review round 10, C10-2). */
  trashedAsks?: number;
  /** The tells Siren holds for a person about a feature it deletes, which then can't be sent (review round 10, C10-1). */
  heldTells?: string[];
  /** What becomes of its deleted records and its open asks, with the command that lists the asks, printed after the records. */
  after?: string;
}

/** The tells Siren holds for a person about one feature, and the commands that clear them, for {@link droppedLine}. */
export interface HeldTells {
  /** Each tell's id. */
  ids: string[];
  /** Each tell's short id, as the commands take it. */
  shorts: string[];
  /** The close command for one short id. */
  close: (short: string) => string;
  /** The command that lists them. */
  list: string;
}

/**
 * The open asks of an incentive type the file leaves out, split by what
 * their programs do now (review round 9, C9-1): how many belong to a
 * program that still pays through the feature, which Siren holds for a
 * person, and for each program that no longer does, its asks and why.
 */
export interface AskSplit {
  waiting: number;
  dropping: Array<{ program: number; standing: 'moved' | 'deleted'; asks: number }>;
  /** The asks of each program in the trash, which Siren holds until a restore or a purge (review round 10, C10-2). */
  trashed?: Array<{ program: number; asks: number }>;
}

/** `program 63`, `programs 63 and 64`. */
function programsNamed(ids: readonly number[]): string {
  const sorted = [...ids].sort((a, b) => a - b).map(String);
  return sorted.length === 1 ? `Program ${sorted[0]!}` : `Programs ${sorted.slice(0, -1).join(', ')} and ${sorted.at(-1)!}`;
}

/**
 * What becomes of the open asks of programs in the trash (review round 10,
 * C10-2): from PR 1188's 4ceacdc60d Siren holds them until the program is
 * restored or purged, and only a purge drops them.
 */
function trashedWords(trashed: NonNullable<AskSplit['trashed']>): string[] {
  if (trashed.length === 0) return [];
  const n = trashed.reduce((sum, one) => sum + one.asks, 0);
  const one = trashed.length === 1;
  return [
    `${programsNamed(trashed.map((t) => t.program))} ${one ? 'is' : 'are'} in the trash, so Siren holds ${one ? 'its' : 'their'} ${n === 1 ? 'open ask' : `${n} open asks`} until ${one ? 'the program is' : 'each is'} restored or purged. A purge drops ${n === 1 ? 'it' : 'them'}, and ${n === 1 ? 'that sale earns' : 'those sales earn'} nothing from the app.`,
  ];
}

/** What becomes of the open asks whose programs no longer pay through the feature, a sentence for moved programs and one for deleted ones. */
function droppingWords(dropping: AskSplit['dropping']): string[] {
  const words: string[] = [];
  const moved = dropping.filter((one) => one.standing === 'moved');
  const gone = dropping.filter((one) => one.standing === 'deleted');
  const count = (list: typeof dropping) => list.reduce((sum, one) => sum + one.asks, 0);
  if (moved.length > 0) {
    const n = count(moved);
    const one = moved.length === 1;
    words.push(`${programsNamed(moved.map((m) => m.program))} ${one ? 'pays' : 'pay'} another way now, so Siren drops ${one ? 'its' : 'their'} ${n === 1 ? 'open ask' : `${n} open asks`}, and ${n === 1 ? 'that sale earns' : 'those sales earn'} nothing from the app.`);
  }
  if (gone.length > 0) {
    const n = count(gone);
    const one = gone.length === 1;
    words.push(`${programsNamed(gone.map((g) => g.program))} ${one ? 'is' : 'are'} deleted, so Siren drops ${one ? 'its' : 'their'} ${n === 1 ? 'open ask' : `${n} open asks`}, and ${n === 1 ? 'that sale earns' : 'those sales earn'} nothing from the app.`);
  }
  return words;
}

/**
 * What a record in the trash that still selects the feature costs (review
 * round 9, C9-n5): it keeps the feature archived until it is purged or
 * selects something else. From PR 1188's 4ceacdc60d a restore brings it
 * back, so the line claims nothing about what it earns (review round 10,
 * C10-2).
 */
function deletedRecordsWords(item: AppFeature, deleted: readonly DroppedRecord[]): string | undefined {
  if (deleted.length === 0) return undefined;
  const one = deleted.length === 1;
  const kinds = new Set(deleted.map((use) => use.record));
  const word = kinds.size === 1 ? (RECORD_WORDS[deleted[0]!.record] ?? deleted[0]!.record) : 'record';
  const ids = deleted.map((use) => String(use.id));
  const named = `${word.charAt(0).toUpperCase()}${word.slice(1)}${one ? '' : 's'} ${one ? ids[0]! : `${ids.slice(0, -1).join(', ')} and ${ids.at(-1)!}`}`;
  const incentive = item.kind === FeatureKind.IncentiveType;
  const instead = incentive ? `give ${one ? 'it' : 'each'} another incentiveType` : `pick something else on ${one ? 'it' : 'each'}`;
  return `${named} ${one ? 'is' : 'are'} in the trash, and ${one ? 'keeps' : 'keep'} ${item.key} archived until you purge ${one ? 'it' : 'them'} or ${instead}.`;
}

/**
 * The line for a feature the file leaves out, once apply has read how many
 * records select it: Siren archives it while any does and deletes it
 * otherwise. `uses` is how many records select it, Siren's `uses` less its
 * `openRequests` (review round 8, C8-1), and undefined when that read
 * failed. When records select it, the line says what archiving costs them
 * and `records` names each one, with its page, so a person sees before the
 * question who stops being paid or told (Apps screen review, round 2, item
 * 2). Records past the ones `usedBy` lists are counted. A record in the
 * trash still selects it and pays no one, so it is counted apart (review
 * round 9, C9-1 and C9-n5). Siren also keeps a feature while an open ask
 * waits on it. It holds each ask whose program still pays through the
 * feature for a person once it is archived, and `list` names the command
 * that shows them. `split` says which asks those are, from each ask's
 * program. Without it, an incentive type no live record selects has asks
 * only for programs that pay another way now.
 */
export function droppedLine(item: AppFeature, uses: number | undefined, appName = 'the app', records: DroppedRecord[] = [], open = 0, list?: string, split?: AskSplit, tells?: HeldTells): DroppedLine {
  const name = featureName(item.kind, item.key);
  if (uses === undefined) return { line: `removes feature ${name}: Siren archives it if a record selects it, and deletes it otherwise`, records: [], more: 0, openAsks: 0 };
  const deleted = records.filter((use) => use.trashed === true);
  const live = Math.max(0, uses - deleted.length);
  const incentive = item.kind === FeatureKind.IncentiveType;
  // Review round 9, C9-1: Siren drops the open asks of each program that pays another way now (PR 1188's 289fa1603d),
  // whatever else selects the feature, so the asks were read with their programs. A read that failed falls back to
  // round 8's rule: an incentive type no live record selects has asks only for programs that pay another way now.
  const guessed = split === undefined && incentive && live === 0 && open > 0;
  const waiting = split === undefined ? (guessed ? 0 : open) : Math.min(open, split.waiting);
  const sentences: string[] = [];
  const trashWords = deletedRecordsWords(item, deleted);
  if (trashWords !== undefined) sentences.push(trashWords);
  if (waiting > 0) sentences.push(`Then ${waiting} ${openAskNoun(item.kind, waiting === 1)} on a person, since Siren holds an archived feature's open asks.${list === undefined ? '' : ` ${list} lists ${waiting === 1 ? 'it' : 'them'}.`}`);
  if (guessed) sentences.push(`No program pays through it now, so Siren drops its ${open === 1 ? 'open ask' : `${open} open asks`}, and ${open === 1 ? 'that sale earns' : 'those sales earn'} nothing from the app.`);
  if (split !== undefined) sentences.push(...droppingWords(split.dropping), ...trashedWords(split.trashed ?? []));
  const dropped = split === undefined ? (guessed ? open : 0) : split.dropping.reduce((sum, one) => sum + one.asks, 0);
  const held = split?.trashed?.reduce((sum, one) => sum + one.asks, 0) ?? 0;
  const counts = { openAsks: open, ...(split === undefined ? {} : { waitingAsks: waiting, droppedAsks: dropped, ...(held > 0 ? { trashedAsks: held } : {}) }) };
  const after = sentences.length === 0 ? {} : { after: sentences.join(' ') };
  if (uses === 0 && open === 0) {
    const line = `removes feature ${name}: nothing selects it, so Siren deletes it`;
    // Review round 10, C10-1: Siren's openRequests counts asks only, and it deletes the feature while it holds a tell
    // for it, which can't be sent after that and stays open until a close.
    if (tells === undefined || tells.ids.length === 0) return { line, records: [], more: 0, openAsks: 0 };
    const one = tells.ids.length === 1;
    const stranded = one
      ? `Siren holds its tell ${tells.shorts[0]!} for you, and once the feature is gone the tell can't be sent and stays open. ${tells.close(tells.shorts[0]!)} clears it.`
      : `Siren holds ${tells.ids.length} of its tells for you, and once the feature is gone they can't be sent and stay open. ${tells.list} lists them, and siren apps close clears each one.`;
    return { line, records: [], more: 0, openAsks: 0, heldTells: tells.ids, after: stranded };
  }
  if (uses === 0) return { line: `archives feature ${name}: no record selects it, and Siren keeps it while its open asks wait`, records: [], more: 0, ...counts, ...after };
  const selects = uses === 1 ? '1 record selects' : `${uses} records select`;
  // With no records to list, as from a Siren that names none, the line says only what Siren does.
  // Review round 3, C3-n7: a feature records select is archived, not removed, and the verb says so.
  if (records.length === 0) return { line: `archives feature ${name}: ${selects} it, so Siren keeps it and never calls it`, records, more: 0, ...counts, ...after };
  const more = Math.max(0, uses - records.length);
  if (live === 0) return { line: `archives feature ${name}: only ${deleted.length === 1 ? 'a record in the trash selects' : 'records in the trash select'} it, so Siren keeps it:`, records, more, ...counts, ...after };
  const lead = deleted.length === 0 ? selects : `${live === 1 ? '1 record selects' : `${live} records select`} it, and ${deleted.length === 1 ? '1 in the trash does' : `${deleted.length} in the trash do`} too. ${archiveWords(item.kind, appName, false)}`;
  if (deleted.length > 0) return { line: `archives feature ${name}: ${lead}`, records, more, ...counts, ...after };
  return { line: `archives feature ${name}: ${selects} it. ${archiveWords(item.kind, appName, uses === 1)}`, records, more, ...counts, ...after };
}
