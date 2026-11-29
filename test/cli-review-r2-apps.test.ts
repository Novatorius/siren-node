import { describe, expect, it } from 'vitest';
import { harness, session } from './cli-fakes';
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
  it('apps delete names the program that still picks it, deleted or not, and the line that takes it off', async () => {
    const picks = { postConversionActions: [{ type: 'app:11' }, { type: 'app:3' }] };
    const h = harness([reply(409, IN_USE), reply(200, pickedBy([{ record: 'program', id: 26 }])), reply(200, { id: 26, name: 'CLI review r2', status: 'deleted' }), reply(200, picks)]);
    h.signedIn();
    expect(await h.run(['apps', 'delete', APP_KEY, '--yes'])).toBe(1);
    expect(h.paths()).toEqual([`DELETE /apps/${APP_KEY}`, `GET /apps/${APP_KEY}`, 'GET /programs/26', 'GET /programs/26']);
    expect(new URL(h.http.requests[3]!.url).searchParams.get('fields')).toBe('postConversionActions');
    // Review round 3, C3-3: one sentence per record, which names every feature it still selects.
    expect(flat(h.err())).toContain('Program 26 · CLI review r2, though deleted, still selects app:11.');
    expect(h.err()).not.toContain('app:11 (1)');
    // pkt/cli-lean has the record commands, so the refusal names the line that takes app:11 off and keeps the program's other pick.
    expect(flat(h.err())).toContain(`To take app:11 off program 26, run siren programs update 26 -d 'postConversionActions=[{"type":"app:3"}]'`);
  });

  it('names no line when the record cannot be read, so it never guesses at the other picks', async () => {
    const h = harness([reply(409, IN_USE), reply(200, pickedBy([{ record: 'program', id: 26 }])), reply(200, { id: 26, name: 'CLI review r2' }), reply(404, { error: { message: 'No record found with that ID.' } })]);
    h.signedIn();
    expect(await h.run(['apps', 'delete', APP_KEY, '--yes'])).toBe(1);
    expect(h.err()).not.toContain('programs update');
    expect(flat(h.err())).toContain('Program 26 · CLI review r2 still selects app:11.');
  });

  // Apps screen review, round 2 (Source 17022), item 4: the field that picks a feature follows its kind.
  it('apps delete leaves the way to pay to the person for an incentive structure, and never offers to edit post-conversion actions for it', async () => {
    const record = appRecord();
    const [notify, ledger] = record.features as Array<Record<string, unknown>>;
    const pays = appRecord({
      status: 'inactive',
      features: [{ ...notify, kind: 'incentiveType', key: 'acme-pay', uses: 1, openRequests: 0, usedBy: [{ record: 'program', id: 26 }] }, { ...ledger, uses: 0, openRequests: 0, usedBy: [] }],
    });
    const h = harness([reply(409, IN_USE), reply(200, pays), reply(200, { id: 26, name: 'Spring partners' })]);
    h.signedIn();
    expect(await h.run(['apps', 'delete', APP_KEY, '--yes'])).toBe(1);
    // It reads no list of picks, since an incentive structure is the program's one way to pay.
    expect(h.paths()).toEqual([`DELETE /apps/${APP_KEY}`, `GET /apps/${APP_KEY}`, 'GET /programs/26']);
    // Review round 4, C4-5: the tool never picks a rate nobody chose, so it names where the choices are.
    expect(flat(h.err())).toContain(
      'Program 26 still pays through app:11, so Siren keeps the app until you pick another way to pay. siren get /incentives/types lists them, and siren programs update --help shows incentiveType and incentiveTypeArgs.',
    );
    expect(h.err()).not.toContain('postConversionActions');
    expect(h.err()).not.toContain('transactionPercent');
  });

  // The brief for round 2's fixes: a test runs the hint as printed, so a hint that edits the wrong field, or can't run, fails here.
  it('runs each unpick line as printed, and it sends the field that frees the feature', async () => {
    /** The words a shell passes for `line`, quotes taken off. */
    const words = (line: string) => [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((match) => match[1] ?? match[2] ?? match[3]!);
    const record = appRecord();
    const [notify, ledger] = record.features as Array<Record<string, unknown>>;
    const cases = [
      {
        app: appRecord({ status: 'inactive', features: [{ ...notify, kind: 'incentiveType', key: 'acme-pay', uses: 1, openRequests: 0, usedBy: [{ record: 'program', id: 26 }] }, { ...ledger, uses: 0, openRequests: 0, usedBy: [] }] }),
        reads: [reply(200, { id: 26, name: 'Spring partners', status: 'active' })],
        sent: { status: 'inactive' },
      },
      {
        app: pickedBy([{ record: 'program', id: 26 }]),
        reads: [reply(200, { id: 26, name: 'Spring partners' }), reply(200, { postConversionActions: [{ type: 'app:11' }, { type: 'app:3' }] })],
        sent: { postConversionActions: [{ type: 'app:3' }] },
      },
    ];
    for (const { app, reads, sent } of cases) {
      const refused = harness([reply(409, IN_USE), reply(200, app), ...reads]);
      refused.signedIn();
      expect(await refused.run(['apps', 'delete', APP_KEY, '--yes'])).toBe(1);
      const printed = /(siren programs update 26 (?:-d (?:'[^']*'|\S+) ?)+)/.exec(flat(refused.err()))?.[1]?.trim();
      expect(printed, refused.err()).toBeDefined();
      const argv = words(printed!).slice(1);
      const run = harness([reply(200, { id: 26, name: 'Spring partners', status: 'active' })]);
      run.signedIn();
      expect(await run.run(argv), run.err()).toBe(0);
      const write = run.http.requests.find((request) => request.method !== 'GET');
      expect(write, run.paths().join(', ')).toBeDefined();
      expect(new URL(write!.url).pathname).toBe('/siren/v1/programs/26');
      expect(JSON.parse(String(write!.body))).toEqual(sent);
    }
  });

  it('apps delete names no line for a kind with no record command, rather than one that edits the wrong field', async () => {
    const record = appRecord();
    const [notify, ledger] = record.features as Array<Record<string, unknown>>;
    const resolves = appRecord({
      status: 'inactive',
      features: [{ ...notify, kind: 'incentiveResolver', key: 'acme-resolve', uses: 1, openRequests: 0, usedBy: [{ record: 'program', id: 26 }] }, { ...ledger, uses: 0, openRequests: 0, usedBy: [] }],
    });
    const h = harness([reply(409, IN_USE), reply(200, resolves), reply(200, { id: 26, name: 'Spring partners' })]);
    h.signedIn();
    expect(await h.run(['apps', 'delete', APP_KEY, '--yes'])).toBe(1);
    expect(h.err()).not.toContain('programs update');
    expect(flat(h.err())).toContain('Program 26 · Spring partners still selects app:11.');
  });

  it('still refuses in words when the names cannot be read', async () => {
    const h = harness([reply(409, IN_USE), reply(200, pickedBy([{ record: 'program', id: 26 }])), reply(404, { error: { message: 'No record found with that ID.' } })]);
    h.signedIn();
    expect(await h.run(['apps', 'delete', APP_KEY, '--yes'])).toBe(1);
    expect(flat(h.err())).toContain('Program 26 still selects app:11.');
  });
});

describe('review round 2, C2-15: the whole address Siren sends to', () => {
  // Found checking the fix live: at 80 columns a long key and a whole address pushed apps list to 101 columns.
  it('breaks a long address after a slash or a dot in a narrow terminal, and never through a pipe', async () => {
    const long = appRecord({ key: 'connector-proof-1795659857952', url: 'https://cli-fix-r2.example.com/siren/hooks' });
    const h = harness([reply(200, [long]), reply(200, [long])]);
    h.signedIn();
    const { runCli } = await import('../src/cli/run');
    expect(await runCli(['apps', 'list'], { ...h.io, stdoutTty: true, env: { TERM: 'xterm-256color' } }), h.err()).toBe(0);
    const shown = h.out().replace(/\u001b\[[0-9;]*m/g, '');
    for (const line of shown.split('\n')) expect([...line].length, line).toBeLessThanOrEqual(80);
    expect(shown.replace(/\n +/g, '')).toContain('https://cli-fix-r2.example.com/siren/hooks');
    const before = h.out().length;
    expect(await h.run(['apps', 'list']), h.err()).toBe(0);
    expect(h.out().slice(before)).toContain('\thttps://cli-fix-r2.example.com/siren/hooks\n');
  });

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

/*
 * Review round 2, C2-12 (Source 16956): in a fresh checkout, a teammate's or
 * a coding agent's, apply said "already matches siren.app.json. Nothing to
 * send." and pull said "Wrote siren.app.json", while the folder held no key,
 * since the env file stays out of git. Both now say so, and name the
 * command that saves one, with what it does to the other copies.
 */
describe('review round 2, C2-12: a folder with no key for an app Siren has', () => {
  it('pull, then apply that matches, each say the folder holds no key and what rotate-key revokes', async () => {
    const h = harness([reply(200, appRecord()), reply(200, appRecord()), reply(200, appRecord())], { env: { SIREN_APP_URL: 'https://acme.example/siren' } });
    h.signedIn();
    expect(await h.run(['apps', 'pull', APP_KEY]), h.err()).toBe(0);
    // Review round 3, C3-12: what is missing, and the one command that fills it.
    const tip = `.env.sandbox holds no key for ${APP_KEY}. If this folder needs one, siren apps rotate-key ${APP_KEY} saves a new one here and revokes the one in use.`;
    expect(flat(h.err())).toContain(tip);
    expect(flat(h.err())).not.toContain('rotate-secret');
    const before = h.err().length;
    expect(await h.run(['apps', 'apply']), h.err()).toBe(0);
    expect(h.out()).toContain('already matches siren.app.json. Nothing to send.');
    expect(flat(h.err().slice(before))).toContain(tip);
  });

  it('says nothing about keys when the env file holds the key and the secret', async () => {
    const h = harness([reply(200, appRecord())]);
    h.signedIn();
    h.write('.env.sandbox', `SIREN_API_KEY=sk_test_${'0a'.repeat(12)}\nSIREN_SIGNING_SECRET=whsec_0a0a0a0a\n`);
    expect(await h.run(['apps', 'pull', APP_KEY]), h.err()).toBe(0);
    expect(h.err()).not.toContain('holds no');
  });
});

/*
 * Review round 2, C2-32 (Source 16956): apps delete left .env.live holding
 * the key Siren had just revoked, and said nothing about it.
 */
describe('review round 2, C2-32: apps delete and the env file', () => {
  it('takes the revoked key and secret out of the env file beside the app file, keeps the other lines, and says so', async () => {
    const h = harness([reply(200, { success: true })]);
    h.signedIn();
    h.write('siren.app.json', JSON.stringify({ version: 1, apps: { [APP_KEY]: { name: 'Acme' } } }));
    h.write('.env.sandbox', 'SIREN_BASE_URL=https://sandbox.sirenaffiliates.com/siren/v1\nSIREN_API_KEY=sk_test_0a0a0a0a0a0a0a0a\nSIREN_SIGNING_SECRET=whsec_0a0a0a0a\nPORT=8787\n');
    expect(await h.run(['apps', 'delete', APP_KEY, '--yes']), h.err()).toBe(0);
    expect(h.file('.env.sandbox')).toBe('SIREN_BASE_URL=https://sandbox.sirenaffiliates.com/siren/v1\nPORT=8787\n');
    expect(h.err()).toContain('Took the revoked key and signing secret out of .env.sandbox.');
  });

  it('leaves an env file alone when this folder holds another app', async () => {
    const h = harness([reply(200, { success: true })]);
    h.signedIn();
    h.write('siren.app.json', JSON.stringify({ version: 1, apps: { 'other-app': { name: 'Other' } } }));
    h.write('.env.sandbox', 'SIREN_API_KEY=sk_test_0b0b0b0b\n');
    expect(await h.run(['apps', 'delete', APP_KEY, '--yes']), h.err()).toBe(0);
    expect(h.file('.env.sandbox')).toBe('SIREN_API_KEY=sk_test_0b0b0b0b\n');
    expect(h.err()).not.toContain('Took');
  });
});

/*
 * Review round 2, C2-33 (Source 16956): apps apply without --live on a live
 * session read Siren before it refused. It now refuses first.
 */
describe('review round 2, C2-33: a live write without --live sends nothing', () => {
  it('refuses apps apply before any request when the session is for a live Siren', async () => {
    const live = 'https://uat.example.com/siren/v1';
    const h = harness([], { env: { SIREN_BASE_URL: live } });
    h.signedIn({ [live]: session({ baseUrl: live, edition: 'production' }) });
    h.write('siren.app.json', JSON.stringify({ version: 1, apps: { [APP_KEY]: { name: 'Acme' } } }));
    expect(await h.run(['apps', 'apply'])).toBe(1);
    expect(flat(h.err())).toContain('uat.example.com is a live Siren. A change to a live organization needs --live');
    expect(h.http.requests).toHaveLength(0);
  });
});

/*
 * Review round 2, C2-12 (Source 16956): the tip in a fresh checkout names
 * siren apps rotate-key, which refused there, since this machine had no
 * record of the env file. The app file here that names the app now says
 * where the key goes.
 */
describe('review round 2, C2-12: rotate-key in a fresh checkout', () => {
  it('saves the new key beside the app file that names the app', async () => {
    const h = harness([reply(200, { ...appRecord(), rawKey: `sk_test_${'1b'.repeat(12)}` })]);
    h.signedIn();
    h.write('siren.app.json', JSON.stringify({ version: 1, apps: { [APP_KEY]: { name: 'Acme' } } }));
    expect(await h.run(['apps', 'rotate-key', APP_KEY, '--yes']), h.err()).toBe(0);
    expect(h.file('.env.sandbox')).toContain(`SIREN_API_KEY=sk_test_${'1b'.repeat(12)}`);
  });
});
