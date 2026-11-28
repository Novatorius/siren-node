import { describe, expect, it } from 'vitest';
import { isoTime, isSirenTime, withIsoTimes } from '../src/cli/times';

/*
 * Review round 2, C2-11 (Source 16956): piped tables printed "Today 11:33",
 * "Mar 16 08:30" and zoneless UTC, which a script can't sort or compare.
 * Piped and --json times are ISO 8601 with an offset.
 */
describe('times for a script', () => {
  it("writes Siren's zoneless UTC time and its zoned time as ISO 8601 with +00:00", () => {
    expect(isoTime('2026-11-28 17:08:17')).toBe('2026-11-28T17:08:17+00:00');
    expect(isoTime('2026-11-25T17:42:15+00:00')).toBe('2026-11-25T17:42:15+00:00');
    expect(isoTime('2026-11-25T12:42:15-05:00')).toBe('2026-11-25T17:42:15+00:00');
    expect(isoTime('2026-11-28 17:08')).toBe('2026-11-28T17:08:00+00:00');
  });

  it('leaves anything that is not a time alone', () => {
    expect(isoTime('Today 11:33')).toBeUndefined();
    expect(isoTime(5695)).toBeUndefined();
    expect(isSirenTime('2026-11-28')).toBe(false);
    expect(withIsoTimes({ id: 7, name: '2026 plan', dateCreated: '2026-11-28 17:08:17', lines: [{ at: '2026-11-25T17:42:15+00:00', value: 2500 }] })).toEqual({
      id: 7,
      name: '2026 plan',
      dateCreated: '2026-11-28T17:08:17+00:00',
      lines: [{ at: '2026-11-25T17:42:15+00:00', value: 2500 }],
    });
  });
});
