import { describe, expect, it } from 'vitest';
import { harness } from './cli-fakes';
import { APP_KEY, appRecord } from './apps-siren-answers';
import { reply } from './http-fakes';

/*
 * Review round 2 (Source 16956), the apps views: where a feature is picked
 * (C2-4), the whole address Siren sends to (C2-15), and apps list in the
 * order and shape the other lists use (C2-34).
 */
const flat = (text: string) => text.replace(/\s+/g, ' ');
const pickedBy = (usedBy: unknown[]) => {
  const record = appRecord();
  const [notify, ledger] = record.features as Array<Record<string, unknown>>;
  return appRecord({ status: 'inactive', features: [{ ...notify, uses: usedBy.length, openRequests: 0, usedBy }, { ...ledger, uses: 0, openRequests: 0, usedBy: [] }] });
};
const IN_USE = {
  error: {
    message: 'Records still select items of "Acme", so it can\'t be deleted. Turn it off instead.',
    code: 'app_in_use',
    context: { reason: 'app_in_use', uses: { 'app:11': 1 }, openRequests: 0 },
  },
};

describe('review round 2, C2-4: the views say which record picks a feature', () => {
  it('apps delete names the program that still picks it, deleted or not, instead of a count', async () => {
    const h = harness([reply(409, IN_USE), reply(200, pickedBy([{ record: 'program', id: 26 }])), reply(200, { id: 26, name: 'CLI review r2', status: 'deleted' })]);
    h.signedIn();
    expect(await h.run(['apps', 'delete', APP_KEY, '--yes'])).toBe(1);
    expect(h.paths()).toEqual([`DELETE /apps/${APP_KEY}`, `GET /apps/${APP_KEY}`, 'GET /programs/26']);
    expect(flat(h.err())).toContain('Records still select its features: app:11 by program 26 · CLI review r2, deleted.');
    expect(h.err()).not.toContain('app:11 (1)');
  });

  it('still refuses in words when the names cannot be read', async () => {
    const h = harness([reply(409, IN_USE), reply(200, pickedBy([{ record: 'program', id: 26 }])), reply(404, { error: { message: 'No record found with that ID.' } })]);
    h.signedIn();
    expect(await h.run(['apps', 'delete', APP_KEY, '--yes'])).toBe(1);
    expect(flat(h.err())).toContain('Records still select its features: app:11 by program 26.');
  });
});

describe('review round 2, C2-15: the whole address Siren sends to', () => {
  it('shows the path, and never a query, which may hold a secret', async () => {
    const h = harness([reply(200, [appRecord({ url: 'https://acme.example/siren/hook?token=abc' })])]);
    h.signedIn();
    expect(await h.run(['apps', 'list']), h.err()).toBe(0);
    expect(h.out()).toContain('\thttps://acme.example/siren/hook\n');
    expect(h.printed()).not.toContain('token=abc');
  });
});

describe('review round 2, C2-34: apps list reads like the other lists', () => {
  it('lists the newest app first, in the table and in --json', async () => {
    const older = appRecord({ id: 3, key: 'older-app', dateCreated: '2026-11-10 09:00:00' });
    const newer = appRecord({ id: 7, key: 'newer-app', dateCreated: '2026-11-25 23:42:14' });
    const h = harness([reply(200, [older, newer]), reply(200, [older, newer])]);
    h.signedIn();
    expect(await h.run(['apps', 'list']), h.err()).toBe(0);
    expect(h.out().split('\n').slice(1, 3).map((line) => line.split('\t')[0])).toEqual(['newer-app', 'older-app']);
    const before = h.out().length;
    expect(await h.run(['apps', 'list', '--json']), h.err()).toBe(0);
    const listed = JSON.parse(h.out().slice(before)) as Array<{ key: string; dateCreated: string }>;
    expect(listed.map((app) => app.key)).toEqual(['newer-app', 'older-app']);
    // Review round 2, C2-11: --json times carry their offset.
    expect(listed[0]!.dateCreated).toBe('2026-11-25T23:42:14+00:00');
  });
});

/*
 * Review round 2, C2-28 (Source 16956): a 502 read "Request failed with
 * status 502 Try again in a minute." with no full stop, and promised that
 * --verbose shows what Siren answered, which it didn't.
 */
describe('review round 2, C2-28: a server error reads as sentences and keeps its promise', () => {
  it('ends the why with a full stop, and --verbose adds the status and the host', async () => {
    const h = harness([reply(502, ''), reply(502, ''), reply(502, ''), reply(502, '')]);
    h.signedIn();
    expect(await h.run(['apps', 'list', '--verbose'])).toBe(1);
    expect(h.err()).toMatch(/had a problem answering\. Request failed with status 502\. Try again in a minute\. --verbose shows the status Siren answered with\.\n/);
    expect(h.err()).toContain('HTTP 502 · sandbox.sirenaffiliates.com');
  });
});
