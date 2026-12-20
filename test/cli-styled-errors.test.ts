import { describe, expect, it } from 'vitest';
import { runCli } from '../src/cli/run';
import { harness } from './cli-fakes';

/*
 * Catalog mockups 4 and 5 (review/cli-dx/output-catalog.md in the run
 * folder): a refused login and an unknown command. In a terminal: a red
 * bold ✗ headline, the why indented two spaces, and the fix led by a
 * green ›, with the command bold. --verbose adds one dim line. Plain, the
 * one `siren:` line stays.
 */

const strip = (text: string) => text.replace(/\u001b\[[\d;?]*[A-Za-z]/g, '');
const tty = (h: ReturnType<typeof harness>) => ({ ...h.io, stderrTty: true, env: { ...h.io.env, TERM: 'xterm-256color' } });

describe('mockup 5: an unknown command', () => {
  it('with no close match, leaves the guess out, and names the top help for a top-level word', async () => {
    const h = harness([]);
    expect(await runCli(['deploy'], tty(h))).toBe(2);
    expect(strip(h.err())).toBe(['✗ siren has no command "deploy".', '  The tool knows no command by that name.', '› Run siren --help to list them.', ''].join('\n'));
  });
});
