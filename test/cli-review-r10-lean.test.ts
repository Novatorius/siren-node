import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { HttpRequest, HttpResponse } from '../src/http';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';

/*
 * Review round 10 (Source 17146) on the branch with the record commands.
 * C10-2: `programs delete 77` said "Siren drops its ask 15872cf0 about transaction
 * 7794 within five minutes, and the transaction creates no obligation from the app." From
 * PR 1188's 4ceacdc60d the first delete puts the program in the trash, and
 * Siren holds its asks until a restore or a purge. The restore brings the
 * program back off, and an answer then pays nothing (C10-n12).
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

const route = (deleted: HttpResponse) =>
  live((request, path, query) => {
    if (request.method === 'DELETE' && path === '/programs/77') return deleted;
    if (path === '/apps/requests') return reply(200, { requests: [ask].filter((one) => one.status === query.status) });
    return undefined;
  });

describe("review round 10, C10-2: a program delete with a held ask", () => {
  it('the first delete, to the trash, says Siren holds the ask, and gives the restore and the turn-on as commands', async () => {
    const h = route(reply(200, r10.program77Trashed));
    expect(await h.run(['programs', 'delete', '77', '--yes', '--live']), h.err()).toBe(0);
    const all = flat(`${h.out()}${h.err()}`);
    // Review round 13, R13-1: the first delete moves the program to the trash, and the line says so. Its ask waits, so no
    // second delete is offered.
    expect(all).toContain("Moved program 77 · CLI review r10 d to the trash. It isn't deleted for good yet.");
    expect(all).not.toContain('deletes it for good.');
    // Review round 11: the line ends in what Siren's next code names for a held ask, restore_turn_on_answer, so the
    // answer is its last step.
    expect(all).toContain('Program 77 is in the trash, so Siren holds its ask 15872cf0 about transaction 7794 and takes no answer for it. Restore the program and turn it on, then answer it.');
    expect(all).toContain(`siren apps answer 15872cf0 --body '{"outcome":"none"}' --live then answers it with no obligation.`);
    expect(all).toContain('siren programs bulk restore 77 --yes --live restores program 77.');
    expect(all).toContain('siren programs update 77 -d status=active --live then turns it on, since a restored program comes back off.');
    expect(all).toContain('siren apps requests 15872cf0 shows it.');
    expect(all).not.toMatch(/drops|earns nothing/);
  });

  // Review round 11: from PR 1188's 76a3212fa0 Siren refuses a purge while an ask waits, so a purge that goes through
  // leaves no ask behind, and the tool says nothing of one.
  it('the purge, which Siren answers 204, claims no dropped ask', async () => {
    const h = route(reply(204));
    expect(await h.run(['programs', 'delete', '77', '--yes', '--live']), h.err()).toBe(0);
    expect(`${h.out()}${h.err()}`).not.toMatch(/drops|earns nothing|15872cf0/);
    expect(h.paths().filter((path) => path === 'GET /apps/requests')).toHaveLength(0);
  });

  it('the restore command runs as printed', async () => {
    const h = live((request, path) => (request.method === 'POST' && path === '/programs/bulk' ? reply(200, { success: true, affected: 1 }) : undefined));
    expect(await h.run(['programs', 'bulk', 'restore', '77', '--yes', '--live']), h.err()).toBe(0);
    const sent = h.http.requests.find((request) => request.method === 'POST');
    expect(JSON.parse(String(sent?.body))).toEqual({ action: 'restore', ids: [77] });
    const h2 = live((request, path) => (request.method === 'PUT' || request.method === 'PATCH' || request.method === 'POST' ? (path === '/programs/77' ? reply(200, r10.program77Restored) : undefined) : path === '/programs/77' ? reply(200, r10.program77Restored) : undefined));
    expect(await h2.run(['programs', 'update', '77', '-d', 'status=active', '--live']), h2.err()).toBe(0);
  });
});

/*
 * The coordinator's note on Alex's ruling of 2026-11-29: Siren will refuse a
 * program purge while app asks are open, with a 409 code the SDK doesn't
 * know yet. The record refusal keeps the code and the fields Siren sent.
 */
describe("a record refusal whose code the SDK doesn't know keeps Siren's fields", () => {
  // Review round 11: the SDK knows app_requests_waiting now (PR 1188, 76a3212fa0), and test/cli-review-r11-lean.test.ts
  // covers it. This keeps the unknown-code path for any newer code, with a name the SDK doesn't know.
  it('programs delete answered 409 with a code the SDK does not know', async () => {
    const h = route(reply(409, { error: { message: 'Open app requests wait on this program.', code: 'app_requests_pending_review', context: { reason: 'app_requests_pending_review', count: 1, requestIds: ['apr_15872cf0'], transactions: [7794] } } }));
    expect(await h.run(['programs', 'delete', '77', '--yes', '--live'])).toBe(1);
    expect(flat(h.err())).toContain('Siren answered 409 app_requests_pending_review: Open app requests wait on this program. Siren sent count: 1, requestIds: apr_15872cf0, transactions: 7794.');
  });
});
