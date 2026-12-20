import { describe, expect, it } from 'vitest';
import { harness, session } from './cli-fakes';
import { SANDBOX_BASE_URL } from '../src/http';

/*
 * Review round 1, C3: a feature no program, distributor or autofulfiller
 * picks never fires, and nothing in the CLI said so. apply and apps show
 * now say which feature waits on a pick and how to pick it.
 */

describe('review round 1, C24: bare siren fits its next steps to the folder', () => {
  it('names --live on apply for a live session, so the line runs as printed (C10)', async () => {
    const h = harness([]);
    h.signedIn({ [SANDBOX_BASE_URL]: session({ edition: 'production' }) });
    h.write('siren.app.json', '{}');
    expect(await h.run([])).toBe(0);
    expect(h.out()).toContain('siren apps apply --live');
    expect(h.out()).not.toContain('siren apps diff --live');
  });
});

describe('review round 1, C27: a path longer than the line', () => {
  it('breaks after a slash, keeps every character, and fits the width', async () => {
    const { hanging } = await import('../src/cli/style');
    const path = '/tmp/a-very-long-folder-name/that-keeps-going/and-going/until-it-is-wider/than-eighty/siren/credentials.json';
    const text = hanging('  Session   ', path, '            ', 80);
    for (const line of text.split('\n')) expect(line.length, line).toBeLessThanOrEqual(80);
    expect(text.split('\n').map((line) => line.trim()).join('').replace(/^Session\s*/, '')).toBe(path);
  });
});
