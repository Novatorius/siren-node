import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { HttpRequest, HttpResponse } from '../src/http';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';

/*
 * Review round 12 (Source 17171) on the branch with the record commands.
 *
 * - R12-3. The raw `delete /apps/<key>` that Siren refuses with
 *   `app_in_use` while records select the app's features gets the refusal
 *   `apps delete` gives: the records to change, the requests to clear, and
 *   only then the command to run again.
 * - R12-2 on a program's move off its app: an ask on an off program gets
 *   the turn-on and the answer before the close.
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

describe('review round 12, R12-3: the raw app delete lists the records that select its features', () => {
  const app = { ...r10.app43, status: 'active', features: r10.app43.features.map((item: Record<string, unknown>) => ({ ...item, uses: 2, openRequests: 1, usedBy: [{ record: 'program', id: 77, name: 'CLI review r10 d' }] })) };
  const refused = { error: { message: 'Records still use features of "CLI review r10", so it can\'t be deleted.', code: 'app_in_use', context: { reason: 'app_in_use', uses: { 'app:95': 2 }, openRequests: 1, requests: [ASK_ROW] } } };
  const route = (base: Route): Route => (request, path, query) => {
    if (request.method === 'DELETE' && path === '/apps/cli-review-r10') return reply(409, refused);
    if (path === '/apps/cli-review-r10') return reply(200, app);
    if (path === '/apps') return reply(200, [app]);
    return base(request, path, query);
  };

  it('names program 77 and its incentive, the ask, and runs the raw delete again only once both are done', async () => {
    const h = live(route(siren(() => undefined)));
    expect(await h.run(['delete', '/apps/cli-review-r10', '--yes', '--live'])).toBe(1);
    const err = h.err();
    expect(err).toContain('Program 77 · CLI review r10 d still selects app:95.');
    expect(err).toContain('Program 77 still pays through app:95. Give it another incentiveType from');
    expect(err).toContain('  siren apps close 15872cf0 --yes --live');
    expect(err).toContain('Once program 77 pays another way and 15872cf0 is cleared, run siren delete /apps/cli-review-r10 --yes --live.');
    expect(err).not.toContain('Nothing changed. Clear it first:');
    expect(err).not.toContain('again.');
  });

  it('--json keeps Siren\'s error as it came', async () => {
    const h = live(route(siren(() => undefined)));
    expect(await h.run(['delete', '/apps/cli-review-r10', '--yes', '--json', '--live'])).toBe(1);
    expect((JSON.parse(h.err()) as { error: Record<string, any> }).error).toMatchObject({ status: 409, code: 'app_in_use', context: { uses: { 'app:95': 2 } } });
  });
});

describe('review round 12, R12-2: a move off the app gives an off program\'s ask its turn-on and answer first', () => {
  it('the turn-on, the answer, then the close, which gives up the sale', async () => {
    const h = live(siren((request, path) => (path === '/programs/77' ? guard('move_program', [ASK_ROW]) : undefined), r10.program77Restored));
    expect(await h.run(['programs', 'update', '77', '-d', 'incentiveType=percentOfSale', '--live'])).toBe(1);
    expect(h.err()).toContain(
      `Ask 15872cf0 about sale 7794 waits on program 77, which is off, so Siren takes no answer for it yet. Turn the program on, then answer it:\n  siren programs update 77 -d status=active --live\n  siren apps answer 15872cf0 --body '{"outcome":"none"}' --live\nOr close it, which can't be undone and sets the sale aside:\n  siren apps close 15872cf0 --yes --live\n`,
    );
  });
});
