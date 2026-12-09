import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { HttpRequest, HttpResponse } from '../src/http';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';

/*
 * Review round 9 (Source 17132), the explain findings. C9-2: ask 2f353273
 * about transaction 7753 was answered by hand with a pool of 300 after program 65
 * was deleted. Siren took the answer, set the transaction aside and paid nothing,
 * and explain said "Siren stopped waiting for CLI review r9". C9-1: ask
 * 068b2570 about transaction 7749 was held while the app was off, after program 63
 * moved to 10% of each transaction, and explain told the admin to turn the app on
 * and resend, which can't pay.
 *
 * Transaction 7753's chain, request and program are review-r9.json's, as the
 * review saved them from PR 1188's preview. Transaction 7749's chain is transaction
 * 7753's with program 63 in it and Siren still deciding, which the review
 * didn't save.
 */
const r9 = JSON.parse(readFileSync(new URL('./fixtures/review-r9.json', import.meta.url), 'utf8')) as Record<string, any>;
const UAT = 'https://uat.example.com/siren/v1';
const REGISTRY = [{ code: 'USD', name: 'US Dollar', symbol: '$', symbolPosition: 'before', scale: 2, decimalPlaces: 2, type: 'monetary', isDefault: true }];
const flat = (text: string) => text.replace(/\s+/g, ' ');
const APP = { ...r9.app40Two, status: 'inactive' };

/** A transaction's chain, program and request, with app 40 off, through a Siren routed by path. */
async function explain(transaction: number, chain: unknown, request: Record<string, any>, program: Record<string, any>, ...flags: string[]) {
  const { data: _data, answer: _answer, answeredByUser: _user, attempts: _attempts, ...row } = request;
  const route = (req: HttpRequest): HttpResponse => {
    const path = new URL(req.url).pathname.replace(/^\/siren\/v1/, '');
    if (path === `/apps/requests/${String(request.id)}`) return reply(200, { attempts: [], data: {}, answer: null, answeredByUser: null, ...request });
    if (path === '/apps/requests') return reply(200, { requests: [row] });
    if (path === '/apps') return reply(200, [APP]);
    if (path === '/notes/chain') return reply(200, chain);
    if (path === '/registries/currencies') return reply(200, REGISTRY);
    if (path === `/programs/${String(program.id)}`) return reply(200, program);
    if (path === '/notes') return reply(200, { items: [], total: 0 });
    if (path === '/apps/award-waits') return reply(200, { data: [] });
    return reply(404, { error: { message: `no ${path}` } });
  };
  const h = harness([], { edition: 'production', env: { TZ: 'UTC' } });
  h.signedIn({ [UAT]: session({ baseUrl: UAT, edition: 'production', orgSlug: 'uat-org' }) });
  h.http.send = async (req) => {
    h.http.requests.push(req);
    return route(req);
  };
  expect(await h.run(['explain', 'transaction', String(transaction), '--base-url', UAT, ...flags]), h.err()).toBe(0);
  return h;
}

describe('review round 9, C9-2: explain says a hand answer was taken and the transaction set aside', () => {
  it('transaction 7753: names the person, the amount, the request and the deleted program', async () => {
    const h = await explain(7753, r9.chain7753, r9.request2f353273, r9.program65);
    expect(flat(h.out())).toContain('This transaction created no obligation. admin@siren-uat.local answered $3.00 by hand in request 2f353273, but CLI review r9 f (program 65) is deleted, so Siren set the transaction aside and paid nothing.');
    expect(h.out()).not.toContain('Siren stopped waiting');
  });

  it("an answer Siren set aside while the program still pays through the app names no reason it can't read", async () => {
    const h = await explain(7753, r9.chain7753, r9.request2f353273, { ...r9.program65, status: 'active' });
    expect(flat(h.out())).toContain('admin@siren-uat.local answered $3.00 by hand in request 2f353273, but Siren set the transaction aside and paid nothing.');
  });

  it('a transaction Siren set aside with no answer reads as before', async () => {
    const dropped = { ...r9.request2f353273, status: 'dropped', answer: null, answeredBy: null, answeredByUser: null, answeredAt: null };
    const h = await explain(7753, r9.chain7753, dropped, r9.program65);
    expect(flat(h.out())).toContain('This transaction created no obligation. Siren stopped waiting for CLI review r9, so it set the transaction aside.');
  });

  // Review round 10, C10-2: from PR 1188's 4ceacdc60d only a purge drops the ask, so round 9's words stand for a purged
  // program, which Siren answers 404 for. The trash, where Siren holds the ask, is round 10's test.
  it('while its ask is held, explain says the program is deleted and Siren drops the ask, with no step', async () => {
    const deciding = structuredClone(r9.chain7753);
    deciding.chains[0].paths[0].notCredited = 'app_deciding';
    deciding.chains[0].outcome = null;
    const held = { ...r9.request2f353273, status: 'needs_attention', answer: null, answeredBy: null, answeredByUser: null, answeredAt: null };
    const h = await explain(7753, deciding, held, { ...r9.program65, id: 0 }, '--json');
    const said = JSON.parse(h.out()) as { summary: string; next: string[] };
    // Siren's fix on PR 1188 (aefb664406) drops it within five minutes, as the fix walk saw for ask 1bbbcf48.
    expect(said.summary).toBe("CLI review r9 was to decide this transaction's obligation, but CLI review r9 f (program 65) is deleted, so Siren drops the request, and the transaction creates no obligation from the app.");
    expect(said.next).toEqual([]);
  });
});

describe('review round 9, C9-1: explain on a held ask whose program pays another way now', () => {
  it('transaction 7749: says Siren drops the request, reads dropping, and prints no on or resend', async () => {
    const chain = structuredClone(r9.chain7753);
    const path = chain.chains[0].paths[0];
    path.notCredited = 'app_deciding';
    path.engagement.program = { id: 63, name: 'CLI review r9 d' };
    chain.chains[0].transactions[0].id = 7749;
    chain.record.id = 7749;
    chain.scopeTransactionId = 7749;
    const h = await explain(7749, chain, r9.held068b2570, r9.program63);
    const out = flat(h.out());
    expect(out).toContain("CLI review r9 was to decide this transaction's obligation, but its program pays another way now, so Siren drops the request, and the transaction creates no obligation from the app.");
    expect(out).toContain('CLI review r9 d (program 63) left this transaction\'s obligation to CLI review r9, through feature pays (app:89). It pays 10% of each transaction now.');
    expect(out).toContain('068b2570 cli-review-r9 · pays (app:89) · ask · dropping · about transaction 7749');
    expect(out).not.toMatch(/apps (on|resend) /);
  });
});

describe("review round 9 fix walk: a transaction whose ask Siren dropped for its program reads Siren's dropReason code", () => {
  const dropped = (reason: string) => ({ ...r9.request2f353273, status: 'dropped', answer: null, answeredBy: null, answeredByUser: null, answeredAt: null, dropReason: reason, lastError: 'Words the tool never reads.' });

  it('program_moved: names the request and the program, never "stopped waiting"', async () => {
    const h = await explain(7753, r9.chain7753, dropped('program_moved'), { ...r9.program65, status: 'active', incentiveType: { id: 'saleTransactionPercentage', name: 'Transaction percentage' } });
    expect(flat(h.out())).toContain('This transaction created no obligation. Siren dropped request 2f353273 when CLI review r9 f (program 65) stopped paying through CLI review r9, so it set the transaction aside.');
    expect(h.out()).not.toContain('Siren stopped waiting');
  });

  it('program_deleted: says the program was deleted', async () => {
    const h = await explain(7753, r9.chain7753, dropped('program_deleted'), r9.program65);
    expect(flat(h.out())).toContain('This transaction created no obligation. Siren dropped request 2f353273 when CLI review r9 f (program 65) was deleted, so it set the transaction aside.');
  });

  it('any other code reads as before', async () => {
    const h = await explain(7753, r9.chain7753, dropped('no_answer'), r9.program65);
    expect(flat(h.out())).toContain('Siren stopped waiting for CLI review r9, so it set the transaction aside.');
  });
});
