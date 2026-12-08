import { describe, expect, it } from 'vitest';
import { SANDBOX_BASE_URL } from '../src/http';
import { reply } from './http-fakes';
import { harness, session } from './cli-fakes';
import { appRecord } from './apps-siren-answers';

/*
 * Every-command run against the PR previews, 2026-12-01, B5. With no record
 * of an env file, `apps add-key nope-app` said the tool didn't know where
 * nope-app's key is kept, though Siren has no app nope-app, and
 * `apps rotate-secret` on a key-only app said the same, though such an app
 * has no signing secret at all.
 */

function signedIn(replies: Parameters<typeof harness>[0]) {
  const h = harness(replies);
  h.signedIn({ [SANDBOX_BASE_URL]: session({ orgSlug: 'acme' }) });
  return h;
}

describe('a key or secret for an app this machine has no env file for', () => {
  it('add-key on an app Siren lacks says so, and writes nothing', async () => {
    const h = signedIn([reply(404, { error: { message: 'App not found.', context: [] } })]);
    expect(await h.run(['apps', 'add-key', 'nope-app'])).toBe(1);
    expect(h.paths()).toEqual(['GET /apps/nope-app']);
    expect(h.err()).toBe('siren: Acme has no app nope-app. Nothing was sent. Run siren apps list to list the apps.\n');
  });

  it('rotate-secret on a key-only app says it has no signing secret', async () => {
    const h = signedIn([reply(200, appRecord({ key: 'reporting-script', url: null, address: null }))]);
    expect(await h.run(['apps', 'rotate-secret', 'reporting-script', '--yes'])).toBe(1);
    expect(h.paths()).toEqual(['GET /apps/reporting-script']);
    expect(h.err()).toContain('siren: reporting-script has no address, so it has no signing secret.');
  });

  it('an app Siren has still gets the words about its env file', async () => {
    const h = signedIn([reply(200, appRecord({ key: 'acme-crm' }))]);
    expect(await h.run(['apps', 'rotate-key', 'acme-crm', '--yes'])).toBe(1);
    expect(h.err()).toContain("The tool doesn't know where acme-crm's key is kept.");
  });
});
