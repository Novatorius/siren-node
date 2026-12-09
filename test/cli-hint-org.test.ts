import { describe, expect, it } from 'vitest';
import { harness } from './cli-fakes';
import { CommandContext } from '../src/cli/context';
import { resolveTarget } from '../src/cli/targets';

/*
 * A hint carries the --org the person typed, so `siren trigger transaction --org
 * copy` names a refund in the same organization. Found proving PR 1250 on
 * 2026-11-29: the refund it named would have run in the session's own org.
 */
describe('a hint keeps the typed --org', () => {
  function context(org: string | undefined) {
    const h = harness([]);
    const run = new CommandContext(h.io, resolveTarget({ sandbox: true }, {}), false, undefined, 'trigger transaction');
    run.orgFlag = org;
    return run;
  }

  it('adds the typed --org to the command it names', () => {
    expect(context('devtools-sim-copy').command('trigger refund --transaction 26')).toBe('siren trigger refund --transaction 26 --org devtools-sim-copy --sandbox');
  });

  it('leaves a hint alone when nobody typed --org, when it names one already, and for login', () => {
    expect(context(undefined).command('trigger refund --transaction 26')).toBe('siren trigger refund --transaction 26 --sandbox');
    expect(context('copy').command('seed --org other --transactions 50')).toBe('siren seed --org other --transactions 50 --sandbox');
    expect(context('copy').command('login')).toBe('siren login --sandbox');
  });

  it('quotes an org name that a shell would split', () => {
    expect(context("Bob's shop").command('sandbox inbox')).toBe("siren sandbox inbox --org 'Bob'\\''s shop' --sandbox");
  });
});
