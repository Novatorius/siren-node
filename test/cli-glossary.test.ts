import { describe, expect, it } from 'vitest';
import { harness } from './cli-fakes';

describe('retired record terms', () => {
  for (const [old, replacement] of [['sale', 'transaction'], ['sales', 'transactions'], ['reward', 'obligation'], ['rewards', 'obligations']] as const) {
    it(`refuses ${old}`, async () => {
      const h = harness([]);
      expect(await h.run([old, 'list'])).toBe(2);
      expect(h.err().trim()).toBe(`siren: ${old} is not a Siren record term. Use ${replacement}.`);
    });
  }
});
