import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { HttpRequest, HttpResponse } from '../src/http';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';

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
});

describe('review round 8, C8-n6: the delete asks for the app key by that name', () => {
  it('prompts "App key:", so no one pastes the API key there', async () => {
    const h = live(appRoute(r8.app38Repaid, (request, path) => (request.method === 'DELETE' && path === `/apps/${KEY}` ? reply(204) : undefined)), { interactive: true, typed: [KEY] });
    expect(await h.run(['apps', 'delete', KEY, '--base-url', UAT, '--live']), h.err()).toBe(0);
    expect(h.prompts).toEqual(['App key: ']);
  });
});
