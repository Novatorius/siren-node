import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { HttpRequest, HttpResponse } from '../src/http';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';

/*

/*
 * Review round 14 (Source 17180), the apps findings:
 *
 * - R14-1. An ask that holds an answer Siren's job parked while its program
 *   can't pay gets the program's steps, then the send, in every view, as
 *   the guard and the resend refusal give them. A second answer is a
 *   duplicate Siren changes nothing for, so it is refused with the send.
 *   From PR 1188's 7dfc4579b726 Siren applies the held answer by itself
 *   within a few minutes of the program coming on, and the views say so.
 * - R14-n1. With the program on and the app off, the send needs no turn-on
 *   of the app, since Siren applies a stored answer with the app off.
 * - R14-n2. The send of a held answer says Siren applied it, and reports
 *   where the request stands once read again.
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
const all = (h: { out: () => string; err: () => string }) => flat(`${h.out()}${h.err()}`);

describe('review round 14, R14-1: an ask that holds an answer gets the send, never another answer', () => {
  it('the view of a held ask on an off program gives the turn-on, then the send', async () => {
    const h = live(siren(ON_APP, [HELD], INACTIVE));
    expect(await h.run(['apps', 'requests', '15872cf0', '--base-url', UAT])).toBe(0);
    const out = all(h);
    expect(out).toContain("Program 77 is off, so Siren keeps the answer this ask holds and doesn't apply it, since it would pay nothing. Turn the program on. Siren then applies the answer it holds within a few minutes, or send it again to apply it now.");
    expect(out).toContain(`siren apps resend 15872cf0${LIVE} then applies the answer it holds now.`);
    expect(out).not.toContain('apps answer');
  });

  it('the view of a held ask on a program in the trash gives the restore, then the send', async () => {
    const h = live(siren(ON_APP, [HELD], TRASHED));
    expect(await h.run(['apps', 'requests', '15872cf0', '--base-url', UAT])).toBe(0);
    const out = all(h);
    expect(out).toContain('Program 77 is in the trash, so Siren keeps the answer this ask holds and doesn\'t apply it. Restore the program and turn it on.');
    expect(out).toContain('apps resend 15872cf0');
    expect(out).not.toContain('apps answer');
  });

  it('the attention list gives the same steps', async () => {
    const h = live(siren(ON_APP, [HELD], INACTIVE));
    expect(await h.run(['apps', 'requests', '--attention', '--base-url', UAT])).toBe(0);
    const out = all(h);
    expect(out).toContain('Siren keeps the answer this ask holds');
    expect(out).toContain('apps resend 15872cf0');
    expect(out).not.toContain('apps answer');
  });

  it('a second answer to a held ask is refused with the steps and the send', async () => {
    const h = live(siren(ON_APP, [HELD], INACTIVE, (request, path) => (request.method === 'POST' && path === `/apps/requests/${HELD.id}/answer` ? reply(200, { status: 'accepted', duplicate: true }) : undefined)));
    expect(await h.run(['apps', 'answer', '15872cf0', '--body', '{"outcome":"none"}', '--base-url', UAT, '--live'])).toBe(1);
    const err = h.err();
    expect(err).toContain("Siren already holds an answer for 15872cf0 and hasn't applied it, so this answer changed nothing.");
    expect(err).toContain(`siren apps resend 15872cf0${LIVE} then applies the answer it holds now.`);
    expect(h.out()).not.toContain('Nothing changed');
  });

  it('a second answer to a held ask whose program is on gives the send', async () => {
    const h = live(siren(ON_APP, [HELD], ACTIVE, (request, path) => (request.method === 'POST' && path === `/apps/requests/${HELD.id}/answer` ? reply(200, { status: 'accepted', duplicate: true }) : undefined)));
    expect(await h.run(['apps', 'answer', '15872cf0', '--body', '{"outcome":"none"}', '--base-url', UAT, '--live'])).toBe(1);
    expect(flat(h.err())).toContain(`Siren applies it within a few minutes, or a send applies it now.`);
    expect(h.err()).toContain(`siren apps resend 15872cf0${LIVE}`);
  });

  it('a second answer to an applied ask keeps the check mark', async () => {
    const applied = { ...HELD, status: 'applied', lastError: null };
    const h = live(siren(ON_APP, [applied], ACTIVE, (request, path) => (request.method === 'POST' && path === `/apps/requests/${HELD.id}/answer` ? reply(200, { status: 'accepted', duplicate: true }) : undefined)));
    expect(await h.run(['apps', 'answer', '15872cf0', '--body', '{"outcome":"none"}', '--base-url', UAT, '--live'])).toBe(0);
    expect(h.out()).toContain('Siren already had this answer for 15872cf0. Nothing changed.');
  });
});

describe('review round 14, R14-n1: a held answer needs no turn-on of the app', () => {
  it('with the program on and the app off, the view gives the send alone', async () => {
    const h = live(siren(OFF_APP, [HELD], ACTIVE));
    expect(await h.run(['apps', 'requests', '15872cf0', '--base-url', UAT])).toBe(0);
    const out = all(h);
    expect(out).toContain(`siren apps resend 15872cf0${LIVE} applies the answer it holds now, or Siren does within a few minutes.`);
    expect(out).not.toContain('apps on');
    expect(out).not.toContain('apps answer');
  });
});

describe('review round 14, R14-n2: the send of a held answer says Siren applied it', () => {
  it('reads the request again and reports where it stands', async () => {
    let sent = false;
    const h = live(siren(ON_APP, [HELD], ACTIVE, (request, path) => {
      if (request.method === 'POST' && path === `/apps/requests/${HELD.id}/resend`) {
        sent = true;
        return reply(200, HELD);
      }
      return sent && request.method === 'GET' && path === `/apps/requests/${HELD.id}` ? reply(200, { ...HELD, status: 'applied', lastError: null }) : undefined;
    }));
    expect(await h.run(['apps', 'resend', '15872cf0', '--base-url', UAT, '--live'])).toBe(0);
    const out = h.out();
    expect(out).toContain('Siren applied the answer 15872cf0 held');
    expect(out).toContain('applied');
    expect(out).not.toMatch(/Sent 15872cf0|Sends/);
  });
});

describe("review round 14, R14-1: Siren's held-answer phrase where the read names no one who answered", () => {
  it('an ask whose lastError carries the phrase gets the send', async () => {
    const lost = { ...HELD, answeredBy: null, answeredByUser: null, lastError: "The program this transaction waits on is off, so Siren didn't apply this answer, which would pay nothing. Turn the program on, and Siren applies it within a few minutes, or send this again to apply it at once." };
    const h = live(siren(ON_APP, [lost], INACTIVE));
    expect(await h.run(['apps', 'requests', '15872cf0', '--base-url', UAT])).toBe(0);
    const out = all(h);
    expect(out).toContain('Siren keeps the answer this ask holds');
    expect(out).toContain('apps resend 15872cf0');
    expect(out).not.toContain('apps answer');
  });
});

describe('review round 14, R14-n2: the send of a held answer waits for the apply Siren queues', () => {
  it('reads again until the answer is applied', async () => {
    let reads = 0;
    const h = live(siren(ON_APP, [HELD], ACTIVE, (request, path) => {
      if (request.method === 'POST' && path === `/apps/requests/${HELD.id}/resend`) return reply(200, HELD);
      if (request.method === 'GET' && path === `/apps/requests/${HELD.id}`) return reply(200, (reads += 1) < 3 ? HELD : { ...HELD, status: 'applied', lastError: null });
      return undefined;
    }));
    expect(await h.run(['apps', 'resend', '15872cf0', '--base-url', UAT, '--live'])).toBe(0);
    expect(h.out()).toContain('Siren applied the answer 15872cf0 held');
    expect(reads).toBe(3);
  });

  it('says so when the answer is still waiting after the reads', async () => {
    const h = live(siren(ON_APP, [HELD], ACTIVE, (request, path) => (request.method === 'POST' && path === `/apps/requests/${HELD.id}/resend` ? reply(200, HELD) : undefined)));
    expect(await h.run(['apps', 'resend', '15872cf0', '--base-url', UAT, '--live'])).toBe(0);
    expect(h.out()).toContain("Siren queued the answer 15872cf0 holds to apply, and hasn't applied it yet");
    expect(h.out()).not.toMatch(/Sent 15872cf0|Sends/);
  });
});
