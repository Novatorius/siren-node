import { isSirenDate, stamp, zoneName } from '../record-view';
import { isoTime } from '../times';
import { clean } from '../style';
import type { Style } from '../style';

/*
 * How the record commands lay out Siren's answers, through the style module
 * (src/cli/style.ts): an aligned table for a list, labels and values for one
 * record. In a terminal nothing passes 80 columns. Through a pipe a list
 * shows every scalar column and each value whole. Every key and value from
 * Siren is cleaned of escape sequences and control characters first.
 */

/** The width the default columns are chosen for when no terminal is measured. */
export const WIDTH = 80;

/** The width a long column counts as when the default columns are chosen. Its values are never cut: the table wraps them. */
const COLUMN = 30;

/** A value as one short, cleaned line: text as it is, null as -, objects as compact JSON. */
export function cell(value: unknown): string {
  if (value === null || value === undefined) return '-';
  if (typeof value === 'string') return clean(value.replace(/\s+/g, ' '));
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  // JSON escapes the C0 controls but not the C1 ones.
  return clean(JSON.stringify(value));
}

/** True for a value a table column can show: text, a number, a boolean or null. */
function scalar(value: unknown): boolean {
  return value === null || ['string', 'number', 'boolean'].includes(typeof value);
}

const NAME_KEYS = ['name', 'fullName', 'title', 'label', 'email'];
const MONEY_KEYS = ['amount', 'value', 'total', 'totalValue', 'subtotal', 'commission', 'balance', 'onHold', 'share', 'orderTotal'];
/** The fields that name an amount's currency, in the order Siren pairs them. */
const CURRENCY_KEYS = ['currency', 'units', 'awardType', 'obligationAwardType'];
const DATE_KEYS = ['dateCreated', 'createdDate', 'createdAt', 'happenedAt', 'date'];

/**
 * The columns a list shows by default (lean output, section 5): the id, the
 * name and the email beside it, the status, the money, the related record
 * by name, and the date. Relation ids such as `engagementId` are left out.
 * A record with none of these keeps every scalar field, `id` first.
 */
export function defaultColumns(keys: readonly string[], ids = true): string[] {
  const first = (candidates: readonly string[]) => candidates.find((key) => keys.includes(key));
  const id = first(['id', 'key']);
  // Every-command run, B14: a record with an id and no name, such as a coupon, is known by its code.
  const named = first(NAME_KEYS) ?? (id === 'id' && keys.includes('code') ? 'code' : undefined);
  // A person's email shows beside the name, since two people can share a name (review round 1, C13).
  const email = named !== undefined && named !== 'email' && keys.includes('email') ? 'email' : undefined;
  // Each related record by name, with its id before it where the row has one, such as COLLABORATOR ID
  // and COLLABORATOR, so a piped row carries every id (review round 2, C2-3). Separate columns split
  // on a tab, where "Ana Ferreira (174)" would need a pattern to read. A terminal shows the first related
  // name alone, so the date still fits in 80 columns, and the record's own id leads to the rest.
  const names = keys.filter((key) => /[a-z]Name$/.test(key) && key !== named);
  // Review round 4, C4-n18: a terminal lists every related name too, and {@link columns} leaves out what doesn't fit.
  const related = names.flatMap((key) => {
    const idKey = key.replace(/Name$/, 'Id');
    return ids && keys.includes(idKey) ? [idKey, key] : [key];
  });
  const chosen = [id, named, email, keys.includes('status') ? 'status' : undefined, ...MONEY_KEYS.filter((key) => keys.includes(key)), ...related, first(DATE_KEYS)].filter((key): key is string => key !== undefined);
  if (chosen.length - (id === undefined ? 0 : 1) < 1) return keys.includes('id') ? ['id', ...keys.filter((key) => key !== 'id')] : [...keys];
  return chosen;
}

/**
 * The columns a list shows: {@link defaultColumns} of the fields every row
 * holds as a scalar, dropped from the right until they fit in `width`.
 */
export function columns(rows: readonly Record<string, unknown>[], width: number = WIDTH, ids = true, shown: (value: unknown) => string = cell): string[] {
  if (rows.length === 0) return [];
  const keys = Object.keys(rows[0]!).filter((key) => rows.every((row) => scalar(row[key])));
  // An amount left as Siren stores it, with no registry to draw it, keeps its currency beside it, so 1840 never shows without a unit.
  const ordered = defaultColumns(keys, ids).flatMap((key) => {
    const unit = MONEY_KEYS.includes(key) && rows.some((row) => typeof row[key] === 'number') ? (key === 'orderTotal' ? ['orderCurrency'] : CURRENCY_KEYS).find((candidate) => keys.includes(candidate)) : undefined;
    return unit === undefined ? [key] : [key, unit];
  });
  const chosen: string[] = [];
  let used = 2;
  for (const key of ordered) {
    // Each column is as wide as it prints, so a time that prints as "Nov 29 00:41" counts 12, not its ISO form's 25.
    const wide = Math.min(COLUMN, Math.max(key.length, ...rows.map((row) => shown(row[key]).length)));
    // A column that doesn't fit is left out and a narrower one after it may still fit. A currency goes only beside its amount.
    if (chosen.length > 0 && used + wide > width) continue;
    if (CURRENCY_KEYS.includes(key) || key === 'orderCurrency') {
      const money = ordered[ordered.indexOf(key) - 1];
      if (money !== undefined && MONEY_KEYS.includes(money) && !chosen.includes(money)) continue;
    }
    chosen.push(key);
    used += wide + 2;
  }
  return chosen;
}

/** How a table prints: the columns to show, and the zone and time a date is read against. */
export interface TableOptions {
  /** The columns, in order, in place of the ones that fit. */
  keys?: readonly string[];
  zone?: string;
  now?: number;
  /** Two spaces before each line, as a report has. Through a pipe the table starts at the margin. */
  indent?: boolean;
/** Header words for this list alone, such as OBLIGATION for a conversion's amount. */
  words?: Readonly<Record<string, string>>;
}

/** The header words for a field, where its name says less than a word does (review round 1, C25). */
const HEADER_WORDS: Readonly<Record<string, string>> = {
  fullName: 'name',
  createdDate: 'created',
  dateCreated: 'created',
  createdAt: 'created',
  modifiedDate: 'modified',
  dateModified: 'modified',
  happenedAt: 'happened',
  collaboratorName: 'collaborator',
  programName: 'program',
  distributorName: 'distributor',
  totalValue: 'amount',
  obligationAwardType: 'unit',
  awardType: 'unit',
  units: 'unit',
  isTest: 'test',
};

/**
 * A column's header: the field in capital words, such as NAME for fullName
 * and COLLABORATOR ID for collaboratorId, with a date column's zone, as
 * CREATED (UTC). Two columns that would share words keep their field names.
 */
export function headers(keys: readonly string[], rows: readonly Record<string, unknown>[], zone?: string, now?: number, own: Readonly<Record<string, string>> = {}): string[] {
  const words = (key: string) => (own[key] ?? HEADER_WORDS[key] ?? key.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ')).toUpperCase();
  const said = keys.map(words);
  const at = now === undefined ? new Date() : new Date(now);
  return keys.map((key, column) => {
    const text = said.filter((one) => one === said[column]).length > 1 ? key.replace(/([a-z\d])([A-Z])/g, '$1 $2').toUpperCase() : said[column]!;
    // Only a cell read in the zone says so: without a clock the cell keeps Siren's own text, offset and all.
    const dated = now !== undefined && rows.some((row) => isSirenDate(row[key]));
    return clean(dated ? `${text} (${zoneName(zone, at)})` : text);
  });
}

/**
 * A cell, with a Siren date read as `Today 13:58`, `Nov 24 19:58` or `Mar 2,
 * 2025` when the clock is given. Through a pipe a date is ISO 8601 with its
 * offset, which a script can sort and compare (review round 2, C2-11).
 */
function tableCell(value: unknown, options: TableOptions, rich: boolean): string {
  if (!rich && isSirenDate(value)) return isoTime(value) ?? cell(value);
  return options.now !== undefined && isSirenDate(value) ? stamp(value, options.zone, options.now) : cell(value);
}

/** A list as an aligned table, the header dim, indented two spaces unless told otherwise. */
export function table(style: Style, rows: readonly Record<string, unknown>[], options: TableOptions = {}): string[] {
  const width = style.rich ? style.width : Number.POSITIVE_INFINITY;
  const keys = options.keys ?? columns(rows, width, !style.rich, (value) => tableCell(value, options, style.rich));
  if (keys.length === 0) return [];
  const indent = options.indent ?? true;
  const lines = style.table(
    // Through a pipe each time carries its offset, so the header names no zone.
    headers(keys, rows, options.zone, style.rich ? options.now : undefined, options.words),
    rows.map((row) => keys.map((key) => tableCell(row[key], options, style.rich))),
    width - (indent ? 2 : 0),
  );
  return indent ? lines.map((line) => `  ${line}`) : lines;
}

/** One record as labels and values for {@link Style.report}, `id` left out. The report wraps each value under itself, and no key or value is cut. */
export function recordRows(_style: Style, record: Record<string, unknown>): Array<readonly [string, string]> {
  const keys = Object.keys(record).filter((key) => key !== 'id');
  return keys.map((key) => [clean(key), cell(record[key])] as const);
}
