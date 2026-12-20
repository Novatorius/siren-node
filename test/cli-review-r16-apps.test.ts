import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { HttpRequest, HttpResponse } from '../src/http';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';

/*

/*
 * Review round 16 (Source 17185), the apps findings:
 *
 * - R16-1. Siren applies a held answer within a few minutes only while the
 *   program that pays the transaction is on. A grouped program's transaction is paid at
 *   another program in its group, so the second answer's refusal, the
 *   guard and the views say Siren applies it once that program is on,
 *   and where Siren's row names the program, decide from its status.
 * - R16-n1. A grouped held answer's view says it already holds an answer.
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

/** Ask 15872cf0 holding an answer the job parked while program 77 was off, as PR 1188's f58dc03348 shows it. */
const HELD = { ...r10.ask15872cf0, status: 'needs_attention', sendCount: 0, answeredBy: 'user:1', answeredAt: '2026-11-30T07:14:58+00:00', answer: { outcome: 'none' }, lastError: "The program this transaction waits on is off, so Siren didn't apply this answer, which would pay nothing. Turn the program on, then send this again." };
const OFF_APP = { ...r10.app43WithNotify, status: 'inactive' };
const flat = (text: string) => text.replace(/\n {2,}/g, ' ');
const ASK_ROW = { id: r10.ask15872cf0.id, mode: 'ask', feature: 'app:95', saleId: 7794 };
const NO_PAYS = JSON.stringify({ version: 1, apps: { [KEY]: { name: 'CLI review r10', description: '', url: 'https://cli-review-r10.example.com/siren', features: { notify: { kind: 'postConversionAction', name: 'Approved conversions' } } } } }, null, 2);
const archive = (rows: Array<Record<string, unknown>>, count = rows.length) => (request: HttpRequest, path: string) =>
  request.method === 'PUT' && path === `/apps/${KEY}` ? reply(409, { error: { message: 'Open app requests wait on this feature.', code: 'app_requests_waiting', context: { reason: 'archive_feature', count, requests: rows } } }) : undefined;
const all = (h: { out: () => string; err: () => string }) => flat(`${h.out()}${h.err()}`);
const GROUPED_TRASHED = { '/programs/77': { ...r10.program77Trashed, programGroupId: 10 } };
const GROUPED_HELD = { ...HELD, lastError: "\"CLI review r10 d\" is in the trash, so this transaction goes on to \"Fallback\" in its group, and that program is off. Siren didn't apply this answer, which would pay nothing." };
const duplicate = (request: HttpRequest, path: string) => (request.method === 'POST' && path === `/apps/requests/${HELD.id}/answer` ? reply(200, { status: 'accepted', duplicate: true }) : undefined);

describe('review round 16, R16-1: a held answer whose transaction a group pays elsewhere', () => {
  it('a second answer on its own program that is on still says within a few minutes', async () => {
    const h = live(siren(ON_APP, [HELD], ACTIVE, duplicate));
    expect(await h.run(['apps', 'answer', '15872cf0', '--body', '{"outcome":"none"}', '--base-url', UAT, '--live'])).toBe(1);
    expect(flat(h.err())).toContain('Siren applies it within a few minutes, or a send applies it now.');
  });

  // Review round 17, R17-n1: an older guard row with no code, since Siren's `resend` says the program can apply it now.
  it('a grouped ask in the guard with no code and no paying program named gets the hedge and the send', async () => {
    const h = live(siren(ON_APP, [GROUPED_HELD], GROUPED_TRASHED, archive([{ ...ASK_ROW, status: 'needs_attention', closable: false }])));
    h.write('siren.app.json', NO_PAYS);
    expect(await h.run(['apps', 'apply', '--yes', '--base-url', UAT, '--live'])).toBe(1);
    const err = flat(h.err());
    expect(err).toContain('The ask already holds an answer, which Siren applies once that program is on. A send applies it now, or its refusal names the program to turn on:');
    expect(err).toContain(`siren apps resend 15872cf0${LIVE}`);
    expect(err).not.toContain('within a few minutes');
  });

  it("the guard's grouped held head with no program named says it keeps the answer, with the send", async () => {
    const h = live(siren(ON_APP, [GROUPED_HELD], GROUPED_TRASHED, archive([{ ...ASK_ROW, status: 'needs_attention', next: 'turn_on_resend', closable: false }])));
    h.write('siren.app.json', NO_PAYS);
    expect(await h.run(['apps', 'apply', '--yes', '--base-url', UAT, '--live'])).toBe(1);
    const err = flat(h.err());
    expect(err).toContain("Siren keeps the answer it holds and doesn't apply it until that program is on, and a send it refuses names that program:");
    expect(err).toContain(`siren apps resend 15872cf0${LIVE}`);
    expect(err).not.toContain('takes no answer for it until');
  });
});

describe('review round 16, R16-n1: a grouped held answer says it holds one', () => {
  it('the attention list says the same, and its tip gives the send', async () => {
    const h = live(siren(ON_APP, [GROUPED_HELD], GROUPED_TRASHED));
    expect(await h.run(['apps', 'requests', '--attention', '--base-url', UAT, '--live'])).toBe(0);
    const out = all(h);
    expect(out).toContain('The ask already holds an answer');
    expect(out).toContain(`siren apps resend 15872cf0${LIVE} applies the answer it holds now, or its refusal names the program to turn on.`);
    expect(out).not.toContain('within a few minutes');
  });
});

