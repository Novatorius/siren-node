import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { HttpRequest, HttpResponse } from '../src/http';
import { harness, session } from './cli-fakes';
import { APP_KEY } from './apps-siren-answers';
import { reply } from './http-fakes';

/*
 * Review round 8 (Source 17113) on the branch with the record commands.
 * C8-n1: with program 58 still paying through pays and six open asks, the
 * first delete refusal ended "Once program 58 pays another way and" five
 * asks "are closed, run this", though a sixth stayed open, so the printed
 * delete failed again. C8-1: a feature delete Siren answers as archived
 * for open asks alone named no reason.
 */
const r8 = JSON.parse(readFileSync(new URL('./fixtures/review-r8.json', import.meta.url), 'utf8')) as Record<string, any>;
const UAT = 'https://uat.example.com/siren/v1';
const KEY = 'cli-review-r8';
const flat = (text: string) => text.replace(/\s+/g, ' ');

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

describe('review round 8, C8-n1: the first refusal with six open asks', () => {
  const six = r8.openSix as Array<Record<string, unknown>>;
  const app = { ...r8.app38, features: r8.app38.features.map((item: Record<string, unknown>) => (item.key === 'pays' ? { ...item, uses: 7, openRequests: 6 } : item)) };
  const inUse = { error: { message: 'in use', code: 'app_in_use', context: { reason: 'app_in_use', uses: { 'app:84': 1, 'app:85': 7 }, openRequests: 6, waitingSales: 6 } } };
  const route = (asks: Array<Record<string, unknown>>) =>
    live((request, path, query) => {
      if (request.method === 'DELETE' && path === `/apps/${KEY}`) return reply(409, { ...inUse, error: { ...inUse.error, context: { ...inUse.error.context, openRequests: asks.length } } });
      if (path === `/apps/${KEY}`) return reply(200, app);
      if (path === '/apps/requests') return reply(200, { requests: query.status === 'sent' ? asks : [] });
      if (path === '/programs/58') return reply(200, { id: 58, name: 'CLI review r8', status: 'active', incentiveType: { id: 'app:85', name: 'Your apps' }, incentiveTypeArgs: { activeConversionTypes: '["sale"]' }, postConversionActions: [{ type: 'app:84' }] });
      return undefined;
    });

  it('waits for every open ask, not the five it prints', async () => {
    const h = route(six);
    expect(await h.run(['apps', 'delete', KEY, '--yes', '--live'])).toBe(1);
    const said = flat(h.err());
    expect(said).toContain('Close these 5 asks first, and their transactions earn nothing from the app:');
    expect(said).toContain(`1 more ask waits to be closed, which siren apps requests --app ${KEY} lists.`);
    expect(said).toContain(`Once program 58 pays another way and every open ask is closed, run siren apps delete ${KEY} --yes --live.`);
    expect(said).not.toMatch(/and [0-9a-f]{8}(, [0-9a-f]{8})* and [0-9a-f]{8} are closed/);
  });

  it('names the asks when the close lines cover them all, as before', async () => {
    const h = route(six.slice(0, 2));
    expect(await h.run(['apps', 'delete', KEY, '--yes', '--live'])).toBe(1);
    expect(flat(h.err())).toMatch(new RegExp(`Once program 58 pays another way and [0-9a-f]{8} and [0-9a-f]{8} are closed, run siren apps delete ${KEY} --yes --live\\.`));
  });
});

describe('review round 8, C8-1: a feature delete Siren keeps for its open asks', () => {
  it('says no record selects it and Siren keeps it while its open asks wait', async () => {
    const answer = { archived: true, feature: { id: 85, ref: 'app:85', key: 'pays', status: 'archived', uses: 3, usedBy: [] } };
    const h = harness([reply(200, answer)]);
    h.signedIn();
    expect(await h.run(['delete', `/apps/${APP_KEY}/features/85`, '--yes']), h.err()).toBe(0);
    expect(h.out()).toBe('Archived feature pays (app:85). No record selects it, and Siren keeps it while its open asks wait.\n');
  });
});
