import { describe, expect, it } from 'vitest';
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
const flat = (text: string) => text.replace(/\s+/g, ' ');
const appFile = (features: Record<string, unknown>) =>
  JSON.stringify({ version: 1, apps: { [APP_KEY]: { name: 'Acme', description: "Siren's example app.", url: '${SIREN_APP_URL}', features } } }, null, 2);
const notifyOf = () => (appRecord().features as Array<Record<string, unknown>>)[0]!;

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

  it('a resend whose app was deleted says so, with no placeholder', async () => {
    const conflict = { error: { message: 'not resendable', code: 'app_request_not_resendable', context: { reason: 'app_request_not_resendable', status: 'needs_attention' } } };
    const request = { id: REQUEST, appId: 25, feature: 'app:61', kind: 'incentiveType', mode: 'ask', status: 'needs_attention', sendCount: 1, createdAt: '2026-11-29T04:41:00+00:00', answer: null, answeredBy: null, answeredAt: null, answeredByUser: null, data: {} };
    const h = harness([reply(409, conflict), reply(200, request), reply(200, [appRecord()])]);
    h.signedIn();
    expect(await h.run(['apps', 'resend', REQUEST])).toBe(1);
    expect(h.err()).toBe(`siren: Its app was deleted, so this request can't be sent again. Run siren apps requests ${REQUEST} to see where it stands.\n`);
    expect(h.err()).not.toContain('<app key>');
  });
});

describe('review round 4, C4-7: the output a developer reads most is shorter', () => {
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
});

describe('review round 4, nits on feat/apps', () => {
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

  it('C4-n8: Siren error text loses its control characters', async () => {
    const h = harness([reply(422, { error: { message: '\u001b]0;owned\u0007\u001b[2JBad \u001b[31mthing\u001b[0m here today', code: 'nope', context: {} } })]);
    h.signedIn();
    expect(await h.run(['apps', 'show', APP_KEY])).toBe(1);
    expect(h.err()).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f]/);
    expect(h.err()).toContain('Bad thing here today');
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
