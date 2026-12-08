import type { Plan, PlanChanges } from '../../resources/plans';
import { contextOf } from '../context';
import type { CommandInput } from '../context';
import { styleFor } from '../style';
import type { Style } from '../style';
import { CliUsageError } from '../targets';
import { changesNothing, changesOf, nothingToLaunch, countsLine, datedWhen, emailForecastLines, emailLines, fieldChange, kindOf, nameKey, planIdOf, rows, sameNameNotices, say, sharedNames, wrapped } from './plans';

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

const CHANGE_WORDS: Readonly<Record<string, string>> = { new: 'new', changed: 'changed', removed: 'removed', existing: 'uses existing', missing: 'not in Siren', trashed: 'in the trash' };

/** Wraps `text` after `lead`, its further lines starting with `indent`: a terminal's {@link Style.wrap}, or none. */
type TreeWrap = (lead: string, text: string, indent: string) => string;

const unwrapped: TreeWrap = (lead, text) => `${lead}${text}`;

/** The characters a tree is drawn with. */
interface TreeMarks {
  branch: string;
  last: string;
  through: string;
  arrow: string;
  /** The arrow of a link to or from a record the org lacks, which launch skips or which stops the launch. */
  skipped: string;
}

const BOXES: TreeMarks = { branch: '├─ ', last: '└─ ', through: '│  ', arrow: '→', skipped: '⇢' };
const ASCII: TreeMarks = { branch: '|- ', last: '`- ', through: '|  ', arrow: '->', skipped: '..>' };

/**
 * True for a link launch skips: to or from a record the org lacks (`missing`), or one in its trash (`trashed`,
 * 72e900a5a0), which Siren words "would earn from ..., but it is in the trash, so launch skips it".
 */
export function skippedLink(link: Row): boolean {
  return link.missing === true || link.trashed === true;
}

/**
 * What launch does about a link it skips, from the end of Siren's text, such as "launch skips it" or "the plan can't
 * launch". Empty for any other link.
 */
function missingEffect(link: Row): string {
  if (!skippedLink(link)) return '';
  const match = /, so ([^,]+)$/.exec(say(link.text));
  return match === null ? (link.trashed === true ? 'in the trash' : 'not in Siren') : match[1]!;
}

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

/**
 * One kind's records as table rows. At a terminal each column wraps within
 * its width, whole: a cut name or detail can mislead, as "R8 Summer Ambassa…"
 * names three emails and a cut "Nobody this plan moves gets this email: …"
 * can say the opposite of the whole line (round 9). Piped, nothing wraps.
 */
function kindTable(out: Style, records: readonly Row[]): string[] {
  const headers = ['CHANGE', 'KEY', 'NAME', 'ID', 'DETAILS'];
  const body = records.map((record) => [
    changeWord(record),
    say(record.key),
    // A record Siren has goes by the name it holds, as plan changes names it, and a new full name shows in DETAILS.
    say(typeof record.liveName === 'string' && record.liveName !== '' ? record.liveName : record.name),
    idOf(record),
    // A changed record says what each field goes from and to, as plan changes does, then its other lines.
    [
      ...rows(record.fields).map(fieldChange),
      ...(Array.isArray(record.meta) ? record.meta : []).filter((meta): meta is string => typeof meta === 'string' && meta !== '').map(say),
    ].join('; '),
  ]);
  // DETAILS holds sentences, so it keeps about two fifths of the terminal and NAME wraps first.
  const least = [0, 0, 0, 0, Math.min(40, Math.floor(out.width * 0.4))];
  return out.table(headers, body, out.rich ? out.width : Number.POSITIVE_INFINITY, least);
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
export function connectionTrees(report: PlanChanges, marks: TreeMarks = BOXES, wrap: TreeWrap = unwrapped): { trees: string[][]; loose: string[] } {
  const records = rows(report.records);
  const shared = sharedNames(records);
  const byKey = new Map(records.filter((record) => say(record.key) !== '').map((record) => [say(record.key), record]));
  const given = linkNames(rows(report.links));
  const links = rows(report.links).map((link) => ({ from: say(link.from), to: say(link.to), label: say(link.label), effect: missingEffect(link) }));
  const out = new Map<string, Array<{ to: string; label: string; effect: string }>>();
  const into = new Set<string>();
  for (const link of links) {
    out.set(link.from, [...(out.get(link.from) ?? []), { to: link.to, label: link.label, effect: link.effect }]);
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
      const below = `${prefix}${last ? '   ' : marks.through}`;
      // A link launch skips, or one that stops it, draws with its own arrow and says which (af1791c144).
      const arrow = child.effect === '' ? marks.arrow : marks.skipped;
      const effect = child.effect === '' ? '' : `, ${child.effect}`;
      const text = `${child.label} ${arrow} ${nodeLabel(byKey.get(child.to), child.to, shared, given.get(child.to))}${again ? ', drawn above' : ''}${effect}`;
      // A wrapped line hangs under its own text, with the line down to its children drawn through it.
      lines.push(...wrap(`${prefix}${last ? marks.last : marks.branch}`, text, `${below}${!again && (out.get(child.to) ?? []).length > 0 ? marks.through : '   '}`).split('\n'));
      if (!again) grow(child.to, below, lines);
    });
  };
  // Roots first: records with links out and none in. Then whatever a loop left undrawn.
  for (const key of [...order.filter((key) => out.has(key) && !into.has(key)), ...order.filter((key) => out.has(key))]) {
    if (drawn.has(key)) continue;
    const lines = wrap('', nodeLabel(byKey.get(key), key, shared, given.get(key)), marks.through).split('\n');
    grow(key, '', lines);
    trees.push(lines);
  }
  const loose = records.filter((record) => !linked.has(say(record.key))).map((record) => nodeLabel(record, say(record.key), shared));
  return { trees, loose };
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
  const links = rows(report.links).map((link) => ({ from: say(link.from), to: say(link.to), label: say(link.label), missing: skippedLink(link) }));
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
    // A dotted edge for a link launch skips, or one that stops it.
    lines.push(`  ${idFor(link.from)} ${link.missing ? '-.->' : '-->'}|"${text(link.label)}"| ${idFor(link.to)}`);
  }
  const fills: Record<string, string> = { new: 'fill:#e6f4ea,stroke:#1e8e3e', changed: 'fill:#fef7e0,stroke:#b06000', removed: 'fill:#fce8e6,stroke:#c5221f', existing: 'fill:#f1f3f4,stroke:#5f6368', missing: 'fill:#ffffff,stroke:#c5221f,stroke-dasharray:4 3', trashed: 'fill:#f1f3f4,stroke:#b06000,stroke-dasharray:4 3' };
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
  // Every email launching sends, as plan changes lists them, since a launch can't take one back (Source 18169).
  const forecast = emailForecastLines(report);
  if (forecast.length > 0) lines.push('', ...forecast.map((line, at) => (at === 0 ? heading(line) : line)));
  if (records.length === 0) lines.push('The plan changes no records.');

  for (const kind of kindsOf(records)) {
    lines.push('', heading(kindTitle(kind)), ...kindTable(out, records.filter((record) => say(record.kind) === kind)));
  }

  const { trees, loose } = connectionTrees(report, marks, (lead, text, indent) => out.wrap(lead, text, indent));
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
    lines.push('', heading('Schedule'), ...out.table(['WHEN', 'RECORD', 'WHAT'], dated.map((entry) => [datedWhen(entry), named(say(entry.key)), say(entry.text)]), out.rich ? out.width : Number.POSITIVE_INFINITY));
  }

  // Each email as the person would read it, from the sample Siren draws into the change report (UAT round 5),
  // each line wrapped flush under itself, as a mail reader shows a paragraph.
  const emails = records.filter((record) => typeof record.email === 'object' && record.email !== null);
  if (emails.length > 0) {
    lines.push('', heading(`How each email reads (${emails.length})`));
    emails.forEach((record, at) => lines.push(...(at === 0 ? [] : ['']), `  ${say(record.name) || say(record.key)}`, ...wrapped(out, emailLines(record.email, '    '), '')));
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
  if (problems.length === 0 && changesNothing(report)) nothingToLaunch(run, out, report, id);
  else if (problems.length === 0) run.hint(out, `${out.command(run.command(`plan launch ${id}`))} makes these changes, after asking.`);
  return 0;
}
