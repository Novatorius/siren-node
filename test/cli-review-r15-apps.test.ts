import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { HttpRequest, HttpResponse } from '../src/http';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';

/*

/*
 * Review round 15 (Source 17182), the apps findings:
 *
 * - R15-1. Siren gives `turn_on_resend` and `restore_turn_on_resend` to an
 *   ask that holds no answer too, so the words that Siren applies the answer
 *   by itself go only to an ask whose read holds one. Any other gets
 *   Siren's plain step, turn the program on, then send it again.
 * - R15-n1. Once the program can pay, a held answer's state leads with the
 *   tool's words, since Siren's lastError still says the program is off.
 * - R15-n3. In the guard, a grouped ask that holds an answer says so.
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
/** Program 77 as Siren restores it: back from the trash, and off. */
const INACTIVE = { '/programs/77': r10.program77Restored };
const TRASHED = { '/programs/77': r10.program77Trashed };
/** Tell 788ff2c9 in flight: Siren sent it once, and it hasn't reached the app (R11-3). */
const SENT_TELL = { ...r10.tell788ff2c9, status: 'sent', sendCount: 1 };

const OFF_APP = { ...r10.app43WithNotify, status: 'inactive' };
const ASK_ROW = { id: r10.ask15872cf0.id, mode: 'ask', feature: 'app:95', saleId: 7794 };
const NO_PAYS = JSON.stringify({ version: 1, apps: { [KEY]: { name: 'CLI review r10', description: '', url: 'https://cli-review-r10.example.com/siren', features: { notify: { kind: 'postConversionAction', name: 'Approved conversions' } } } } }, null, 2);
const archive = (rows: Array<Record<string, unknown>>, count = rows.length) => (request: HttpRequest, path: string) =>
  request.method === 'PUT' && path === `/apps/${KEY}` ? reply(409, { error: { message: 'Open app requests wait on this feature.', code: 'app_requests_waiting', context: { reason: 'archive_feature', count, requests: rows } } }) : undefined;

describe("review round 15, R15-1: the held words only for an ask that holds an answer", () => {
  for (const [code, next, programs, plain] of [
    ['app_request_program_inactive', 'turn_on_resend', INACTIVE, 'Turn the program on, then send it again.'],
    ['app_request_program_trashed', 'restore_turn_on_resend', TRASHED, 'Restore the program and turn it on, then send it again.'],
  ] as const) {
  }

  it('the guard gives an ask its code names a resend for, but that holds no answer, the plain step', async () => {
    const h = live(siren(ON_APP, [r10.ask15872cf0], INACTIVE, archive([{ ...ASK_ROW, status: 'needs_attention', next: 'turn_on_resend', closable: true, program: { id: 77, name: 'CLI review r10 d', status: 'inactive' } }])));
    h.write('siren.app.json', NO_PAYS);
    expect(await h.run(['apps', 'apply', '--yes', '--base-url', UAT, '--live'])).toBe(1);
    expect(h.err()).toContain('so Siren takes no answer for it yet. Turn program 77 on, then send it again:');
    expect(h.err()).not.toContain('the answer it holds');
  });
});

