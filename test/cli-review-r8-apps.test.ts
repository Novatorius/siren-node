import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { HttpRequest, HttpResponse } from '../src/http';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';
import { CliRefusal } from '../src/cli/targets';
import { Style, unbroken } from '../src/cli/style';

/*
 * Review round 8 (Source 17113), the apps findings: C8-1, an archive plan
 * that counted a feature's open asks as records that select it, and the
 * apps side of C8-2, an answer Siren refuses because the ask's program no
 * longer pays through the app. Then the nits C8-n1 to C8-n4, C8-n6 and
 * C8-n7.
 *
 * review-r8.json holds Siren's answers from PR 1188's preview as the
 * review saved them: app cli-review-r8 (app 38), whose feature pays
 * (app:85) program 58 picked with three open asks on it, and the same app
 * after program 58 moved to 10% of each transaction.
 */
const r8 = JSON.parse(readFileSync(new URL('./fixtures/review-r8.json', import.meta.url), 'utf8')) as Record<string, any>;
const UAT = 'https://uat.example.com/siren/v1';
const LIVE = ` --base-url ${UAT} --live`;
const KEY = 'cli-review-r8';
/** siren.app.json with pays taken out, as the review left it. */
const FILE = JSON.stringify({ version: 1, apps: { [KEY]: { name: 'CLI review r8', description: '', url: 'https://cli-review-r8.example.com/siren', features: { notify: { kind: 'postConversionAction', name: 'Approved conversions' } } } } }, null, 2);

type Route = (request: HttpRequest, path: string, query: Record<string, string>) => HttpResponse | undefined;

/** A live session on UAT, with Siren a fake routed by path. */
function live(route: Route, options: Parameters<typeof harness>[1] = {}) {
  const h = harness([], { edition: 'production', env: { TZ: 'UTC' }, ...options });
  h.signedIn({ [UAT]: session({ baseUrl: UAT, edition: 'production', orgSlug: 'uat-org' }) });
  h.http.send = async (request) => {
    h.http.requests.push(request);
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/siren\/v1/, '');
    return route(request, path, Object.fromEntries(url.searchParams)) ?? reply(404, { error: { message: `The fake has no ${request.method} ${path}.` } });
  };
  return h;
}

/** Siren with the app as `app` answers it, and every app read. */
/**
 * Program 58 while it paid through pays, as Siren served it before it moved. Review round 10, C10-2: Siren answers
 * 404 for a purged program, which the tool reads as purged, so a fake that holds the asks holds their program too.
 */
const PROGRAM58_PAYS = { ...r8.program58Percent, incentiveType: { id: 'app:85', name: 'Your apps' }, incentiveTypeArgs: { activeConversionTypes: '["sale"]' } };

const appRoute =
  (app: unknown, more: Route = () => undefined): Route =>
  (request, path, query) =>
    more(request, path, query) ?? (path === `/apps/${KEY}` ? reply(200, app) : path === '/apps' ? reply(200, [app]) : path === '/programs/58' ? reply(200, PROGRAM58_PAYS) : undefined);

const flat = (text: string) => text.replace(/\n {4,}/g, ' ');

describe("review round 8, C8-1: the archive plan reads a feature's open asks apart from its records", () => {
  it('with program 58 picking pays and three open asks, it names one record and the three transactions that then wait on a person', async () => {
    const h = live(appRoute(r8.app38));
    h.write('siren.app.json', FILE);
    expect(await h.run(['apps', 'diff', '--base-url', UAT, '--live']), h.err()).toBe(3);
    // Review round 11 (Source 17156): from PR 1188's 76a3212fa0 Siren refuses to archive or delete a feature while an open
    // ask waits on it, so the plan says so in place of what Siren used to do with the asks. This fake lists no requests,
    // so the line rests on Siren's openRequests count, which still counts the asks apart from the records (C8-1).
    const out = h.out();
    expect(out).toContain('  - removes feature pays (incentiveType): Siren refuses to archive it while 3 app requests are open on it\n');
    expect(out).toContain('      program 58 · CLI review r8 ');
    expect(out).not.toContain('4 records');
    expect(out).not.toContain('and 3 more');
    expect(out).toContain('    Siren refuses the whole apply until each is answered, sent again or closed.\n');
    expect(out).not.toContain('wait on a person');
  });

  it('with no record left, it says Siren keeps the feature for its open asks, never that records select it', async () => {
    const h = live(appRoute(r8.app38Repaid));
    h.write('siren.app.json', FILE);
    expect(await h.run(['apps', 'diff', '--base-url', UAT, '--live']), h.err()).toBe(3);
    // Review round 11 (Source 17156): from PR 1188's 76a3212fa0 Siren refuses to archive or delete a feature while an open
    // ask waits on it, so the plan says so in place of what Siren used to do with the asks. This fake lists no requests,
    // so the line rests on Siren's openRequests count, which still counts the asks apart from the records (C8-1).
    expect(h.out()).toContain('  - removes feature pays (incentiveType): Siren refuses to delete it while 3 app requests are open on it\n');
    expect(h.out()).not.toContain('drops');
    expect(h.out()).not.toContain('wait on a person');
    expect(h.out()).not.toMatch(/\d+ records? selects?/);
  });

  it('--json counts the open asks beside the records', async () => {
    const h = live(appRoute(r8.app38));
    h.write('siren.app.json', FILE);
    expect(await h.run(['apps', 'diff', '--json', '--base-url', UAT, '--live'])).toBe(3);
    const plan = JSON.parse(h.out()) as { changes: Array<Record<string, unknown>> };
    const removal = plan.changes.find((change) => change.op === 'remove')!;
    expect(removal).toMatchObject({ openAsks: 3, moreRecords: 0 });
    expect(removal.records).toHaveLength(1);
    // Review round 11: the removal Siren will refuse, and why.
    expect(removal).toMatchObject({ refused: true, why: 'Siren refuses the whole apply until each is answered, sent again or closed.', waitingRequests: [], clear: [] });
  });

  it('a feature with neither records nor open asks is still deleted, and one with no openRequests reads uses as records, as before', async () => {
    const none = { ...r8.app38Repaid, features: r8.app38Repaid.features.map((item: Record<string, unknown>) => (item.key === 'pays' ? { ...item, uses: 0, openRequests: 0 } : item)) };
    const h = live(appRoute(none));
    h.write('siren.app.json', FILE);
    expect(await h.run(['apps', 'diff', '--base-url', UAT, '--live']), h.err()).toBe(3);
    expect(h.out()).toContain('  - removes feature pays (incentiveType): nothing selects it, so Siren deletes it\n');
    expect(h.out()).not.toContain('wait on a person');
    const older = { ...r8.app38Repaid, features: r8.app38Repaid.features.map((item: Record<string, unknown>) => (item.key === 'pays' ? { ...item, uses: 2, openRequests: undefined } : item)) };
    const o = live(appRoute(older));
    o.write('siren.app.json', FILE);
    expect(await o.run(['apps', 'diff', '--base-url', UAT, '--live'])).toBe(3);
    expect(o.out()).toContain('  - archives feature pays (incentiveType): 2 records select it, so Siren keeps it and never calls it\n');
  });

  // Review round 11: Siren refuses to archive a feature an open ask waits on (PR 1188, 76a3212fa0), so the tip names
  // only a record, which is what still keeps a feature archived.
  it("apply's answer says only a record keeps a feature archived now", async () => {
    const archived = { ...r8.app38Repaid, created: false, features: r8.app38Repaid.features.map((item: Record<string, unknown>) => (item.key === 'pays' ? { ...item, status: 'archived' } : item)) };
    const h = live(appRoute(r8.app38Repaid, (request, path) => (request.method === 'PUT' && path === `/apps/${KEY}` ? reply(200, archived) : undefined)));
    h.write('siren.app.json', FILE);
    expect(await h.run(['apps', 'apply', '--yes', '--base-url', UAT, '--live']), h.err()).toBe(0);
    expect(flat(h.err())).toContain('Siren keeps an archived feature while a record selects it, and never calls it.');
    expect(flat(h.err())).not.toContain('open ask');
  });

  it("a kind change counts the record that selects the feature, never its open asks", async () => {
    const h = live(appRoute(r8.app38));
    h.write('siren.app.json', FILE.replace('"notify": {', '"pays": { "kind": "postConversionAction", "name": "CLI review r8 pays" }, "notify": {'));
    expect(await h.run(['apps', 'diff', '--base-url', UAT, '--live'])).toBe(1);
    expect(flat(h.err())).toContain('The record that selects it would keep the old one.');
    expect(h.err()).not.toContain('4 records');
  });
});

describe('review round 8, C8-n2: apps show never says Siren never calls a feature whose open asks it still sends', () => {
  it('pays, picked by nothing with three open asks, gets its own line', async () => {
    const h = live(appRoute(r8.app38Repaid));
    expect(await h.run(['apps', 'show', KEY, '--base-url', UAT, '--live']), h.err()).toBe(0);
    const all = flat(`${h.out()}${h.err()}`);
    expect(all).not.toMatch(/Nothing picks [^.]*pays/);
    expect(all).toContain('No program pays through pays now, so Siren drops its 3 open asks, and those transactions earn nothing from the app.');
  });

  it("another kind's open asks are still sent, and the line says so", async () => {
    const payout = { ...r8.app38Repaid, features: r8.app38Repaid.features.map((item: Record<string, unknown>) => (item.key === 'pays' ? { ...item, kind: 'payoutMethod', uses: 1, openRequests: 1 } : item)) };
    const h = live(appRoute(payout));
    expect(await h.run(['apps', 'show', KEY, '--base-url', UAT, '--live']), h.err()).toBe(0);
    expect(flat(`${h.out()}${h.err()}`)).toContain(`No record picks pays now, and Siren still sends its open ask until it's answered or closed. siren apps requests --app ${KEY} --base-url ${UAT} lists it.`);
    const d = live(appRoute(payout));
    d.write('siren.app.json', FILE);
    expect(await d.run(['apps', 'diff', '--base-url', UAT, '--live']), d.err()).toBe(3);
    // Review round 11: Siren refuses the removal while the payout's ask is open.
    expect(d.out()).toContain('  - removes feature pays (payoutMethod): Siren refuses to delete it while 1 app request is open on it\n');
  });
});

/** The 409 Siren gives a delete while asks are open, and its open asks by status. */
const inUse = (count: number) =>
  reply(409, {
    error: {
      message: `Programs, program groups, distributors, collaborator groups or autofulfillers still use features of "CLI review r8", so it can't be deleted.`,
      code: 'app_in_use',
      context: { reason: 'app_in_use', uses: { 'app:85': count }, openRequests: count, waitingSales: count },
    },
  });

describe('review round 8, C8-n1: a delete held by six open asks', () => {
  const six = r8.openSix as Array<Record<string, unknown>>;
  const route = (asks: Array<Record<string, unknown>>): Route =>
    appRoute({ ...r8.app38Repaid, features: r8.app38Repaid.features.map((item: Record<string, unknown>) => (item.key === 'pays' ? { ...item, uses: asks.length, openRequests: asks.length } : { ...item, uses: 0, usedBy: [] })) }, (request, path, query) => {
      if (request.method === 'DELETE' && path === `/apps/${KEY}`) return inUse(asks.length);
      if (path === '/apps/requests') return reply(200, { requests: query.status === 'sent' ? asks : [] });
      return undefined;
    });

  it('puts one sentence over the five close lines, and its lead waits for every ask, so each printed line runs', async () => {
    const h = live(route(six));
    expect(await h.run(['apps', 'delete', KEY, '--yes', '--base-url', UAT, '--live'])).toBe(1);
    const err = h.err();
    expect(err).toContain('Close these 5 asks first, and their transactions earn nothing from the app:\n');
    expect(err.match(/first, and its transaction earns nothing/g)).toBeNull();
    // Newest first, so the oldest, c902b8cf, is the one left to the list.
    expect(err.match(/\n {2}siren apps close [0-9a-f]{8} --yes /g)).toHaveLength(5);
    expect(err).not.toContain('apps close c902b8cf');
    expect(err).toContain(`1 more ask waits to be closed, which siren apps requests --app ${KEY} --base-url ${UAT} lists.`);
    expect(err).toContain(`Once every open ask is closed, run siren apps delete ${KEY} --yes${LIVE}.`);
    expect(err).not.toContain('Then run');
  });

  it('with five or fewer, the lead stays "Then run", and one ask keeps its one line', async () => {
    const five = live(route(six.slice(0, 5)));
    expect(await five.run(['apps', 'delete', KEY, '--yes', '--base-url', UAT, '--live'])).toBe(1);
    expect(five.err()).toContain('Close these asks first, and their transactions earn nothing from the app:\n');
    expect(five.err()).toContain(`Then run siren apps delete ${KEY} --yes${LIVE}.`);
    const one = live(route(six.slice(0, 1)));
    expect(await one.run(['apps', 'delete', KEY, '--yes', '--base-url', UAT, '--live'])).toBe(1);
    expect(one.err()).toContain(`Close c902b8cf first, and its transaction creates no obligation from the app: siren apps close c902b8cf --yes${LIVE}\n`);
  });

  it('in a terminal the close lines sit under the sentence, whole', () => {
    const style = new Style({ tty: true, env: {}, columns: 80 });
    const refusal = new CliRefusal('cli-review-r8 is still in use, so Siren kept it.', {
      why: '',
      steps: ['Close these asks first, and their transactions earn nothing from the app:', `\u00a0\u00a0${unbroken(`siren apps close c902b8cf --yes${LIVE}`)}`],
      fix: 'siren apps delete cli-review-r8 --yes',
    });
    // eslint-disable-next-line no-control-regex
    const printed = style.error(refusal, false).replace(/\u001b\[[0-9;]*m/g, '');
    expect(printed).toContain(`\n  Close these asks first, and their transactions earn nothing from the app:\n    siren apps close c902b8cf --yes${LIVE}\n`);
  });
});

describe('review round 8, C8-n3: an ask held because its feature is archived offers no resend Siren refuses', () => {
  const archived = { ...r8.app38Repaid, features: r8.app38Repaid.features.map((item: Record<string, unknown>) => (item.key === 'pays' ? { ...item, status: 'archived' } : item)) };
  const held = r8.listD6cf9fa6 as Record<string, unknown>;
  const route = (app: unknown): Route =>
    appRoute(app, (_request, path, query) => {
      if (path === '/apps/requests') return reply(200, { requests: query.status === 'needs_attention' || query.idPrefix !== undefined ? [held] : [] });
      if (path === `/apps/requests/${String(held.id)}`) return reply(200, { ...held, data: {}, answer: null, answeredByUser: null, attempts: [r8.failedSend] });
      return undefined;
    });

  it('--attention names apply first, then the resend', async () => {
    const h = live(route(archived));
    expect(await h.run(['apps', 'requests', '--attention', '--app', KEY, '--base-url', UAT, '--live']), h.err()).toBe(0);
    const all = flat(`${h.out()}${h.err()}`);
    expect(all).toContain(`siren apps apply${LIVE} brings back pays once siren.app.json names it again.`);
    expect(all).toContain(`Then siren apps resend d6cf9fa6${LIVE} sends it again.`);
    expect(all).not.toMatch(/\nsiren apps resend d6cf9fa6 [^\n]*sends it again\./);
  });

  it('with the feature back, the resend line is as before', async () => {
    const h = live(route(r8.app38Repaid));
    expect(await h.run(['apps', 'requests', '--attention', '--app', KEY, '--base-url', UAT, '--live']), h.err()).toBe(0);
    expect(flat(`${h.out()}${h.err()}`)).toContain(`siren apps resend d6cf9fa6${LIVE} sends it again.`);
    expect(flat(`${h.out()}${h.err()}`)).not.toContain('brings back pays');
  });
});

describe('review round 8, C8-n4: a queued ask Siren sends on its own', () => {
  const queued: Record<string, unknown> = { ...(r8.listBc499b4b as Record<string, unknown>), status: 'pending', sendCount: 0, answer: null, answeredBy: null, answeredAt: null, answeredByUser: null, lastError: null, data: {}, attempts: [] };
  const route = (request: Record<string, unknown>): Route =>
    appRoute(r8.app38Repaid, (_r, path, query) => {
      if (path === `/apps/requests/${String(request.id)}`) return reply(200, request);
      if (path === '/apps/requests' && query.idPrefix !== undefined) return reply(200, { requests: [request], total: 1 });
      if (path === `/apps/${KEY}/deliveries`) return reply(200, []);
      return undefined;
    });

  it('says Siren sends it on its own, and offers no resend that would send it twice', async () => {
    const h = live(route(queued));
    expect(await h.run(['apps', 'requests', String(queued.id), '--base-url', UAT, '--live']), h.err()).toBe(0);
    expect(h.out()).toContain("Siren hasn't sent it yet, and sends it on its own.\n");
    expect(`${h.out()}${h.err()}`).not.toContain('apps resend');
  });

  it('an ask held for a person before its first send still offers the resend', async () => {
    const h = live(route({ ...queued, status: 'needs_attention', lastError: 'The app was turned off while Siren waited on this. Turn it on, then send this again.' }));
    expect(await h.run(['apps', 'requests', String(queued.id), '--base-url', UAT, '--live']), h.err()).toBe(0);
    expect(h.out()).toContain("Siren hasn't sent it yet.\n");
    expect(`${h.out()}${h.err()}`).toContain('apps resend bc499b4b');
  });
});

describe('review round 8, C8-2, the apps side: an answer Siren refuses because the program pays another way now', () => {
  const held = r8.request0444827dHeld as Record<string, unknown>;
  const ANSWER = '{"outcome":"award","units":"USD","pool":250,"engagementIds":[41684]}';
  const route = (refusal: HttpResponse, program: unknown): Route =>
    appRoute(r8.app38Repaid, (request, path, query) => {
      if (request.method === 'POST' && path.endsWith('/answer')) return refusal;
      if (path === `/apps/requests/${String(held.id)}`) return reply(200, held);
      if (path === '/apps/requests' && query.idPrefix !== undefined) return reply(200, { requests: [held], total: 1 });
      if (path === '/programs/58') return reply(200, program);
      return undefined;
    });
  const refused = (code: string) => reply(409, { error: { message: 'Program 58 no longer pays through this app, so Siren takes no answer to this ask.', code, context: { reason: code } } });

  /** Siren's refusal from PR 1188's 289fa1603d (AppIncentiveTypeAnswerHandler), which drops the ask. */
  const dropped = () =>
    reply(409, {
      error: {
        message: "The program this transaction waits on no longer pays through this app, so Siren stopped waiting for this answer and didn't use it. The transaction earns nothing from the app.",
        code: 'app_request_dropped',
        context: {},
      },
    });

  it("names the program on Siren's 409 app_request_dropped, with Siren's words and the command that shows the ask", async () => {
    const h = live(route(dropped(), r8.program58Percent));
    expect(await h.run(['apps', 'answer', '0444827d', '--body', ANSWER, '--base-url', UAT, '--live'])).toBe(1);
    expect(h.err()).toBe(
      "siren: Program 58 no longer pays through app:85, so Siren took no answer. The program this transaction waits on no longer pays through this app, so Siren stopped waiting for this answer and didn't use it. The transaction earns nothing from the app. " +
        `Run siren apps requests ${String(held.id)} --base-url ${UAT} to see where it stands.\n`,
    );
  });

  it('an ask Siren dropped for its wait, with the program still the app, keeps the dropped words', async () => {
    const stillApp = { ...r8.program58Percent, incentiveType: { id: 'app:85', name: 'Your apps' } };
    const h = live(route(dropped(), stillApp));
    expect(await h.run(['apps', 'answer', '0444827d', '--body', ANSWER, '--base-url', UAT, '--live'])).toBe(1);
    expect(h.err()).toContain('siren: Siren stopped waiting for this request, so it takes no answer.');
  });

  it("a code this tool doesn't know names the program too, with Siren's code", async () => {
    const h = live(route(refused('app_request_program_moved'), r8.program58Percent));
    expect(await h.run(['apps', 'answer', '0444827d', '--body', ANSWER, '--base-url', UAT, '--live'])).toBe(1);
    expect(h.err()).toBe(
      "siren: Program 58 no longer pays through app:85, so Siren took no answer. Program 58 no longer pays through this app, so Siren takes no answer to this ask. Siren's code: app_request_program_moved. " +
        `Run siren apps requests ${String(held.id)} --base-url ${UAT} to see where it stands.\n`,
    );
  });

  it('a refusal whose program still pays through the app is worded as before', async () => {
    const stillApp = { ...r8.program58Percent, incentiveType: { id: 'app:85', name: 'Your apps' } };
    const h = live(route(refused('app_request_program_moved'), stillApp));
    expect(await h.run(['apps', 'answer', '0444827d', '--body', ANSWER, '--base-url', UAT, '--live'])).toBe(1);
    expect(h.err()).toContain('siren: Siren refused the answer.');
    expect(h.err()).not.toContain('so Siren took no answer');
  });

  it("an archived feature's refusal keeps its own words, and reads no program", async () => {
    const h = live(route(reply(409, { error: { message: 'Its feature is archived.', code: 'app_feature_archived', context: {} } }), r8.program58Percent));
    expect(await h.run(['apps', 'answer', '0444827d', '--body', ANSWER, '--base-url', UAT, '--live'])).toBe(1);
    expect(h.err()).toContain("siren: This request's feature is archived, so Siren uses no answer to it.");
    expect(h.paths()).not.toContain('GET /programs/58');
  });
});

describe('review round 8, C8-n6: the delete asks for the app key by that name', () => {
  it('prompts "App key:", so no one pastes the API key there', async () => {
    const h = live(appRoute(r8.app38Repaid, (request, path) => (request.method === 'DELETE' && path === `/apps/${KEY}` ? reply(204) : undefined)), { interactive: true, typed: [KEY] });
    expect(await h.run(['apps', 'delete', KEY, '--base-url', UAT, '--live']), h.err()).toBe(0);
    expect(h.prompts).toEqual(['App key: ']);
  });
});
