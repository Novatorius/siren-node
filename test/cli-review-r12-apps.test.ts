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
const flat = (text: string) => text.replace(/\n {2,}/g, ' ');
/**
 * The program's steps as this branch words them. feat/apps sends a person to the dashboard, and pkt/cli-lean, which
 * has the record commands, gives them as commands, so a merge up changes only these two.
 */
/** The program's steps as pkt/cli-lean gives them, the record commands. */
const TURN_ON = `siren programs update 77 -d status=active${LIVE} turns it on.`;
const RESTORE = `siren programs bulk restore 77 --yes${LIVE} restores program 77.\nsiren programs update 77 -d status=active${LIVE} then turns it on, since a restored program comes back off.`;
/** The same steps as the strand guard's lines print them, one command to a line under the request's sentence (review round 12). */
const GUARD_TURN_ON = `  siren programs update 77 -d status=active${LIVE}`;
const GUARD_RESTORE = `  siren programs bulk restore 77 --yes${LIVE}\n  siren programs update 77 -d status=active${LIVE}`;

/** A strand guard refusal as PR 1188's 76a3212fa0 sends it. */
function waiting(message: string, reason: string, requests: Array<{ id: string; mode: string; feature: string; saleId: number | null }>, code = 'app_requests_waiting', more: Record<string, unknown> = {}) {
  return { error: { message, code, context: { reason, count: requests.length, requests, ...more } } };
}
const TELL_ROW = { id: SENT_TELL.id, mode: 'tell', feature: 'app:94', saleId: null };
const ASK_ROW = { id: r10.ask15872cf0.id, mode: 'ask', feature: 'app:95', saleId: 7794 };

const OFF_APP = { ...r10.app43WithNotify, status: 'inactive' };

describe('review round 12, R12-1: a tell while the app is off gets the turn-on before its send', () => {
  it('the apply refusal gives apps on, then the resend, then the close', async () => {
    const refused = waiting('Open app requests wait on this feature.', 'delete_feature', [TELL_ROW]);
    const h = live(siren(OFF_APP, [SENT_TELL], ACTIVE, (request, path) => (request.method === 'PUT' && path === `/apps/${KEY}` ? reply(409, refused) : undefined)));
    h.write('siren.app.json', NO_NOTIFY);
    expect(await h.run(['apps', 'apply', '--yes', '--base-url', UAT, '--live'])).toBe(1);
    expect(h.err()).toContain(
      `Tell 788ff2c9 to app:94 hasn't reached the app, and ${KEY} is off. Turn it on and send the tell again, or close it:\n  siren apps on ${KEY}${LIVE}\n  siren apps resend 788ff2c9${LIVE}\n  siren apps close 788ff2c9 --yes${LIVE}\n`,
    );
    // With the app on, the tell gets the send and the close alone.
    const on = live(siren(ON_APP, [SENT_TELL], ACTIVE, (request, path) => (request.method === 'PUT' && path === `/apps/${KEY}` ? reply(409, refused) : undefined)));
    on.write('siren.app.json', NO_NOTIFY);
    expect(await on.run(['apps', 'apply', '--yes', '--base-url', UAT, '--live'])).toBe(1);
    expect(on.err()).not.toContain(`apps on ${KEY}`);
  });

  it('the plan gives the same lines, and apps delete does too', async () => {
    const plan = live(siren(OFF_APP, [SENT_TELL]));
    plan.write('siren.app.json', NO_NOTIFY);
    expect(await plan.run(['apps', 'diff', '--base-url', UAT, '--live'])).toBe(3);
    expect(flat(plan.out())).toContain(`and ${KEY} is off. Turn it on and send the tell again, or close it: siren apps on ${KEY}${LIVE} siren apps resend 788ff2c9${LIVE}`);
    const refused = waiting('The app is in use.', 'app_in_use', [TELL_ROW], 'app_in_use', { uses: {}, openRequests: 1 });
    const del = live(siren(OFF_APP, [SENT_TELL], {}, (request, path) => (request.method === 'DELETE' && path === `/apps/${KEY}` ? reply(409, refused) : undefined)));
    expect(await del.run(['apps', 'delete', KEY, '--yes', '--base-url', UAT, '--live'])).toBe(1);
    expect(del.err()).toContain(`  siren apps on ${KEY}${LIVE}\n  siren apps resend 788ff2c9${LIVE}\n`);
  });

});

describe('review round 12, R12-2: an ask on an off or trashed program gets its steps and the answer before the close', () => {
  const guard = (request: HttpRequest, path: string) => (request.method === 'PUT' && path === `/apps/${KEY}` ? reply(409, waiting('Open app requests wait on this feature.', 'archive_feature', [ASK_ROW])) : undefined);
  const NO_PAYS = JSON.stringify({ version: 1, apps: { [KEY]: { name: 'CLI review r10', description: '', url: 'https://cli-review-r10.example.com/siren', features: { notify: { kind: 'postConversionAction', name: 'Approved conversions' } } } } }, null, 2);

  it('an off program: the turn-on and the answer, then the close, which says it gives up the transaction', async () => {
    const h = live(siren(ON_APP, [r10.ask15872cf0], INACTIVE, guard));
    h.write('siren.app.json', NO_PAYS);
    expect(await h.run(['apps', 'apply', '--yes', '--base-url', UAT, '--live'])).toBe(1);
    expect(h.err()).toContain(
      `Ask 15872cf0 about transaction 7794 waits on program 77, which is off, so Siren takes no answer for it yet. Turn the program on, then answer it:\n${GUARD_TURN_ON}\n  siren apps answer 15872cf0 --body '{"outcome":"none"}'${LIVE}\nOr close it, which can't be undone and sets the transaction aside:\n  siren apps close 15872cf0 --yes${LIVE}\n`,
    );
  });

  it('a trashed program: the restore and the turn-on first', async () => {
    const h = live(siren(ON_APP, [r10.ask15872cf0], TRASHED, guard));
    h.write('siren.app.json', NO_PAYS);
    expect(await h.run(['apps', 'apply', '--yes', '--base-url', UAT, '--live'])).toBe(1);
    const err = h.err();
    expect(err).toContain('waits on program 77, which is in the trash, so Siren takes no answer for it yet. Restore the program and turn it on, then answer it:');
    expect(err).toContain(`${GUARD_RESTORE}\n  siren apps answer 15872cf0`);
    expect(err.indexOf(GUARD_RESTORE)).toBeLessThan(err.indexOf('siren apps close 15872cf0'));
  });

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

  it('a sent ask on an off program: the turn-on, then Siren waits for the app, with no answer offered', async () => {
    const h = live(siren(ON_APP, [SENT_ASK], INACTIVE, guard));
    h.write('siren.app.json', NO_PAYS);
    expect(await h.run(['apps', 'apply', '--yes', '--base-url', UAT, '--live'])).toBe(1);
    const err = h.err();
    expect(err).toContain("Turn the program on. Siren then waits for the app's answer:");
    expect(err).not.toContain('apps answer 15872cf0');
    expect(err).toContain('Or close it, which can\'t be undone and sets the transaction aside:');
  });
});

describe('review round 12, R12-n2 and R12-n4: the run again waits for every request', () => {
  it('past five, the run again says how many are left', async () => {
    const many = [ASK_ROW, ...Array.from({ length: 5 }, (_, at) => ({ id: `apr_00000000000000000000000000000${at}0`, mode: 'ask', feature: 'app:95', saleId: 7900 + at }))];
    const h = live(siren(ON_APP, [r10.ask15872cf0], ACTIVE, (request, path) => (request.method === 'PUT' && path === `/apps/${KEY}` ? reply(409, waiting('Open.', 'archive_feature', many)) : undefined)));
    h.write('siren.app.json', NO_NOTIFY);
    expect(await h.run(['apps', 'apply', '--yes', '--base-url', UAT, '--live'])).toBe(1);
    expect(h.err()).toContain(`Once that one is cleared too, run siren apps apply${LIVE} again.`);
    expect(h.err()).not.toContain('Then run siren apps apply');
  });

  it("apps delete's lead says cleared, since an answer or a send clears a request too", async () => {
    const many = [ASK_ROW, ...Array.from({ length: 5 }, (_, at) => ({ id: `apr_00000000000000000000000000000${at}0`, mode: 'ask', feature: 'app:95', saleId: 7900 + at }))];
    const refused = waiting('The app is in use.', 'app_in_use', many, 'app_in_use', { uses: {}, openRequests: 6 });
    const h = live(siren(ON_APP, [r10.ask15872cf0], ACTIVE, (request, path) => (request.method === 'DELETE' && path === `/apps/${KEY}` ? reply(409, refused) : undefined)));
    expect(await h.run(['apps', 'delete', KEY, '--yes', '--base-url', UAT, '--live'])).toBe(1);
    expect(h.err()).toContain(`Once every open request is cleared, run siren apps delete ${KEY} --yes${LIVE}.`);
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
  const SAYS = 'and it sits in program group 10, so Siren may pay this transaction at another program in that group. If that program is off too, Siren takes no answer for this ask';

  it('the view of a held ask offers no answer or send', async () => {
    const h = live(siren(ON_APP, [r10.ask15872cf0], GROUPED_OFF));
    expect(await h.run(['apps', 'requests', '15872cf0', '--base-url', UAT])).toBe(0);
    const out = flat(`${h.out()}${h.err()}`);
    expect(out).toContain(`Program 77 is off, ${SAYS}`);
    expect(out).not.toContain('apps answer');
    expect(out).not.toContain('apps resend');
  });

  it('the view of a sent ask says no wait for the app', async () => {
    const h = live(siren(ON_APP, [SENT_ASK], GROUPED_TRASHED));
    expect(await h.run(['apps', 'requests', '15872cf0', '--base-url', UAT])).toBe(0);
    const out = flat(`${h.out()}${h.err()}`);
    expect(out).toContain(`Program 77 is in the trash, ${SAYS}`);
    expect(out).not.toMatch(/wait for the app|apps resend|apps answer/);
  });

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
  const GROUPED_TRASHED = { '/programs/77': { ...r10.program77Trashed, programGroupId: 10 } };
  const apply = async (app: Record<string, any>, requests: Array<Record<string, any>>, programs: Record<string, unknown>, rows: Array<Record<string, unknown>>) => {
    const h = live(siren(app, requests, programs, archive(rows)));
    h.write('siren.app.json', NO_PAYS);
    expect(await h.run(['apps', 'apply', '--yes', '--base-url', UAT, '--live'])).toBe(1);
    return h.err();
  };

  it('a grouped ask Siren says to answer gets its answer, since the program its group pays at is on (R12-n1)', async () => {
    const err = await apply(ON_APP, [r10.ask15872cf0], GROUPED_TRASHED, [{ ...ASK_ROW, status: 'needs_attention', next: 'answer' }]);
    expect(err).toContain(`Ask 15872cf0 about transaction 7794 needs you. Answer it, here with no obligation, or close it, which sets the transaction aside:\n  siren apps answer 15872cf0 --body '{"outcome":"none"}'${LIVE}\n`);
  });

  it("a grouped ask with a program's code gets the group's words and the close, and no answer (R12-n1)", async () => {
    const err = await apply(ON_APP, [r10.ask15872cf0], GROUPED_TRASHED, [{ ...ASK_ROW, status: 'needs_attention', next: 'turn_on_answer' }]);
    expect(err).toContain('Ask 15872cf0 about transaction 7794: Program 77 is in the trash, so Siren pays the transaction at another program in program group 10, and that program is off too. Siren takes no answer for it until that program is on, and an answer it refuses names that program.');
    expect(err).toContain(`  siren apps close 15872cf0 --yes${LIVE}\n`);
    expect(err).not.toMatch(/apps answer|apps resend|wait for the app/);
  });

  it("a tell Siren says to turn the app on for gets the turn-on, whatever the app list read (R12-1)", async () => {
    const err = await apply(ON_APP, [SENT_TELL], ACTIVE, [{ ...TELL_ROW, status: 'sent', next: 'app_on_resend' }]);
    expect(err).toContain(`Tell 788ff2c9 to app:94 hasn't reached the app, and ${KEY} is off. Turn it on and send the tell again, or close it:\n  siren apps on ${KEY}${LIVE}\n  siren apps resend 788ff2c9${LIVE}\n`);
  });

  it('an ask that holds an answer on an off program gets the turn-on before its send (R12-2)', async () => {
    const holding = { ...r10.ask15872cf0, answeredBy: 'user:1' };
    const err = await apply(ON_APP, [holding], INACTIVE, [{ ...ASK_ROW, status: 'needs_attention', next: 'turn_on_resend' }]);
    expect(err).toContain(`Ask 15872cf0 about transaction 7794 waits on program 77, which is off, so Siren keeps the answer it holds and doesn't apply it yet. Turn the program on. Siren then applies the answer it holds within a few minutes, or send it again to apply it now:\n${GUARD_TURN_ON}\n  siren apps resend 15872cf0${LIVE}\n`);
    expect(err).not.toContain('Send it again to apply it:');
  });

  it("the lines follow Siren's code over what the tool reads, so the guard and Siren agree", async () => {
    // Program 77 reads off here, and Siren's code says answer, so the program the code was worked out from is on.
    const err = await apply(ON_APP, [r10.ask15872cf0], INACTIVE, [{ ...ASK_ROW, status: 'needs_attention', next: 'answer' }]);
    expect(err).toContain(`Ask 15872cf0 about transaction 7794 needs you. Answer it, here with no obligation, or close it, which sets the transaction aside:\n  siren apps answer 15872cf0 --body '{"outcome":"none"}'${LIVE}\n`);
    expect(err).not.toContain(GUARD_TURN_ON);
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

  it("a resend Siren refuses with turn_on_app_on_resend turns the program on, then the app, then sends (S12-2)", async () => {
    const refusal = (request: HttpRequest, path: string) =>
      request.method === 'POST' && path.endsWith('/resend') ? reply(409, { error: { message: 'Siren: Turn the program on, turn the app on, then send this again.', code: 'app_request_program_inactive', context: { next: 'turn_on_app_on_resend', status: 'needs_attention', program: { id: 77, name: 'CLI review r10 d', status: 'inactive' } } } }) : undefined;
    const h = live(siren(OFF_APP, [r10.ask15872cf0], INACTIVE, refusal));
    expect(await h.run(['apps', 'resend', '15872cf0', '--base-url', UAT, '--live'])).toBe(1);
    const err = h.err();
    expect(err).toContain('Turn the program on, turn the app on, then send it again.');
    expect(err).toContain(`${TURN_ON}\nsiren apps on ${KEY}${LIVE} then turns ${KEY} on.\n`);
    expect(err).toContain(`Then run siren apps resend 15872cf0${LIVE} to send it again.`);
  });
});
