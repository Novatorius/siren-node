import { describe, expect, it } from 'vitest';
import { parseAppFile } from '../src/cli/app-file';
import { runCli } from '../src/cli/run';
import { Style } from '../src/cli/style';
import { CliRefusal } from '../src/cli/targets';
import { harness, session } from './cli-fakes';
import { APP_KEY, appRecord } from './apps-siren-answers';
import { reply } from './http-fakes';

/*
 * Review round 5 (Source 17088), the fixes that sit on feat/apps: the
 * request view and resend read the request's real state (C5-3), the hints
 * that run as printed (C5-4), siren apps kinds and the kind refusal (C5-5),
 * the lines said twice (C5-6) and the nits C5-n3, n4, n6 and n11.
 *
 * Every refusal and view here reads Siren's status, code and context, never
 * its sentences. The rewording test runs each case again with every
 * lastError and message Siren sends replaced, and gets the same answer.
 */

const UAT = 'https://uat.example.com/siren/v1';
const REQUEST = 'apr_78631cad4f7620aa458b18ac7cf3b8d5';
const SHORT = '78631cad';
const strip = (text: string) => text.replace(/\u001b\[[\d;?]*[A-Za-z]/g, '');
const tty = (h: ReturnType<typeof harness>) => ({ ...h.io, stdoutTty: true, stderrTty: true, interactive: true, env: { ...h.io.env, TERM: 'xterm-256color' } });
/** The review's ask about transaction 7645, as GET /apps/requests/{id} answered it on PR 1188's preview. */
const ask = (overrides: Record<string, unknown> = {}) => ({
  id: REQUEST,
  appId: 4,
  feature: 'app:14',
  kind: 'incentiveType',
  mode: 'ask',
  subject: { type: 'award', id: '39793:43:t7645' },
  status: 'needs_attention',
  sendCount: 0,
  answerBy: null,
  applyLease: null,
  answeredBy: null,
  answeredAt: null,
  lastError: 'The app was turned off while Siren waited on this. Turn it on, then send this again.',
  dropsAt: null,
  createdAt: '2026-11-29T06:01:50+00:00',
  data: {},
  answer: null,
  answeredByUser: null,
  ...overrides,
});
/** The example app with the incentive structure app:14 the ask went to. */
const app = (overrides: Record<string, unknown> = {}) => {
  const notify = (appRecord().features as Array<Record<string, unknown>>)[0]!;
  return appRecord({ features: [notify, { ...notify, id: 14, ref: 'app:14', kind: 'incentiveType', key: 'pays', name: 'Pays' }], ...overrides });
};
/** The 409 Siren answers a resend it won't do, with the request's status in its context (ResendAppRequest). */
const notResendable = (status: string, message = 'This request cannot be sent again: it was delivered or applied, or its app is off.') =>
  reply(409, { error: { message, code: 'app_request_not_resendable', context: { status } } });
/** Every sentence of Siren's swapped for another, so a test can show nothing reads them. */
const reworded = <T extends Record<string, unknown>>(row: T): T => ({ ...row, ...(typeof row.lastError === 'string' ? { lastError: 'Siren put this another way.' } : {}) });

/** `siren apps requests <short id>`: the lookup by the id's start, the request, its app list and its deliveries. */
const view = async (request: Record<string, unknown>, apps: unknown[]) => {
  const h = harness([reply(200, { requests: [request] }), reply(200, request), reply(200, apps), reply(200, [])]);
  h.signedIn();
  expect(await h.run(['apps', 'requests', SHORT]), h.err()).toBe(0);
  return h;
};

describe('review round 5, C5-3: the request view and resend read where the request stands', () => {
  it('a closed request offers no resend, says it takes no answer now, and shows Siren\'s note as it is', async () => {
    const closed = ask({ status: 'dropped', sendCount: 2, lastError: 'Closed by admin@siren-uat.local, earning nothing from the app.' });
    const h = await view(closed, [app()]);
    expect(h.out()).toContain('  Answer    none, and it takes none now\n');
    expect(h.out()).toContain('  Note      Closed by admin@siren-uat.local, earning nothing from the app.\n');
    expect(h.printed()).not.toContain('apps resend');
    expect(h.out()).not.toContain('none yet');
  });

  it("a deleted app's request offers nothing that loops", async () => {
    for (const status of ['needs_attention', 'dropped', 'sent']) {
      const h = harness([reply(200, ask({ status })), reply(200, [])]);
      h.signedIn();
      expect(await h.run(['apps', 'requests', REQUEST]), h.err()).toBe(0);
      expect(h.out()).toContain('a deleted app');
      expect(h.printed(), status).not.toContain('apps resend');
      expect(h.printed(), status).not.toContain('apps answer');
    }
  });

  it('a delivered or applied request offers no resend, and one that waits offers it', async () => {
    for (const status of ['delivered', 'applied', 'answered']) {
      const h = harness([reply(200, ask({ status, mode: status === 'delivered' ? 'tell' : 'ask', kind: status === 'delivered' ? 'postConversionAction' : 'incentiveType' })), reply(200, [app()]), reply(200, [])]);
      h.signedIn();
      expect(await h.run(['apps', 'requests', REQUEST]), h.err()).toBe(0);
      expect(h.printed(), status).not.toContain('apps resend');
    }
    // Review round 6, C6-n7: a request Siren sent once is sent again, so the fixture sends it once.
    const waiting = await view(ask({ status: 'sent', sendCount: 1, lastError: null }), [app()]);
    expect(waiting.printed()).toContain(`siren apps resend ${SHORT} sends it again.`);
  });

  it('a held ask whose app is off names the two commands, each on its own line', async () => {
    const h = await view(ask(), [app({ status: 'inactive' })]);
    expect(h.err()).toBe('');
    // Review round 6, C6-n7: 7645's held ask was never sent, so the resend sends it, not "again".
    expect(h.out()).toContain(`\nsiren apps on ${APP_KEY} turns ${APP_KEY} on.\nsiren apps resend ${SHORT} then sends it.\n`);
  });

  it("a resend of a closed request says it was closed, never that its app is off, as 78631cad did while its app was on", async () => {
    const h = harness([notResendable('dropped')]);
    h.signedIn();
    expect(await h.run(['apps', 'resend', REQUEST])).toBe(1);
    expect(h.err()).toBe(`siren: ${SHORT} was closed, so it can't be sent again. Run siren apps requests ${REQUEST} to see where it stands.\n`);
    expect(h.paths()).toEqual([`POST /apps/requests/${REQUEST}/resend`]);
  });

  it('a resend refused for a status the tool reads again names the state it is in now, and calls the app off only when its status says so', async () => {
    // The refusal names needs_attention, but the request is closed by the time it is read.
    const closedSince = harness([notResendable('needs_attention'), reply(200, ask({ status: 'dropped' })), reply(200, [app()])]);
    closedSince.signedIn();
    expect(await closedSince.run(['apps', 'resend', REQUEST])).toBe(1);
    expect(closedSince.err()).toContain(`${SHORT} was closed, so it can't be sent again.`);

    // The app is on, so the refusal is Siren's, in its own words, with the line that shows where the request stands.
    const on = harness([notResendable('needs_attention', 'Siren could not send it.'), reply(200, ask()), reply(200, [app()])]);
    on.signedIn();
    expect(await on.run(['apps', 'resend', REQUEST])).toBe(1);
    expect(on.err()).toBe(`siren: Siren sent nothing. Siren could not send it. Run siren apps requests ${REQUEST} to see where it stands.\n`);
    expect(on.err()).not.toContain('is off');

    const off = harness([notResendable('needs_attention'), reply(200, ask()), reply(200, [app({ status: 'inactive' })])]);
    off.signedIn();
    expect(await off.run(['apps', 'resend', REQUEST])).toBe(1);
    expect(off.err()).toBe(`siren: ${APP_KEY} is off, so Siren sent nothing. Run siren apps on ${APP_KEY}, then siren apps resend ${REQUEST}.\n`);
  });

  it('an unknown status in the refusal keeps Siren\'s words and never says the app is off', async () => {
    const h = harness([notResendable('somethingNew', 'This one waits on a newer rule'), reply(200, ask({ status: 'somethingNew' })), reply(200, [app({ status: 'inactive' })])]);
    h.signedIn();
    expect(await h.run(['apps', 'resend', REQUEST])).toBe(1);
    expect(h.err()).toBe(`siren: Siren sent nothing. This one waits on a newer rule. Run siren apps requests ${REQUEST} to see where it stands.\n`);
  });

  it("gets the same answers when Siren words every note and message another way", async () => {
    const closed = ask({ status: 'dropped', lastError: 'Closed by admin@siren-uat.local, earning nothing from the app.' });
    const first = await view(closed, [app()]);
    const again = await view(reworded(closed), [app()]);
    // Only the Note row, which prints Siren's note as it is, differs.
    const noteless = (text: string) => text.replace(/^ {2}Note .*\n/m, '');
    expect(noteless(again.out())).toBe(noteless(first.out()));
    expect(again.out()).toContain('  Note      Siren put this another way.\n');

    const held = await view(ask(), [app({ status: 'inactive' })]);
    const heldAgain = await view(reworded(ask()), [app({ status: 'inactive' })]);
    expect(heldAgain.out().replace('Siren put this another way.', '')).toBe(held.out().replace(ask().lastError as string, ''));

    for (const message of ['This request cannot be sent again: it was delivered or applied, or its app is off.', 'Nope']) {
      const h = harness([notResendable('dropped', message)]);
      h.signedIn();
      expect(await h.run(['apps', 'resend', REQUEST])).toBe(1);
      expect(h.err(), message).toBe(`siren: ${SHORT} was closed, so it can't be sent again. Run siren apps requests ${REQUEST} to see where it stands.\n`);
    }
  });
});

describe('review round 5, C5-4: every hint runs as printed on the first try', () => {
  const live = (replies: Parameters<typeof harness>[0], options: Parameters<typeof harness>[1] = {}) => {
    const h = harness(replies, { edition: 'production', ...options });
    h.signedIn({ [UAT]: session({ baseUrl: UAT, edition: 'production' }) });
    return h;
  };

  it('apps delete through a pipe gives --yes and --live in one line, whichever was typed', async () => {
    const bare = live([]);
    expect(await bare.run(['apps', 'delete', APP_KEY, '--base-url', UAT])).toBe(1);
    expect(bare.err()).toContain(`siren apps delete ${APP_KEY} --yes --base-url ${UAT} --live.`);
    const typedLive = live([]);
    expect(await typedLive.run(['apps', 'delete', APP_KEY, '--base-url', UAT, '--live'])).toBe(1);
    expect(typedLive.err()).toBe(`siren: Nothing deleted: deleting needs a yes. It revokes the key and cannot be undone. Run siren apps delete ${APP_KEY} --yes --base-url ${UAT} --live.\n`);
    expect(typedLive.paths()).toEqual([]);
  });

  it('apps on in a terminal prints its command whole, on a line of its own', async () => {
    const key = 'cli-review-r5-with-a-long-key';
    const h = harness([reply(200, appRecord({ key, needsAttention: 2 }))]);
    h.signedIn();
    expect(await runCli(['apps', 'on', key], tty(h)), h.err()).toBe(0);
    const lines = strip(h.out()).split('\n');
    const command = `siren apps requests --app ${key} --attention`;
    // The command is whole on the › line, and only the words after it wrap.
    expect(lines.find((line) => line.includes('siren apps requests'))?.startsWith(`› ${command} `)).toBe(true);
    for (const line of lines) expect([...line].length, line).toBeLessThanOrEqual(80);
  });

  it('the view of an incentive ask that needs a person prints an answer body Siren takes as printed', async () => {
    const h = await view(ask({ lastError: 'HTTP 503' }), [app()]);
    expect(h.out()).toContain(`siren apps answer ${SHORT} --body '{"outcome":"none"}' answers it with no obligation.\n`);
    expect(h.printed()).not.toContain('…');
  });
});

describe('review round 5, C5-5: the feature kinds are one command away', () => {
  it('siren apps kinds lists every kind with its dashboard name and what it does, and sends nothing', async () => {
    const h = harness([]);
    expect(await h.run(['apps', 'kinds']), h.err()).toBe(0);
    const rows = h.out().trim().split('\n');
    expect(rows[0]).toBe('KIND\tDASHBOARD NAME\tSIREN\tWHAT IT DOES');
    expect(rows).toHaveLength(15);
    expect(rows).toContain(
      'incentiveType\tIncentive structure\task\tSiren asks the app which engagements a transaction, lead or renewal converts on a program that picks this structure, and the obligation pool they share.',
    );
    expect(h.http.requests).toEqual([]);
    const json = harness([]);
    expect(await json.run(['apps', 'kinds', '--json'])).toBe(0);
    expect(JSON.parse(json.out()).items.map((one: { kind: string }) => one.kind)).toContain('incentiveResolver');
  });

  it('in an 80-column terminal, each kind is its key, name and mode on one line and its sentence under them, never a thin wrapped column', async () => {
    const h = harness([]);
    expect(await runCli(['apps', 'kinds'], { ...h.io, stdoutTty: true, stderrTty: true, columns: 80, env: { ...h.io.env, TERM: 'xterm-256color' } } as never), h.err()).toBe(0);
    const lines = h.out().replace(/\u001b\[[\d;?]*[A-Za-z]/g, '').split('\n');
    expect(lines).toContain('incentiveType  Incentive structure, ask');
    expect(lines.every((line) => line.length <= 80), lines.join('\n')).toBe(true);
    expect(lines.length).toBeLessThan(50);
  });

  it('a kind that starts several kinds names each, so the app that pays is offered, and points at siren apps kinds', () => {
    const file = JSON.stringify({ version: 1, apps: { [APP_KEY]: { name: 'A', url: 'https://acme.example', features: { pays: { kind: 'incentive', name: 'Pays' } } } } });
    expect(parseAppFile(file, {}).problems[0]?.message).toBe(
      `apps.${APP_KEY}.features.pays.kind incentive is not a kind. Did you mean incentiveResolver (Attribution model) or incentiveType (Incentive structure)? siren apps kinds lists every kind and what it does.`,
    );
  });

  it('apps --help lists siren apps kinds', async () => {
    const h = harness([]);
    expect(await h.run(['apps', '--help'])).toBe(0);
    expect(h.out()).toContain('apps kinds');
  });
});

describe('review round 5, C5-6: each thing said once', () => {
  it('apps off with no transaction waiting says so, and not how long one would wait', async () => {
    const pays = app({ waitingSales: 0 });
    const h = harness([reply(200, pays), reply(200, { ...pays, status: 'inactive' })]);
    h.signedIn();
    expect(await h.run(['apps', 'off', APP_KEY]), h.err()).toBe(0);
    expect(h.out()).toContain('No transaction waits on Acme now.');
    expect(h.printed()).not.toContain('24 hours');
  });

  it("the plan names a new feature by its key and kind, once", async () => {
    const { appChanges } = await import('../src/cli/app-changes');
    const lines = appChanges(undefined, { name: 'A', features: [{ key: 'notify', kind: 'postConversionAction', name: 'Approved conversions' }] } as never).lines;
    expect(lines).toContain('adds feature notify (postConversionAction)');
  });
});

describe('review round 5, the nits on feat/apps', () => {
  it('C5-n3: apps close asks first in a terminal, and needs --yes with none', async () => {
    const piped = harness([]);
    piped.signedIn();
    expect(await piped.run(['apps', 'close', REQUEST])).toBe(1);
    expect(piped.err()).toBe(`siren: Nothing was closed. Closing ${SHORT} can't be undone, and there is no terminal to ask in. Run siren apps close ${REQUEST} --yes.\n`);
    expect(piped.paths()).toEqual([]);

    const no = harness([reply(200, ask())], { interactive: true, typed: ['n'] });
    no.signedIn();
    expect(await no.run(['apps', 'close', REQUEST])).toBe(1);
    expect(no.out()).toContain(`Closing ${SHORT} in`);
    expect(no.out()).toContain('Its transaction creates no obligation from the app.');
    expect(no.paths()).toEqual([`GET /apps/requests/${REQUEST}`]);

    const yes = harness([reply(200, ask()), reply(200, ask({ status: 'dropped' })), reply(200, { requests: [ask()] })], { interactive: true, typed: ['y'] });
    yes.signedIn();
    expect(await yes.run(['apps', 'close', REQUEST])).toBe(0);
    expect(yes.paths().slice(0, 2)).toEqual([`GET /apps/requests/${REQUEST}`, `POST /apps/requests/${REQUEST}/close`]);
    expect(yes.out()).toContain(`Closed ${SHORT}.`);
  });

  it("C5-n6: a refusal ends Siren's message before its own words", async () => {
    const h = harness([reply(422, { error: { message: 'no' } })]);
    h.signedIn();
    expect(await h.run(['apps', 'list'])).toBe(1);
    expect(h.err()).toMatch(/^siren: no\. /);
  });

  it('C5-n11: login --help names --base-url, and says logging in needs no --live', async () => {
    const h = harness([]);
    expect(await h.run(['login', '--help'])).toBe(0);
    expect(h.out()).toContain('--base-url');
    expect(h.out().replace(/\s+/g, ' ')).toContain('needs no --live, even on a live Siren');
  });
});

describe('review round 5 fix walk: a refusal never wraps its command or ends it with a full stop on its own line', () => {
  const rich = new Style({ tty: true, columns: 80, env: { TERM: 'xterm-256color' } });
  const strip = (text: string) => text.replace(/\u001b\[[\d;?]*[A-Za-z]/g, '');

  it('puts a long command whole on a line of its own, with no full stop, under its words', () => {
    const refusal = new CliRefusal('cli-fix-r5 is still in use, so Siren kept it.', { why: 'Program 47 still pays through app:72.', fixLead: 'Once program 47 pays another way, run', fix: 'siren apps delete cli-fix-r5 --yes --base-url https://uat.example.com/siren/v1 --live' });
    const lines = strip(rich.error(refusal, false)).trimEnd().split('\n');
    expect(lines.slice(-2)).toEqual(['› Once program 47 pays another way, run this:', '  siren apps delete cli-fix-r5 --yes --base-url https://uat.example.com/siren/v1 --live']);
  });

  it('keeps the words after a long command in the line above it', () => {
    const refusal = new CliRefusal('launch.recipe.json has 2 problems.', { why: 'Nothing was made.', fixLead: 'Fix them in launch.recipe.json, then run', fix: 'siren recipe check launch.recipe.json --base-url https://uat.example.com/siren/v1', fixWords: 'again' });
    expect(strip(rich.error(refusal, false)).trimEnd().split('\n').slice(-2)).toEqual(['› Fix them in launch.recipe.json, then run this again:', '  siren recipe check launch.recipe.json --base-url https://uat.example.com/siren/v1']);
  });

  it('keeps a short command in its sentence', () => {
    const refusal = new CliRefusal('Nothing was turned off.', { why: 'It needs a yes.', fix: 'siren apps off acme --yes --live' });
    expect(strip(rich.error(refusal, false)).trimEnd().split('\n').at(-1)).toBe('› Run siren apps off acme --yes --live.');
  });
});
