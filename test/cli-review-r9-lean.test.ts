import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { HttpRequest, HttpResponse } from '../src/http';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';

/*
 * Review round 9 (Source 17132) on the branch with the record commands.
 * C9-n5: the delete refusal told a deleted program "Program 61 still pays
 * through app:89", which is true of no transaction. C9-n6: `programs delete` on a
 * program with a held ask said only "Deleted program 65 · CLI review r9
 * f.", and C9-2 started there.
 */
const r9 = JSON.parse(readFileSync(new URL('./fixtures/review-r9.json', import.meta.url), 'utf8')) as Record<string, any>;
const UAT = 'https://uat.example.com/siren/v1';
const KEY = 'cli-review-r9';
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

describe('review round 9, C9-n5: the delete refusal for a deleted program that still selects pays', () => {
  it('says the program is deleted, not that it pays through the app', async () => {
    const inUse = { error: { message: 'in use', code: 'app_in_use', context: { reason: 'app_in_use', uses: { 'app:88': 1, 'app:89': 3 }, openRequests: 0, waitingSales: 0 } } };
    const app = { ...r9.app40Two, features: r9.app40Two.features.map((item: Record<string, unknown>) => (item.key === 'pays' ? { ...item, uses: 3, openRequests: 0 } : item)) };
    const h = live((request, path) => {
      if (request.method === 'DELETE' && path === `/apps/${KEY}`) return reply(409, inUse);
      if (path === `/apps/${KEY}`) return reply(200, app);
      if (path === '/apps/requests') return reply(200, { requests: [] });
      if (path === '/programs/60') return reply(200, { ...r9.program60, postConversionActions: [{ type: 'app:88' }] });
      if (path === '/programs/61') return reply(200, r9.program61);
      if (path === '/programs/62') return reply(200, { ...r9.program61, id: 62, name: 'CLI review r9 c' });
      return undefined;
    });
    expect(await h.run(['apps', 'delete', KEY, '--yes', '--live'])).toBe(1);
    const said = flat(h.err());
    expect(said).toContain('Program 60 still pays through app:89. Give it another incentiveType from');
    expect(said).toContain('Program 61 is deleted, and still selects app:89 until you give it another incentiveType from siren get /incentives/types');
    expect(said).not.toContain('Program 61 still pays through');
    expect(said).not.toContain('Program 62 still pays through');
  });
});

describe('review round 9, C9-n6: a program delete names the ask Siren drops about its transactions', () => {
  const held = { ...r9.held068b2570, id: r9.request2f353273.id, subject: r9.request2f353273.subject, sendCount: 1 };
  // Review round 10, C10-2: from PR 1188's 4ceacdc60d only the purge, the second delete, which Siren answers 204 with
  // no body, drops the asks, so round 9's words stand for it. The first delete holds them, as the round 10 test pins.
  const route = (asks: Array<Record<string, unknown>>, purged = true) =>
    live((request, path, query) => {
      if (request.method === 'DELETE' && path === '/programs/65') return purged ? reply(204) : reply(200, r9.program65);
      if (path === '/apps/requests') return reply(200, { requests: asks.filter((ask) => ask.status === query.status) });
      return undefined;
    });

  // Review round 11: from PR 1188's 76a3212fa0 Siren refuses a purge while an ask waits, so the purge says nothing of
  // an ask. The trash, the first delete, names the held ask, as the round 10 and 11 tests pin.
  it('a purge that goes through names no ask, since Siren refuses one while an ask waits', async () => {
    const h = route([held]);
    expect(await h.run(['programs', 'delete', '65', '--yes', '--live']), h.err()).toBe(0);
    const all = flat(`${h.out()}${h.err()}`);
    expect(all).toContain('program 65 deleted in Acme (uat-org), live.');
    expect(all).not.toContain('Siren drops its');
    expect(all).not.toContain('apps close');
  });

  it("another program's ask, and a delete with none, add nothing", async () => {
    const other = { ...held, subject: { type: 'award', id: '39857:64:t7753' } };
    const h = route([other], false);
    expect(await h.run(['programs', 'delete', '65', '--yes', '--live']), h.err()).toBe(0);
    expect(`${h.out()}${h.err()}`).not.toContain('Siren drops its');
  });
});
