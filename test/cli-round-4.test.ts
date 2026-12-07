import { describe, expect, it } from 'vitest';
import { harness } from './cli-fakes';
import { reply } from './http-fakes';

/*
 * What the round 4 test agent hit: `siren notifications create --data`
 * warned that Siren might drop triggerArgs and conditions, which Siren saved,
 * and a recipe with no description was told to run plan create again with
 * --name and --live, which fixes nothing.
 */

const signedIn = (replies: Parameters<typeof harness>[0]) => {
  const h = harness(replies, { env: { TZ: 'UTC' } });
  h.signedIn();
  return h;
};

// CreateNotification and UpdateNotification on Siren's ayria/plans (saas/Notifications/Rest, 7e844faf36) read these.
const RULE = {
  event: 'applied',
  audience: 'custom',
  customAddress: 'team@example.com',
  name: 'Last week',
  description: 'Who applied last week',
  teaser: 'A new application',
  subject: 'New application',
  body: { type: 'doc', content: [] },
  enabled: true,
  triggerArgs: { programs: [3] },
  conditions: [{ id: 'inGroup', args: { groups: [2] } }],
  timing: { type: 'delay', args: { days: 7 } },
  scope: null,
};

describe('siren notifications create and update', () => {
  it("sends every field Siren's notification routes read, and warns of none", async () => {
    const h = signedIn([reply(201, { notification: { id: 9, ...RULE } }), reply(200, { notification: { id: 9, ...RULE } })]);
    h.write('lastweek.json', JSON.stringify(RULE));
    expect(await h.run(['notifications', 'create', '--data', '@lastweek.json']), h.err()).toBe(0);
    expect(JSON.parse(h.http.requests[0]!.body!)).toEqual(RULE);
    const { event: _event, audience: _audience, ...changes } = RULE;
    h.write('changes.json', JSON.stringify(changes));
    expect(await h.run(['notifications', 'update', '9', '--data', '@changes.json']), h.err()).toBe(0);
    expect(h.err()).not.toContain("isn't a field");
  });

  it("warns only from Siren's own spec, which leaves the notification body open, so a setting Siren adds later draws no warning", async () => {
    const h = signedIn([reply(201, { notification: { id: 9, ...RULE } })]);
    h.write('later.json', JSON.stringify({ ...RULE, digest: { every: 'week' } }));
    expect(await h.run(['notifications', 'create', '--data', '@later.json']), h.err()).toBe(0);
    expect(h.err()).not.toContain("isn't a field");
  });

  it('lists those fields in help', async () => {
    for (const op of ['create', 'update']) {
      const h = harness([]);
      expect(await h.run(['notifications', op, '--help'])).toBe(0);
      for (const field of ['triggerArgs', 'conditions', 'timing', 'scope', 'teaser', 'description']) expect(h.out(), `${op} ${field}`).toContain(field);
    }
  });

  it("still warns of a field Siren's own spec leaves out", async () => {
    const h = signedIn([reply(201, { id: 484, email: 'a@example.com', status: 'active' })]);
    expect(await h.run(['collaborators', 'create', '-d', 'name=X', '-d', 'nickname=x', '-d', 'email=a@example.com', '-d', 'status=active']), h.err()).toBe(0);
    expect(h.err()).toContain("siren: name isn't a field collaborators create takes, so Siren may drop it.");
  });
});
