import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { harness, session } from './cli-fakes';
import { appRecord } from './apps-siren-answers';
import { reply } from './http-fakes';

/*
 * Review round 7 (Source 17098), C7-2 on the branch with the record
 * commands: the first refusal of the review's delete, while program 54
 * still selected both features and ask 2054ce6a was open. Its last line
 * said "Once program 54 pays another way, run" the delete, which Siren
 * refused again for the open ask.
 */
const r7 = JSON.parse(readFileSync(new URL('./fixtures/review-r7.json', import.meta.url), 'utf8')) as Record<string, any>;
const UAT = 'https://uat.example.com/siren/v1';
const flat = (text: string) => text.replace(/\s+/g, ' ');
const DNS = 'The host name in the URL could not be found.';

describe('review round 7, C7-2: the first refusal ends the open ask before the delete', () => {
  it('prints the close line under the record lines, and the delete waits on both', async () => {
    const [notify] = appRecord().features as Array<Record<string, unknown>>;
    const used = [{ record: 'program', id: 54 }];
    const app = appRecord({
      id: 34,
      key: 'cli-review-r7',
      name: 'CLI review r7',
      features: [
        { ...notify, id: 78, ref: 'app:78', key: 'notify', uses: 1, openRequests: 0, usedBy: used },
        { ...notify, id: 79, ref: 'app:79', key: 'pays', kind: 'incentiveType', uses: 2, openRequests: 1, usedBy: used },
      ],
    });
    const inUse = { error: { message: 'in use', code: 'app_in_use', context: { reason: 'app_in_use', uses: { 'app:78': 1, 'app:79': 2 }, openRequests: 1, waitingSales: 0 } } };
    const open = { ...r7.request2054ce6a, status: 'sent', lastError: DNS };
    const none = () => reply(200, { requests: [] });
    const h = harness(
      [reply(409, inUse), reply(200, app), none(), reply(200, { requests: [open] }), none(), none(), none(), reply(200, { id: 54, name: 'CLI review r7', status: 'active' }), reply(200, { postConversionActions: [{ type: 'app:78' }] })],
      { edition: 'production', env: { SIREN_BASE_URL: UAT } },
    );
    h.signedIn({ [UAT]: session({ baseUrl: UAT, edition: 'production', orgSlug: 'uat-org' }) });
    expect(await h.run(['apps', 'delete', 'cli-review-r7', '--yes', '--live'])).toBe(1);
    const said = flat(h.err());
    expect(said).toContain('Program 54 · CLI review r7 still selects app:78 and app:79. It has 1 open ask: 2054ce6a.');
    expect(said).toContain('Program 54 still pays through app:79.');
    expect(said).toContain('Close 2054ce6a first, and its transaction creates no obligation from the app: siren apps close 2054ce6a --yes --live');
    expect(said).toContain('Once program 54 pays another way and 2054ce6a is closed, run siren apps delete cli-review-r7 --yes --live.');
    // The close line comes after the record lines, and before the delete.
    expect(h.err().indexOf('still pays through')).toBeLessThan(h.err().indexOf('Close 2054ce6a'));
  });
});
