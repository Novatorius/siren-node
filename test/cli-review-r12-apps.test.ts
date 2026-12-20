import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { HttpRequest, HttpResponse } from '../src/http';
import { runCli } from '../src/cli/run';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';

/*
 * Review round 12 (Source 17171), the apps findings, against PR 1188's codes:
 *
 * - R12-1. A tell's clearing line gives the app's turn-on before its send
 *   when the app is off, as the tell's own view does, since Siren sends
 *   nothing while the app is off.
 * - R12-2. An ask whose program is off or in the trash gets the program's
 *   steps and the answer first, as every view gives them, and the close as
 *   the other way, which can't be undone and sets the transaction aside.
 * - R12-n2. Past the five lines shown, the run again waits for the rest.
 * - R12-n4. An app's delete waits for each request to be cleared, by an
 *   answer, a send or a close.
 *
 * The fixtures are round 10's (review-r10.json), as round 11's tests read
 * them.
 */
const r10 = JSON.parse(readFileSync(new URL('./fixtures/review-r10.json', import.meta.url), 'utf8')) as Record<string, any>;
const UAT = 'https://uat.example.com/siren/v1';
const LIVE = ` --base-url ${UAT} --live`;
const KEY = 'cli-review-r10';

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
/** Ask 15872cf0 sent to the app, which owes the answer (R11-1). */
const SENT_ASK = { ...r10.ask15872cf0, status: 'sent', sendCount: 1 };
const RESTORE = `siren programs bulk restore 77 --yes${LIVE} restores program 77.\nsiren programs update 77 -d status=active${LIVE} then turns it on, since a restored program comes back off.`;
/** The same steps as the strand guard's lines print them, one command to a line under the request's sentence (review round 12). */
const GUARD_TURN_ON = `  siren programs update 77 -d status=active${LIVE}`;

/** A strand guard refusal as PR 1188's 76a3212fa0 sends it. */
function waiting(message: string, reason: string, requests: Array<{ id: string; mode: string; feature: string; saleId: number | null }>, code = 'app_requests_waiting', more: Record<string, unknown> = {}) {
  return { error: { message, code, context: { reason, count: requests.length, requests, ...more } } };
}
const ASK_ROW = { id: r10.ask15872cf0.id, mode: 'ask', feature: 'app:95', saleId: 7794 };

describe('review round 12, R12-2: an ask on an off or trashed program gets its steps and the answer before the close', () => {
  const guard = (request: HttpRequest, path: string) => (request.method === 'PUT' && path === `/apps/${KEY}` ? reply(409, waiting('Open app requests wait on this feature.', 'archive_feature', [ASK_ROW])) : undefined);
  const NO_PAYS = JSON.stringify({ version: 1, apps: { [KEY]: { name: 'CLI review r10', description: '', url: 'https://cli-review-r10.example.com/siren', features: { notify: { kind: 'postConversionAction', name: 'Approved conversions' } } } } }, null, 2);

  // The fix walk on PR 1188's b8c8021850: in a terminal the program's steps printed two columns left of the answer and
  // the close, since they lacked the no-break indent every other command line takes.
  it('in a terminal, the steps, the answer and the close start in one column', async () => {
    const h = live(siren(ON_APP, [r10.ask15872cf0], INACTIVE, guard));
    h.write('siren.app.json', NO_PAYS);
    const io = { ...h.io, stdoutTty: true, stderrTty: true, env: { ...h.io.env, TERM: 'xterm-256color', TZ: 'UTC' } };
    expect(await runCli(['apps', 'apply', '--yes', '--base-url', UAT, '--live'], io)).toBe(1);
    const lines = h.err().replace(/\u001b\[[\d;?]*[A-Za-z]/g, '').split('\n');
    const column = (start: string) => lines.find((line) => line.trimStart().startsWith(start))?.search(/\S/);
    expect(column('siren apps close 15872cf0')).toBe(4);
    expect(column('siren apps answer 15872cf0')).toBe(4);
    expect(column(GUARD_TURN_ON.trim())).toBe(4);
  });
});

/*
 * R12-n1 until Siren names the program a request waits on: a program in a group that is in the trash or off may have
 * its transaction paid at another program in the group, and Siren refuses every answer and send while that one is off. The
 * views and the guard say so, and offer no answer, send or wait.
 */
describe('review round 12, R12-n1: an ask whose program is in a group and in the trash or off', () => {
  const GROUPED_OFF = { '/programs/77': { ...r10.program77Restored, programGroupId: 10 } };
  const GROUPED_TRASHED = { '/programs/77': { ...r10.program77Trashed, programGroupId: 10 } };

  it('the guard gives the group and the close, and no answer or wait', async () => {
    const guard = (request: HttpRequest, path: string) => (request.method === 'PUT' && path === `/apps/${KEY}` ? reply(409, waiting('Open app requests wait on this feature.', 'archive_feature', [ASK_ROW])) : undefined);
    const NO_PAYS = JSON.stringify({ version: 1, apps: { [KEY]: { name: 'CLI review r10', description: '', url: 'https://cli-review-r10.example.com/siren', features: { notify: { kind: 'postConversionAction', name: 'Approved conversions' } } } } }, null, 2);
    for (const [ask, programs] of [[r10.ask15872cf0, GROUPED_OFF], [SENT_ASK, GROUPED_TRASHED]] as const) {
      const h = live(siren(ON_APP, [ask], programs, guard));
      h.write('siren.app.json', NO_PAYS);
      expect(await h.run(['apps', 'apply', '--yes', '--base-url', UAT, '--live'])).toBe(1);
      const err = h.err();
      expect(err).toContain(`Ask 15872cf0 about transaction 7794: Program 77 is ${programs === GROUPED_OFF ? 'off' : 'in the trash'}, and it sits in program group 10, so Siren may pay the transaction at another program in that group.`);
      expect(err).toContain(`Close it to clear it now, which can't be undone and sets the transaction aside:\n  siren apps close 15872cf0 --yes${LIVE}\n`);
      expect(err).not.toMatch(/apps answer|apps resend|wait for the app/);
    }
  });
});

/*
 * PR 1188's b01ac33a3c (S12-1 and S12-2): each request a strand refusal lists carries `status` and `next`, Siren's code
 * for how a person clears it, and a resend that would ask an app that is off gets `*_app_on_resend`.
 */
describe("review round 12: Siren's code for each listed request", () => {
  const NO_PAYS = JSON.stringify({ version: 1, apps: { [KEY]: { name: 'CLI review r10', description: '', url: 'https://cli-review-r10.example.com/siren', features: { notify: { kind: 'postConversionAction', name: 'Approved conversions' } } } } }, null, 2);
  const archive = (rows: Array<Record<string, unknown>>) => (request: HttpRequest, path: string) => (request.method === 'PUT' && path === `/apps/${KEY}` ? reply(409, waiting('Open app requests wait on this feature.', 'archive_feature', rows as never)) : undefined);
  const apply = async (app: Record<string, any>, requests: Array<Record<string, any>>, programs: Record<string, unknown>, rows: Array<Record<string, unknown>>) => {
    const h = live(siren(app, requests, programs, archive(rows)));
    h.write('siren.app.json', NO_PAYS);
    expect(await h.run(['apps', 'apply', '--yes', '--base-url', UAT, '--live'])).toBe(1);
    return h.err();
  };

  it('an ask that holds an answer on an off program gets the turn-on before its send (R12-2)', async () => {
    const holding = { ...r10.ask15872cf0, answeredBy: 'user:1' };
    const err = await apply(ON_APP, [holding], INACTIVE, [{ ...ASK_ROW, status: 'needs_attention', next: 'turn_on_resend' }]);
    expect(err).toContain(`Ask 15872cf0 about transaction 7794 waits on program 77, which is off, so Siren keeps the answer it holds and doesn't apply it yet. Turn the program on. Siren then applies the answer it holds within a few minutes, or send it again to apply it now:\n${GUARD_TURN_ON}\n  siren apps resend 15872cf0${LIVE}\n`);
    expect(err).not.toContain('Send it again to apply it:');
  });

  it("a program's code for a program the tool couldn't read gets Siren's words and the close", async () => {
    const rows = [{ ...ASK_ROW, status: 'sent', next: 'restore_turn_on_await_app' }];
    const h = live(siren(ON_APP, [r10.ask15872cf0], {}, (request, path) => (path === '/programs/77' ? reply(500, { error: { message: 'Down.' } }) : archive(rows)(request, path))));
    h.write('siren.app.json', NO_PAYS);
    expect(await h.run(['apps', 'apply', '--yes', '--base-url', UAT, '--live'])).toBe(1);
    const err = h.err();
    expect(err).toContain('Ask 15872cf0 about transaction 7794: Siren says the program this transaction waits on is in the trash, so it takes no answer for it yet, and an answer it refuses names that program.');
    expect(err).toContain(`  siren apps close 15872cf0 --yes${LIVE}\n`);
    expect(err).not.toMatch(/apps answer|wait for the app/);
  });
});
