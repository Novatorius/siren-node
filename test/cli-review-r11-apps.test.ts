import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { HttpRequest, HttpResponse } from '../src/http';
import { unknownCodeWords } from '../src/cli/refusal-fields';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';

/*
 * Review round 11 (Source 17156), the apps findings, against the codes Siren
 * sends from PR 1188's 4a9ba46436 on (Source 17155):
 *
 * - The strand guard. Siren refuses a change that would leave open app
 *   requests behind with 409 `app_requests_waiting`, or `app_in_use` for an
 *   app's delete, and lists the requests in `requests`. The tool prints
 *   Siren's message, then the command that clears each request, by its
 *   mode and status, never by Siren's words.
 * - R11-3. The plan reads open requests of every open status, so a tell in
 *   flight is named, and it says Siren will refuse the removal.
 * - R11-1 and R11-2. A program that can't pay is refused with
 *   `app_request_program_trashed` or `app_request_program_inactive`, whose
 *   `next` code names what comes after the program's steps: an answer, a
 *   send, or the app's own answer. The views read the program's status, so
 *   an inactive program is named up front.
 * - R11-n5 and R11-n6, the unknown-code fields.
 *
 * review-r10.json holds Siren's answers from PR 1188's preview: app
 * cli-review-r10 (app 43) with notify (app:94) and pays (app:95), tell
 * 788ff2c9 held for notify, ask 15872cf0 about transaction 7794 on program 77, and
 * program 77 trashed and restored, which Siren restores as inactive.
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

describe('review round 11: Siren refuses a change while app requests wait, and the tool names what clears each one', () => {
  it("apps apply prints Siren's message, a send or a close for the tell, an answer or a close for the ask, and the run again, with --org", async () => {
    const refused = waiting('Open app requests wait on this feature.', 'delete_feature', [TELL_ROW, ASK_ROW]);
    const h = live(siren(ON_APP, [SENT_TELL, r10.ask15872cf0], ACTIVE, (request, path) => (request.method === 'PUT' && path === `/apps/${KEY}` ? reply(409, refused) : undefined)));
    h.write('siren.app.json', NO_NOTIFY);
    expect(await h.run(['apps', 'apply', '--yes', '--org', 'uat-org', '--base-url', UAT, '--live'])).toBe(1);
    const err = h.err();
    const org = ` --org uat-org${LIVE}`;
    expect(err).toContain('siren: Open app requests wait on this feature. Nothing changed. Clear each one first:');
    expect(err).toContain(`Then run siren apps apply${org} again.`);
    expect(err).toContain(`Tell 788ff2c9 to app:94 hasn't reached the app. Send it again, or close it:\n  siren apps resend 788ff2c9${org}\n  siren apps close 788ff2c9 --yes${org}\n`);
    expect(err).toContain(`Ask 15872cf0 about transaction 7794 needs you. Answer it, here with no obligation, or close it, which sets the transaction aside:\n  siren apps answer 15872cf0 --body '{"outcome":"none"}'${org}\n  siren apps close 15872cf0 --yes${org}\n`);
  });

  // Review round 12, R12-2: an off program's ask gets the turn-on and the answer first, and the close as the other way.
  it("apps delete reads app_in_use's requests, and an off program's ask gets the turn-on and the answer, then the close", async () => {
    const refused = waiting('The app is in use.', 'app_in_use', [ASK_ROW], 'app_in_use', { uses: 1, openRequests: 1, waitingSales: 1 });
    const h = live(siren(r10.app43, [r10.ask15872cf0], INACTIVE, (request, path) => (request.method === 'DELETE' && path === `/apps/${KEY}` ? reply(409, refused) : undefined)));
    expect(await h.run(['apps', 'delete', KEY, '--yes', '--base-url', UAT, '--live'])).toBe(1);
    expect(h.err()).toContain(
      `Ask 15872cf0 about transaction 7794 waits on program 77, which is off, so Siren takes no answer for it yet. Turn the program on, then answer it:\n${GUARD_TURN_ON}\n  siren apps answer 15872cf0 --body '{"outcome":"none"}'${LIVE}\nOr close it, which can't be undone and sets the transaction aside:\n  siren apps close 15872cf0 --yes${LIVE}\n`,
    );
  });

  // The fix walk on PR 1188's db8c05ef47: an app's delete counts its requests in openRequests. pkt/cli-lean, which
  // prints the records' moves, checks that the requests' lines come first.
  it('apps delete counts the requests by openRequests', async () => {
    const app = { ...r10.app43, features: r10.app43.features.map((item: Record<string, unknown>) => ({ ...item, uses: 2, openRequests: 1, usedBy: [{ record: 'program', id: 77, name: 'CLI review r10 d' }] })) };
    const refused = { error: { message: 'The app is in use.', code: 'app_in_use', context: { reason: 'app_in_use', uses: { 'app:95': 2 }, openRequests: 8, requests: [ASK_ROW] } } };
    const h = live(siren(app, [r10.ask15872cf0], ACTIVE, (request, path) => (request.method === 'DELETE' && path === `/apps/${KEY}` ? reply(409, refused) : undefined)));
    expect(await h.run(['apps', 'delete', KEY, '--yes', '--base-url', UAT, '--live'])).toBe(1);
    const err = h.err();
    // Review round 13, R13-n3: every request is to one app, so the count line names that app's list.
    expect(err).toContain(`7 more requests wait, which siren apps requests --app ${KEY} --base-url ${UAT} lists.`);
    expect(err).toContain(`  siren apps close 15872cf0 --yes${LIVE}\n`);
  });

  it('any other command Siren refuses this way gets the same lines, past five counted with the list that shows them', async () => {
    const many = [ASK_ROW, ...Array.from({ length: 6 }, (_, at) => ({ id: `apr_00000000000000000000000000000${at}0`, mode: 'ask', feature: 'app:95', saleId: 7900 + at }))];
    const refused = { error: { message: 'Open app requests wait on this app.', code: 'app_requests_waiting', context: { reason: 'move_program', count: 9, requests: many } } };
    const h = live(siren({ ...r10.app43, status: 'active' }, [r10.ask15872cf0], ACTIVE, (request, path) => (request.method === 'POST' && path === `/apps/${KEY}/status` ? reply(409, refused) : undefined)));
    expect(await h.run(['apps', 'off', KEY, '--yes', '--base-url', UAT, '--live'])).toBe(1);
    const err = h.err();
    // Review round 12, R12-n2: four more wait past the five lines, so the run again waits for them too.
    expect(err).toContain(`Once those 4 are cleared too, run siren apps off ${KEY} --yes${LIVE} again.`);
    expect(err).toContain(`  siren apps answer 15872cf0 --body '{"outcome":"none"}'${LIVE}\n`);
    expect(err.match(/^ {2}siren apps close /gm)).toHaveLength(5);
    // Review round 13, R13-n3: every request is to one app, so the count line names that app's list.
    expect(err).toContain(`4 more requests wait, which siren apps requests --app ${KEY} --base-url ${UAT} lists.`);
  });

  it('a code only in context.reason still reads as the guard (R11-n6)', async () => {
    const refused = waiting('Open app requests wait on this app.', 'app_requests_waiting', [ASK_ROW]);
    delete (refused.error as { code?: string }).code;
    const h = live(siren({ ...r10.app43, status: 'active' }, [r10.ask15872cf0], ACTIVE, (request, path) => (request.method === 'POST' && path === `/apps/${KEY}/status` ? reply(409, refused) : undefined)));
    expect(await h.run(['apps', 'off', KEY, '--yes', '--base-url', UAT, '--live'])).toBe(1);
    expect(h.err()).toContain(`  siren apps close 15872cf0 --yes${LIVE}\n`);
  });
});

describe('review round 11, R11-3: the plan reads every open status, and says Siren will refuse the removal', () => {
  it('a tell in flight is named, with its send and its close, and Siren refusing the whole apply', async () => {
    const h = live(siren(ON_APP, [SENT_TELL], ACTIVE));
    h.write('siren.app.json', NO_NOTIFY);
    expect(await h.run(['apps', 'diff', '--base-url', UAT, '--live']), h.err()).toBe(3);
    const out = h.out();
    expect(out).toContain('  - removes feature notify (postConversionAction): Siren refuses to delete it while 1 app request is open on it\n');
    expect(out).toContain('    Siren refuses the whole apply until it is cleared:\n');
    // Review round 11, R11-n2 and R11-n3: each tell gets its own send and close, whole, with the target flags.
    expect(out).toContain(`        siren apps resend 788ff2c9${LIVE}\n        siren apps close 788ff2c9 --yes${LIVE}\n`);
    expect(out).not.toContain('clears each one');
    // Every open status is read, sent and pending too, not just needs_attention.
    const statuses = h.http.requests.filter((request) => new URL(request.url).pathname.endsWith('/apps/requests')).map((request) => new URL(request.url).searchParams.get('status'));
    expect(statuses).toEqual(expect.arrayContaining(['pending', 'sent', 'answered', 'applying', 'needs_attention']));
  });

  it('a sent ask on a program that pays is the app\'s to answer, so the plan offers the close or the wait', async () => {
    const app = { ...ON_APP, features: ON_APP.features.map((item: Record<string, unknown>) => (item.key === 'notify' ? item : { ...item, uses: 0, openRequests: 1 })) };
    const h = live(siren(app, [SENT_ASK], ACTIVE));
    h.write('siren.app.json', JSON.stringify({ version: 1, apps: { [KEY]: { name: 'CLI review r10', description: '', url: 'https://cli-review-r10.example.com/siren', features: { notify: { kind: 'postConversionAction', name: 'Approved conversions' } } } } }));
    expect(await h.run(['apps', 'diff', '--base-url', UAT, '--live']), h.err()).toBe(3);
    expect(flat(h.out())).toContain(`Ask 15872cf0 about transaction 7794 waits for the app's answer. Close it, which sets the transaction aside, or wait for the app: siren apps close 15872cf0 --yes${LIVE}`);
  });

  it('--json carries refused, the requests by status, and the clearing lines', async () => {
    const h = live(siren(ON_APP, [SENT_TELL], ACTIVE));
    h.write('siren.app.json', NO_NOTIFY);
    expect(await h.run(['apps', 'diff', '--json', '--base-url', UAT, '--live'])).toBe(3);
    const removal = (JSON.parse(h.out()) as { changes: Array<Record<string, any>> }).changes.find((change) => change.op === 'remove')!;
    expect(removal).toMatchObject({ refused: true, waitingRequests: [{ id: SENT_TELL.id, mode: 'tell', status: 'sent', feature: 'app:94', saleId: null }] });
    expect(removal.clear).toContain(`siren apps resend 788ff2c9${LIVE}`);
  });
});

/*
 * PR 1188's bc8adf3bd3: both can't-pay codes carry `context.program`, `{id, name, status}`, the program that holds the
 * transaction up. In a group whose app program is in the trash, the award queue goes on to a fallback, and that program is the
 * one to turn on, so the steps are for it, never the restore of the ask's own program.
 */
describe("review round 11: the program Siren's context names is the one the steps are for", () => {
  const refused = (code: string, next: string, program: Record<string, unknown>, route = '/answer') => (request: HttpRequest, path: string) =>
    request.method === 'POST' && path.endsWith(route) ? reply(409, { error: { message: 'Siren: The program is off.', code, context: { next, status: 'needs_attention', program } } }) : undefined;
  const FALLBACK = { id: 88, name: 'Fallback', status: 'inactive' };

  it('names the program by its id and name', async () => {
    const h = live(siren(r10.app43, [r10.ask15872cf0], INACTIVE, refused('app_request_program_inactive', 'turn_on_answer', { id: 77, name: 'CLI review r10 d', status: 'inactive' })));
    expect(await h.run(['apps', 'answer', '15872cf0', '--body', '{"outcome":"none"}', '--base-url', UAT, '--live'])).toBe(1);
    expect(h.err()).toContain('siren: Program 77 · CLI review r10 d is off, so Siren took no answer and keeps the ask open. Turn the program on, then answer it.');
    expect(h.err()).toContain(`${TURN_ON}\n`);
  });

  it("an answer in a group whose app program is in the trash turns the fallback on, and never restores the app's program", async () => {
    // Program 77 sits in a group, as an app program with a fallback does.
    const h = live(siren(r10.app43, [r10.ask15872cf0], { '/programs/77': { ...r10.program77Trashed, programGroupId: 9 } }, refused('app_request_program_inactive', 'turn_on_answer', FALLBACK)));
    expect(await h.run(['apps', 'answer', '15872cf0', '--body', '{"outcome":"none"}', '--base-url', UAT, '--live'])).toBe(1);
    const err = h.err();
    expect(err).toContain('siren: Program 77 is in the trash, so this transaction goes on to program 88 · Fallback in its group, and that program is off, so Siren took no answer and keeps the ask open. Turn the program on, then answer it.');
    expect(err).toContain(`${TURN_ON.replace('77', '88')}\n`);
    expect(err).not.toMatch(/[Rr]estore/);
    expect(err).toContain(`Then run siren apps answer 15872cf0 --body '{"outcome":"none"}'${LIVE} to answer it with no obligation, or put the award in --body.`);
  });

  // The views read no refusal, so for a program in a group they name no steps for the ask's own program.
  it("the view of an ask whose program is in a group and in the trash names no restore of that program", async () => {
    const grouped = { '/programs/77': { ...r10.program77Trashed, programGroupId: 9 } };
    const h = live(siren(r10.app43, [r10.ask15872cf0], grouped));
    expect(await h.run(['apps', 'requests', '15872cf0', '--base-url', UAT])).toBe(0);
    const out = `${h.out()}${h.err()}`;
    expect(out).not.toMatch(/[Rr]estore/);
    // Review round 12, R12-n1: Siren may pay the transaction at another program in the group, which may be off, so the view
    // says so and offers no answer or send, which Siren would refuse then.
    expect(flat(out)).toContain('Program 77 is in the trash, and it sits in program group 9, so Siren may pay this transaction at another program in that group.');
    expect(out).not.toContain('apps answer');
    expect(out).not.toContain('apps resend');
  });

  it('a resend in that group turns the fallback on, then sends it again', async () => {
    const h = live(siren(r10.app43, [r10.ask15872cf0], { '/programs/77': { ...r10.program77Trashed, programGroupId: 9 } }, refused('app_request_program_inactive', 'turn_on_resend', FALLBACK, '/resend')));
    expect(await h.run(['apps', 'resend', '15872cf0', '--base-url', UAT, '--live'])).toBe(1);
    const err = h.err();
    expect(err).toContain('Program 77 is in the trash, so this transaction goes on to program 88 · Fallback in its group, and that program is off, so Siren sent nothing and keeps the ask open.');
    expect(err).toContain(TURN_ON.replace('77', '88'));
    expect(err).not.toMatch(/[Rr]estore/);
    expect(err).toContain(`Then run siren apps resend 15872cf0${LIVE} to send it again.`);
  });
});

describe("review round 11, R11-1 and R11-2: Siren's next code says what follows a program that can't pay", () => {
  const answerRefused = (code: string, next: string) => (request: HttpRequest, path: string) =>
    request.method === 'POST' && path.endsWith('/answer') ? reply(409, { error: { message: 'Siren: The program this transaction waits on is off.', code, context: { next, status: 'needs_attention' } } }) : undefined;
  const resendRefused = (code: string, next: string) => (request: HttpRequest, path: string) =>
    request.method === 'POST' && path.endsWith('/resend') ? reply(409, { error: { message: 'Siren: The program this transaction waits on is off.', code, context: { next, status: 'needs_attention', reason: code } } }) : undefined;

  it('turn_on_answer: turn the program on, then the answer', async () => {
    const h = live(siren(r10.app43, [r10.ask15872cf0], INACTIVE, answerRefused('app_request_program_inactive', 'turn_on_answer')));
    expect(await h.run(['apps', 'answer', '15872cf0', '--body', '{"outcome":"none"}', '--base-url', UAT, '--live'])).toBe(1);
    const err = h.err();
    expect(err).toContain('siren: Program 77 is off, so Siren took no answer and keeps the ask open. Turn the program on, then answer it.');
    expect(err).toContain(`${TURN_ON}\n`);
    expect(err).toContain(`Then run siren apps answer 15872cf0 --body '{"outcome":"none"}'${LIVE} to answer it with no obligation, or put the award in --body.`);
  });

  it('restore_turn_on_answer: the restore and the turn-on, then the answer', async () => {
    const h = live(siren(r10.app43, [r10.ask15872cf0], TRASHED, answerRefused('app_request_program_trashed', 'restore_turn_on_answer')));
    expect(await h.run(['apps', 'answer', '15872cf0', '--body', '{"outcome":"none"}', '--base-url', UAT, '--live'])).toBe(1);
    expect(h.err()).toContain('Restore the program and turn it on, then answer it.');
    expect(h.err()).toContain(`Then run siren apps answer 15872cf0 --body '{"outcome":"none"}'${LIVE}`);
    expect(h.err()).toContain(RESTORE);
  });

  for (const [code, next, step] of [
    ['app_request_program_trashed', 'restore_turn_on_await_app', RESTORE],
    ['app_request_program_inactive', 'turn_on_await_app', TURN_ON],
  ] as const) {
    it(`${next}: the program's steps, then Siren waits for the app, so no answer is offered`, async () => {
      const h = live(siren(r10.app43, [SENT_ASK], code.endsWith('trashed') ? TRASHED : INACTIVE, answerRefused(code, next)));
      expect(await h.run(['apps', 'answer', '15872cf0', '--body', '{"outcome":"none"}', '--base-url', UAT, '--live'])).toBe(1);
      expect(h.err()).toContain("Siren then waits for the app's answer.");
      expect(h.err()).toContain(step);
      expect(h.err()).not.toContain('apps answer 15872cf0');
      expect(h.err()).not.toContain('apr_15872cf0');
    });
  }

  for (const [code, next, words] of [
    // Review round 15, R15-1: the ask holds no answer, so Siren's plain step, with no word of an answer it applies.
    ['app_request_program_inactive', 'turn_on_resend', 'Turn the program on, then send it again.'],
    ['app_request_program_trashed', 'restore_turn_on_resend', 'Restore the program and turn it on, then send it again.'],
  ] as const) {
    it(`${next}: apps resend gives the program's steps, then the send`, async () => {
      const h = live(siren(r10.app43, [r10.ask15872cf0], code.endsWith('trashed') ? TRASHED : INACTIVE, resendRefused(code, next)));
      expect(await h.run(['apps', 'resend', '15872cf0', '--base-url', UAT, '--live'])).toBe(1);
      expect(h.err()).toContain(words);
      expect(h.err()).toContain(`Then run siren apps resend 15872cf0${LIVE} to send it again.`);
      expect(h.err()).not.toContain('the answer it holds');
    });
  }

  it('the view names an off program up front, with the turn-on and then the answer, and no app turn-on or resend', async () => {
    const h = live(siren(r10.app43, [r10.ask15872cf0], INACTIVE));
    expect(await h.run(['apps', 'requests', '15872cf0', '--base-url', UAT, '--live']), h.err()).toBe(0);
    const out = h.out();
    expect(out).toContain('  State     needs attention: Program 77 is off, so Siren holds this ask and takes no answer for it, since an answer would pay nothing. Turn the program on, then answer it.\n');
    expect(out).toContain(`${TURN_ON}\nsiren apps answer 15872cf0 --body '{"outcome":"none"}'${LIVE} then answers it with no obligation.`);
    expect(out).not.toContain('apps on ');
    expect(out).not.toContain('apps resend ');
  });

  it("the view of a trashed program's sent ask gives the restore alone, never an answer (R11-1)", async () => {
    const h = live(siren(r10.app43, [SENT_ASK], TRASHED));
    expect(await h.run(['apps', 'requests', '15872cf0', '--base-url', UAT, '--live']), h.err()).toBe(0);
    const out = h.out();
    expect(out).toContain("Program 77 is in the trash, so Siren holds this ask and takes no answer for it. Restore the program and turn it on. Siren then waits for the app's answer.");
    expect(out).toContain(RESTORE);
    expect(out).not.toMatch(/apps (answer|resend|on) /);
  });

  it('--attention lists a sent ask an off program holds, which waits on a person to turn the program on', async () => {
    const h = live(siren({ ...r10.app43, status: 'active', needsAttention: 0 }, [SENT_ASK], INACTIVE));
    expect(await h.run(['apps', 'requests', '--attention', '--base-url', UAT, '--live']), h.err()).toBe(0);
    expect(h.out()).toContain("Program 77 is off, so Siren holds this ask and takes no answer for it, since an answer would pay nothing. Turn the program on. Siren then waits for the app's answer.");
    expect(h.err()).toContain(TURN_ON);
    expect(h.err()).not.toContain('apps answer');
  });
});

describe('review round 11, R11-n5: the unknown-code fields never say the code twice', () => {
  it('drops any field whose value is the code, and keeps the rest', () => {
    const words = unknownCodeWords('POST_CONVERSION_ACTION_UNAVAILABLE', { type: 'POST_CONVERSION_ACTION_UNAVAILABLE', actionType: 'app:102' });
    expect(words).toContain('actionType: app:102');
    expect(words).not.toContain('type: POST_CONVERSION');
  });
});
