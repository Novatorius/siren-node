import type { Plan, PlanChanges } from '../../resources/plans';
import { contextOf } from '../context';
import type { CommandInput } from '../context';
import { styleFor, visibleLength } from '../style';
import type { Style } from '../style';
import { CliUsageError } from '../targets';
import { changesNothing, changesOf, countsLine, emailLines, kindOf, nameKey, planIdOf, rows, sameNameNotices, say, sharedNames } from './plans';

/*
 * `siren plan preview <id>`: a plan's change report laid out to read at a
 * glance. A table for each kind of record, the links drawn as trees, the
 * records nothing links to, the dates in order, then what Siren flags.
 * --format mermaid prints the same graph as a Mermaid flowchart. Every
 * link label prints as Siren sends it, so a label Siren adds later needs
 * no change here.
 */

type Row = Record<string, unknown>;

/** The kinds in the order their tables print. A kind Siren adds later prints after these, in the order the report names it. */
const KIND_ORDER = ['program', 'program_group', 'collaborator_group', 'collaborator', 'distributor', 'condition_set', 'enroller', 'notification'];

/** The fewest columns DETAILS gets at a terminal before NAME and KEY are cut to give it more. */
const DETAILS_ROOM = 24;

const CHANGE_WORDS: Readonly<Record<string, string>> = { new: 'new', changed: 'changed', removed: 'removed', existing: 'uses existing' };

/** The characters a tree is drawn with. */
interface TreeMarks {
  branch: string;
  last: string;
  through: string;
  arrow: string;
}

const BOXES: TreeMarks = { branch: '├─ ', last: '└─ ', through: '│  ', arrow: '→' };
const ASCII: TreeMarks = { branch: '|- ', last: '`- ', through: '|  ', arrow: '->' };

/** True when the terminal's locale reads UTF-8, so box characters draw. Windows terminals do. */
export function speaksUtf8(env: Readonly<Record<string, string | undefined>>, platform: string = process.platform): boolean {
  if (platform === 'win32') return true;
  const locale = [env.LC_ALL, env.LC_CTYPE, env.LANG].find((value) => value !== undefined && value !== '');
  return locale !== undefined && /utf-?8/i.test(locale);
}

function changeWord(record: Row): string {
  return CHANGE_WORDS[say(record.change)] ?? (say(record.change) || 'uses existing');
}

/** A kind in words, as a table's title: `collaborator_group` reads "Collaborator groups". */
function kindTitle(kind: string): string {
  const words = kind.replace(/_/g, ' ');
  const plural = /[^aeiou]y$/.test(words) ? `${words.slice(0, -1)}ies` : /s$/.test(words) ? words : `${words}s`;
  return `${plural.charAt(0).toUpperCase()}${plural.slice(1)}`;
}

/** The id of a record Siren already has, from the report's id or the end of its link, or blank for a new one. */
function idOf(record: Row): string {
  if (typeof record.id === 'number' || (typeof record.id === 'string' && /^\d+$/.test(record.id))) return String(record.id);
  const match = typeof record.url === 'string' ? /\/(\d+)\/?$/.exec(record.url) : null;
  return match === null ? '' : match[1]!;
}

/** The kinds a report holds, in {@link KIND_ORDER}, then any other in the order it first appears. */
function kindsOf(records: readonly Row[]): string[] {
  const seen = [...new Set(records.map((record) => say(record.kind)))];
  return [...KIND_ORDER.filter((kind) => seen.includes(kind)), ...seen.filter((kind) => !KIND_ORDER.includes(kind))];
}

/** `text` cut to `room` columns with an ellipsis, or as it is when it fits. */
function cut(text: string, room: number, ascii: boolean): string {
  if (visibleLength(text) <= room) return text;
  const mark = ascii ? '...' : '…';
  return `${text.slice(0, Math.max(0, room - mark.length)).trimEnd()}${mark}`;
}

/**
 * One kind's records as table rows. At a terminal DETAILS is cut to the
 * room the other columns leave, so each record keeps to one line. Piped,
 * nothing is cut.
 */
function kindTable(out: Style, records: readonly Row[], ascii: boolean): string[] {
  const headers = ['CHANGE', 'KEY', 'NAME', 'ID', 'DETAILS'];
  const body = records.map((record) => [
    changeWord(record),
    say(record.key),
    say(record.name),
    idOf(record),
    (Array.isArray(record.meta) ? record.meta : [])
      .filter((meta): meta is string => typeof meta === 'string' && meta !== '')
      .map(say)
      .join('; '),
  ]);
  if (out.rich) {
    const widths = [0, 1, 2, 3].map((column) => Math.max(...[headers, ...body].map((row) => visibleLength(row[column]!))));
    const roomLeft = () => out.width - widths.reduce((sum, one) => sum + one, 0) - 2 * 4;
    // DETAILS keeps at least DETAILS_ROOM columns: a long NAME, then a long KEY, is cut to make it.
    for (const [column, floor] of [
      [2, 16],
      [1, 10],
    ] as const) {
      const short = DETAILS_ROOM - roomLeft();
      if (short > 0) widths[column] = Math.max(floor, widths[column]! - short);
    }
    for (const row of body) for (const column of [1, 2]) row[column] = cut(row[column]!, widths[column]!, ascii);
    // A terminal too narrow even then wraps DETAILS in place of cutting it to nothing.
    if (roomLeft() >= DETAILS_ROOM) for (const row of body) row[4] = cut(row[4]!, roomLeft(), ascii);
  }
  return out.table(headers, body, out.rich ? out.width : Number.POSITIVE_INFINITY);
}

/** The name Siren gives each end of a link, by key, so a record outside the plan prints by name and not by its key. */
function linkNames(links: Row[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const link of links) {
    for (const [key, name] of [[say(link.from), say(link.fromName)], [say(link.to), say(link.toName)]] as const) if (key !== '' && name !== '' && !names.has(key)) names.set(key, name);
  }
  return names;
}

/** A record as a node of the graph: its name, its key when another record shares the name, its kind and its change. */
function nodeLabel(record: Row | undefined, key: string, shared: Set<string>, given = ''): string {
  if (record === undefined) return `${given || key} (not in this plan)`;
  const name = say(record.name) || given || say(record.key);
  const keyed = shared.has(nameKey(record)) ? `${name}, key ${say(record.key)}` : name;
  return `${keyed} (${kindOf(record)}, ${changeWord(record)})`;
}

/**
 * The links as trees, one for each record that starts a chain, each child
 * under its parent with the link's label on the edge. A record whose
 * links already printed is named again, not drawn twice, so a loop ends.
 */
export function connectionTrees(report: PlanChanges, marks: TreeMarks = BOXES): { trees: string[][]; loose: string[] } {
  const records = rows(report.records);
  const shared = sharedNames(records);
  const byKey = new Map(records.filter((record) => say(record.key) !== '').map((record) => [say(record.key), record]));
  const given = linkNames(rows(report.links));
  const links = rows(report.links).map((link) => ({ from: say(link.from), to: say(link.to), label: say(link.label) }));
  const out = new Map<string, Array<{ to: string; label: string }>>();
  const into = new Set<string>();
  for (const link of links) {
    out.set(link.from, [...(out.get(link.from) ?? []), { to: link.to, label: link.label }]);
    into.add(link.to);
  }
  const linked = new Set(links.flatMap((link) => [link.from, link.to]));
  const order = [...records.map((record) => say(record.key)), ...links.flatMap((link) => [link.from, link.to])].filter((key, at, all) => key !== '' && all.indexOf(key) === at);
  const drawn = new Set<string>();
  const trees: string[][] = [];
  const grow = (key: string, prefix: string, lines: string[]) => {
    drawn.add(key);
    const children = out.get(key) ?? [];
    children.forEach((child, at) => {
      const last = at === children.length - 1;
      const again = drawn.has(child.to) && (out.get(child.to) ?? []).length > 0;
      lines.push(`${prefix}${last ? marks.last : marks.branch}${child.label} ${marks.arrow} ${nodeLabel(byKey.get(child.to), child.to, shared, given.get(child.to))}${again ? ', drawn above' : ''}`);
      if (!again) grow(child.to, `${prefix}${last ? '   ' : marks.through}`, lines);
    });
  };
  // Roots first: records with links out and none in. Then whatever a loop left undrawn.
  for (const key of [...order.filter((key) => out.has(key) && !into.has(key)), ...order.filter((key) => out.has(key))]) {
    if (drawn.has(key)) continue;
    const lines = [nodeLabel(byKey.get(key), key, shared, given.get(key))];
    grow(key, '', lines);
    trees.push(lines);
  }
  const loose = records.filter((record) => !linked.has(say(record.key))).map((record) => nodeLabel(record, say(record.key), shared));
  return { trees, loose };
}

/** A date Siren sends, such as 2027-01-04T00:00:00-05:00, as 2027-01-04 00:00 -05:00. Anything else prints as sent. */
function whenText(at: string): string {
  const match = /^(\d{4}-\d\d-\d\d)T(\d\d:\d\d)(?::\d\d(?:\.\d+)?)?(Z|[+-]\d\d:?\d\d)?$/.exec(at);
  if (match === null) return at;
  return `${match[1]} ${match[2]}${match[3] === undefined ? '' : match[3] === 'Z' ? ' UTC' : ` ${match[3]}`}`;
}

/** Milliseconds for sorting a date Siren sends, or infinity when it isn't one, so those keep their order at the end. */
function when(at: string): number {
  const time = Date.parse(at);
  return Number.isNaN(time) ? Number.POSITIVE_INFINITY : time;
}

/** The report as a Mermaid flowchart: a node per record, a labelled edge per link, and each node classed by its change. */
export function mermaidOf(report: PlanChanges): string {
  const records = rows(report.records);
  const shared = sharedNames(records);
  const given = linkNames(rows(report.links));
  const links = rows(report.links).map((link) => ({ from: say(link.from), to: say(link.to), label: say(link.label) }));
  const ids = new Map<string, string>();
  const idFor = (key: string) => {
    if (!ids.has(key)) ids.set(key, `n${ids.size + 1}`);
    return ids.get(key)!;
  };
  const text = (value: string) => value.replace(/"/g, '#quot;').replace(/</g, '#lt;').replace(/>/g, '#gt;');
  const lines = ['flowchart LR'];
  const classes = new Map<string, string[]>();
  const ordered = kindsOf(records).flatMap((kind) => records.filter((record) => say(record.kind) === kind));
  for (const record of ordered) {
    const key = say(record.key);
    const id = idFor(key === '' ? `#${ids.size}` : key);
    const name = say(record.name) || given.get(key) || key;
    const keyed = shared.has(nameKey(record)) ? `${name}, key ${key}` : name;
    lines.push(`  ${id}["${text(keyed)}<br/>${text(kindOf(record))}, ${text(changeWord(record))}"]`);
    const change = say(record.change) || 'existing';
    classes.set(change, [...(classes.get(change) ?? []), id]);
  }
  for (const link of links) {
    for (const key of [link.from, link.to]) if (!ids.has(key)) lines.push(`  ${idFor(key)}["${text(given.get(key) ?? key)}<br/>not in this plan"]`);
    lines.push(`  ${idFor(link.from)} -->|"${text(link.label)}"| ${idFor(link.to)}`);
  }
  const fills: Record<string, string> = { new: 'fill:#e6f4ea,stroke:#1e8e3e', changed: 'fill:#fef7e0,stroke:#b06000', removed: 'fill:#fce8e6,stroke:#c5221f', existing: 'fill:#f1f3f4,stroke:#5f6368' };
  for (const [change, members] of classes) {
    const name = change.replace(/[^\w]/g, '_');
    if (fills[change] !== undefined) lines.push(`  classDef ${name} ${fills[change]}`);
    lines.push(`  class ${members.join(',')} ${name}`);
  }
  return lines.join('\n');
}

/** `siren plan preview <id>`: the plan's changes as tables, the links as trees, the dates in order, and what Siren flags. Writes nothing. */
export async function planPreview(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  const { io, values } = input;
  const id = planIdOf(input.args[0]);
  const format = typeof values.format === 'string' ? values.format.trim().toLowerCase() : 'text';
  if (format !== 'text' && format !== 'mermaid') throw new CliUsageError(`--format takes text or mermaid, and got ${JSON.stringify(values.format)}.`);
  await run.signedIn();
  const report = await changesOf(run, id);
  if (values.json === true) {
    run.print(JSON.stringify(report, null, 2));
    return 0;
  }
  if (format === 'mermaid') {
    run.print(mermaidOf(report));
    return 0;
  }
  // The version is the plan's, which the change report doesn't carry. A plan read that fails leaves it out.
  let plan: Plan | undefined;
  try {
    plan = await run.siren().plans.get(id);
  } catch {
    plan = undefined;
  }
  const out = styleFor(io, 'stdout', values);
  const ascii = values.ascii === true || !speaksUtf8(io.env);
  const marks = ascii ? ASCII : BOXES;
  const records = rows(report.records);
  const shared = sharedNames(records);
  const heading = (text: string) => (out.rich ? out.bold(text) : text);
  const lines: string[] = [heading(`Plan ${id}: ${say(report.name) || 'Untitled'}${plan === undefined ? '' : `, version ${plan.version}`}`)];
  const counted = countsLine(report);
  if (counted !== undefined) lines.push(counted);
  if (records.length === 0) lines.push('The plan changes no records.');

  for (const kind of kindsOf(records)) {
    lines.push('', heading(kindTitle(kind)), ...kindTable(out, records.filter((record) => say(record.kind) === kind), ascii));
  }

  const { trees, loose } = connectionTrees(report, marks);
  if (trees.length > 0) {
    lines.push('', heading('Connections'));
    trees.forEach((tree, at) => lines.push(...(at === 0 ? [] : ['']), ...tree));
  }
  if (loose.length > 0 && records.length > 1) lines.push('', heading('Not connected to anything in this plan'), ...loose.map((label) => `  ${label}`));

  const dated = rows(report.dated)
    .map((entry, at) => ({ entry, at }))
    .sort((one, two) => when(say(one.entry.at)) - when(say(two.entry.at)) || one.at - two.at)
    .map(({ entry }) => entry);
  if (dated.length > 0) {
    const byKey = new Map(records.map((record) => [say(record.key), record]));
    const named = (key: string) => {
      const record = byKey.get(key);
      if (record === undefined) return key;
      return shared.has(nameKey(record)) ? `${say(record.name)}, key ${key}` : say(record.name) || key;
    };
    lines.push('', heading('Schedule'), ...out.table(['WHEN', 'RECORD', 'WHAT'], dated.map((entry) => [whenText(say(entry.at)), named(say(entry.key)), say(entry.text)]), out.rich ? out.width : Number.POSITIVE_INFINITY));
  }

  // Each email as the person would read it, from the sample Siren draws into the change report (UAT round 5).
  const emails = records.filter((record) => typeof record.email === 'object' && record.email !== null);
  if (emails.length > 0) {
    lines.push('', heading(`Emails (${emails.length})`));
    emails.forEach((record, at) => lines.push(...(at === 0 ? [] : ['']), `  ${say(record.name) || say(record.key)}`, ...emailLines(record.email, '    ')));
  }

  for (const [section, title, extra] of [
    ['stale', 'Changed since the plan was saved', []],
    ['problems', 'Problems that stop a launch', []],
    ['warnings', 'Notices', sameNameNotices(records)],
  ] as const) {
    const entries = [...rows(report[section]), ...extra];
    if (entries.length === 0) continue;
    lines.push('', heading(`${title} (${entries.length})`));
    for (const entry of entries) {
      const where = typeof entry.path === 'string' && entry.path !== '' ? entry.path : section !== 'stale' && typeof entry.key === 'string' ? entry.key : '';
      lines.push(out.wrap('  ', `${where === '' ? '' : `${say(where)}: `}${say(entry.message)}`, '    '));
    }
  }
  run.print(lines.join('\n'));
  const problems = rows(report.problems);
  if (problems.length === 0 && !changesNothing(report)) run.hint(out, `${out.command(run.command(`plan launch ${id}`))} makes these changes, after asking.`);
  return 0;
}
