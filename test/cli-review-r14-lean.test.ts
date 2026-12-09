import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { HttpRequest, HttpResponse } from '../src/http';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';

/*
 * Review round 14 (Source 17180), R14-1, on the branch with the record
 * commands. A program's first delete names its held asks. One that already
 * holds an answer Siren kept gets the restore and the turn-on, then the
 * send, which applies it now, and Siren applies it by itself within a few
 * minutes of the turn-on. It is never answered again.
 */
const r10 = JSON.parse(readFileSync(new URL('./fixtures/review-r10.json', import.meta.url), 'utf8')) as Record<string, any>;
const UAT = 'https://uat.example.com/siren/v1';
const flat = (text: string) => text.replace(/\s+/g, ' ');
const ask = (() => {
  const { data: _data, answer: _answer, answeredByUser: _user, attempts: _attempts, ...row } = r10.ask15872cf0 as Record<string, unknown>;
  return row;
})();

function live(route: (request: HttpRequest, path: string, query: Record<string, string>) => HttpResponse | undefined) {
  const h = harness([], { edition: 'production', env: { SIREN_BASE_URL: UAT } });
  h.signedIn({ [UAT]: session({ baseUrl: UAT, edition: 'production', orgSlug: 'uat-org' }) });
  h.http.send = async (request) => {
    h.http.requests.push(request);
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/siren\/v1/, '');
    return route(request, path, Object.fromEntries(url.searchParams)) ?? reply(404, { error: { message: `The fake has no ${request.method} ${path}.` } });
  };
  return h;
}

const HELD = { ...ask, status: 'needs_attention', answeredBy: 'user:1', answeredAt: '2026-11-30T07:14:58+00:00' };
const OPEN = { ...ask, id: 'apr_aaaaaaaa000000000000000000000000', status: 'needs_attention' };
const route = (rows: Array<Record<string, unknown>>) =>
  live((request, path, query) => {
    if (request.method === 'DELETE' && path === '/programs/77') return reply(200, r10.program77Trashed);
    if (path === '/apps/requests') return reply(200, { requests: rows.filter((one) => one.status === query.status) });
    return undefined;
  });

describe('review round 14, R14-1: the trash line for an ask that holds an answer', () => {
  it('one held ask gets the restore and the turn-on, then the send', async () => {
    const h = route([HELD]);
    expect(await h.run(['programs', 'delete', '77', '--yes', '--live']), h.err()).toBe(0);
    const all = flat(`${h.out()}${h.err()}`);
    expect(all).toContain("Program 77 is in the trash, so Siren keeps the answer its ask 15872cf0 about transaction 7794 holds and doesn't apply it. Restore the program and turn it on. Siren then applies the answer it holds within a few minutes, or send it again to apply it now.");
    expect(all).toContain('siren apps resend 15872cf0 --live then applies the answer it holds now.');
    expect(all).not.toContain('apps answer');
  });

  it('a held ask beside one that needs an answer names both', async () => {
    const h = route([HELD, OPEN]);
    expect(await h.run(['programs', 'delete', '77', '--yes', '--live']), h.err()).toBe(0);
    expect(flat(`${h.out()}${h.err()}`)).toContain('Restore the program and turn it on, then answer each one that needs you, and send again each one that holds an answer, which Siren otherwise applies within a few minutes.');
  });

  it('two held asks say Siren applies them, or each send does now', async () => {
    const h = route([HELD, { ...HELD, id: OPEN.id }]);
    expect(await h.run(['programs', 'delete', '77', '--yes', '--live']), h.err()).toBe(0);
    expect(flat(`${h.out()}${h.err()}`)).toContain("Program 77 is in the trash, so Siren keeps the answers its 2 asks hold and doesn't apply them. Restore the program and turn it on, and Siren then applies the answers they hold within a few minutes, or send each one again to apply it now.");
  });
});

describe('review round 15, R15-n2: the trash line with a held answer and a plain ask', () => {
  it('opens with words that hold for both', async () => {
    const h = route([HELD, OPEN]);
    expect(await h.run(['programs', 'delete', '77', '--yes', '--live']), h.err()).toBe(0);
    const all = flat(`${h.out()}${h.err()}`);
    expect(all).toContain("Program 77 is in the trash, so Siren holds its 2 asks about its transactions. It doesn't apply the answer one already holds, and takes no answer for the other.");
    expect(all).not.toContain('takes no answer for them');
  });

  it('one plain ask on its own gets no word of an answer it holds', async () => {
    const h = route([OPEN]);
    expect(await h.run(['programs', 'delete', '77', '--yes', '--live']), h.err()).toBe(0);
    expect(flat(`${h.out()}${h.err()}`)).not.toContain('the answer it holds');
  });
});
