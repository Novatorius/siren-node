import { SIREN_GREEN } from './hook';
import type { CliIo } from './io';
import { fixSentence } from './targets';
import type { CliRefusal } from './targets';

/*
 * How the `siren` command styles what it prints, Alex's ruling M108
 * (briefs/sdk-dx-loop.md, "CLI output and errors, pulled forward"). Every
 * command formats its lines through a {@link Style}, so none of them writes
 * its own escape codes.
 *
 * - Siren green for success and the wordmark, red for errors, amber for
 *   warnings, dim for secondary detail such as ids, paths and times, and
 *   bold for the one thing a line is about.
 * - ✓ done, ✗ failed, ! a warning, › a next step.
 * - Plain wherever styling would get in the way: when the stream is not a
 *   terminal, under NO_COLOR (any value but empty), TERM=dumb or CI (any
 *   value but empty, `false` or `0`), and with --json. Plain output carries
 *   no symbol and no escape code, so it reads as it did before this module.
 */

const RESET = '\u001b[0m';
const BOLD = '\u001b[1m';
const DIM = '\u001b[2m';
const RED = '\u001b[31m';
const AMBER = '\u001b[33m';
const CYAN = '\u001b[36m';
const CLEAR_LINE = '\u001b[2K';
const HIDE_CURSOR = '\u001b[?25l';
const SHOW_CURSOR = '\u001b[?25h';

/** The spinner's frames, braille, one every {@link SPIN_MS} milliseconds. */
const SPIN = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const SPIN_MS = 80;

/** One numbered step under Next: what to do, and a dim aside aligned after it. */
export interface NextStep {
  text: string;
  aside?: string;
}

/**
 * A command's success output, the shape every command keeps (Alex,
 * 2026-11-24, after `siren apps init`): a ✓ headline with the thing in
 * bold, a short block of labels and values, a numbered Next, and one or
 * two tips.
 */
export interface Report {
  headline: string;
  /** False for a view, whose headline gets no ✓, since nothing was done. */
  mark?: boolean;
  rows?: ReadonlyArray<readonly [string, string]>;
  next?: readonly NextStep[];
  tips?: readonly string[];
}

/**
 * The width the tool wraps to when it can't measure the terminal, as
 * through a pipe: 80 columns. In a terminal every view wraps to the
 * terminal's own width ({@link Style.width}).
 */
export const REPORT_WIDTH = 80;

/**
 * Text from Siren, such as an organization's name or an email, with every
 * escape sequence and control character taken out, so nothing a server
 * sends can move the cursor, clear the screen, recolor the terminal or
 * plant a link. Run it on every value Siren sends before printing it.
 */
export function clean(text: string): string {
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, '')
    .replace(/(?:\u001b\[|\u009b)[\d;?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b[@-_]/g, '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
}

/** `text` that {@link wrapWords} keeps on one line, such as a command a person copies. A report prints it with plain spaces. */
export function unbroken(text: string): string {
  return text.replace(/ /g, '\u00a0');
}

/** `text` broken at spaces into lines of at most `width` visible columns. A word longer than `width` keeps a line of its own. */
export function wrapWords(text: string, width: number, rest = width): string[] {
  const lines: string[] = [];
  let line = '';
  const room = () => (lines.length === 0 ? width : rest);
  for (const word of text.split(' ')) {
    if (line !== '' && visibleLength(line) + 1 + visibleLength(word) > room()) {
      lines.push(line);
      line = '';
    }
    // Review round 1, C27: a path longer than the line, such as the session file whoami names,
    // breaks after a slash, so it stays whole and inside the terminal.
    if (visibleLength(word) > room() && !word.includes('\u001b') && !word.includes('\u00a0')) {
      let piece = line === '' ? '' : `${line} `;
      for (const part of word.split(/(?<=\/)/)) {
        if (piece !== '' && visibleLength(piece) + part.length > room()) {
          lines.push(piece);
          piece = '';
        }
        piece += part;
      }
      line = piece;
      continue;
    }
    line = line === '' ? word : `${line} ${word}`;
  }
  return [...lines, line];
}

/**
 * `text` wrapped at word boundaries to fit `width` columns, the first line
 * after `lead` and the rest after `indent`. A line break in `text` starts a
 * new line. A no-break space keeps two words together, and prints as a
 * space. Used for every line the tool prints in a terminal, so nothing
 * wraps mid-word at 80 columns (CLI pass 3, must-fix 2).
 */
export function hanging(lead: string, text: string, indent = '  ', width = REPORT_WIDTH): string {
  const first = width - visibleLength(lead);
  const rest = width - visibleLength(indent);
  const lines: string[] = [];
  for (const paragraph of text.split('\n')) {
    lines.push(...wrapWords(paragraph, lines.length === 0 ? first : rest, rest));
  }
  return lines.map((line, at) => `${at === 0 ? lead : indent}${line}`.replace(/\u00a0/g, ' ')).join('\n');
}

/** A command kept on one line when it fits one, its spaces made no-break. */
function keptWhole(command: string, width: number): string {
  return visibleLength(command) <= width - 10 ? command.replace(/ /g, '\u00a0') : command;
}

/** The start of `text` that covers `columns` visible columns, escape codes kept. */
function sliceVisible(text: string, columns: number): string {
  let seen = 0;
  let at = 0;
  while (at < text.length && seen < columns) {
    const code = /^\u001b\[[\d;?]*[A-Za-z]/.exec(text.slice(at));
    if (code !== null) {
      at += code[0].length;
      continue;
    }
    const char = String.fromCodePoint(text.codePointAt(at)!);
    at += char.length;
    seen += 1;
  }
  return text.slice(0, at);
}

/** The narrowest a table column is made before its cells wrap, unless its header or values are narrower. */
const MIN_COLUMN = 12;

/** How many columns `text` takes, without its escape codes. */
export function visibleLength(text: string): number {
  return [...text.replace(/\u001b\[[\d;?]*[A-Za-z]/g, '')].length;
}

/** What decides whether a stream is styled. */
export interface StyleOptions {
  /** True when the stream is a terminal. */
  tty: boolean;
  env: Readonly<Record<string, string | undefined>>;
  /** True with --json, which is never styled. */
  json?: boolean;
  /** The terminal's width in columns, when the stream is a terminal the tool can measure. */
  columns?: number;
}

/** A spinner on a line of its own, until {@link Spinner.stop} turns it into one ✓ or ✗ line. */
export interface Spinner {
  /** Changes the words beside the spinner. */
  update(text: string): void;
  stop(ok: boolean, line: string): void;
  /** Stops and clears the spinner's line, printing nothing in its place. */
  cancel(): void;
}

/** True when CI names a build machine: set, and not empty, `false` or `0`. */
function inCi(env: Readonly<Record<string, string | undefined>>): boolean {
  return env.CI !== undefined && env.CI !== '' && env.CI !== 'false' && env.CI !== '0';
}

/** The styling for one stream. Build it with {@link styleFor}. */
export class Style {
  /** True when this stream gets color and symbols. */
  readonly rich: boolean;
  /**
   * The columns this stream's text wraps to: the terminal's width when the
   * tool can measure it, else {@link REPORT_WIDTH}. Text wraps at word
   * boundaries and is never cut (CLI review round 1, C8 and C23).
   */
  readonly width: number;
  /**
   * The columns prose wraps to: {@link width} in a terminal, and no limit
   * through a pipe, so a script never reads a path or a command split in
   * two (CLI review round 2, C2-8). Help keeps {@link width}.
   */
  readonly room: number;
  private readonly greenCode: string;

  constructor(options: StyleOptions) {
    const env = options.env;
    this.rich =
      options.tty && options.json !== true && !(env.NO_COLOR !== undefined && env.NO_COLOR !== '') && env.TERM !== 'dumb' && !inCi(env);
    const depth = (env.COLORTERM ?? '').toLowerCase();
    this.greenCode = depth === 'truecolor' || depth === '24bit' ? SIREN_GREEN.truecolor : SIREN_GREEN.ansi256;
    this.width = options.tty && options.columns !== undefined && options.columns >= 20 ? options.columns : REPORT_WIDTH;
    this.room = options.tty && options.json !== true ? this.width : Number.POSITIVE_INFINITY;
  }

  /** `text` wrapped at word boundaries to this stream's width in a terminal, as {@link hanging} does, and never through a pipe. */
  wrap(lead: string, text: string, indent = '  '): string {
    return hanging(lead, text, indent, this.room);
  }

  private paint(code: string, text: string): string {
    return this.rich && text !== '' ? `${code}${text}${RESET}` : text;
  }

  green(text: string): string {
    return this.paint(this.greenCode, text);
  }

  red(text: string): string {
    return this.paint(RED, text);
  }

  amber(text: string): string {
    return this.paint(AMBER, text);
  }

  cyan(text: string): string {
    return this.paint(CYAN, text);
  }

  dim(text: string): string {
    return this.paint(DIM, text);
  }

  bold(text: string): string {
    return this.paint(BOLD, text);
  }

  /** A command a person can run, such as `siren login`, in bold. */
  command(text: string): string {
    return this.bold(text);
  }

  /** "✓ Applied acme-payouts.", wrapped to the terminal's width. */
  success(line: string): string {
    return this.rich ? this.wrap(`${this.green('✓')} `, line) : line.replace(/\u00a0/g, ' ');
  }

  /** "✗ Not logged in.", the words in bold, wrapped to the terminal's width. */
  failure(line: string): string {
    return this.rich ? `${RED}${BOLD}${this.wrap('✗ ', line)}${RESET}` : line.replace(/\u00a0/g, ' ');
  }

  /**
   * One line of aligned columns, or of text, wrapped at word boundaries to
   * the terminal's width in a terminal, and whole through a pipe or with
   * --json. A line that is too long breaks inside its last column, the one
   * after its last run of two or more spaces, and each further line starts
   * under that column. Nothing is ever cut (CLI review round 1, C8).
   */
  fold(line: string): string {
    if (!this.rich || visibleLength(line) <= this.width) return line;
    const plain = line.replace(/\u001b\[[\d;?]*[A-Za-z]/g, '');
    const gap = [...plain.matchAll(/\S( {2,})(?=\S)/g)].at(-1);
    let start = gap === undefined ? 0 : gap.index! + 1 + gap[1]!.length;
    if (start > this.width - 20) start = 0;
    const lead = start === 0 ? (plain.match(/^ */)?.[0] ?? '') : '';
    const head = start === 0 ? lead : sliceVisible(line, start);
    const tail = start === 0 ? line.slice(line.length - line.trimStart().length) : line.slice(head.length);
    const indent = start === 0 ? `${lead}  ` : ' '.repeat(start);
    return hanging(head, tail, indent, this.width);
  }

  /** "! The key is not saved.", wrapped to the terminal's width. */
  warning(line: string): string {
    return this.rich ? this.wrap(`${this.amber('!')} `, line) : line.replace(/\u00a0/g, ' ');
  }

  /** "› siren apps apply", wrapped to the terminal's width at word boundaries. */
  next(line: string): string {
    // A command kept whole with unbroken() prints with plain spaces, so it pastes as typed.
    return (this.rich ? this.wrap(`${this.dim('›')} `, line) : line).replace(/\u00a0/g, ' ');
  }

  /**
   * An error as the tool prints it, ending in a line break. Plain, it is
   * one line, `siren: ` and the refusal's message, as every error was
   * before, then its note. In a terminal it is three parts at most: a red ✗
   * and the headline, the why under it, and the fix as a command to run.
   * `verbose` adds the detail, dim, in both.
   */
  error(refusal: Pick<CliRefusal, 'message' | 'headline' | 'parts'>, verbose: boolean): string {
    const parts = refusal.parts;
    const extra = [...(parts.note === undefined ? [] : [parts.note]), ...(verbose ? (parts.detail ?? []) : [])];
    const problems = parts.problems ?? [];
    const steps = parts.steps ?? [];
    if (!this.rich) {
      // Review round 3, C3-3: with steps, the fix comes after them, in the order a person runs them.
      const fixLast = steps.length > 0 && refusal.headline !== undefined ? fixSentence(parts) : '';
      const message = fixLast !== '' && refusal.message.endsWith(` ${fixLast}`) ? refusal.message.slice(0, -fixLast.length - 1) : refusal.message;
      const after = message === refusal.message ? [] : [fixLast];
      return `siren: ${message}\n${[...problems.map((problem) => `${problem.at}: ${problem.message}`), ...steps.map((step) => step.replace(/\u00a0/g, ' ')), ...after, ...extra].map((line) => `${line}\n`).join('')}`;
    }
    const lines = [this.failure(refusal.headline), ...(parts.why === '' ? [] : [this.wrap('  ', parts.why)])];
    if (parts.problemsAs === 'rows') {
      const width = Math.max(0, ...problems.map((problem) => problem.at.length)) + 2;
      for (const problem of problems) {
        const [first = '', ...rest] = wrapWords(problem.message, Math.max(20, this.width - 2 - width));
        lines.push(`  ${this.dim(problem.at)}${' '.repeat(width - problem.at.length)}${first}`, ...rest.map((line) => `${' '.repeat(2 + width)}${line}`));
      }
    } else {
      for (const problem of problems) lines.push(`  ${this.dim(problem.at)}`, this.wrap('    ', problem.message, '    '));
    }
    // A step's command may be kept whole with unbroken(), and prints with plain spaces, so it pastes as typed.
    for (const step of steps) lines.push(this.wrap('  ', step, '    ').replace(/\u00a0/g, ' '));
    const lead = parts.fixLead ?? 'Run';
    const words = parts.fixWords === undefined ? '' : ` ${parts.fixWords}`;
    if (parts.fix !== undefined && visibleLength(`› ${lead} ${parts.fix}${words}.`) > this.width) {
      // Review round 5 fix walk: a command that doesn't fit after its words gets a line of its own, whole and with no
      // full stop after it, so a copy of that line runs as printed.
      lines.push(this.wrap(`${this.green('›')} `, `${lead} this${words}:`), `  ${this.command(parts.fix)}`);
    } else {
      const fix = parts.fix === undefined ? parts.fixText : `${lead} ${this.command(keptWhole(parts.fix, this.width))}${words}.`;
      lines.push(this.wrap(`${this.green('›')} `, fix));
    }
    // Review round 4, C4-n15: a note has no mark, so its next lines hang no indent under it.
    for (const line of extra) lines.push(this.dim(this.wrap('', line, '')));
    return `${lines.join('\n')}\n`;
  }

  /**
   * A {@link Report} as lines of text, ending in a line break. Plain, it
   * keeps the layout and drops the symbols and escape codes.
   */
  report(report: Report): string {
    const lines = [report.mark === false ? report.headline : this.success(report.headline)];
    const rows = report.rows ?? [];
    if (rows.length > 0) {
      const width = Math.max(...rows.map(([label]) => label.length)) + 3;
      lines.push('');
      for (const [label, value] of rows) {
        const [first = '', ...rest] = wrapWords(value, Math.max(20, this.room - 2 - width));
        lines.push(`  ${this.dim(label)}${' '.repeat(width - label.length)}${first}`, ...rest.map((line) => `${' '.repeat(2 + width)}${line}`));
      }
    }
    const next = report.next ?? [];
    if (next.length > 0) {
      const width = Math.max(...next.map((step) => visibleLength(step.text)));
      lines.push('', this.bold('Next'));
      next.forEach((step, at) => {
        // One step needs no number (review round 1, C24).
        const lead = next.length === 1 ? `  ${step.text}` : `  ${at + 1}  ${step.text}`;
        if (step.aside === undefined) return lines.push(lead);
        const gap = ' '.repeat(width - visibleLength(step.text) + 3);
        const beside = `${lead}${gap}${this.dim(step.aside)}`;
        // Where the aside sits is layout, not wrapping, so it keeps the stream's width even through a pipe.
        const fits = visibleLength(beside) <= this.width;
        return lines.push(fits ? beside : lead, ...(fits ? [] : [`${next.length === 1 ? '  ' : '     '}${this.dim(step.aside)}`]));
      });
    }
    const tips = report.tips ?? [];
    if (tips.length > 0) {
      lines.push('');
      for (const tip of tips) {
        const [first = '', ...rest] = wrapWords(tip, this.room - 2);
        lines.push(this.rich ? this.dim(`› ${first}`) : first, ...rest.map((line) => (this.rich ? this.dim(`  ${line}`) : `  ${line}`)));
      }
    }
    return `${lines.join('\n').replace(/\u00a0/g, ' ')}\n`;
  }

  /**
   * Rows aligned under a header, two spaces apart, the header dim. Nothing
   * is ever cut (CLI review round 1, C8). An address may break after a
   * slash or a dot, so a whole URL fits a narrow terminal (review round 2, C2-8 and
   * C2-15). When the rows are wider than
   * `width`, the widest columns are narrowed until they fit, no column
   * below its header or {@link MIN_COLUMN}, and each cell wraps at word
   * boundaries inside its column, so a row may take several lines.
   * Through a pipe each row is one line of cells split by tabs, with no
   * padding, so a script can split it (CLI review round 1, C12).
   */
  /**
   * `least` gives a column a width that narrowing leaves it, before the
   * other columns, when its text needs that much: a column of sentences
   * then keeps room to read instead of one word a line.
   */
  table(headers: readonly string[], rows: ReadonlyArray<readonly string[]>, width: number, least: readonly number[] = []): string[] {
    if (!this.rich) return [headers, ...rows].map((row) => row.map((cell) => cell.replace(/\t/g, ' ')).join('\t'));
    const all = [headers, ...rows];
    const natural = headers.map((_, column) => Math.max(...all.map((row) => visibleLength(row[column] ?? ''))));
    const widths = [...natural];
    const total = () => widths.reduce((sum, one) => sum + one, 0) + 2 * (widths.length - 1);
    // The longest word in each column, which wrapping can't split, so a column narrower than it would push the rest out of line.
    const longestWord = headers.map((_, column) => Math.max(0, ...rows.flatMap((row) => cellPieces(row[column] ?? '').map((piece) => visibleLength(piece.text)))));
    // Narrow the widest column first, a column at a time, down to its header, MIN_COLUMN or its longest word,
    // and down to `least` until every other column is as narrow as it goes. Then `least` gives way too.
    let keepLeast = least.length > 0;
    while (total() > width) {
      // A column with a `least` width breaks a word longer than it (round 10), so its longest word sets no floor.
      const word = (column: number) => ((least[column] ?? 0) > 0 ? 0 : longestWord[column]!);
      const floor = (column: number) => Math.min(natural[column]!, Math.max(visibleLength(headers[column] ?? ''), MIN_COLUMN, word(column), keepLeast ? (least[column] ?? 0) : 0));
      const candidates = widths.map((one, column) => [one - floor(column), column] as const).filter(([room]) => room > 0);
      if (candidates.length === 0 && keepLeast) {
        keepLeast = false;
        continue;
      }
      if (candidates.length === 0) break;
      const [, widest] = candidates.reduce((best, next) => (widths[next[1]]! > widths[best[1]]! ? next : best));
      widths[widest] = Math.max(floor(widest), widths[widest]! - (total() - width));
    }
    const lines = (row: readonly string[]): string[] => {
      const cells = row.map((cell, column) => {
        const width = widths[column]!;
        if (visibleLength(cell) <= width) return [cell];
        if (cell.includes('://')) return wrapPieces(cell, width);
        return wrapWords((least[column] ?? 0) > 0 ? brokenWords(cell, width) : cell, width);
      });
      const height = Math.max(1, ...cells.map((cell) => cell.length));
      return Array.from({ length: height }, (_, at) =>
        cells
          .map((cell, column) => {
            const text = cell[at] ?? '';
            return column === cells.length - 1 ? text : `${text}${' '.repeat(Math.max(0, widths[column]! - visibleLength(text)))}`;
          })
          .join('  ')
          .trimEnd(),
      );
    };
    return [lines(headers).map((line) => this.dim(line)).join('\n'), ...rows.flatMap(lines)];
  }

  /**
   * A spinner beside `text`, written with `write`. In a terminal it turns
   * every {@link SPIN_MS} milliseconds with the cursor hidden, and `stop`
   * clears it for one ✓ or ✗ line and shows the cursor again. Plain, it
   * writes the words once, and `stop` writes the last line.
   */
  spinner(text: string, write: (text: string) => void, note: (text: string) => void = write): Spinner {
    // Every-command run, round 2, B43: through a pipe the line that says work has started goes to `note`, standard
    // error, so standard output carries the result alone.
    if (!this.rich) {
      note(`${text}...\n`);
      return { update: () => undefined, stop: (_ok, line) => write(`${line}\n`), cancel: () => undefined };
    }
    let words = text;
    let frame = 0;
    const draw = () => write(`\r${CLEAR_LINE}${this.green(SPIN[frame % SPIN.length]!)} ${words}`);
    write(HIDE_CURSOR);
    draw();
    const timer = setInterval(() => {
      frame += 1;
      draw();
    }, SPIN_MS);
    timer.unref?.();
    let stopped = false;
    return {
      update: (next) => {
        words = next;
        if (!stopped) draw();
      },
      stop: (ok, line) => {
        if (stopped) return;
        stopped = true;
        clearInterval(timer);
        write(`\r${CLEAR_LINE}${ok ? this.success(line) : this.failure(line)}\n${SHOW_CURSOR}`);
      },
      cancel: () => {
        if (stopped) return;
        stopped = true;
        clearInterval(timer);
        write(`\r${CLEAR_LINE}${SHOW_CURSOR}`);
      },
    };
  }
}

/** The style for one of the command's streams. */
/**
 * A {@link Report} on standard output. Through a pipe its Next steps and
 * tips go to standard error, so standard output holds the result alone, as
 * the lists do (CLI review round 2, C2-17). A report with no headline and
 * no rows is all notes, so through a pipe nothing of it reaches standard
 * output.
 */
export function printReport(io: Pick<CliIo, 'stdout' | 'stderr'>, out: Style, given: Report, quiet = false): void {
  // --quiet drops the Next steps and tips, never the result (UAT round 3).
  const report = quiet ? { ...given, next: [], tips: [] } : given;
  if (out.rich) {
    io.stdout(out.report(report));
    return;
  }
  const { next, tips, ...result } = report;
  if (result.headline !== '' || (result.rows ?? []).length > 0) io.stdout(out.report(result));
  if ((next ?? []).length > 0 || (tips ?? []).length > 0) {
    io.stderr(out.report({ headline: '', mark: false, ...(next === undefined ? {} : { next }), ...(tips === undefined ? {} : { tips }) }).replace(/^\n+/, ''));
  }
}

/**
 * A cell's words, each address split after every slash and dot that ends a
 * part of it, such as `https://` | `acme.` | `example/` | `siren`. `space` says whether
 * a space came before the piece, so a line put back together reads as the
 * cell did.
 */
function cellPieces(cell: string): Array<{ text: string; space: boolean }> {
  return cell.split(' ').flatMap((word, at) => (word.includes('://') ? word.split(/(?<=[/.])(?=[^/.])/) : [word]).map((text, part) => ({ text, space: at > 0 && part === 0 })));
}

/**
 * `cell` with each word longer than `width` broken into pieces that fit, after a comma, colon or slash where one
 * falls inside the width and at the width where none does, such as a record's raw JSON value in DETAILS (round 10).
 */
function brokenWords(cell: string, width: number): string {
  return cell
    .split(' ')
    .map((word) => {
      if (visibleLength(word) <= width || word.includes('\u001b')) return word;
      const pieces: string[] = [];
      let rest = word;
      while (rest.length > width) {
        const head = rest.slice(0, width);
        const at = Math.max(head.lastIndexOf(','), head.lastIndexOf(':'), head.lastIndexOf('/'));
        const cutAt = at > 0 ? at + 1 : width;
        pieces.push(rest.slice(0, cutAt));
        rest = rest.slice(cutAt);
      }
      return [...pieces, rest].filter((piece) => piece !== '').join(' ');
    })
    .join(' ');
}

/** A cell that holds an address, wrapped to `width` at spaces and after slashes and dots. A piece wider than `width` keeps its own line. */
function wrapPieces(cell: string, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const piece of cellPieces(cell)) {
    const joined = line === '' ? piece.text : `${line}${piece.space ? ' ' : ''}${piece.text}`;
    if (line === '' || visibleLength(joined) <= width) line = joined;
    else {
      lines.push(line);
      line = piece.text;
    }
  }
  return [...lines, line];
}

export function styleFor(io: CliIo, stream: 'stdout' | 'stderr', flags: { json?: boolean }): Style {
  const tty = stream === 'stdout' ? io.stdoutTty === true : io.stderrTty === true;
  return new Style({ tty, env: io.env, json: flags.json, columns: io.screen?.size?.columns });
}
