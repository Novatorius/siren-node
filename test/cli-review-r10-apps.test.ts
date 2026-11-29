import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { HttpRequest, HttpResponse } from '../src/http';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';

/*
 * Review round 10 (Source 17146), the apps findings. C10-1: the plan that
 * deletes a post-conversion action Siren holds a tell for said nothing of
 * the tell, and after the apply every view offered a resend Siren refuses.
 * C10-2: from PR 1188's 4ceacdc60d Siren holds a trashed program's ask until
 * a restore or a purge, and refuses an answer with 409
 * app_request_program_trashed, while every view said Siren drops it.
 *
 * review-r10.json holds Siren's answers from PR 1188's preview as the
 * review saved them: app cli-review-r10 (app 43) with notify (app:94) and
 * pays (app:95), tell 788ff2c9 held for notify, and ask 15872cf0 about sale
 * 7794 on program 77, in the trash.
 */
const r10 = JSON.parse(readFileSync(new URL('./fixtures/review-r10.json', import.meta.url), 'utf8')) as Record<string, any>;
const UAT = 'https://uat.example.com/siren/v1';
const LIVE = ` --base-url ${UAT} --live`;
const KEY = 'cli-review-r10';
/** siren.app.json with notify taken out, as the review left it. */
const NO_NOTIFY = JSON.stringify({ version: 1, apps: { [KEY]: { name: 'CLI review r10', description: '', url: 'https://cli-review-r10.example.com/siren', features: { pays: { kind: 'incentiveType', name: 'CLI review r10 pays', conversionTypes: ['sale'] } } } } }, null, 2);
/** siren.app.json with pays taken out, for the archive plan. */
const NO_PAYS = JSON.stringify({ version: 1, apps: { [KEY]: { name: 'CLI review r10', description: '', url: 'https://cli-review-r10.example.com/siren', features: {} } } }, null, 2);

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

/** Siren with `app`, `requests` whole and as list rows, and `programs` by path. A program it lacks answers 404, as a purged one does. */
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

const flat = (text: string) => text.replace(/\n {2,}/g, ' ').replace(/State {2,}/g, 'State ');
const ON = (app: Record<string, any>) => ({ ...app, status: 'active' });
const TRASHED = { '/programs/77': r10.program77Trashed };

describe('review round 10, C10-1: a delete that strands a held tell', () => {
  it("the plan says Siren holds the tell, that it can't be sent once notify is gone, and that apps close clears it", async () => {
    const h = live(siren(r10.app43WithNotify, [r10.tell788ff2c9]));
    h.write('siren.app.json', NO_NOTIFY);
    expect(await h.run(['apps', 'diff', '--base-url', UAT, '--live']), h.err()).toBe(3);
    const out = flat(h.out());
    expect(out).toContain('removes feature notify (postConversionAction): nothing selects it, so Siren deletes it');
    expect(out).toContain(`Siren holds its tell 788ff2c9 for you, and once the feature is gone the tell can't be sent and stays open. siren apps close 788ff2c9 --yes${LIVE} clears it.`);
  });

  it('--json names the held tell and what clears it', async () => {
    const h = live(siren(r10.app43WithNotify, [r10.tell788ff2c9]));
    h.write('siren.app.json', NO_NOTIFY);
    expect(await h.run(['apps', 'diff', '--json', '--base-url', UAT, '--live'])).toBe(3);
    const removal = (JSON.parse(h.out()) as { changes: Array<Record<string, any>> }).changes.find((change) => change.op === 'remove')!;
    expect(removal.heldTells).toEqual([r10.tell788ff2c9.id]);
    expect(removal.stranded).toContain('apps close 788ff2c9 --yes');
  });

  it('with no held tell, the delete line is as before', async () => {
    const h = live(siren({ ...r10.app43WithNotify, needsAttention: 0 }, []));
    h.write('siren.app.json', NO_NOTIFY);
    expect(await h.run(['apps', 'diff', '--base-url', UAT, '--live']), h.err()).toBe(3);
    expect(h.out()).not.toContain('tell');
  });

  it('the request view of a tell whose feature Siren deleted offers the close, never apps on or a resend', async () => {
    const h = live(siren(r10.app43, [r10.tell788ff2c9]));
    expect(await h.run(['apps', 'requests', '788ff2c9', '--base-url', UAT, '--live']), h.err()).toBe(0);
    const all = flat(`${h.out()}${h.err()}`);
    expect(all).toContain("State needs attention: Its feature is gone from the app, so Siren can't send it again. Close it to clear it.");
    expect(all).toContain(`siren apps close 788ff2c9 --yes${LIVE} closes it.`);
    expect(all).not.toMatch(/apps (on|resend) /);
  });

  it('--attention gives the reason and the close, never a resend', async () => {
    const h = live(siren(ON(r10.app43), [r10.tell788ff2c9]));
    expect(await h.run(['apps', 'requests', '--attention', '--app', KEY, '--base-url', UAT, '--live']), h.err()).toBe(0);
    const all = flat(`${h.out()}${h.err()}`);
    expect(all).toContain("Its feature is gone from the app, so Siren can't send it again.");
    expect(all).toContain(`siren apps close 788ff2c9 --yes${LIVE} closes it.`);
    expect(all).not.toContain('apps resend');
  });

  it("a resend Siren refuses with app_request_not_resendable names the deleted feature and the close, never Siren's three reasons", async () => {
    const refused = reply(409, r10.refusalNotResendable);
    const h = live(siren(ON(r10.app43), [r10.tell788ff2c9], {}, (request, path) => (request.method === 'POST' && path.endsWith('/resend') ? refused : undefined)));
    expect(await h.run(['apps', 'resend', '788ff2c9', '--base-url', UAT, '--live'])).toBe(1);
    expect(h.err()).toBe(`siren: Its feature is gone from the app, so this request can't be sent again. Run siren apps close ${String(r10.tell788ff2c9.id)} --yes${LIVE} to close it.\n`);
  });
});

describe("review round 10, C10-2: Siren holds a trashed program's ask until a restore", () => {
  it('the request view says Siren holds the ask, and says to restore the program and turn it on', async () => {
    const h = live(siren(r10.app43, [r10.ask15872cf0], TRASHED));
    expect(await h.run(['apps', 'requests', '15872cf0', '--base-url', UAT, '--live']), h.err()).toBe(0);
    const all = flat(`${h.out()}${h.err()}`);
    expect(all).toContain('State needs attention: Program 77 is in the trash, so Siren holds this ask and takes no answer for it. Restore the program and turn it on, then answer it.');
    // pkt/cli-lean has the record commands, so the steps are commands where feat/apps names the dashboard.
    expect(all).toContain(`siren programs bulk restore 77 --yes${LIVE} restores program 77.`);
    expect(all).toContain(`siren programs update 77 -d status=active${LIVE} then turns it on, since a restored program comes back off.`);
    expect(all).not.toMatch(/dropping|earns nothing/);
  });

  it('the list reads it as needing attention, not dropping', async () => {
    const h = live(siren(r10.app43, [r10.ask15872cf0], TRASHED));
    expect(await h.run(['apps', 'requests', '--app', KEY, '--base-url', UAT, '--live']), h.err()).toBe(0);
    expect(h.out()).toMatch(/15872cf0\t[^\n]*\tneeds attention\n/);
  });

  it('--attention counts it among the ones that need you, and gives the restore', async () => {
    const h = live(siren(r10.app43, [r10.ask15872cf0], TRASHED));
    expect(await h.run(['apps', 'requests', '--attention', '--app', KEY, '--base-url', UAT, '--live']), h.err()).toBe(0);
    const all = flat(`${h.out()}${h.err()}`);
    expect(all).toContain(`1 request for ${KEY} needs you in Acme (uat-org), live`);
    expect(all).not.toContain('Siren drops');
    expect(all).toContain('Program 77 is in the trash, so Siren holds this ask');
    expect(all).toContain(`siren programs bulk restore 77 --yes${LIVE} restores program 77.`);
  });

  it("apps answer words app_request_program_trashed: the ask stays open, with the restore and the turn-on, and never says deleted", async () => {
    const refused = reply(409, r10.refusalTrashed);
    const h = live(siren(r10.app43, [r10.ask15872cf0], TRASHED, (request, path) => (request.method === 'POST' && path.endsWith('/answer') ? refused : undefined)));
    expect(await h.run(['apps', 'answer', '15872cf0', '--body', '{"outcome":"none"}', '--base-url', UAT, '--live'])).toBe(1);
    expect(h.err()).toBe(
      'siren: Program 77 is in the trash, so Siren took no answer and keeps the ask open. Restore program 77 and turn it on, then answer again. ' +
        `A restored program comes back off, and an answer then pays nothing. Run siren apps requests ${String(r10.ask15872cf0.id)} --base-url ${UAT} to see where it stands.\n`,
    );
  });

  it('the archive plan says Siren holds the trashed program\'s ask until a restore', async () => {
    const app = { ...r10.app43, features: r10.app43.features.map((item: Record<string, unknown>) => ({ ...item, uses: 2, openRequests: 1, usedBy: [{ record: 'program', id: 77, name: 'CLI review r10 d', trashed: true }] })) };
    const h = live(siren(app, [r10.ask15872cf0], TRASHED));
    h.write('siren.app.json', NO_PAYS);
    expect(await h.run(['apps', 'diff', '--base-url', UAT, '--live']), h.err()).toBe(3);
    const out = flat(h.out());
    expect(out).toContain('Program 77 is in the trash, so Siren holds its open ask and takes no answer for it until the program is restored and on.');
    expect(out).toContain('Program 77 is in the trash, and keeps pays archived until you give it another incentiveType.');
    expect(out).not.toMatch(/earns? nothing either way|is deleted, so Siren drops/);
    h.write('siren.app.json', NO_PAYS);
    expect(await h.run(['apps', 'diff', '--json', '--base-url', UAT, '--live'])).toBe(3);
    const json = h.out().slice(h.out().indexOf('{'));
    const removal = (JSON.parse(json) as { changes: Array<Record<string, unknown>> }).changes.find((change) => change.op === 'remove')!;
    expect(removal).toMatchObject({ openAsks: 1, waitingAsks: 0, droppedAsks: 0, trashedAsks: 1 });
  });
});

describe('review round 10, C10-2: a purged program, which Siren answers 404 for, keeps round 9\'s words', () => {
  it('the request view says Siren drops the ask', async () => {
    const h = live(siren(r10.app43, [r10.ask15872cf0]));
    expect(await h.run(['apps', 'requests', '15872cf0', '--base-url', UAT, '--live']), h.err()).toBe(0);
    expect(h.out()).toContain('  State     dropping: Program 77 is deleted, so Siren drops this ask, and its sale earns nothing from the app.\n');
    expect(`${h.out()}${h.err()}`).not.toMatch(/apps (resend|on|answer|close) |Restore/);
  });

  it('the archive plan says Siren drops it', async () => {
    const app = { ...r10.app43, features: r10.app43.features.map((item: Record<string, unknown>) => ({ ...item, uses: 1, openRequests: 1, usedBy: [] })) };
    const h = live(siren(app, [r10.ask15872cf0]));
    h.write('siren.app.json', NO_PAYS);
    expect(await h.run(['apps', 'diff', '--base-url', UAT, '--live']), h.err()).toBe(3);
    expect(flat(h.out())).toContain('Program 77 is deleted, so Siren drops its open ask, and that sale earns nothing from the app.');
  });
});

/*
 * The coordinator's note on Alex's ruling of 2026-11-29: Siren will refuse a
 * change that would leave open app asks behind with a 409 whose code this
 * SDK doesn't know yet, likely app_requests_waiting, carrying the count, the
 * request ids and the sales. The refusal shows Siren's message, its code
 * and its fields, so it reads well before the tool knows the code by name.
 */
describe("a 409 whose code the SDK doesn't know shows Siren's message, code and fields", () => {
  const WAITING = { error: { message: 'Open app requests wait on this app.', code: 'app_requests_waiting', context: { reason: 'app_requests_waiting', count: 2, requestIds: ['apr_be00c4ed', 'apr_e86dfe82'], sales: [7802, 7804] } } };

  it('apps delete', async () => {
    const h = live(siren(r10.app43, [], {}, (request, path) => (request.method === 'DELETE' && path === `/apps/${KEY}` ? reply(409, WAITING) : undefined)));
    expect(await h.run(['apps', 'delete', KEY, '--yes', '--base-url', UAT, '--live'])).toBe(1);
    const said = flat(h.err());
    expect(said).toContain('Open app requests wait on this app.');
    expect(said).toContain("Siren's code: app_requests_waiting. Siren sent count: 2, requestIds: apr_be00c4ed and apr_e86dfe82, sales: 7802 and 7804.");
  });

  it('apps answer', async () => {
    const h = live(siren(r10.app43, [r10.ask15872cf0], { '/programs/77': r10.program77Restored }, (request, path) => (request.method === 'POST' && path.endsWith('/answer') ? reply(409, WAITING) : undefined)));
    expect(await h.run(['apps', 'answer', '15872cf0', '--body', '{"outcome":"none"}', '--base-url', UAT, '--live'])).toBe(1);
    expect(flat(h.err())).toContain("Siren's code: app_requests_waiting. Siren sent count: 2, requestIds: apr_be00c4ed and apr_e86dfe82, sales: 7802 and 7804.");
  });
});
