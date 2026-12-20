import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { HttpRequest, HttpResponse } from '../src/http';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';

/*
 * Review round 9 (Source 17132), the apps findings: C9-1, an archive plan
 * that said a moved program's open asks wait on a person while another
 * record, a deleted one among them, selected the feature, and the apps
 * side of C9-2, a hand answer to an ask whose program was deleted. Then
 * the nits C9-n1, C9-n2, C9-n4 and C9-n5's plan line.
 *
 * review-r9.json holds Siren's answers from PR 1188's preview as the
 * review saved them: app cli-review-r9 (app 40), whose feature pays
 * (app:89) program 60 picks, programs 61 and 62 in the trash pick too, and
 * whose two open asks belong to program 63, which pays 10% of each transaction now.
 */
const r9 = JSON.parse(readFileSync(new URL('./fixtures/review-r9.json', import.meta.url), 'utf8')) as Record<string, any>;
const UAT = 'https://uat.example.com/siren/v1';
const KEY = 'cli-review-r9';
/** siren.app.json with pays taken out, as the review left it. */
const FILE = JSON.stringify({ version: 1, apps: { [KEY]: { name: 'CLI review r9', description: '', url: 'https://cli-review-r9.example.com/siren', features: { notify: { kind: 'postConversionAction', name: 'Approved conversions' } } } } }, null, 2);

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

const PROGRAMS: Record<string, unknown> = { '/programs/60': r9.program60, '/programs/61': r9.program61, '/programs/63': r9.program63, '/programs/65': r9.program65 };

/** Siren with app 40 as `app`, `asks` as its open asks by status, and the review's programs. */
function siren(app: Record<string, any>, asks: Array<Record<string, any>>, programs: Record<string, unknown> = PROGRAMS, more: Route = () => undefined): Route {
  return (request, path, query) =>
    more(request, path, query) ??
    (path === `/apps/${KEY}`
      ? reply(200, app)
      : path === '/apps'
        ? reply(200, [app])
        : path === '/apps/requests'
          ? reply(200, { requests: asks.filter((ask) => query.status === undefined || ask.status === query.status) })
          : programs[path] !== undefined
            ? reply(200, programs[path])
            : undefined);
}

const flat = (text: string) => text.replace(/\n {4,}/g, ' ');

/*
 * Review round 11 (Source 17156): from PR 1188's 76a3212fa0 Siren refuses to archive or delete a feature while an open
 * ask waits on it, so it no longer drops, holds or sets aside those asks itself. Round 9's archive plan said what Siren
 * did with each ask. These tests now pin that the plan says Siren refuses the removal, and names what clears each ask,
 * by its program's standing: an ask whose program pays another way still drops on its own (C9-1), a trashed program's
 * ask takes no answer (C10-2), and the programs in the trash are still counted apart (C9-n5).
 */
describe('review round 9, C9-1: the archive plan, now a refusal Siren gives while open asks wait', () => {
  it('with program 60 picking pays and program 63 moved, the plan says Siren refuses, and that it drops the asks of program 63', async () => {
    const h = live(siren(r9.app40Two, [r9.held068b2570, r9.heldD5308966]));
    h.write('siren.app.json', FILE);
    expect(await h.run(['apps', 'diff', '--base-url', UAT, '--live']), h.err()).toBe(3);
    const out = h.out();
    expect(out).toContain('  - removes feature pays (incentiveType): Siren refuses to archive it while 2 app requests are open on it\n');
    expect(flat(out)).toContain('Ask 068b2570 about transaction 7749 waits on program 63, which pays another way now, so Siren drops it within five minutes. Close it now, which sets the transaction aside:');
    expect(out).not.toContain('wait on a person');
    // Review round 9, C9-n5, and round 10, C10-2: the programs in the trash are counted apart, and claim nothing they earn.
    expect(out).toContain('    Programs 61 and 62 are in the trash, and keep pays archived until you give each another incentiveType.');
  });
});

/** Siren with `requests` whole by id, their list rows, the app's deliveries, and the review's programs. */
function withRequests(app: Record<string, any>, requests: Array<Record<string, any>>, more: Route = () => undefined, programs: Record<string, unknown> = PROGRAMS): Route {
  const rows = requests.map(({ data: _data, answer: _answer, answeredByUser: _user, attempts: _attempts, ...row }) => row);
  return siren(app, rows, programs, (request, path, query) => {
    const fromMore = more(request, path, query);
    if (fromMore !== undefined) return fromMore;
    const whole = requests.find((one) => path === `/apps/requests/${String(one.id)}`);
    if (whole !== undefined) return reply(200, { attempts: [], data: {}, answer: null, answeredByUser: null, ...whole });
    if (path === '/apps/requests' && query.idPrefix !== undefined) return reply(200, { requests: rows.filter((row) => String(row.id).startsWith(query.idPrefix!)), total: 1 });
    if (path === `/apps/${KEY}/deliveries`) return reply(200, []);
    return undefined;
  });
}

const OFF = { ...r9.app40Two, status: 'inactive' };

describe('review round 9, C9-1: the request views say Siren drops a moved program\'s held ask, and offer no resend', () => {
  it('--attention gives the reason in its own words and offers no resend', async () => {
    const h = live(withRequests(OFF, [r9.held068b2570, r9.heldD5308966]));
    expect(await h.run(['apps', 'requests', '--attention', '--app', KEY, '--base-url', UAT, '--live']), h.err()).toBe(0);
    const out = `${h.out()}${h.err()}`;
    expect(out).toContain('Program 63 pays another way now, so Siren drops this ask, and its transaction creates no obligation from the app.');
    expect(out).not.toContain('Turn the app on');
    expect(out).not.toContain('apps resend');
    // Neither ask needs the admin, so the count says so.
    expect(flat(h.err())).toContain(`Siren drops the 2 requests for ${KEY} in Acme (uat-org), live, and none needs you`);
  });

  it('--attention counts an ask that still needs a person apart from the ones Siren drops', async () => {
    const own = { ...r9.held068b2570, id: 'apr_02e1c2f159ef2bbe8184cbd7cffa0a55', subject: { type: 'award', id: '39850:60:t7739' } };
    const h = live(withRequests(OFF, [own, r9.held068b2570, r9.heldD5308966]));
    expect(await h.run(['apps', 'requests', '--attention', '--app', KEY, '--base-url', UAT, '--live']), h.err()).toBe(0);
    expect(flat(h.err())).toContain(`1 request for ${KEY} needs you in Acme (uat-org), live, and Siren drops 2 more`);
  });
});

/** The review's programs with program 65 purged, which Siren answers 404 for (review round 10, C10-2). */
const PURGED: Record<string, unknown> = Object.fromEntries(Object.entries(PROGRAMS).filter(([path]) => path !== '/programs/65'));

// Review round 10, C10-2: from PR 1188's 4ceacdc60d only a purge drops a deleted program's ask, so round 9's words
// stand for a purged program, which Siren answers 404 for.
describe('review round 9, C9-2, the apps side: a held ask whose program was deleted', () => {
  const held = { ...r9.held068b2570, id: r9.request2f353273.id, subject: r9.request2f353273.subject, sendCount: 1, status: 'needs_attention' };
  const ANSWER = '{"outcome":"award","units":"USD","pool":300,"engagementIds":[41706]}';

  it("names the deleted program on Siren's 409 app_request_dropped, the refusal Siren's fix on PR 1188 gives", async () => {
    const refusal = reply(409, { error: { message: 'Siren stopped waiting for this answer.', code: 'app_request_dropped', context: {} } });
    const h = live(withRequests(OFF, [held], (request, path) => (request.method === 'POST' && path.endsWith('/answer') ? refusal : undefined), PURGED));
    expect(await h.run(['apps', 'answer', '2f353273', '--body', ANSWER, '--base-url', UAT, '--live'])).toBe(1);
    expect(h.err()).toBe(`siren: Program 65 is deleted, so Siren took no answer. Siren stopped waiting for this answer. Run siren apps requests ${String(held.id)} --base-url ${UAT} to see where it stands.\n`);
  });
});

describe('review round 9, C9-n4: the answer errors give an example an incentive ask takes', () => {
  it('a body that is not JSON', async () => {
    const h = live(() => undefined);
    expect(await h.run(['apps', 'answer', '2f353273', '--body', '{outcome:award}', '--base-url', UAT, '--live'])).toBe(2);
    expect(h.err()).toContain('as in {"outcome":"none"}.');
    expect(h.err()).not.toContain('"paid"');
  });
});
