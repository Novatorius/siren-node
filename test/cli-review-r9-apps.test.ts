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

  it('--json says Siren refuses, with each open ask and what clears it', async () => {
    const h = live(siren(r9.app40Two, [r9.held068b2570, r9.heldD5308966]));
    h.write('siren.app.json', FILE);
    expect(await h.run(['apps', 'diff', '--json', '--base-url', UAT, '--live'])).toBe(3);
    const removal = (JSON.parse(h.out()) as { changes: Array<Record<string, unknown>> }).changes.find((change) => change.op === 'remove')!;
    expect(removal).toMatchObject({ openAsks: 2, refused: true });
    expect((removal.waitingRequests as Array<{ id: string; status: string }>).map((one) => one.status)).toEqual(['needs_attention', 'needs_attention']);
    expect((removal.clear as string[]).filter((line) => line.startsWith('siren apps close '))).toHaveLength(2);
  });

  it('an ask of a program that still pays through pays gets its answer and its close, beside one Siren drops', async () => {
    const own = { ...r9.held068b2570, id: 'apr_02e1c2f159ef2bbe8184cbd7cffa0a55', subject: { type: 'award', id: '39850:60:t7739' } };
    const h = live(siren(r9.app40Two, [own, r9.heldD5308966]));
    h.write('siren.app.json', FILE);
    expect(await h.run(['apps', 'diff', '--base-url', UAT, '--live']), h.err()).toBe(3);
    const out = flat(h.out());
    expect(out).toContain(`Ask 02e1c2f1 about transaction 7739 needs you. Answer it, here with no obligation, or close it, which sets the transaction aside: siren apps answer 02e1c2f1 --body '{"outcome":"none"}' --base-url ${UAT} --live siren apps close 02e1c2f1 --yes --base-url ${UAT} --live`);
    expect(out).toContain('which pays another way now, so Siren drops it within five minutes.');
  });

  // Review round 10, C10-2, and round 11: Siren takes no answer for a trashed program's ask, so only the close clears it.
  // Review round 12, R12-2: the restore, the turn-on and the answer come first, and the close is the other way.
  it("a trashed program's ask gets the restore and the answer, then the close, and the trashed program is still counted apart", async () => {
    const app = { ...r9.app40Two, features: r9.app40Two.features.map((item: Record<string, unknown>) => (item.key === 'pays' ? { ...item, uses: 2, openRequests: 1, usedBy: [{ record: 'program', id: 65, name: 'CLI review r9 f', trashed: true }] } : item)) };
    const ask = { ...r9.held068b2570, id: r9.request2f353273.id, subject: r9.request2f353273.subject };
    const h = live(siren(app, [ask]));
    h.write('siren.app.json', FILE);
    expect(await h.run(['apps', 'diff', '--base-url', UAT, '--live']), h.err()).toBe(3);
    const out = flat(h.out());
    expect(out).toContain('removes feature pays (incentiveType): Siren refuses to archive it while 1 app request is open on it');
    expect(out).toContain(`Ask 2f353273 about transaction 7753 waits on program 65, which is in the trash, so Siren takes no answer for it yet. Restore the program and turn it on, then answer it: siren programs bulk restore 65 --yes --base-url ${UAT} --live siren programs update 65 -d status=active --base-url ${UAT} --live siren apps answer 2f353273 --body '{"outcome":"none"}' --base-url ${UAT} --live Or close it, which can't be undone and sets the transaction aside: siren apps close 2f353273 --yes --base-url ${UAT} --live`);
    expect(out).not.toContain('wait on a person');
  });

  it("with the asks unread, the plan still says Siren refuses while Siren's count of open asks waits", async () => {
    const app = { ...r9.app40Two, features: r9.app40Two.features.map((item: Record<string, unknown>) => (item.key === 'pays' ? { ...item, uses: 4, usedBy: (item.usedBy as unknown[]).slice(1) } : item)) };
    const h = live(siren(app, [], PROGRAMS, (_request, path) => (path === '/apps/requests' ? reply(403, { error: { message: 'down' } }) : undefined)));
    h.write('siren.app.json', FILE);
    expect(await h.run(['apps', 'diff', '--base-url', UAT, '--live']), h.err()).toBe(3);
    expect(flat(h.out())).toContain('Siren refuses to archive it while 2 app requests are open on it');
    expect(flat(h.out())).toContain('Siren refuses the whole apply until each is answered, sent again or closed.');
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

  it('the list reads such an ask as dropping', async () => {
    const h = live(withRequests(OFF, [r9.held068b2570]));
    expect(await h.run(['apps', 'requests', '--app', KEY, '--base-url', UAT, '--live']), h.err()).toBe(0);
    expect(h.out()).toMatch(/068b2570\t[^\n]*\tdropping\n/);
  });

  it('the request view says why and prints no step', async () => {
    const h = live(withRequests(OFF, [r9.held068b2570]));
    expect(await h.run(['apps', 'requests', '068b2570', '--base-url', UAT, '--live']), h.err()).toBe(0);
    expect(h.out()).toContain('  State     dropping: Program 63 pays another way now, so Siren drops this ask, and its transaction creates no obligation from the app.\n');
    expect(`${h.out()}${h.err()}`).not.toMatch(/apps (resend|on|answer) /);
  });
});

/** The review's programs with program 65 purged, which Siren answers 404 for (review round 10, C10-2). */
const PURGED: Record<string, unknown> = Object.fromEntries(Object.entries(PROGRAMS).filter(([path]) => path !== '/programs/65'));

// Review round 10, C10-2: from PR 1188's 4ceacdc60d only a purge drops a deleted program's ask, so round 9's words
// stand for a purged program, which Siren answers 404 for.
describe('review round 9, C9-2, the apps side: a held ask whose program was deleted', () => {
  const held = { ...r9.held068b2570, id: r9.request2f353273.id, subject: r9.request2f353273.subject, sendCount: 1, status: 'needs_attention' };
  const ANSWER = '{"outcome":"award","units":"USD","pool":300,"engagementIds":[41706]}';

  it('the request view says the program is deleted and Siren drops the ask, and prints no step', async () => {
    const h = live(withRequests(OFF, [held], undefined, PURGED));
    expect(await h.run(['apps', 'requests', '2f353273', '--base-url', UAT, '--live']), h.err()).toBe(0);
    expect(h.out()).toContain('  State     dropping: Program 65 is deleted, so Siren drops this ask, and its transaction creates no obligation from the app.\n');
    const all = `${h.out()}${h.err()}`;
    expect(all).not.toMatch(/apps (resend|on|answer|close) /);
  });

  it('--attention leaves it out of the count and offers no close, since Siren drops it', async () => {
    const h = live(withRequests(OFF, [held], undefined, PURGED));
    expect(await h.run(['apps', 'requests', '--attention', '--base-url', UAT, '--live']), h.err()).toBe(0);
    const all = flat(`${h.out()}${h.err()}`);
    expect(all).toContain('Siren drops the request in Acme (uat-org), live, and none needs you');
    expect(all).toContain('Program 65 is deleted, so Siren drops this ask');
    expect(all).not.toMatch(/apps (resend|on|answer|close) /);
  });

  it("names the deleted program on Siren's 409 app_request_dropped, the refusal Siren's fix on PR 1188 gives", async () => {
    const refusal = reply(409, { error: { message: 'Siren stopped waiting for this answer.', code: 'app_request_dropped', context: {} } });
    const h = live(withRequests(OFF, [held], (request, path) => (request.method === 'POST' && path.endsWith('/answer') ? refusal : undefined), PURGED));
    expect(await h.run(['apps', 'answer', '2f353273', '--body', ANSWER, '--base-url', UAT, '--live'])).toBe(1);
    expect(h.err()).toBe(`siren: Program 65 is deleted, so Siren took no answer. Siren stopped waiting for this answer. Run siren apps requests ${String(held.id)} --base-url ${UAT} to see where it stands.\n`);
  });
});

describe('review round 9, C9-n1: the request view of an ask held while its app is off and its feature archived', () => {
  it('brings the feature back, turns the app on, then sends it', async () => {
    const own = { ...r9.held068b2570, id: 'apr_02e1c2f159ef2bbe8184cbd7cffa0a55', subject: { type: 'award', id: '39850:60:t7739' } };
    const h = live(withRequests(r9.app40Tell, [own]));
    expect(await h.run(['apps', 'requests', '02e1c2f1', '--base-url', UAT, '--live']), h.err()).toBe(0);
    const all = flat(`${h.out()}${h.err()}`);
    expect(all).toContain(`siren apps apply --base-url ${UAT} --live brings back pays once siren.app.json names it again.`);
    expect(all).toContain(`siren apps on ${KEY} --base-url ${UAT} --live then turns ${KEY} on.`);
    expect(all).toContain(`siren apps resend 02e1c2f1 --base-url ${UAT} --live then sends it.`);
    expect(all).not.toContain('apps answer');
  });
});

describe('review round 9, C9-n2: apps show never says Siren never calls a feature whose tell it still holds', () => {
  const tell = { id: 'apr_529036fb000000000000000000000000', appId: 40, feature: 'app:88', kind: 'postConversionAction', mode: 'tell', subject: { type: 'conversion', id: '5697' }, status: 'needs_attention', sendCount: 0, lastError: 'The app CLI review r9 is off, so Siren did not tell it.', createdAt: '2026-11-29T15:08:58+00:00' };

  it('notify, picked by nothing with tell 529036fb held, gets its own line', async () => {
    const h = live(siren(r9.app40Tell, [tell]));
    expect(await h.run(['apps', 'show', KEY, '--base-url', UAT, '--live']), h.err()).toBe(0);
    const all = flat(`${h.out()}${h.err()}`);
    expect(all).not.toMatch(/Nothing picks [^.]*notify/);
    expect(all).toContain(`No record picks notify now, and Siren holds its tell 529036fb for you, which goes to the app if it's sent again. siren apps requests 529036fb --base-url ${UAT} shows it.`);
  });

  it('with no open tell, the line is as before', async () => {
    const h = live(siren(r9.app40Tell, []));
    expect(await h.run(['apps', 'show', KEY, '--base-url', UAT, '--live']), h.err()).toBe(0);
    expect(flat(`${h.out()}${h.err()}`)).toMatch(/Nothing picks notify yet, so Siren never calls it/);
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
