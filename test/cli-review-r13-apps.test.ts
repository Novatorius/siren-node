import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { HttpRequest, HttpResponse } from '../src/http';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';

/*
 * Review round 13 (Source 17174), the apps nits:
 *
 * - R13-n2. A tell Siren says waits on an app that is off, whose app the
 *   tool can't find, gets the list that names the app before its send, and
 *   a tell with no code and no app found says the tool can't tell whether
 *   its app is on.
 * - R13-n3. Past five requests, the count line names the list of the one
 *   app they are to, and every app's list when they are to more than one.
 *
 * The fixtures are round 10's (review-r10.json), as round 12's tests read
 * them.
 */
const r10 = JSON.parse(readFileSync(new URL('./fixtures/review-r10.json', import.meta.url), 'utf8')) as Record<string, any>;
const UAT = 'https://uat.example.com/siren/v1';
const LIVE = ` --base-url ${UAT} --live`;
const KEY = 'cli-review-r10';
const NO_NOTIFY = JSON.stringify({ version: 1, apps: { [KEY]: { name: 'CLI review r10', description: '', url: 'https://cli-review-r10.example.com/siren', features: { pays: { kind: 'incentiveType', name: 'CLI review r10 pays', conversionTypes: ['sale'] } } } } }, null, 2);

type Route = (request: HttpRequest, path: string, query: Record<string, string>) => HttpResponse | undefined;

function live(route: Route) {
  const h = harness([], { edition: 'production', env: { TZ: 'UTC' } });
  h.signedIn({ [UAT]: session({ baseUrl: UAT, edition: 'production', orgSlug: 'uat-org' }) });
  h.http.send = async (request) => {
    h.http.requests.push(request);
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/siren\/v1/, '');
    return route(request, path, Object.fromEntries(url.searchParams)) ?? reply(404, { error: { message: `The fake has no ${request.method} ${path}.` } });
  };
  return h;
}

/** Siren with `app`, `requests` whole and as list rows, and `programs` by path. */
function siren(app: Record<string, any>, requests: Array<Record<string, any>>, programs: Record<string, unknown> = {}, more: Route = () => undefined): Route {
  const rows = requests.map(({ data: _data, answer: _answer, answeredByUser: _user, attempts: _attempts, ...row }) => row);
  return (request, path, query) => {
    const fromMore = more(request, path, query);
    if (fromMore !== undefined) return fromMore;
    if (path === `/apps/${KEY}`) return reply(200, app);
    if (path === '/apps') return reply(200, [app]);
    const whole = requests.find((one) => path === `/apps/requests/${String(one.id)}`);
    if (whole !== undefined) return reply(200, whole);
    if (path === '/apps/requests' && query.idPrefix !== undefined) return reply(200, { requests: rows.filter((row) => String(row.id).startsWith(query.idPrefix!)), total: 1 });
    if (path === '/apps/requests') return reply(200, { requests: rows.filter((row) => query.status === undefined || row.status === query.status) });
    if (path === `/apps/${KEY}/deliveries`) return reply(200, []);
    if (programs[path] !== undefined) return reply(200, programs[path]);
    return undefined;
  };
}

const ON_APP = { ...r10.app43WithNotify, status: 'active' };
/** Program 77 as Siren restores it: back from the trash, and off. */
const INACTIVE = { '/programs/77': r10.program77Restored };
const ACTIVE = { '/programs/77': { ...r10.program77Restored, status: 'active' } };
const TRASHED = { '/programs/77': r10.program77Trashed };
/** Tell 788ff2c9 in flight: Siren sent it once, and it hasn't reached the app (R11-3). */
const SENT_TELL = { ...r10.tell788ff2c9, status: 'sent', sendCount: 1 };
/** Ask 15872cf0 sent to the app, which owes the answer (R11-1). */
const SENT_ASK = { ...r10.ask15872cf0, status: 'sent', sendCount: 1 };
const flat = (text: string) => text.replace(/\n {2,}/g, ' ');
/**
 * The program's steps as this branch words them. feat/apps sends a person to the dashboard, and pkt/cli-lean, which
 * has the record commands, gives them as commands, so a merge up changes only these two.
 */
const TURN_ON = 'Turn program 77 on in the dashboard.';
const RESTORE = 'Restore program 77 in the dashboard and turn it on, since a restored program comes back off.';
/** The same steps as the strand guard's lines print them, one to a line under the request's sentence (review round 12). */
const GUARD_TURN_ON = `  ${TURN_ON}`;
const GUARD_RESTORE = `  ${RESTORE}`;

/** A strand guard refusal as PR 1188's 76a3212fa0 sends it. */
function waiting(message: string, reason: string, requests: Array<{ id: string; mode: string; feature: string; saleId: number | null }>, code = 'app_requests_waiting', more: Record<string, unknown> = {}) {
  return { error: { message, code, context: { reason, count: requests.length, requests, ...more } } };
}
const TELL_ROW = { id: SENT_TELL.id, mode: 'tell', feature: 'app:94', saleId: null };
const ASK_ROW = { id: r10.ask15872cf0.id, mode: 'ask', feature: 'app:95', saleId: 7794 };

const OFF_APP = { ...r10.app43WithNotify, status: 'inactive' };


const NO_PAYS = JSON.stringify({ version: 1, apps: { [KEY]: { name: 'CLI review r10', description: '', url: 'https://cli-review-r10.example.com/siren', features: { notify: { kind: 'postConversionAction', name: 'Approved conversions' } } } } }, null, 2);
const archive = (rows: Array<Record<string, unknown>>, count = rows.length) => (request: HttpRequest, path: string) =>
  request.method === 'PUT' && path === `/apps/${KEY}` ? reply(409, { error: { message: 'Open app requests wait on this feature.', code: 'app_requests_waiting', context: { reason: 'archive_feature', count, requests: rows } } }) : undefined;

describe('review round 13, R13-n2: a tell whose app the tool can\'t find', () => {
  // The tell's app id is one no listed app has, so the tool can't find the app to name its turn-on.
  const LOST_TELL = { ...SENT_TELL, appId: 999 };
  const LOST_ROW = { ...TELL_ROW, feature: 'app:9999' };

  it("with Siren's app_on_resend, the list that names the app comes before the send", async () => {
    const h = live(siren(ON_APP, [LOST_TELL], ACTIVE, archive([{ ...LOST_ROW, status: 'sent', next: 'app_on_resend' }])));
    h.write('siren.app.json', NO_PAYS);
    expect(await h.run(['apps', 'apply', '--yes', '--base-url', UAT, '--live'])).toBe(1);
    expect(h.err()).toContain(`Tell 788ff2c9 to app:94 hasn't reached the app, and Siren says its app is off. The first command lists the apps, so turn that one on with siren apps on and its key, then send the tell again, or close it:\n  siren apps list --base-url ${UAT}\n  siren apps resend 788ff2c9${LIVE}\n`);
  });

  it("with no code, it says it can't tell whether the app is on", async () => {
    const h = live(siren(ON_APP, [LOST_TELL], ACTIVE, archive([LOST_ROW])));
    h.write('siren.app.json', NO_PAYS);
    expect(await h.run(['apps', 'apply', '--yes', '--base-url', UAT, '--live'])).toBe(1);
    expect(h.err()).toContain("Tell 788ff2c9 to app:94 hasn't reached the app. If its app is off, turn it on first. Send it again, or close it:");
  });
});

describe('review round 13, R13-n3: the count line names the app the requests are to', () => {
  const many = (feature: string) => [ASK_ROW, ...Array.from({ length: 5 }, (_, at) => ({ id: `apr_${'abcde'[at]!.repeat(8)}${'0'.repeat(24)}`, mode: 'ask', feature, saleId: 7900 + at }))];

  it('past five requests to one app, its own list', async () => {
    const h = live(siren(ON_APP, [r10.ask15872cf0], ACTIVE, archive(many('app:95'))));
    h.write('siren.app.json', NO_PAYS);
    expect(await h.run(['apps', 'apply', '--yes', '--base-url', UAT, '--live'])).toBe(1);
    expect(h.err()).toContain(`1 more request waits, which siren apps requests --app ${KEY} --base-url ${UAT} lists.`);
  });

  it("past five requests to more than one app, or to one the tool can't find, every app's list", async () => {
    const h = live(siren(ON_APP, [r10.ask15872cf0], ACTIVE, archive(many('app:9999'))));
    h.write('siren.app.json', NO_PAYS);
    expect(await h.run(['apps', 'apply', '--yes', '--base-url', UAT, '--live'])).toBe(1);
    expect(h.err()).toContain(`1 more request waits, which siren apps requests --all --base-url ${UAT} lists.`);
  });

  it('apps delete names its own list', async () => {
    const refused = { error: { message: 'The app is in use.', code: 'app_in_use', context: { reason: 'app_in_use', uses: {}, openRequests: 6, requests: many('app:95') } } };
    const h = live(siren(ON_APP, [r10.ask15872cf0], ACTIVE, (request, path) => (request.method === 'DELETE' && path === `/apps/${KEY}` ? reply(409, refused) : undefined)));
    expect(await h.run(['apps', 'delete', KEY, '--yes', '--base-url', UAT, '--live'])).toBe(1);
    expect(h.err()).toContain(`1 more request waits, which siren apps requests --app ${KEY} --base-url ${UAT} lists.`);
  });
});
