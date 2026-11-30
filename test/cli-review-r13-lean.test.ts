import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { HttpRequest, HttpResponse } from '../src/http';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';

/*
 * Review round 13 (Source 17174), R13-1, on the branch with the record
 * commands. A purge Siren refuses for an ask on a program in the trash
 * leads with the restore, and the delete of a restored program only moves
 * it back to the trash. So the refusal says to run the delete twice then,
 * and the first delete's line says the program is in the trash and not
 * yet deleted for good.
 */
const r10 = JSON.parse(readFileSync(new URL('./fixtures/review-r10.json', import.meta.url), 'utf8')) as Record<string, any>;
const UAT = 'https://uat.example.com/siren/v1';
const ask = (() => {
  const { data: _data, answer: _answer, answeredByUser: _user, attempts: _attempts, ...row } = r10.ask15872cf0 as Record<string, unknown>;
  return row;
})();
const tell = (() => {
  const { data: _data, answer: _answer, answeredByUser: _user, attempts: _attempts, ...row } = r10.tell788ff2c9 as Record<string, unknown>;
  return { ...row, status: 'sent', sendCount: 1 };
})();

type Route = (request: HttpRequest, path: string, query: Record<string, string>) => HttpResponse | undefined;

function live(route: Route) {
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

/** Siren with ask 15872cf0 and tell 788ff2c9 to read whole, program 77 at `program`, and `write` answering each write. */
function siren(write: Route, program: Record<string, unknown> = { ...r10.program77Restored, status: 'active' }, rows: Array<Record<string, unknown>> = [ask]): Route {
  return (request, path, query) => {
    if (request.method !== 'GET') return write(request, path, query);
    if (path === `/apps/requests/${String(r10.ask15872cf0.id)}`) return reply(200, { ...r10.ask15872cf0, ...rows.find((row) => row.id === r10.ask15872cf0.id) });
    if (path === `/apps/requests/${String(r10.tell788ff2c9.id)}`) return reply(200, { ...r10.tell788ff2c9, status: 'sent', sendCount: 1 });
    if (path === '/apps/requests') return reply(200, { requests: rows.filter((row) => row.status === query.status) });
    if (path === '/programs/77') return reply(200, program);
    return undefined;
  };
}

const ASK_ROW = { id: r10.ask15872cf0.id, mode: 'ask', feature: 'app:95', saleId: 7794 };
const TELL_ROW = { id: r10.tell788ff2c9.id, mode: 'tell', feature: 'app:94', saleId: null };
const guard = (reason: string, requests: unknown[], more: Record<string, unknown> = {}) =>
  reply(409, { error: { message: 'Open app requests wait on this program.', code: 'app_requests_waiting', context: { reason, count: requests.length, requests, ...more } } });

describe('review round 13, R13-1: the purge of a program in the trash, once its steps restore it', () => {
  // Siren's context names no purge: on PR 1188's preview the reason reads app_requests_waiting.
  const purge = (next?: string) => (request: HttpRequest, path: string) => (request.method === 'DELETE' && path === '/programs/77' ? guard('app_requests_waiting', [next === undefined ? ASK_ROW : { ...ASK_ROW, status: 'needs_attention', next }]) : undefined);

  it('says to run the delete twice, since the first run of a restored program only trashes it', async () => {
    for (const next of ['restore_turn_on_answer', undefined]) {
      const h = live(siren(purge(next), r10.program77Trashed));
      expect(await h.run(['programs', 'delete', '77', '--yes', '--live'])).toBe(1);
      const err = h.err();
      expect(err).toContain('  siren programs bulk restore 77 --yes --live\n');
      // The line comes before the command, so it is read first.
      expect(err).toContain('If you restore program 77, run the delete below twice: the first run moves it back to the trash, and the second deletes it for good.\nThen run siren programs delete 77 --yes --live again.\n');
    }
  });

  it('the raw delete says the same', async () => {
    const h = live(siren(purge('restore_turn_on_await_app'), r10.program77Trashed));
    expect(await h.run(['delete', '/programs/77', '--yes', '--live'])).toBe(1);
    expect(h.err()).toContain('If you restore program 77, run the delete below twice');
  });

  it('no note on a move, since running a move again does not trash the program', async () => {
    const h = live(siren((request, path) => (request.method === 'PUT' && path === '/programs/77' ? guard('app_requests_waiting', [{ ...ASK_ROW, status: 'sent', next: 'restore_turn_on_await_app' }]) : undefined), r10.program77Trashed));
    expect(await h.run(['programs', 'update', '77', '-d', 'incentiveType=saleTransactionPercentage', '--live'])).toBe(1);
    expect(h.err()).toContain('  siren programs bulk restore 77 --yes --live\n');
    expect(h.err()).not.toContain('run the delete below twice');
  });

  it("no note when the lines restore nothing, as when Siren's code is answer", async () => {
    const h = live(siren(purge('answer'), r10.program77Trashed));
    expect(await h.run(['programs', 'delete', '77', '--yes', '--live'])).toBe(1);
    expect(h.err()).not.toContain('run the delete below twice');
  });

  it("the delete of a restored program says it is in the trash, not deleted for good, and gives the delete again", async () => {
    const h = live(siren((request, path) => (request.method === 'DELETE' && path === '/programs/77' ? reply(200, { ...r10.program77Trashed, incentiveType: 'saleTransactionPercentage' }) : undefined), r10.program77Trashed, []));
    expect(await h.run(['programs', 'delete', '77', '--yes', '--live'])).toBe(0);
    expect(h.out()).toContain("Moved program 77 · CLI review r10 d to the trash. It isn't deleted for good yet.");
    expect(h.err()).toContain('siren programs delete 77 --yes --live again deletes it for good.');
    expect(h.out()).not.toContain('Deleted program 77');
  });
});
