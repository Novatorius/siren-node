import { describe, expect, it } from 'vitest';
import { harness, session } from './cli-fakes';
import { APP_KEY, appRecord } from './apps-siren-answers';
import { reply } from './http-fakes';

/*
 * Review round 3 (Source 17073), the fixes that sit on pkt/cli-lean: the
 * unpick lines one per record (C3-3), program picks in the program views
 * (C3-9), the generic delete of a feature (C3-10), the cuts in C3-12 that
 * need the record commands, and the small findings C3-n1, n14, n15 and n24.
 */

const flat = (text: string) => text.replace(/\s+/g, ' ');
const LIVE = 'https://uat.example.com/siren/v1';
const IN_USE = { error: { message: 'Records still select items of "Acme".', code: 'app_in_use', context: { reason: 'app_in_use', uses: { 'app:43': 1, 'app:44': 1, 'app:47': 1 }, openRequests: 0 } } };

describe('review round 3, C3-3: apps delete gives one line per record, which takes every feature of the app off at once', () => {
  it("drops the app's actions in one line, keeping other apps' picks, and leaves the way to pay to the person", async () => {
    const base = appRecord().features as Array<Record<string, unknown>>;
    const used = [{ record: 'program', id: 31 }];
    const app = appRecord({
      status: 'inactive',
      features: [
        { ...base[0], id: 43, ref: 'app:43', key: 'tell-a', kind: 'postConversionAction', uses: 1, usedBy: used },
        { ...base[0], id: 44, ref: 'app:44', key: 'tell-b', kind: 'postConversionAction', uses: 1, usedBy: used },
        { ...base[0], id: 47, ref: 'app:47', key: 'pays', kind: 'incentiveType', uses: 1, usedBy: used },
      ],
    });
    const picks = { postConversionActions: [{ type: 'app:43' }, { type: 'app:3' }, { type: 'app:44' }] };
    const h = harness([reply(409, IN_USE), reply(200, app), reply(200, { id: 31, name: 'CLI review r3', status: 'draft' }), reply(200, picks)]);
    h.signedIn();
    expect(await h.run(['apps', 'delete', APP_KEY, '--yes'])).toBe(1);
    expect(h.paths()).toEqual([`DELETE /apps/${APP_KEY}`, `GET /apps/${APP_KEY}`, 'GET /programs/31', 'GET /programs/31']);
    const said = h.err();
    expect(flat(said)).toContain('Program 31 · CLI review r3 still selects app:43, app:44 and app:47.');
    // One line, with its command whole on it, so it pastes as printed. Review round 4, C4-5: it sets no rate nobody chose.
    // Review round 5, C5-4: the command sits on a line of its own, under the sentence that says what it does.
    const lines0 = said.split('\n');
    const at = lines0.findIndex((line) => line.startsWith('To take '));
    expect(lines0[at]).toBe('To take app:43 and app:44 off program 31, run');
    expect(lines0[at + 1]).toBe(`siren programs update 31 -d 'postConversionActions=[{"type":"app:3"}]'`);
    expect(said.split('\n').filter((line) => line.startsWith('To take '))).toHaveLength(1);
    expect(flat(said)).toContain('Program 31 still pays through app:47. Give it another incentiveType from');
    expect(said).not.toContain('transactionPercent');
    // Review round 5, C5-4: program 31 still pays through the app after the first line, so the delete waits until it pays another way.
    expect(flat(said)).toContain(`Once program 31 pays another way, run siren apps delete ${APP_KEY} --yes.`);
    expect(said).not.toContain('Then run');
    // Through a pipe the delete comes after the line that unpicks, in the order they run (found on the live walk).
    const lines = said.split('\n');
    expect(lines.findIndex((line) => line.startsWith('Once program'))).toBeGreaterThan(lines.findIndex((line) => line.startsWith('To take ')));
  });
});

describe('review round 3, C3-9: the program views show the actions a program picks', () => {
  const types = { options: [{ id: 'app:43', name: 'CLI review r3: Approved conversions' }, { id: 'bindCollaboratorToOpportunity', name: 'Bind collaborator' }] };

  it('programs get names each pick in its one request, and a draft prints no empty incentive lines', async () => {
    const program = { id: 31, name: 'CLI review r3', status: 'draft', incentiveType: { id: '', name: null }, postConversionActions: [{ type: 'app:43' }] };
    const h = harness([reply(200, program), reply(200, types)]);
    h.signedIn();
    expect(await h.run(['programs', 'get', '31']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['GET /programs/31', 'GET /programs/post-conversion-action-types']);
    expect(h.out()).toContain('  postConversionActions  CLI review r3: Approved conversions (app:43)\n');
    expect(h.out()).toContain('  incentiveType          none\n');
    expect(h.out()).not.toContain('incentiveType.name');
  });

  it("programs create reads the picks Siren's answer leaves out, and --json keeps Siren's list", async () => {
    const h = harness([reply(201, { id: 31, name: 'CLI review r3', status: 'draft' }), reply(200, { postConversionActions: [{ type: 'app:43' }] }), reply(200, types)]);
    h.signedIn();
    expect(await h.run(['programs', 'create', '-d', 'name=CLI review r3', '-d', 'status=draft', '-d', 'postConversionActions=[{"type":"app:43"}]']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['POST /programs', 'GET /programs/31', 'GET /programs/post-conversion-action-types']);
    expect(h.out()).toContain('CLI review r3: Approved conversions (app:43)');
    const json = harness([reply(200, { id: 31, name: 'CLI review r3' }), reply(200, { postConversionActions: [{ type: 'app:43' }] })]);
    json.signedIn();
    expect(await json.run(['programs', 'update', '31', '-d', 'name=CLI review r3', '--json']), json.err()).toBe(0);
    expect(JSON.parse(json.out()).postConversionActions).toEqual([{ type: 'app:43' }]);
  });
});

describe('review round 3, C3-10 and C3-12: a delete answers in one line, named from what Siren did', () => {
  it('says a feature that records still select was archived, not that the app was deleted', async () => {
    const answer = { archived: true, feature: { id: 44, ref: 'app:44', key: 'cli-review-r3-dash2', status: 'archived', uses: 1, usedBy: [{ record: 'program', id: 31 }] } };
    const h = harness([reply(200, answer)]);
    h.signedIn();
    expect(await h.run(['delete', `/apps/${APP_KEY}/features/44`, '--yes']), h.err()).toBe(0);
    expect(h.out()).toBe('Archived feature cli-review-r3-dash2 (app:44). Program 31 still selects it.\n');
  });

  it('says a feature no record selects was deleted, by its ref, since Siren answers it as null', async () => {
    // RemoveAppItem on Siren PR 1188 answers {"archived": false, "feature": null} for a feature it deletes outright.
    const h = harness([reply(200, { archived: false, feature: null })]);
    h.signedIn();
    expect(await h.run(['delete', `/apps/${APP_KEY}/features/59`, '--yes']), h.err()).toBe(0);
    expect(h.out()).toBe('Deleted feature app:59.\n');
  });

  it('names the route, not an app, when the generic post adds a feature, in a few rows', async () => {
    const h = harness([reply(201, { id: 59, ref: 'app:59', key: 'cli-fix-r3-dash3', kind: 'postConversionAction', name: 'CLI fix r3 dash3', status: 'active' })]);
    h.signedIn();
    expect(await h.run(['post', `/apps/${APP_KEY}/features`, '--data', '{"kind":"postConversionAction","name":"CLI fix r3 dash3"}']), h.err()).toBe(0);
    // Review round 4, C4-7 and C4-n5: a route no record command has prints what it sent and a few rows.
    expect(h.out()).toMatch(/^POST \/apps\/acme-payouts\/features answered 201 in /);
    expect(h.out()).toContain('ref      app:59');
    expect(h.out()).not.toMatch(/\bapp 59\b/);
    expect(h.out().trim().split('\n').length).toBeLessThanOrEqual(8);
  });

  it('names a deleted record by its type, id and name, and prints nothing more', async () => {
    const h = harness([reply(200, { id: 31, name: 'CLI review r3', status: 'deleted', units: 'USD', description: 'Long words.' })]);
    h.signedIn();
    expect(await h.run(['programs', 'delete', '31', '--yes']), h.err()).toBe(0);
    // Review round 13, R13-1: Siren's answer is the program in the trash, so the line says so, and the same delete again
    // removes it for good.
    expect(h.out()).toBe("Moved program 31 · CLI review r3 to the trash. It isn't deleted for good yet.\n");
    expect(h.err()).toBe('siren programs delete 31 --yes again deletes it for good.\n');
  });
});

describe('review round 3, C3-12: the lean cuts', () => {
  it('a list ends at Next, and names --all only when there are more pages', async () => {
    const page = (totalPages: number) => reply(200, { items: [{ id: 5679, status: 'complete' }], total: totalPages === 1 ? 1 : totalPages * 3, page: 1, perPage: 3, totalPages });
    const h = harness([page(1890), page(1)]);
    h.signedIn();
    expect(await h.run(['conversions', 'list', '--limit', '3'])).toBe(0);
    expect(h.err()).toContain('1 of 5670 conversions  page 1 of 1890\n');
    // Review round 5, C5-n10: --all would read 1,890 pages, so a long list names the next page instead.
    expect(h.err()).toContain('--offset 1 reads the next page.');
    expect(h.err()).not.toContain('--all');
    expect(h.err()).not.toContain('--ids prints');
    expect(await h.run(['conversions', 'list', '--limit', '3'])).toBe(0);
    expect(h.err().split('1 conversion\n').at(-1)).not.toContain('--all');
  });

  it("recipes catalog with Beacon down says the two sentences that carry it", async () => {
    const h = harness([reply(502, { error: { message: 'Could not load recipes from Beacon.', context: { type: 'BEACON_UNAVAILABLE' } } })]);
    h.signedIn();
    expect(await h.run(['recipe', 'catalog'])).toBe(1);
    expect(h.err()).toContain('Only the catalog needs Beacon.');
    expect(h.err()).toContain('Try the catalog again in a few minutes.');
    expect(h.err()).not.toContain('work as before');
  });

  it('apps test names what to check, not a command that prints the address it just printed', async () => {
    const h = harness([
      reply(200, { delivered: false, httpStatus: null, error: 'The host name in the URL could not be found.', eventType: 'webhook.test' }),
      reply(200, { id: 9, key: 'acme-crm', url: 'https://acme.example/siren', features: [] }),
    ]);
    h.signedIn();
    expect(await h.run(['apps', 'test', 'acme-crm'])).toBe(1);
    expect(h.err()).toContain('Check that address, and that your handler is running there.');
    expect(h.err()).not.toContain('apps show');
  });
});

describe('review round 3, the small findings on pkt/cli-lean', () => {
  it('C3-n1: apply --live with SIREN_APP_URL unset names the variable and sends nothing', async () => {
    const h = harness([], { edition: 'production' });
    h.signedIn({ [LIVE]: session({ baseUrl: LIVE, edition: 'production' }) });
    h.write('siren.app.json', JSON.stringify({ version: 1, apps: { [APP_KEY]: { name: 'Acme', url: '${SIREN_APP_URL}', features: {} } } }));
    expect(await h.run(['apps', 'apply', '--base-url', LIVE, '--live'])).toBe(1);
    expect(h.err()).toContain('needs the environment variable SIREN_APP_URL, which is not set.');
    // Not even the edition read, which took 1.4 seconds on the preview and failed offline.
    expect(h.editionReads).toHaveLength(0);
    expect(h.http.requests).toHaveLength(0);
  });

  it('C3-n18: sandbox list --sandbox with a token paired elsewhere sends nothing, not even the edition read', async () => {
    const h = harness([], { env: { SIREN_TOKEN: `siren_pat_${'a'.repeat(48)}`, SIREN_BASE_URL: 'http://127.0.0.1:39999/siren/v1' } });
    expect(await h.run(['sandbox', 'list', '--sandbox', '--json'])).toBe(1);
    expect(h.err()).toContain('SIREN_TOKEN is for 127.0.0.1:39999, the Siren SIREN_BASE_URL names, and this command is for sandbox.sirenaffiliates.com.');
    expect(h.editionReads).toHaveLength(0);
    expect(h.http.requests).toHaveLength(0);
  });

  it("C3-n14: a write's field the route doesn't take is named, with the one it likely meant", async () => {
    const h = harness([reply(201, { id: 484, email: 'a@example.com', status: 'active' })]);
    h.signedIn();
    expect(await h.run(['collaborators', 'create', '-d', 'name=CLI review r3', '-d', 'nickname=r3', '-d', 'email=a@example.com', '-d', 'status=active']), h.err()).toBe(0);
    expect(h.err()).toContain("siren: name isn't a field collaborators create takes, so Siren may drop it.");
    expect(h.err()).not.toContain('email isn');
  });

  it('C3-n15: a write whose answer is no record says what it did to which record', async () => {
    const h = harness([reply(200, null)]);
    h.signedIn();
    expect(await h.run(['conversions', 'update', '5679', '-d', 'status=approved']), h.err()).toBe(0);
    expect(h.out()).toBe('conversion 5679 updated in Acme (3), sandbox.\n');
  });

  it('C3-n24: obligations list asks for the program of each obligation', async () => {
    const h = harness([reply(200, { items: [], total: 0, page: 1, perPage: 50, totalPages: 1 })]);
    h.signedIn();
    expect(await h.run(['obligations', 'list'])).toBe(0);
    expect(new URL(h.http.requests[0]!.url).searchParams.get('fields')).toContain('programId,programName');
  });
});
