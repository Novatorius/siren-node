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
const resendRefused = (code: string, next: string) => (request: HttpRequest, path: string) =>
  request.method === 'POST' && path.endsWith('/resend') ? reply(409, { error: { message: 'Siren: The program this transaction waits on is off.', code, context: { next, status: 'needs_attention', reason: code } } }) : undefined;

describe("review round 15, R15-1: the held words only for an ask that holds an answer", () => {
  for (const [code, next, programs, plain] of [
    ['app_request_program_inactive', 'turn_on_resend', INACTIVE, 'Turn the program on, then send it again.'],
    ['app_request_program_trashed', 'restore_turn_on_resend', TRASHED, 'Restore the program and turn it on, then send it again.'],
  ] as const) {
    it(`${next}: a sent ask that holds no answer gets Siren's plain step`, async () => {
      const h = live(siren(ON_APP, [SENT_ASK], programs, resendRefused(code, next)));
      expect(await h.run(['apps', 'resend', '15872cf0', '--base-url', UAT, '--live'])).toBe(1);
      expect(h.err()).toContain(plain);
      expect(h.err()).toContain(`Then run siren apps resend 15872cf0${LIVE} to send it again.`);
      expect(h.err()).not.toContain('the answer it holds');
    });

    it(`${next}: a held answer gets the words that Siren applies it`, async () => {
      const h = live(siren(ON_APP, [HELD], programs, resendRefused(code, next)));
      expect(await h.run(['apps', 'resend', '15872cf0', '--base-url', UAT, '--live'])).toBe(1);
      expect(h.err()).toContain('Siren then applies the answer it holds within a few minutes, or send it again to apply it now.');
      expect(h.err()).toContain(`Then run siren apps resend 15872cf0${LIVE} to apply it now.`);
    });
  }

  it('the guard gives an ask its code names a resend for, but that holds no answer, the plain step', async () => {
    const h = live(siren(ON_APP, [r10.ask15872cf0], INACTIVE, archive([{ ...ASK_ROW, status: 'needs_attention', next: 'turn_on_resend', closable: true, program: { id: 77, name: 'CLI review r10 d', status: 'inactive' } }])));
    h.write('siren.app.json', NO_PAYS);
    expect(await h.run(['apps', 'apply', '--yes', '--base-url', UAT, '--live'])).toBe(1);
    expect(h.err()).toContain('so Siren takes no answer for it yet. Turn program 77 on, then send it again:');
    expect(h.err()).not.toContain('the answer it holds');
  });
});

describe('review round 15, R15-n1: a held answer whose program is on leads with where it stands', () => {
  const STALE = { ...HELD, lastError: "The program this transaction waits on is off, so Siren didn't apply this answer, which would pay nothing. Turn the program on, and Siren applies it within a few minutes, or send this again to apply it at once." };

  it('the view says it holds an answer Siren applies soon, not that the program is off', async () => {
    const h = live(siren(ON_APP, [STALE], ACTIVE));
    expect(await h.run(['apps', 'requests', '15872cf0', '--base-url', UAT])).toBe(0);
    const out = all(h);
    expect(out).toContain("needs attention: It holds an answer Siren hasn't applied yet. Siren applies it within a few minutes, or a send applies it now.");
    expect(out).not.toContain('is off');
  });

  it('the attention list says the same', async () => {
    const h = live(siren(ON_APP, [STALE], ACTIVE));
    expect(await h.run(['apps', 'requests', '--attention', '--base-url', UAT])).toBe(0);
    const out = all(h);
    expect(out).toContain("It holds an answer Siren hasn't applied yet.");
    expect(out).not.toContain('is off');
  });
});

describe('review round 15, R15-n3: a grouped ask in the guard that holds an answer says so', () => {
  it("names the fallback and says Siren keeps the answer until it is on", async () => {
    const GROUPED_TRASHED = { '/programs/77': { ...r10.program77Trashed, programGroupId: 10 } };
    const h = live(siren(ON_APP, [HELD], GROUPED_TRASHED, archive([{ ...ASK_ROW, status: 'needs_attention', next: 'turn_on_resend', closable: false, program: { id: 108, name: 'CLI review r10 fallback', status: 'inactive' } }])));
    h.write('siren.app.json', NO_PAYS);
    expect(await h.run(['apps', 'apply', '--yes', '--base-url', UAT, '--live'])).toBe(1);
    const err = flat(h.err());
    expect(err).toContain("the fallback in program group 10, which is off too. Siren keeps the answer it holds and doesn't apply it until that program is on. Turn program 108 on. Siren then applies the answer it holds within a few minutes, or send it again to apply it now:");
    expect(err).not.toMatch(/apps close|close it/i);
  });
});
