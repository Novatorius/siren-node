import { describe, expect, it } from 'vitest';
import { runCli } from '../src/cli/run';
import { harness, session } from './cli-fakes';
import { APP_KEY, appRecord } from './apps-siren-answers';
import { reply } from './http-fakes';

/*
 * Review round 4 (Source 17082), the fixes that sit on feat/apps: apps show
 * marks a program that pays no conversion type (C4-1), apps on says how many
 * requests wait (C4-3), hints that keep the typed flags and run as printed
 * (C4-6), the cuts in C4-7, and the nits that live here.
 */

const UAT = 'https://uat.example.com/siren/v1';
const URL_ENV = { SIREN_APP_URL: 'https://acme.example/siren' };
const REQUEST = 'apr_96536d22a0a0a0a0a0a0a0a0a0a0a0a0';
const strip = (text: string) => text.replace(/\u001b\[[\d;?]*[A-Za-z]/g, '');
const flat = (text: string) => text.replace(/\s+/g, ' ');
const tty = (h: ReturnType<typeof harness>) => ({ ...h.io, stdoutTty: true, stderrTty: true, env: { ...h.io.env, TERM: 'xterm-256color' } });
const appFile = (features: Record<string, unknown>) =>
  JSON.stringify({ version: 1, apps: { [APP_KEY]: { name: 'Acme', description: "Siren's example app.", url: '${SIREN_APP_URL}', features } } }, null, 2);
const notifyOf = () => (appRecord().features as Array<Record<string, unknown>>)[0]!;
/** The example app paid through its own incentive structure, app:14, which program 37 picks, with a tell program 37 also picks. */
const paying = (overrides: Record<string, unknown> = {}) => {
  const notify = notifyOf();
  const used = [{ record: 'program', id: 37 }];
  return appRecord({
    features: [
      { ...notify, uses: 1, openRequests: 0, usedBy: used },
      { ...notify, id: 14, ref: 'app:14', kind: 'incentiveType', key: 'pays', name: 'Pays', uses: 1, openRequests: 0, usedBy: used },
    ],
    ...overrides,
  });
};
// As GET /programs/37 answers it on PR 1188's preview: the incentive type as an object, and the conversion types as JSON text.
const program37 = (args: unknown) => ({ id: 37, name: 'CLI fix r4', status: 'active', incentiveType: { id: 'app:14', name: 'Your apps' }, incentiveTypeArgs: args });

describe('review round 4, C4-1: apps show marks a program that pays no conversion type', () => {
  it('says so on the incentive structure that picks it, and only there', async () => {
    const h = harness([reply(200, paying()), reply(200, program37(null))]);
    h.signedIn();
    expect(await h.run(['apps', 'show', APP_KEY]), h.err()).toBe(0);
    const rows = h.out().split('\n');
    expect(rows.find((row) => row.startsWith('app:14'))).toContain('program 37 · CLI fix r4, pays no conversion type');
    expect(rows.find((row) => row.startsWith('app:11'))).toContain('program 37 · CLI fix r4');
    expect(rows.find((row) => row.startsWith('app:11'))).not.toContain('pays no conversion type');
  });

  it('leaves a program that names its conversion types unmarked', async () => {
    const h = harness([reply(200, paying()), reply(200, program37({ activeConversionTypes: '["sale"]' }))]);
    h.signedIn();
    expect(await h.run(['apps', 'show', APP_KEY]), h.err()).toBe(0);
    expect(h.out()).not.toContain('pays no conversion type');
    // Siren's default fields leave the settings out, so the read asks for them.
    expect(new URL(h.http.requests[1]!.url).searchParams.get('fields')).toContain('incentiveTypeArgs');
  });
});

describe('review round 4, C4-3: apps on says how many requests wait for a person', () => {
  it("counts them from Siren's needsAttention, since turning on sends none of them", async () => {
    const h = harness([reply(200, appRecord({ needsAttention: 2 }))]);
    h.signedIn();
    expect(await h.run(['apps', 'on', APP_KEY]), h.err()).toBe(0);
    // Review round 5, C5-4: the command sits on its own line, which through a pipe goes to standard error with the other tips.
    expect(h.out()).toBe(`${APP_KEY} is on. Siren sends it new requests.\n2 requests wait for you, and turning it on doesn't send them.\n`);
    expect(h.err()).toBe(`siren apps requests --app ${APP_KEY} --attention lists them.\n`);
  });

  it('says nothing more when none waits', async () => {
    const h = harness([reply(200, appRecord({ needsAttention: 0 }))]);
    h.signedIn();
    expect(await h.run(['apps', 'on', APP_KEY]), h.err()).toBe(0);
    expect(h.out()).toBe(`${APP_KEY} is on. Siren sends it new requests.\n`);
  });
});

describe('review round 4, C4-6: every hint runs as printed on the first try', () => {
  it('the --live refusal through a pipe carries --yes for a command that would ask next', async () => {
    const h = harness([], { edition: 'production' });
    h.signedIn({ [UAT]: session({ baseUrl: UAT, edition: 'production', orgSlug: 'uat-org' }) });
    expect(await h.run(['apps', 'off', APP_KEY, '--base-url', UAT])).toBe(1);
    expect(flat(h.err())).toContain(`Run siren apps off ${APP_KEY} --yes --base-url ${UAT} --live.`);
  });

  it('keeps every flag the person typed, quoted for a shell', async () => {
    const h = harness([], { edition: 'production', env: URL_ENV });
    h.signedIn({ [UAT]: session({ baseUrl: UAT, edition: 'production', orgSlug: 'uat-org' }) });
    h.write('my app.json', appFile({}));
    expect(await h.run(['apps', 'apply', 'my app.json', '--base-url', UAT, '--org', 'uat-org', '--yes'])).toBe(1);
    expect(flat(h.err())).toContain(`Run siren apps apply 'my app.json' --org uat-org --yes --base-url ${UAT} --live.`);
  });

  it("a file problem's hint names the file that was typed", async () => {
    const h = harness([], { env: URL_ENV });
    h.signedIn();
    h.write('my app.json', appFile({ bad: { kind: 'noSuchKind', name: 'Bad' } }));
    expect(await h.run(['apps', 'diff', 'my app.json'])).toBe(1);
    expect(flat(h.err())).toContain("then run siren apps diff 'my app.json' again.");
  });

  it('a resend whose app was deleted says so, with no placeholder', async () => {
    const conflict = { error: { message: 'not resendable', code: 'app_request_not_resendable', context: { reason: 'app_request_not_resendable', status: 'needs_attention' } } };
    const request = { id: REQUEST, appId: 25, feature: 'app:61', kind: 'incentiveType', mode: 'ask', status: 'needs_attention', sendCount: 1, createdAt: '2026-11-29T04:41:00+00:00', answer: null, answeredBy: null, answeredAt: null, answeredByUser: null, data: {} };
    const h = harness([reply(409, conflict), reply(200, request), reply(200, [appRecord()])]);
    h.signedIn();
    expect(await h.run(['apps', 'resend', REQUEST])).toBe(1);
    expect(h.err()).toBe(`siren: Its app was deleted, so this request can't be sent again. Run siren apps requests ${REQUEST} to see where it stands.\n`);
    expect(h.err()).not.toContain('<app key>');
  });

  it('a resend whose app is off says so once, and names the two commands', async () => {
    const conflict = { error: { message: 'not resendable', code: 'app_request_not_resendable', context: { reason: 'app_request_not_resendable', status: 'needs_attention' } } };
    const request = { id: REQUEST, appId: 4, feature: 'app:11', kind: 'postConversionAction', mode: 'tell', status: 'needs_attention', sendCount: 1, createdAt: '2026-11-29T04:41:00+00:00', answer: null, answeredBy: null, answeredAt: null, answeredByUser: null, data: {} };
    const h = harness([reply(409, conflict), reply(200, request), reply(200, [appRecord({ status: 'inactive' })])]);
    h.signedIn();
    expect(await h.run(['apps', 'resend', REQUEST])).toBe(1);
    expect(h.err()).toBe(`siren: ${APP_KEY} is off, so Siren sent nothing. Run siren apps on ${APP_KEY}, then siren apps resend ${REQUEST}.\n`);
  });
});

describe('review round 4, C4-7: the output a developer reads most is shorter', () => {
  it('apply lists only the features it made or changed, and names the address source only when the address is new', async () => {
    const app = appRecord();
    const [notify, ledger] = app.features as Array<Record<string, unknown>>;
    const before = appRecord({ features: [notify, ledger] });
    const after = appRecord({ created: false, features: [notify, ledger, { ...notify, id: 13, ref: 'app:13', key: 'audit', name: 'Audit' }] });
    const h = harness([reply(200, before), reply(200, after)], { env: URL_ENV });
    h.signedIn();
    h.write('siren.app.json', appFile({ 'notify-crm': { kind: 'postConversionAction', name: 'Tell the CRM' }, 'acme-ledger': { kind: 'payoutMethod', name: 'Acme ledger', currencies: ['USD'], answerWindowMinutes: 1 }, audit: { kind: 'postConversionAction', name: 'Audit' } }));
    expect(await h.run(['apps', 'apply', '--yes']), h.err()).toBe(0);
    const answer = h.out().slice(h.out().indexOf('Updated'));
    expect(answer).toContain('audit');
    expect(answer).not.toMatch(/notify-crm|acme-ledger|URL from/);
    // The line that says nothing picks a feature names only the one this apply made.
    expect(flat(h.err())).toContain('Nothing picks audit yet');
    expect(h.err()).not.toContain('notify-crm');
  });

  it('a kept dashboard feature reads on one line, and several share it', async () => {
    const notify = notifyOf();
    const app = appRecord({ features: [notify, { ...notify, id: 13, ref: 'app:13', key: 'dash', name: 'Dash', origin: 'dashboard' }, { ...notify, id: 15, ref: 'app:15', key: 'dash2', name: 'Dash 2', origin: 'dashboard' }] });
    const h = harness([reply(200, app)], { env: URL_ENV });
    h.signedIn();
    h.write('siren.app.json', appFile({ 'notify-crm': { kind: 'postConversionAction', name: 'Tell the CRM' } }));
    expect(await h.run(['apps', 'diff']), h.err()).toBe(0);
    expect(h.out()).toContain(`  = keeps dash and dash2 from the dashboard. siren apps pull ${APP_KEY} --yes adds them to the file.\n`);
    expect(h.out()).not.toContain('Post-conversion action');
  });

  it('apps off puts what waits on the app on standard output with the answer', async () => {
    const h = harness([reply(200, appRecord()), reply(200, appRecord({ status: 'inactive' }))]);
    h.signedIn();
    expect(await h.run(['apps', 'off', APP_KEY]), h.err()).toBe(0);
    expect(h.out()).toContain('is off. Siren sends it nothing.\nEach call Siren skips waits as Needs attention');
    expect(h.err()).not.toContain('Needs attention');
  });

  it('a missing app says so once, and names the key siren.app.json gave', async () => {
    const h = harness([reply(404, { error: { message: 'App not found.', code: 'not_found', context: {} } })]);
    h.signedIn();
    h.write('siren.app.json', appFile({}));
    expect(await h.run(['apps', 'show'])).toBe(1);
    expect(h.err()).toContain(`has no app ${APP_KEY}.`);
    expect(h.err()).not.toContain('Siren found none with that key');
    expect(h.err()).not.toContain('Check the command');
  });
});

describe('review round 4, nits on feat/apps', () => {
  it('C4-n3: the replace warning before the apply question fits the terminal', async () => {
    const notify = notifyOf();
    const h = harness([reply(200, appRecord({ features: [notify] }))], { env: URL_ENV, interactive: true, typed: ['n'] });
    h.signedIn();
    h.write('siren.app.json', appFile({ 'notify-crm': { kind: 'postConversionAction', name: 'Tell the CRM, now' } }));
    expect(await runCli(['apps', 'apply'], { ...tty(h), interactive: true })).toBe(1);
    for (const line of strip(h.out()).split('\n')) expect([...line].length, line).toBeLessThanOrEqual(80);
  });

  it('C4-n6: apps close closes a request by hand', async () => {
    const closed = { id: REQUEST, appId: 4, feature: 'app:14', kind: 'incentiveType', mode: 'ask', status: 'dropped', sendCount: 1, createdAt: '2026-11-29T04:41:00+00:00' };
    const h = harness([reply(200, closed)]);
    h.signedIn();
    expect(await h.run(['apps', 'close', REQUEST, '--yes']), h.err()).toBe(0);
    expect(h.paths()[0]).toBe(`POST /apps/requests/${REQUEST}/close`);
    expect(h.out()).toContain('Its transaction creates no obligation from the app.');
  });

  it('C4-n7: an answer to a closed request says it takes none, with no line to fix and run again', async () => {
    const h = harness([reply(409, { error: { message: 'Siren waited more than 24 hours for this answer.', code: 'app_request_closed', context: {} } })]);
    h.signedIn();
    expect(await h.run(['apps', 'answer', REQUEST, '--body', '{"outcome":"none"}'])).toBe(1);
    expect(h.err()).toBe(`siren: A person closed this request, so it takes no answer. Run siren apps requests ${REQUEST} to see where it stands.\n`);
  });

  it('C4-n7: apps answer --help names the body an incentive ask takes', async () => {
    const h = harness([]);
    expect(await h.run(['apps', 'answer', '--help'])).toBe(0);
    expect(flat(h.out())).toContain('"outcome" "award" or "none"');
    expect(h.out()).not.toContain('with a text outcome');
  });

  it('C4-n8: Siren error text loses its control characters', async () => {
    const h = harness([reply(422, { error: { message: '\u001b]0;owned\u0007\u001b[2JBad \u001b[31mthing\u001b[0m here today', code: 'nope', context: {} } })]);
    h.signedIn();
    expect(await h.run(['apps', 'show', APP_KEY])).toBe(1);
    expect(h.err()).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f]/);
    expect(h.err()).toContain('Bad thing here today');
  });

  it('C4-n9: a SIREN_BASE_URL with a trailing dot is named as typed', async () => {
    const h = harness([], { env: { SIREN_BASE_URL: 'http://127.0.0.1.:38441/siren/v1' } });
    h.signedIn({ 'http://127.0.0.1:38441/siren/v1': session({ baseUrl: 'http://127.0.0.1:38441/siren/v1', orgSlug: 'uat-org' }) });
    expect(await h.run(['whoami'])).toBe(1);
    expect(flat(h.err())).toContain('SIREN_BASE_URL names 127.0.0.1.:38441, where you have no session. Unset it to use uat-org on 127.0.0.1:38441.');
  });

  it('C4-n13: a request whose app is gone names it as explain does', async () => {
    const request = { id: REQUEST, appId: 25, feature: 'app:62', kind: 'postConversionAction', mode: 'tell', status: 'dropped', sendCount: 1, subject: { type: 'conversion', id: '5683' }, createdAt: '2026-11-29T04:45:17+00:00', answer: null, answeredBy: null, answeredAt: null, answeredByUser: null, data: {} };
    const h = harness([reply(200, request), reply(200, [appRecord()]), reply(200, [])]);
    h.signedIn();
    expect(await h.run(['apps', 'requests', REQUEST]), h.err()).toBe(0);
    expect(h.out()).toContain('  App       a deleted app · app:62');
    expect(h.out()).not.toContain('gone (app');
  });

  it('C4-n15: one record reads as one, and an unmarked note hangs no indent', async () => {
    const notify = notifyOf();
    const used = { ...notify, uses: 1, usedBy: [{ record: 'program', id: 37, name: 'CLI fix r4' }] };
    const h = harness([reply(200, appRecord({ features: [notifyOf(), { ...used, id: 13, ref: 'app:13', key: 'audit', name: 'Audit' }] }))], { env: URL_ENV });
    h.signedIn();
    h.write('siren.app.json', appFile({ 'notify-crm': { kind: 'postConversionAction', name: 'Tell the CRM' } }));
    expect(await h.run(['apps', 'diff']), h.err()).toBe(3);
    expect(h.out()).toContain('about approved conversions in this program:');
    expect(h.out()).not.toContain('these programs');
  });

  it('C4-n16: apps --help names siren apps <command> --help and keeps no LEARN MORE', async () => {
    const h = harness([]);
    expect(await h.run(['apps', '--help'])).toBe(0);
    expect(h.out()).not.toContain('LEARN MORE');
    expect(h.out()).toContain("siren apps <command> --help shows a command's flags and examples.");
  });

  it('C4-n17: with --json a file problem prints as a JSON error', async () => {
    const h = harness([], { env: URL_ENV });
    h.signedIn();
    h.write('siren.app.json', appFile({ bad: { kind: 'noSuchKind', name: 'Bad' } }));
    expect(await h.run(['apps', 'diff', '--json'])).toBe(1);
    expect(h.out()).toBe('');
    const error = JSON.parse(h.err()) as { error: { message: string; fix: string; context: { problems: Array<{ at: string; message: string }> } } };
    expect(error.error.message).toMatch(/^siren\.app\.json has (a problem|\d+ problems)\.$/);
    expect(error.error.context.problems[0]!.message).toContain('noSuchKind');
    expect(error.error.fix).toContain('siren apps diff');
  });

  it('C4-n19: an open ask says what happens at its deadline', async () => {
    const request = { id: REQUEST, appId: 4, feature: 'app:11', kind: 'incentiveType', mode: 'ask', status: 'sent', sendCount: 1, answerBy: '2026-11-29T05:41:00+00:00', createdAt: '2026-11-29T04:41:00+00:00', answer: null, answeredBy: null, answeredAt: null, answeredByUser: null, data: {} };
    const h = harness([reply(200, request), reply(200, [appRecord()]), reply(200, [])]);
    h.signedIn();
    expect(await h.run(['apps', 'requests', REQUEST]), h.err()).toBe(0);
    expect(h.out()).toContain('  Answer    none yet. Siren sends it again if none comes by 2026-11-29T05:41:00+00:00');
  });
});
