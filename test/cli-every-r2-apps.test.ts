import { describe, expect, it } from 'vitest';
import { awardTransaction, subjectWords } from '../src/cli/commands/requests';
import { harness } from './cli-fakes';

/*
 * Every-command run, round 2, 2026-12-01. Bugs the first round left open on
 * the apps branch.
 */

describe('B35: an ask about an obligation names its transaction', () => {
  it('reads the obligation subject PR 1250 sends as the transaction it is for', () => {
    expect(subjectWords({ type: 'reward', id: '236:97:t234' })).toBe('transaction 234');
    expect(awardTransaction({ type: 'reward', id: '236:97:t234' })).toEqual({ opportunity: 236, program: 97, transaction: 234 });
  });

  it('keeps the older award subject', () => {
    expect(subjectWords({ type: 'award', id: '39771:31:t7605' })).toBe('transaction 7605');
  });
});

describe('B42: login with SIREN_TOKEN set and no terminal', () => {
  it('says the token is in use already, never to set it', async () => {
    const h = harness([], { env: { SIREN_TOKEN: `siren_pat_${'a'.repeat(48)}` } });
    expect(await h.run(['login'])).toBe(2);
    expect(h.err()).not.toContain('Set SIREN_TOKEN');
    expect(h.err()).toContain('SIREN_TOKEN is set, so commands use it already.');
  });

  it('without SIREN_TOKEN still says how to get one', async () => {
    const h = harness([]);
    expect(await h.run(['login'])).toBe(2);
    expect(h.err()).toContain('Set SIREN_TOKEN');
  });
});
