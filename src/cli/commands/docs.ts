import { NotFoundError } from '../../errors';
import { readObject } from '../../resources/record-requests';
import type { CommandInput } from '../context';
import { clean, styleFor } from '../style';
import { CliRefusal, CliUsageError } from '../targets';
import { transportFor } from './condition-sets';

/*
 * `siren docs get <slug>`: one page of Siren's documentation, through
 * Siren's GET /docs?slug=, which reads it from sirenaffiliates.com. Siren
 * has no route that lists the pages, so the tool has no `docs list`: the
 * generated one sent no slug and got 400 "slug is required" (UAT round 3).
 * `siren docs` and a missing page say where to find a slug instead.
 */

/** Where the documentation lives, and the part of a page's address that is its slug. */
export const DOCS_HOME = 'https://www.sirenaffiliates.com/documentation';

export const SLUG_WORDS = `A slug is the part of a page's address after ${DOCS_HOME}/, such as general/what-is-a-collaborator.`;

function say(value: unknown): string {
  return clean(typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value));
}

/** `siren docs get <slug>`: the page's title and its Markdown, or Siren's whole answer with --json. */
export async function docsGet(input: CommandInput): Promise<number> {
  const slug = input.args[0]!.trim().replace(/^https?:\/\/(?:www\.)?sirenaffiliates\.com\/documentation\//, '').replace(/^\/+|\/+$/g, '');
  if (slug === '' || !/^[\w./-]+$/.test(slug)) throw new CliUsageError(`siren docs get takes a page's slug, and ${JSON.stringify(input.args[0])} isn't one. ${SLUG_WORDS}`);
  const { run, http } = await transportFor(input, 'docs get');
  let page: Record<string, unknown>;
  try {
    page = await readObject<Record<string, unknown>>(http, '/docs', { slug });
  } catch (error) {
    if (error instanceof NotFoundError) {
      throw new CliRefusal(`There is no documentation page ${say(slug)}.`, { why: SLUG_WORDS, fixText: `Find the page at ${DOCS_HOME}, then run siren docs get with the end of its address.` });
    }
    throw error;
  }
  if (input.values.json === true) {
    run.print(JSON.stringify(page, null, 2));
    return 0;
  }
  const out = styleFor(input.io, 'stdout', input.values);
  const title = say(page.title) || say(page.slug) || slug;
  // Each line is cleaned on its own, since clean() takes out the line breaks too.
  const body = String(page.markdown ?? page.excerpt ?? '').split(/\r?\n/).map((line) => say(line)).join('\n').trimEnd();
  run.print([out.rich ? out.bold(title) : title, '', body].join('\n'));
  return 0;
}
