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
const ACTIVE = { '/programs/77': { ...r10.program77Restored, status: 'active' } };
/** Tell 788ff2c9 in flight: Siren sent it once, and it hasn't reached the app (R11-3). */
const SENT_TELL = { ...r10.tell788ff2c9, status: 'sent', sendCount: 1 };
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

/*
 * PR 1188's f58dc03348: each listed request carries `program`, the program its `next` turns on or restores, which for
 * a grouped ask is the group's fallback, and `closable`, false where Siren's close refuses it.
 */
describe("review round 13, R13-n1: the guard's lines from Siren's program and closable", () => {
  const apply = async (requests: Array<Record<string, any>>, programs: Record<string, unknown>, rows: Array<Record<string, unknown>>) => {
    const h = live(siren(ON_APP, requests, programs, archive(rows)));
    h.write('siren.app.json', NO_PAYS);
    expect(await h.run(['apps', 'apply', '--yes', '--base-url', UAT, '--live'])).toBe(1);
    return h.err();
  };

  it('no close for an answer, a wait or a tell Siren says it takes none for', async () => {
    for (const row of [{ ...ASK_ROW, status: 'needs_attention', next: 'answer', closable: false }, { ...ASK_ROW, status: 'sent', next: 'await_app', closable: false }, { ...TELL_ROW, status: 'sent', next: 'resend', closable: false }]) {
      const err = await apply(row.mode === 'tell' ? [SENT_TELL] : [r10.ask15872cf0], ACTIVE, [row]);
      expect(err, row.next).not.toMatch(/apps close|close it/i);
    }
  });
});

describe('review round 13: no close Siren refuses, for a request whose feature is gone', () => {
  // An ask that holds an answer the job held, so Siren shows it as needing attention, for a feature the app no longer has.
  const HELD = { ...r10.ask15872cf0, feature: 'app:9999', status: 'needs_attention', answeredBy: 'user:1', lastError: 'The answer is held.' };

  it('the view of an ask holding an answer offers no close', async () => {
    const h = live(siren(ON_APP, [HELD], ACTIVE));
    expect(await h.run(['apps', 'requests', '15872cf0', '--base-url', UAT])).toBe(0);
    expect(`${h.out()}${h.err()}`).not.toMatch(/apps close|Close it/);
  });
});
