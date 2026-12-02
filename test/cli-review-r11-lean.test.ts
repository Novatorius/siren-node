import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { HttpRequest, HttpResponse } from '../src/http';
import { runCli } from '../src/cli/run';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';

/*
 * Review round 11 (Source 17156) on the branch with the record commands,
 * against the codes PR 1188 sends from 4a9ba46436 on (Source 17155).
 *
 * - The strand guard. Siren refuses a program's move off its app and a
 *   program's purge while open app requests wait, with 409
 *   `app_requests_waiting` and the requests in `requests`. `programs
 *   update`, `programs delete` and the raw `post`, `put` and `delete` print
 *   Siren's message, the command that clears each request, and the command
 *   to run again. --json keeps Siren's context as it came.
 * - R11-1. A program's trash names the steps Siren's next code gives for
 *   the ask's status, so a sent ask, which the app owes, gets no answer.
 * - A purge Siren took leaves no ask, so nothing claims one was dropped.
 * - R11-n5 and R11-n6, the unknown-code fields of a record refusal.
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

describe("review round 11: the record commands show Siren's strand guard", () => {
  it("programs update, moving a program off its app, names the answer or the close for each ask, then the update again", async () => {
    const h = live(siren((request, path) => (path === '/programs/77' ? guard('move_program', [ASK_ROW]) : undefined)));
    expect(await h.run(['programs', 'update', '77', '-d', 'incentiveType=percentOfSale', '--live'])).toBe(1);
    const err = h.err();
    expect(err).toContain('siren: Open app requests wait on this program. Nothing changed. Clear it first:\n');
    expect(err).toContain(`Ask 15872cf0 about transaction 7794 needs you. Answer it, here with no obligation, or close it, which sets the transaction aside:\n  siren apps answer 15872cf0 --body '{"outcome":"none"}' --live\n  siren apps close 15872cf0 --yes --live\n`);
    expect(err).toContain('Then run siren programs update 77 -d incentiveType=percentOfSale --live again.');
    expect(err).not.toContain('Siren answered 409');
  });

  it('programs delete, a purge Siren refuses, gives a send or a close for a tell, and keeps the blockers out of the words', async () => {
    const h = live(siren((request, path) => (request.method === 'DELETE' && path === '/programs/77' ? guard('purge_program', [TELL_ROW, ASK_ROW], { blockers: { appRequestsWaiting: { code: 'app_requests_waiting', count: 2 } } }) : undefined), r10.program77Trashed));
    expect(await h.run(['programs', 'delete', '77', '--yes', '--live'])).toBe(1);
    const err = h.err();
    // Review round 13, R13-n2: this fake lists no apps and the guard gives no code, so the tool can't tell whether the app is on.
    expect(err).toContain(`Tell 788ff2c9 to app:94 hasn't reached the app. If its app is off, turn it on first. Send it again, or close it:\n  siren apps resend 788ff2c9 --live\n  siren apps close 788ff2c9 --yes --live\n`);
    // A trashed program's ask takes no answer. Review round 12, R12-2: the restore, the turn-on and the answer come
    // first, and the close, which gives up the transaction, is the other way.
    expect(err).toContain(
      `Ask 15872cf0 about transaction 7794 waits on program 77, which is in the trash, so Siren takes no answer for it yet. Restore the program and turn it on, then answer it:\n  siren programs bulk restore 77 --yes --live\n  siren programs update 77 -d status=active --live\n  siren apps answer 15872cf0 --body '{"outcome":"none"}' --live\nOr close it, which can't be undone and sets the transaction aside:\n  siren apps close 15872cf0 --yes --live\n`,
    );
    expect(err).toContain('Then run siren programs delete 77 --yes --live again.');
    expect(err).not.toContain('blockers');
    // --json prints Siren's context as it came, the requests included, and no clearing line.
    const j = live(siren((request, path) => (request.method === 'DELETE' && path === '/programs/77' ? guard('purge_program', [ASK_ROW]) : undefined)));
    expect(await j.run(['programs', 'delete', '77', '--yes', '--json', '--live'])).toBe(1);
    const error = (JSON.parse(j.err()) as { error: Record<string, any> }).error;
    expect(error).toMatchObject({ status: 409, code: 'app_requests_waiting', context: { reason: 'purge_program', count: 1, requests: [ASK_ROW] } });
  });

  for (const [words, method] of [
    [['delete', '/programs/77', '--yes', '--live'], 'DELETE'],
    [['put', '/programs/77', '-d', 'incentiveType=percentOfSale', '--live'], 'PUT'],
    [['post', '/programs/77', '-d', 'incentiveType=percentOfSale', '--live'], 'POST'],
  ] as const) {
    it(`the raw ${method} gets the same lines and its own command again`, async () => {
      const h = live(siren((request, path) => (request.method === method && path === '/programs/77' ? guard('move_program', [ASK_ROW]) : undefined)));
      expect(await h.run([...words])).toBe(1);
      expect(h.err()).toContain('  siren apps close 15872cf0 --yes --live\n');
      expect(h.err()).toContain(`Then run siren ${words.join(' ')} again.`);
    });
  }

  it('a code only in context.reason still reads as the guard (R11-n6)', async () => {
    const h = live(siren((request, path) => (path === '/programs/77' ? reply(409, { error: { message: 'Open app requests wait on this program.', context: { reason: 'app_requests_waiting', count: 1, requests: [ASK_ROW] } } }) : undefined)));
    expect(await h.run(['programs', 'update', '77', '-d', 'incentiveType=percentOfSale', '--live'])).toBe(1);
    expect(h.err()).toContain('  siren apps close 15872cf0 --yes --live\n');
  });
});

describe("review round 11, R11-1: a program's trash names the steps Siren's next code gives for each ask's status", () => {
  const trash = (rows: Array<Record<string, unknown>>) => live(siren((request, path) => (request.method === 'DELETE' && path === '/programs/77' ? reply(200, r10.program77Trashed) : undefined), r10.program77Trashed, rows));

  it("a sent ask, which the app owes, gets the restore and the turn-on, and Siren then waits for the app's answer", async () => {
    const h = trash([{ ...ask, status: 'sent', sendCount: 1 }]);
    expect(await h.run(['programs', 'delete', '77', '--yes', '--live']), h.err()).toBe(0);
    const all = `${h.out()}${h.err()}`.replace(/\s+/g, ' ');
    expect(all).toContain("Program 77 is in the trash, so Siren holds its ask 15872cf0 about transaction 7794 and takes no answer for it. Restore the program and turn it on. Siren then waits for the app's answer.");
    expect(all).toContain('siren programs bulk restore 77 --yes --live restores program 77.');
    expect(all).toContain('siren programs update 77 -d status=active --live then turns it on');
    expect(all).not.toContain('apps answer');
  });

  it('two asks print the program steps once, and the list of the ones that need a person', async () => {
    const second = { ...ask, id: 'apr_25872cf0ca1e20d5d4f6f73403af6da0', subject: { type: 'award', id: '39893:77:t7796' } };
    const h = trash([ask, second]);
    expect(await h.run(['programs', 'delete', '77', '--yes', '--live']), h.err()).toBe(0);
    const all = `${h.out()}${h.err()}`.replace(/\s+/g, ' ');
    expect(all).toContain('Program 77 is in the trash, so Siren holds its 2 asks about its transactions and takes no answer for them.');
    expect(all.match(/programs bulk restore 77/g)).toHaveLength(1);
    expect(all).toContain('siren apps requests --attention lists the ones that need you.');
  });
});

/*
 * The fix walk on PR 1188's db8c05ef47. A program's trash line printed whole at 155 columns in a terminal, and the
 * app delete listed the program moves, which Siren refuses while an ask waits, before the requests that clear it.
 */
describe('review round 11, the fix walk', () => {
  it('the trash line wraps at 80 columns in a terminal', async () => {
    const h = live(siren((request, path) => (request.method === 'DELETE' && path === '/programs/77' ? reply(200, r10.program77Trashed) : undefined), r10.program77Trashed, [ask]));
    const io = { ...h.io, stdoutTty: true, stderrTty: true, env: { ...h.io.env, TERM: 'xterm-256color', TZ: 'UTC' } };
    expect(await runCli(['programs', 'delete', '77', '--yes', '--live'], io), h.err()).toBe(0);
    const text = `${h.out()}${h.err()}`.replace(/\u001b\[[\d;?]*[A-Za-z]/g, '');
    expect(text).toContain('Program 77 is in the trash');
    for (const line of text.split('\n')) expect([...line].length, line).toBeLessThanOrEqual(80);
  });

  // PR 1188's bc8adf3bd3: a grouped program's transaction may be paid at another program in its group, which only a refusal names.
  it('a program in a group gets no restore steps, and the answer or the send names the program', async () => {
    const grouped = { ...r10.program77Trashed, programGroupId: 9 };
    const h = live(siren((request, path) => (request.method === 'DELETE' && path === '/programs/77' ? reply(200, r10.program77Trashed) : undefined), grouped, [ask]));
    expect(await h.run(['programs', 'delete', '77', '--yes', '--live'])).toBe(0);
    const text = `${h.out()}${h.err()}`;
    expect(text).toContain('Program 77 is in the trash, and it sits in program group 9, so Siren may pay its ask 15872cf0\'s transaction at another program in that group.');
    expect(text).not.toMatch(/[Rr]estore/);
  });

  it("apps delete lists the requests' lines before the records' moves", async () => {
    const app = { ...r10.app43, status: 'active', features: r10.app43.features.map((item: Record<string, unknown>) => ({ ...item, uses: 2, openRequests: 1, usedBy: [{ record: 'program', id: 77, name: 'CLI review r10 d' }] })) };
    const refused = { error: { message: 'The app is in use.', code: 'app_in_use', context: { reason: 'app_in_use', uses: { 'app:95': 2 }, openRequests: 1, requests: [ASK_ROW] } } };
    const h = live((request, path, query) => {
      if (request.method === 'DELETE' && path === '/apps/cli-review-r10') return reply(409, refused);
      if (path === '/apps/cli-review-r10') return reply(200, app);
      return siren(() => undefined)(request, path, query);
    });
    expect(await h.run(['apps', 'delete', 'cli-review-r10', '--yes', '--live'])).toBe(1);
    const err = h.err();
    const close = err.indexOf('siren apps close 15872cf0 --yes --live');
    const move = err.indexOf('Program 77 still pays through app:95');
    expect(close).toBeGreaterThan(-1);
    expect(move).toBeGreaterThan(-1);
    expect(close).toBeLessThan(move);
  });
});

describe('review round 11, R11-n5: a record refusal never says its code twice', () => {
  it("drops the field that repeats the code, and keeps the others, such as actionType", async () => {
    const h = live((request, path) =>
      request.method === 'PUT' && path === '/programs/85' ? reply(400, { error: { message: 'POST_CONVERSION_ACTION_UNAVAILABLE', code: 'POST_CONVERSION_ACTION_UNAVAILABLE', context: { type: 'POST_CONVERSION_ACTION_UNAVAILABLE', actionType: 'app:102' } } }) : undefined,
    );
    expect(await h.run(['put', '/programs/85', '-d', 'name=x', '--live'])).toBe(1);
    expect(h.err()).toContain('Siren sent actionType: app:102.');
    expect(h.err()).not.toContain('type: POST_CONVERSION_ACTION_UNAVAILABLE');
  });
});
