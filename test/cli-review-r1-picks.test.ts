import { describe, expect, it } from 'vitest';
import { harness, session } from './cli-fakes';
import { SANDBOX_BASE_URL } from '../src/http';
import { APP_KEY, appRecord } from './apps-siren-answers';
import { reply } from './http-fakes';

/*
 * Review round 1, C3: a feature no program, distributor or autofulfiller
 * picks never fires, and nothing in the CLI said so. apply and apps show
 * now say which feature waits on a pick and how to pick it.
 */

const picked = (usedBy: unknown[]) => {
  const record = appRecord();
  const [notify, ledger] = record.features as Array<Record<string, unknown>>;
  return appRecord({ features: [{ ...notify, uses: usedBy.length, openRequests: 0, usedBy }, { ...ledger, uses: 0, openRequests: 0, usedBy: [] }] });
};
const flat = (text: string) => text.replace(/\s+/g, ' ');

describe('review round 1, C3: apps show says what picks each feature', () => {
  it('counts the records that pick each feature, and says how to pick one nothing picks', async () => {
    const h = harness([reply(200, picked([{ record: 'program', id: 9 }])), reply(200, { id: 9, name: 'Partners', status: 'active' })]);
    h.signedIn();
    expect(await h.run(['apps', 'show', APP_KEY]), h.err()).toBe(0);
    expect(h.out()).toMatch(/PICKED BY/);
    // Review round 2, C2-4 (Source 16956): PICKED BY names the record, read from Siren, not only a count.
    expect(h.paths()).toEqual([`GET /apps/${APP_KEY}`, 'GET /programs/9']);
    expect(h.out()).toMatch(/notify-crm\t[^\n]*\tprogram 9 · Partners\t/);
    expect(h.out()).toMatch(/acme-ledger\t[^\n]*\tnone\t/);
    // Piped, the advice goes to stderr, so stdout stays the table.
    expect(flat(h.err())).toContain('Nothing picks acme-ledger yet, so Siren never calls it. Pick it on an autofulfiller in the dashboard.');
    expect(h.err()).not.toContain('notify-crm');
  });

  it('adds no column and no advice for a Siren that sends no counts', async () => {
    const h = harness([reply(200, appRecord())]);
    h.signedIn();
    expect(await h.run(['apps', 'show', APP_KEY]), h.err()).toBe(0);
    expect(h.out()).not.toContain('PICKED BY');
    expect(h.err()).not.toContain('picks');
  });
});

describe('review round 1, C3: apply names only the features nothing picks', () => {
  it('leaves out a feature a program already picks', async () => {
    const file = JSON.stringify({
      version: 1,
      apps: {
        [APP_KEY]: {
          name: 'Acme',
          description: "Siren's example app.",
          url: 'https://acme.example/siren',
          features: {
            'notify-crm': { kind: 'postConversionAction', name: 'Tell the CRM, now' },
            'acme-ledger': { kind: 'payoutMethod', name: 'Acme ledger', currencies: ['USD'], answerWindowMinutes: 1 },
          },
        },
      },
    });
    const now = picked([{ record: 'program', id: 9 }]);
    const h = harness([reply(200, now), reply(200, { ...now, created: false })]);
    h.signedIn();
    h.write('siren.app.json', file);
    expect(await h.run(['apps', 'apply', '--yes']), h.err()).toBe(0);
    const said = flat(h.printed());
    // Review round 4, C4-7: the line names only features this apply made, so an apply that renames one says nothing.
    expect(said).not.toContain('Nothing picks acme-ledger yet');
    expect(said).not.toContain('picks notify-crm');
  });
});

describe('review round 1, C24: bare siren fits its next steps to the folder', () => {
  it('offers diff and apply, not init, in a folder that holds siren.app.json', async () => {
    const h = harness([]);
    h.signedIn();
    h.write('siren.app.json', '{}');
    expect(await h.run([])).toBe(0);
    expect(h.out()).toContain('siren apps diff');
    expect(h.out()).not.toContain('siren apps init');
  });

  it('names --live on apply for a live session, so the line runs as printed (C10)', async () => {
    const h = harness([]);
    h.signedIn({ [SANDBOX_BASE_URL]: session({ edition: 'production' }) });
    h.write('siren.app.json', '{}');
    expect(await h.run([])).toBe(0);
    expect(h.out()).toContain('siren apps apply --live');
    expect(h.out()).not.toContain('siren apps diff --live');
  });

  it('offers init in a folder without one', async () => {
    const h = harness([]);
    h.signedIn();
    expect(await h.run([])).toBe(0);
    expect(h.out()).toContain('siren apps init');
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
