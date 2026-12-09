import { withIsoTimes } from '../src/cli/times';
import { chmodSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { COMMANDS, CLI_VERSION } from '../src/cli/run';
import { LIVE_BASE_URL } from '../src/cli/targets';
import { SANDBOX_BASE_URL } from '../src/http';
import { reply } from './http-fakes';
import { BASE, bodyOf } from './record-fakes';
import {
  ACCESS_1,
  ACCESS_2,
  AuthAnswers,
  EMAIL,
  NOW_S,
  PASSWORD,
  REFRESH_1,
  REFRESH_2,
  harness,
  jwt,
  membershipAcme,
  session,
  user,
} from './cli-fakes';
import { APP_KEY, APP_REQUEST_ID, AppAnswers, ConfirmationAnswers, appBefore, appMissing, appRecord, requestRow } from './apps-siren-answers';

/*
 * Acceptance tests for the `siren` command, packets cli-session, cli-apply
 * and cli-requests. Contract: docs/architecture/apps-cli.md, "The commands",
 * "Signing in and the stored files" and "Sandbox and live".
 *
 * Every test runs `runCli` on a fake terminal (test/cli-fakes.ts): Siren's
 * answers come from a FakeHttpClient, files land in a temporary folder, and
 * the clock is fixed.
 */

const posix = process.platform !== 'win32';
const KEY = APP_KEY;
const REQUEST = APP_REQUEST_ID;
const RAW_KEY = `sk_test_${'0a'.repeat(32)}`;
const SIGNING_SECRET = 'ef'.repeat(32);
const RAW_KEY_2 = `sk_test_${'1b'.repeat(32)}`;
const SIGNING_SECRET_2 = '9c'.repeat(32);
const appEnv = { SIREN_APP_URL: 'https://acme.example/siren' };
const exampleFile = readFileSync(new URL('../examples/apps/acme/siren.app.json', import.meta.url), 'utf8');

const app = appRecord({ apiKeyPrefix: RAW_KEY.slice(0, 16) });
const row = requestRow();

function bearer(h: ReturnType<typeof harness>, index: number): string | undefined {
  return h.http.bearers()[index];
}

describe('apps-cli: siren signup, login and the session', () => {
  it('signs up on the sandbox, sends the sign-up once, and keeps the session but never the password', async () => {
    const h = harness([AuthAnswers.registered()], { stdin: `${PASSWORD}\n` });
    const code = await h.run(['signup', '--org-name', 'Acme', '--email', EMAIL, '--password-stdin', '--accept-terms']);

    expect(code, h.err()).toBe(0);
    expect(h.paths()).toEqual(['POST /auth/register-org']);
    expect(h.editionReads[0]?.url.startsWith(SANDBOX_BASE_URL)).toBe(true);
    expect(bodyOf(h.http.requests[0])).toEqual({ orgName: 'Acme', email: EMAIL, password: PASSWORD, acceptTerms: true });
    expect(h.credentials().sessions[SANDBOX_BASE_URL]).toMatchObject({
      edition: 'sandbox',
      email: EMAIL,
      userId: 7,
      orgId: 3,
      orgName: 'Acme',
      role: 'admin',
      accessToken: ACCESS_1,
      refreshToken: REFRESH_1,
      accessExpiresAt: NOW_S + 3600,
    });
    expect(h.credentialsText()).not.toContain(PASSWORD);
    if (posix) {
      expect(h.modeOf(h.credentialsPath)).toBe(0o600);
      expect(h.modeOf(h.configDir)).toBe(0o700);
    }
    for (const secret of [PASSWORD, ACCESS_1, REFRESH_1]) expect(h.printed()).not.toContain(secret);
    expect(h.out()).toContain('Acme');    // Review round 1, C18: a new sandbox has no program, so sign-up names the recipe commands that make one.
    // Review round 2, C2-17: through a pipe the tips go to standard error.
    const said = h.err().replace(/\s+/g, ' ');
    expect(said).toContain('siren recipe catalog lists ready-made setups');
    expect(said).toContain('siren recipe catalog basic-affiliate-program > recipe.json, then make it with siren recipe apply recipe.json');
  });

  it('refuses sign-up without the terms accepted, before sending it', async () => {
    const h = harness([AuthAnswers.registered()], { stdin: PASSWORD });
    expect(await h.run(['signup', '--org-name', 'Acme', '--email', EMAIL, '--password-stdin'])).not.toBe(0);
    expect(h.paths()).not.toContain('POST /auth/register-org');
  });

  it('refuses a sign-up on a live Siren without --live, before asking for the password', async () => {
    const h = harness([], { edition: 'production', interactive: true, secrets: [PASSWORD], typed: ['y'] });
    expect(await h.run(['signup', '--org-name', 'Acme', '--email', EMAIL, '--accept-terms'])).toBe(1);
    expect(h.editionReads).toHaveLength(1);
    expect(h.paths()).toEqual([]);
    expect(h.secretPrompts).toEqual([]);
    expect(h.err()).toContain('--live');
  });

  it('logs in to a live Siren with no --live, since signing in changes nothing there (review round 1, C1)', async () => {
    const h = harness([AuthAnswers.oneOrg()], { edition: 'production', interactive: true, secrets: [PASSWORD] });
    expect(await h.run(['login', '--password', '--email', EMAIL, '--base-url', BASE]), h.err()).toBe(0);
    expect(h.paths()).toEqual(['POST /auth/login']);
    expect(h.err()).not.toContain('--live');
    expect(JSON.parse(h.credentialsText()).sessions[BASE].edition).toBe('production');
  });

  it('never takes a Siren that names no edition for live: the sandbox host by its address, any other with a one-line note (review round 1, C1)', async () => {
    const sandbox = harness([AuthAnswers.oneOrg()], { edition: 'none', stdin: PASSWORD });
    expect(await sandbox.run(['login', '--sandbox', '--email', EMAIL, '--password-stdin']), sandbox.err()).toBe(0);
    // Review round 2, C2-17 (Source 16956): through a pipe the Next block and tips go to standard error.
    expect(sandbox.err()).toMatch(/^Next\n/);
    expect(JSON.parse(sandbox.credentialsText()).sessions[SANDBOX_BASE_URL].edition).toBe('sandbox');

    const live = harness([AuthAnswers.oneOrg()], { edition: 'none', stdin: PASSWORD });
    expect(await live.run(['login', '--live', '--email', EMAIL, '--password-stdin']), live.err()).toBe(0);
    expect(JSON.parse(live.credentialsText()).sessions[LIVE_BASE_URL].edition).toBe('production');

    const other = harness([AuthAnswers.oneOrg()], { edition: 'none', stdin: PASSWORD });
    expect(await other.run(['login', '--base-url', BASE, '--email', EMAIL, '--password-stdin']), other.err()).toBe(0);
    // The Next block follows on standard error through a pipe (review round 2, C2-17).
    expect(other.err().startsWith(`${new URL(BASE).host} doesn't say whether it is a sandbox or live, so siren treats it as a sandbox.\nNext\n`)).toBe(true);
    expect(JSON.parse(other.credentialsText()).sessions[BASE].edition).toBe('sandbox');
  });

  it("says what to do when Siren asks for the address to be confirmed, or has sign-up turned off", async () => {
    const confirm = harness(
      [ConfirmationAnswers.registeredUnconfirmed(membershipAcme, user)],
      { stdin: PASSWORD },
    );
    expect(await confirm.run(['signup', '--org-name', 'Acme', '--email', EMAIL, '--password-stdin', '--accept-terms']), confirm.err()).toBe(0);
    // Review round 2, C2-17 (Source 16956): through a pipe the Next block and tips go to standard error.
    expect(confirm.err()).toMatch(/inbox/i);
    expect(confirm.err()).toContain('siren login');
    expect(confirm.printed()).not.toContain('confirm-token');
    expect(() => confirm.credentialsText()).toThrow();

    const pending = harness(
      [
        ConfirmationAnswers.registeredPending(membershipAcme, user, { accessToken: ACCESS_1, refreshToken: REFRESH_1 }, NOW_S),
      ],
      { stdin: PASSWORD },
    );
    expect(await pending.run(['signup', '--org-name', 'Acme', '--email', EMAIL, '--password-stdin', '--accept-terms']), pending.err()).toBe(0);
    expect(pending.out()).toMatch(/confirm/i);
    expect(pending.out()).toContain('14 days');

    const pendingLogin = harness([ConfirmationAnswers.loginPending(membershipAcme, user, { accessToken: ACCESS_1, refreshToken: REFRESH_1 }, NOW_S)], {
      stdin: PASSWORD,
    });
    expect(await pendingLogin.run(['login', '--email', EMAIL, '--password-stdin']), pendingLogin.err()).toBe(0);
    expect(pendingLogin.out()).toContain('3 days');

    const closed = harness([ConfirmationAnswers.signupOff()], { stdin: PASSWORD });
    expect(await closed.run(['signup', '--org-name', 'Acme', '--email', EMAIL, '--password-stdin', '--accept-terms'])).toBe(1);
    expect(closed.err()).toContain("sandbox.sirenaffiliates.com doesn't take sign-ups. Its owner turned sign-up off. Ask its owner for an invite, then run siren login.");
    expect(closed.err()).not.toMatch(/not found/i);

    const unconfirmed = harness(
      [ConfirmationAnswers.loginUnconfirmed(EMAIL)],
      { stdin: PASSWORD },
    );
    expect(await unconfirmed.run(['login', '--email', EMAIL, '--password-stdin'])).toBe(1);
    expect(unconfirmed.err()).toMatch(/inbox/i);
    expect(unconfirmed.printed()).not.toContain('confirm-token');

    for (const code of ['no_entitlement', 'entitlement_lapsed', 'trial_ended', 'entitlements_unavailable'] as const) {
      const plan = harness([ConfirmationAnswers.loginNoPlan(code)], { stdin: PASSWORD });
      expect(await plan.run(['login', '--email', EMAIL, '--password-stdin'])).toBe(1);
      expect(plan.err(), code).not.toContain('Raw entitlement text.');
      expect(plan.err(), code).toMatch(code === 'entitlements_unavailable' ? /try again/i : /plan/i);
    }
  });

  it('logs in to a person with one organization and keeps its session', async () => {
    const h = harness([AuthAnswers.oneOrg()], { interactive: true, typed: [EMAIL], secrets: [PASSWORD] });
    expect(await h.run(['login', '--sandbox', '--password']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['POST /auth/login']);
    expect(bodyOf(h.http.requests[0])).toEqual({ email: EMAIL, password: PASSWORD });
    expect(h.secretPrompts).toHaveLength(1);
    expect(h.credentials().sessions[SANDBOX_BASE_URL]).toMatchObject({ orgId: 3, orgName: 'Acme', refreshToken: REFRESH_1 });
    for (const secret of [PASSWORD, ACCESS_1, REFRESH_1]) expect(h.printed()).not.toContain(secret);
  });

  it('picks one of several organizations by slug or id, and keeps no verification token', async () => {
    for (const choice of ['acme-two', '4']) {
      const h = harness([AuthAnswers.severalOrgs(), AuthAnswers.tokens()], { stdin: PASSWORD });
      expect(await h.run(['login', '--sandbox', '--email', EMAIL, '--password-stdin', '--org', choice]), h.err()).toBe(0);
      expect(h.paths()).toEqual(['POST /auth/login', 'POST /auth/select-org']);
      expect(bodyOf(h.http.requests[1])).toEqual({ verificationToken: 'verification-token', orgId: 4 });
      expect(h.credentials().sessions[SANDBOX_BASE_URL]).toMatchObject({ orgId: 4, orgName: 'Acme Two', accessToken: ACCESS_2 });
      expect(h.credentialsText()).not.toContain('verification-token');
    }

    // Login logs in the person: with no --org it starts in the first organization, and each command picks its own.
    const unchosen = harness([AuthAnswers.severalOrgs(), AuthAnswers.tokens(ACCESS_1)], { stdin: PASSWORD });
    expect(await unchosen.run(['login', '--sandbox', '--email', EMAIL, '--password-stdin']), unchosen.err()).toBe(0);
    expect(bodyOf(unchosen.http.requests[1])).toEqual({ verificationToken: 'verification-token', orgId: 3 });
  });

  it('answers a wrong password in its own words, which split what Siren said, and keeps nothing', async () => {
    const h = harness([AuthAnswers.wrongPassword()], { stdin: PASSWORD });
    expect(await h.run(['login', '--email', EMAIL, '--password-stdin'])).toBe(1);
    expect(h.err()).toContain("Siren didn't accept that email and password. Either is wrong, or this account has no password yet.");
    expect(h.printed()).not.toContain(PASSWORD);
    expect(() => h.credentialsText()).toThrow();
  });

  it('keeps --live for a change to a live organization, and needs none for a read', async () => {
    const live = harness([reply(200, [app])], { edition: 'production' });
    live.signedIn({ [BASE]: session({ edition: 'production' }) });
    // A change needs --live. A read needs none since CLI pass 1 (finding 2).
    expect(await live.run(['apps', 'off', KEY, '--base-url', BASE])).toBe(1);
    expect(live.http.requests).toHaveLength(0);
    expect(live.err()).toContain('--live');
    expect(await live.run(['apps', 'list', '--base-url', BASE]), live.err()).toBe(0);
    expect(live.paths()).toEqual(['GET /apps']);
  });

  it('chooses the sandbox unless told otherwise, and reads SIREN_BASE_URL', async () => {
    const plain = harness([reply(200, [app])]);
    plain.signedIn();
    expect(await plain.run(['apps', 'list']), plain.err()).toBe(0);
    expect(plain.http.requests[0]?.url).toBe(`${SANDBOX_BASE_URL}/apps`);

    const local = harness([reply(200, [app])], { env: { SIREN_BASE_URL: BASE } });
    local.signedIn({ [BASE]: session() });
    expect(await local.run(['apps', 'list']), local.err()).toBe(0);
    expect(local.http.requests[0]?.url).toBe(`${BASE}/apps`);
  });

  it('answers exit code 2 for a command line it cannot read, and sends nothing', async () => {
    for (const argv of [
      ['--sandbox', '--live', 'apps', 'list'],
      ['apps', 'list', '--sandbox', '--base-url', BASE],
      ['apps', 'frobnicate'],
      ['apps', 'list', '--colour'],
      ['apps', 'show'],
      ['deploy'],
      ['apps', 'list', '--base-url', 'http://siren.example/siren/v1'],
      ['login', '--email', EMAIL, '--password-stdin', '--base-url', 'http://10.0.0.5/siren/v1'],
    ]) {
      const h = harness([reply(200, [app])], { stdin: PASSWORD });
      h.signedIn();
      expect(await h.run(argv), argv.join(' ')).toBe(2);
      expect(h.http.requests).toHaveLength(0);
      expect(h.err()).not.toBe('');
    }

    const fromEnv = harness([], { stdin: PASSWORD, env: { SIREN_BASE_URL: 'http://siren.example/siren/v1' } });
    expect(await fromEnv.run(['login', '--email', EMAIL, '--password-stdin'])).toBe(2);
    expect(fromEnv.http.requests).toHaveLength(0);
  });

  it('takes plain http only for a Cloud on this machine', async () => {
    for (const base of ['http://localhost:33918/siren/v1', 'http://127.0.0.1:33918/siren/v1', 'http://host.docker.internal:33918/siren/v1']) {
      const h = harness([reply(200, [app])]);
      h.signedIn({ [base]: session() });
      expect(await h.run(['apps', 'list', '--base-url', base]), h.err()).toBe(0);
      expect(h.http.requests[0]?.url).toBe(`${base}/apps`);
    }
  });

  it('says to sign in, and sends nothing, when there is no session', async () => {
    const h = harness([reply(200, [app])]);
    expect(await h.run(['apps', 'list'])).toBe(1);
    expect(h.http.requests).toHaveLength(0);
    expect(h.err()).toContain('siren login');
  });

  it('refreshes an access token that has run out before sending, and keeps the new pair', async () => {
    const h = harness([AuthAnswers.tokens(ACCESS_2, REFRESH_2), reply(200, [app])]);
    const spent = jwt({ type: 'access', userId: 7, orgId: 3, role: 'admin', exp: NOW_S - 10 });
    h.signedIn({ [SANDBOX_BASE_URL]: session({ accessToken: spent, accessExpiresAt: NOW_S - 10 }) });
    expect(await h.run(['apps', 'list']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['POST /auth/refresh', 'GET /apps']);
    expect(bodyOf(h.http.requests[0])).toEqual({ refreshToken: REFRESH_1 });
    expect(bearer(h, 1)).toBe(`Bearer ${ACCESS_2}`);
    expect(h.credentials().sessions[SANDBOX_BASE_URL]).toMatchObject({ accessToken: ACCESS_2, refreshToken: REFRESH_2 });
  });

  it('refreshes once after a 401, and says to sign in again when the refresh is refused', async () => {
    const h = harness([reply(401, { error: { message: 'Authentication required.', context: [] } }), AuthAnswers.tokens(), reply(200, [app])]);
    h.signedIn();
    expect(await h.run(['apps', 'list']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['GET /apps', 'POST /auth/refresh', 'GET /apps']);

    const refused = harness([AuthAnswers.refreshRefused()]);
    refused.signedIn({ [SANDBOX_BASE_URL]: session({ accessExpiresAt: NOW_S - 10 }) });
    expect(await refused.run(['apps', 'list'])).toBe(1);
    expect(refused.paths()).toEqual(['POST /auth/refresh']);
    expect(refused.err()).toContain('siren login');
  });

  it.skipIf(!posix)('refuses a credentials file that anyone but its owner can read', async () => {
    const h = harness([reply(200, [app])]);
    h.signedIn();
    chmodSync(h.credentialsPath, 0o644);
    expect(await h.run(['apps', 'list'])).toBe(1);
    expect(h.http.requests).toHaveLength(0);
    expect(h.err()).toContain('chmod 600');
    expect(h.err()).toContain(h.credentialsPath);
    expect(h.modeOf(h.credentialsPath)).toBe(0o644);
  });

  it('logs out by revoking both tokens, and forgets only this Siren', async () => {
    const h = harness([AuthAnswers.loggedOut()]);
    h.signedIn({ [SANDBOX_BASE_URL]: session(), [BASE]: session({ orgName: 'Local' }) });
    expect(await h.run(['logout']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['POST /auth/logout']);
    expect(bearer(h, 0)).toBe(`Bearer ${ACCESS_1}`);
    expect(bodyOf(h.http.requests[0])).toEqual({ refreshToken: REFRESH_1 });
    expect(Object.keys(h.credentials().sessions)).toEqual([BASE]);

    const live = harness([AuthAnswers.loggedOut()], { edition: 'production' });
    live.signedIn({ [BASE]: session({ edition: 'production' }) });
    expect(await live.run(['logout', '--base-url', BASE]), live.err()).toBe(0);
    expect(live.paths()).toEqual(['POST /auth/logout']);
    expect(live.credentials().sessions).toEqual({});
  });

  it('lists the organizations, marking none, since each command picks its own', async () => {
    const list = harness([AuthAnswers.memberships()]);
    list.signedIn();
    expect(await list.run(['orgs']), list.err()).toBe(0);
    expect(list.paths()).toEqual(['GET /auth/memberships']);
    expect(list.out()).not.toContain('*');
    expect(list.out()).toMatch(/acme\s+Acme\s+admin/);
    expect(list.out()).toContain('acme-two');
  });

  it('lists every command for --help and prints the version for --version', async () => {
    const help = harness([]);
    expect(await help.run(['--help'])).toBe(0);
    for (const command of COMMANDS) expect(help.out()).toContain(command);

    const version = harness([]);
    expect(await version.run(['--version'])).toBe(0);
    expect(version.out().trim()).toBe(CLI_VERSION);
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    expect(CLI_VERSION).toBe(pkg.version);
  });
});

describe('apps-cli: siren apps init, apply and the app key', () => {
  it('writes an app file and keeps env files out of git, and never overwrites one', async () => {
    const h = harness([]);
    expect(await h.run(['apps', 'init', '--key', KEY, '--name', 'Acme']), h.err()).toBe(0);
    expect(h.file('siren.app.json')).toContain(`"${KEY}"`);
    // The env files by name since CLI pass 1 (finding 5), so a committed .env.example stays in git.
    expect(h.file('.gitignore').split('\n')).toEqual(expect.arrayContaining(['.env.sandbox', '.env.live', '.env.*.tmp']));
    expect(h.http.requests).toHaveLength(0);

    h.write('siren.app.json', '{"mine": true}');
    expect(await h.run(['apps', 'init', '--key', KEY, '--name', 'Acme'])).toBe(1);
    expect(h.file('siren.app.json')).toBe('{"mine": true}');
  });

  it('declares the app on the first apply, writes its key and secret to .env.sandbox, and prints neither', async () => {
    const h = harness([appMissing(), AppAnswers.scopes(), reply(201, { ...app, rawKey: RAW_KEY, signingSecret: SIGNING_SECRET })], { env: appEnv });
    h.signedIn();
    h.write('siren.app.json', exampleFile);
    expect(await h.run(['apps', 'apply', '--yes']), h.err()).toBe(0);

    // The file names event scopes the new app does not hold yet, so apply checks them against Siren's list (CLI pass 2, finding 5).
    expect(h.paths()).toEqual([`GET /apps/${KEY}`, 'GET /apps/scopes', `PUT /apps/${KEY}`]);
    expect(bearer(h, 2)).toBe(`Bearer ${ACCESS_1}`);
    expect(bodyOf(h.http.requests[2])).toMatchObject({ name: 'Acme', url: 'https://acme.example/siren' });
    expect(h.file('.env.sandbox').split('\n')).toEqual(
      expect.arrayContaining([`SIREN_BASE_URL=${SANDBOX_BASE_URL}`, `SIREN_API_KEY=${RAW_KEY}`, `SIREN_SIGNING_SECRET=${SIGNING_SECRET}`]),
    );
    if (posix) expect(h.modeOf(join(h.cwd, '.env.sandbox'))).toBe(0o600);
    expect(h.printed()).not.toContain(RAW_KEY);
    expect(h.printed()).not.toContain(SIGNING_SECRET);
    expect(h.out()).toContain(RAW_KEY.slice(0, 16));
    expect(h.out()).toContain('.env.sandbox');
    expect(h.out()).toContain('app:12');
    expect(h.out()).toContain('SIREN_APP_URL');
    // Review round 2, C2-15 (Source 16956): the plan shows the whole address Siren sends to, path and all.
    expect(h.out()).toContain(`sends its requests to ${appEnv.SIREN_APP_URL}`);
    expect(h.credentials().sessions[SANDBOX_BASE_URL]?.envFiles).toEqual({ [KEY]: join(h.cwd, '.env.sandbox') });
  });

  it('says once, before sending, that a Siren elsewhere cannot reach an app on localhost (every-command run, round 2, B33)', async () => {
    const NOTE =
      "siren: The app's url is on this machine's own address, which sandbox.sirenaffiliates.com cannot reach, since it runs elsewhere. " +
      'siren listen brings its requests here, or give the app an https url that reaches this machine.\n';
    for (const url of ['http://localhost:8787', 'http://127.0.0.1:8787/siren', 'http://localhost']) {
      const h = harness([appMissing(), reply(201, { ...app, rawKey: RAW_KEY, signingSecret: SIGNING_SECRET })], { env: { SIREN_APP_URL: url } });
      h.signedIn();
      h.write('siren.app.json', exampleFile);
      expect(await h.run(['apps', 'apply', '--yes']), h.err()).toBe(0);
      // Review round 2, C2-17 (Source 16956): through a pipe the Next steps and tips follow the note on standard error.
      expect(h.err().startsWith(NOTE), h.err()).toBe(true);
      expect(h.err().split('cannot reach').length, url).toBe(2);
      // A new app's plan shows the address's scheme and host since CLI pass 1 (finding 6), and nothing after them.
      expect(h.printed().replaceAll(new URL(url).origin, ''), url).not.toContain(url);
    }
    for (const url of ['https://acme.example/siren', 'http://host.docker.internal:8787', 'https://localhost.acme.example']) {
      const h = harness([appMissing(), reply(201, { ...app, rawKey: RAW_KEY, signingSecret: SIGNING_SECRET })], { env: { SIREN_APP_URL: url } });
      h.signedIn();
      h.write('siren.app.json', exampleFile);
      expect(await h.run(['apps', 'apply', '--yes']), h.err()).toBe(0);
      expect(h.err(), url).not.toContain('cannot reach');
    }
  });

  it('says a Siren in a container on this machine cannot reach localhost, and names host.docker.internal', async () => {
    const LOCAL = 'http://localhost:8080/siren/v1';
    const h = harness([appMissing(), reply(201, { ...app, rawKey: RAW_KEY, signingSecret: SIGNING_SECRET })], { env: { SIREN_APP_URL: 'http://localhost:8787', SIREN_BASE_URL: LOCAL } });
    h.signedIn({ [LOCAL]: session({ baseUrl: LOCAL }) });
    h.write('siren.app.json', exampleFile);
    expect(await h.run(['apps', 'apply', '--yes']), h.err()).toBe(0);
    expect(h.err()).toContain('which a Siren running in a container cannot reach. Use host.docker.internal in its place');
  });

  it('leaves the env file as it is when a later apply answers no secret, and says when this machine holds no key', async () => {
    const h = harness([appBefore(), AppAnswers.scopes(), reply(200, app), appBefore(), AppAnswers.scopes(), reply(200, app)], { env: appEnv });
    h.signedIn();
    h.write('siren.app.json', exampleFile);
    h.write('.env.sandbox', `PORT=8787\nSIREN_API_KEY=${RAW_KEY}\n`);
    expect(await h.run(['apps', 'apply', 'siren.app.json', '--yes']), h.err()).toBe(0);
    expect(h.paths()).toEqual([`GET /apps/${KEY}`, 'GET /apps/scopes', `PUT /apps/${KEY}`]);
    expect(h.file('.env.sandbox')).toBe(`PORT=8787\nSIREN_API_KEY=${RAW_KEY}\n`);
    expect(h.printed()).not.toContain('siren apps rotate-key');

    h.write('.env.sandbox', 'PORT=8787\n');
    expect(await h.run(['apps', 'apply', '--yes']), h.err()).toBe(0);
    expect(h.paths()).toEqual([`GET /apps/${KEY}`, 'GET /apps/scopes', `PUT /apps/${KEY}`, `GET /apps/${KEY}`, 'GET /apps/scopes', `PUT /apps/${KEY}`]);
    expect(h.file('.env.sandbox')).toBe('PORT=8787\n');
    expect(h.printed().replace(/\n  /g, " ")).toContain(`siren apps rotate-key ${KEY}`);
  });

  // A sandbox applies an app with no url for siren listen (test/cli-listen.test.ts), so the live one shows the problem.
  it('prints each problem in the app file with its line, and sends nothing', async () => {
    const h = harness([reply(200, app)], { edition: 'production' });
    h.signedIn({ [LIVE_BASE_URL]: session({ edition: 'production' }) });
    h.write('siren.app.json', exampleFile);
    expect(await h.run(['apps', 'apply', '--live'])).toBe(1);
    expect(h.http.requests).toHaveLength(0);
    expect(h.err()).toContain('SIREN_APP_URL');
    expect(h.err()).toMatch(/siren\.app\.json:9\b/);
  });

  // The orchestrator's ruling in the slice 8 fix round (AP-A904): Siren issues an app's key and
  // secret once, so a declare that succeeds while the env file cannot be written loses the pair.
  // apply checks the env path before sending, and this case expects the refusal with nothing sent.
  it('refuses before sending when the env file cannot be written as a regular file, and prints no key', async () => {
    const h = harness([reply(201, { ...app, rawKey: RAW_KEY, signingSecret: SIGNING_SECRET })], { env: appEnv });
    h.signedIn();
    h.write('siren.app.json', exampleFile);
    mkdirSync(join(h.cwd, '.env.sandbox'));
    expect(await h.run(['apps', 'apply'])).toBe(1);
    expect(h.http.requests).toHaveLength(0);
    expect(h.err()).toMatch(/not a regular file/);
    expect(h.printed()).not.toContain(RAW_KEY);
    expect(h.printed()).not.toContain(SIGNING_SECRET);
  });

  // Slice C6 item 5: the key and the secret rotate apart, each into its own line of the same file.
  it('rotates the key and then the secret into the env file apply wrote, each replacing only its own line, never in the working folder', async () => {
    const h = harness([reply(200, { ...app, rawKey: RAW_KEY_2 }), reply(200, { ...app, signingSecret: SIGNING_SECRET_2 })]);
    const envFile = join(h.cwd, 'acme', '.env.sandbox');
    mkdirSync(join(h.cwd, 'acme'));
    h.signedIn({ [SANDBOX_BASE_URL]: session({ envFiles: { [KEY]: envFile } }) });
    h.write('acme/.env.sandbox', `PORT=8787\nSIREN_BASE_URL=${SANDBOX_BASE_URL}\nSIREN_API_KEY=${RAW_KEY}\nSIREN_SIGNING_SECRET=${SIGNING_SECRET}\n`);
    expect(await h.run(['apps', 'rotate-key', KEY, '--yes']), h.err()).toBe(0);
    expect(h.file('acme/.env.sandbox')).toBe(
      `PORT=8787\nSIREN_BASE_URL=${SANDBOX_BASE_URL}\nSIREN_API_KEY=${RAW_KEY_2}\nSIREN_SIGNING_SECRET=${SIGNING_SECRET}\n`,
    );
    expect(await h.run(['apps', 'rotate-secret', KEY, '--yes']), h.err()).toBe(0);
    expect(h.paths()).toEqual([`POST /apps/${KEY}/key/rotate`, `POST /apps/${KEY}/secret/rotate`]);
    expect(h.file('acme/.env.sandbox')).toBe(
      `PORT=8787\nSIREN_BASE_URL=${SANDBOX_BASE_URL}\nSIREN_API_KEY=${RAW_KEY_2}\nSIREN_SIGNING_SECRET=${SIGNING_SECRET_2}\n`,
    );
    expect(() => h.file('.env.sandbox')).toThrow();
    expect(h.out()).toContain(`  Key   ${RAW_KEY_2.slice(0, 16)}… in acme/.env.sandbox\n`);
    expect(h.printed()).not.toContain(RAW_KEY_2);
    expect(h.printed()).not.toContain(SIGNING_SECRET_2);
  });

  // The orchestrator's ruling after the fix round's re-review (AP-A906): rotate stops before sending
  // when the env file holds another Siren's key, as apply does, where it used to replace that key.
  it('refuses to rotate before sending when it does not know where the key lives, or when the env file holds another Siren\'s key', async () => {
    const unknown = harness([reply(200, { ...app, rawKey: RAW_KEY_2, signingSecret: SIGNING_SECRET_2 })]);
    unknown.signedIn();
    expect(await unknown.run(['apps', 'rotate-key', KEY, '--yes'])).toBe(1);
    // Every-command run, B5: it reads the app, so an app Siren lacks reads as that, and rotates nothing.
    expect(unknown.paths()).toEqual([`GET /apps/${KEY}`]);
    expect(unknown.err()).toContain('--app-file');

    const held = `SIREN_BASE_URL=http://localhost:33918/siren/v1\nSIREN_API_KEY=${RAW_KEY}\nSIREN_SIGNING_SECRET=${SIGNING_SECRET}\n`;
    const other = harness([reply(200, { ...app, rawKey: RAW_KEY_2, signingSecret: SIGNING_SECRET_2 })]);
    other.signedIn();
    other.write('siren.app.json', exampleFile);
    other.write('.env.sandbox', held);
    expect(await other.run(['apps', 'rotate-key', KEY, '--yes', '--app-file', 'siren.app.json'])).toBe(1);
    expect(other.http.requests).toHaveLength(0);
    expect(other.file('.env.sandbox')).toBe(held);
    expect(other.err()).toContain('holds a key for another Siren, localhost:33918.');

    const named = harness([reply(200, { ...app, rawKey: RAW_KEY_2, signingSecret: SIGNING_SECRET_2 })]);
    named.signedIn();
    named.write('siren.app.json', exampleFile);
    named.write('.env.sandbox', `SIREN_BASE_URL=${SANDBOX_BASE_URL}\nSIREN_API_KEY=${RAW_KEY}\nSIREN_SIGNING_SECRET=${SIGNING_SECRET}\n`);
    expect(await named.run(['apps', 'rotate-key', KEY, '--yes', '--app-file', 'siren.app.json']), named.err()).toBe(0);
    expect(named.file('.env.sandbox')).toContain(`SIREN_API_KEY=${RAW_KEY_2}`);
    expect(named.credentials().sessions[SANDBOX_BASE_URL]?.envFiles).toEqual({ [KEY]: join(named.cwd, '.env.sandbox') });
  });

  it('turns an app on and off, lists the apps and shows one', async () => {
    const h = harness([
      // Review round 3, C3-7: off reads the app first, to say what waits on it.
      reply(200, app),
      reply(200, { ...app, status: 'inactive' }),
      reply(200, app),
      reply(200, [app]),
      reply(200, app),
      reply(200, [app]),
    ]);
    h.signedIn();
    expect(await h.run(['apps', 'off', KEY]), h.err()).toBe(0);
    expect(await h.run(['apps', 'on', KEY]), h.err()).toBe(0);
    expect(await h.run(['apps', 'list']), h.err()).toBe(0);
    expect(await h.run(['apps', 'show', KEY]), h.err()).toBe(0);
    const before = h.out().length;
    expect(await h.run(['apps', 'list', '--json']), h.err()).toBe(0);

    expect(h.paths()).toEqual([`GET /apps/${KEY}`, `POST /apps/${KEY}/status`, `POST /apps/${KEY}/status`, 'GET /apps', `GET /apps/${KEY}`, 'GET /apps']);
    expect(bodyOf(h.http.requests[1])).toEqual({ status: 'inactive' });
    expect(bodyOf(h.http.requests[2])).toEqual({ status: 'active' });
    expect(h.out()).toContain(KEY);
    expect(h.out()).toContain('app:11');
    // Review round 2, C2-11 (Source 16956): Siren's record, with each time as ISO 8601 and its offset.
    expect(JSON.parse(h.out().slice(before))).toEqual({ items: [withIsoTimes(app)] });
  });

  it('deletes only with --yes, and explains an app that records still use', async () => {
    const h = harness([
      reply(200, { success: true }),
      AppAnswers.inUse(),
      reply(200, app),
    ]);
    h.signedIn();
    expect(await h.run(['apps', 'delete', KEY])).toBe(1);
    expect(h.http.requests).toHaveLength(0);
    expect(h.err()).toContain('--yes');

    expect(await h.run(['apps', 'delete', KEY, '--yes']), h.err()).toBe(0);
    expect(await h.run(['apps', 'delete', KEY, '--yes'])).toBe(1);
    expect(h.paths()).toEqual([`DELETE /apps/${KEY}`, `DELETE /apps/${KEY}`, `GET /apps/${KEY}`]);
    expect(h.err()).toContain('app:12');
    expect(h.err()).toContain('siren apps off');

    const asking = harness([AppAnswers.inUseWithOpenAsks(2)]);
    asking.signedIn();
    expect(await asking.run(['apps', 'delete', KEY, '--yes'])).toBe(1);
    expect(asking.err()).toContain(`siren apps requests --app ${KEY}`);
    expect(asking.err()).not.toContain('siren apps off');
  });
});

describe('apps-cli: siren apps requests, answer and resend', () => {
  // The idPrefix lookup that shows a short id finds the request (CLI pass 3, must-fix 1). A command that prints ids makes it once.
  const found = () => reply(200, { requests: [row], total: 1 });
  const LOOKUP = 'GET /apps/requests';

  it('lists the latest requests, for one app or those that need attention', async () => {
    const other = { ...row, id: 'apr_0123456789abcdef0123456789abcdef', appId: 9, status: 'delivered' };
    // The plain list reads the latest requests, then those that need attention (demo fix 2).
    const none = () => reply(200, { requests: [] });
    // Review round 7: an open ask Siren sent is read whole, since only its sends say whether it waits on the app.
    const whole = () => reply(200, { ...row, data: {}, answer: null, answeredByUser: null, attempts: [] });
    const h = harness([
      reply(200, [app]),
      reply(200, { requests: [row, other] }),
      none(),
      found(),
      whole(),
      reply(200, [app]),
      // Siren keeps the list to the app with appId.
      reply(200, { requests: [row] }),
      none(),
      found(),
      whole(),
      reply(200, [app]),
      none(),
    ]);
    h.signedIn();
    expect(await h.run(['apps', 'requests']), h.err()).toBe(0);
    expect(h.out()).toContain(REQUEST.slice(4, 12));
    expect(h.out()).toContain(other.id.slice(4, 12));

    const before = h.out().length;
    expect(await h.run(['apps', 'requests', '--app', KEY]), h.err()).toBe(0);
    expect(h.out().slice(before)).toContain(REQUEST.slice(4, 12));
    expect(h.out().slice(before)).not.toContain(other.id.slice(4, 12));

    expect(await h.run(['apps', 'requests', '--attention']), h.err()).toBe(0);
    const read = `GET /apps/requests/${REQUEST}`;
    expect(h.paths()).toEqual(['GET /apps', 'GET /apps/requests', 'GET /apps/requests', LOOKUP, read, 'GET /apps', 'GET /apps/requests', 'GET /apps/requests', LOOKUP, read, 'GET /apps', 'GET /apps/requests']);
    expect(new URL(h.http.requests[11]!.url).searchParams.get('status')).toBe('needs_attention');
  });

  it('shows one request: the data Siren sent, each send, and what the app answered', async () => {
    const delivery = (eventId: string, httpStatusCode: number, responseBody: string) => ({
      id: httpStatusCode,
      webhookSubscriptionId: 31,
      eventType: 'app.request',
      eventId,
      payload: { version: 1, id: eventId.split('.')[0], data: { payoutId: 88, amount: 2500, currency: 'USD' } },
      status: httpStatusCode === 200 ? 'delivered' : 'failed',
      attemptCount: 1,
      httpStatusCode,
      responseBody,
      errorMessage: null,
      nextRetryAt: null,
      deliveredAt: null,
      dateCreated: '2026-11-17 09:14:03',
      dateModified: '2026-11-17 09:14:04',
    });
    const h = harness([
      reply(200, { ...row, sendCount: 2, data: { payoutId: 88, amount: 2500, currency: 'USD' }, answer: null, answeredByUser: null }),
      reply(200, [app]),
      reply(200, [
        delivery(`${REQUEST}.1`, 500, 'upstream timeout'),
        delivery(`${REQUEST}.2`, 200, '{"received":true}'),
        delivery('apr_0123456789abcdef0123456789abcdef.1', 200, 'someone else'),
      ]),
      found(),
    ]);
    h.signedIn();
    expect(await h.run(['apps', 'requests', REQUEST]), h.err()).toBe(0);
    expect(h.paths()).toEqual([`GET /apps/requests/${REQUEST}`, 'GET /apps', `GET /apps/${KEY}/deliveries`, LOOKUP]);
    expect(h.out()).toMatch(/\n1\tfailed\t500\tupstream timeout\n/);
    expect(h.out()).toContain('upstream timeout');
    expect(h.out()).toContain('{"received":true}');
    expect(h.out()).toContain('  payoutId  88');
    expect(h.out()).not.toContain('someone else');
  });

  it('follows the requests, printing each change once, until Ctrl-C, which exits 130', async () => {
    const h = harness(
      [reply(200, [app]), ...[row, row, { ...row, status: 'answered' }].flatMap((polled, at) => [reply(200, { requests: [polled] }), reply(200, { requests: [] }), ...(at === 0 ? [found()] : [])])],
      { onSleep: (count, abort) => count === 3 && abort() },
    );
    h.signedIn();
    expect(await h.run(['apps', 'requests', '--follow']), h.err()).toBe(130);
    // The apps once, then each poll reads the latest requests and those that need attention (demo fix 2). The first row brings one lookup.
    expect(h.http.requests).toHaveLength(8);
    const lines = h.out().split('\n').filter((line) => line.includes(REQUEST.slice(4, 12)));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('waiting');
    expect(lines[1]).toContain('answered');
  });

  it('posts an answer with the session, from --body or --file, and says when Siren already had it', async () => {
    const h = harness([reply(200, { status: 'accepted' }), found(), reply(200, { status: 'accepted', duplicate: true }), found()]);
    h.signedIn();
    expect(await h.run(['apps', 'answer', REQUEST, '--body', '{"outcome":"paid","reference":"acme-88"}']), h.err()).toBe(0);
    h.write('answer.json', '{"outcome":"paid","reference":"acme-88"}');
    expect(await h.run(['apps', 'answer', REQUEST, '--file', 'answer.json']), h.err()).toBe(0);

    // Review round 14, R14-1: a duplicate answer reads the request again, to tell an applied answer from a held one.
    expect(h.paths()).toEqual([`POST /apps/requests/${REQUEST}/answer`, LOOKUP, `POST /apps/requests/${REQUEST}/answer`, LOOKUP, `GET /apps/requests/${REQUEST}`]);
    expect(bearer(h, 0)).toBe(`Bearer ${ACCESS_1}`);
    expect(bodyOf(h.http.requests[2])).toEqual({ outcome: 'paid', reference: 'acme-88' });
    expect(h.out()).toContain(`Answered ${REQUEST.slice(4, 12)}`);
    expect(h.out()).toMatch(/already/i);
  });

  it("refuses an answer it cannot read before sending, and prints Siren's refusal", async () => {
    for (const argv of [
      ['apps', 'answer', REQUEST, '--body', '{outcome: paid}'],
      ['apps', 'answer', REQUEST, '--body', '["paid"]'],
      ['apps', 'answer', REQUEST],
      ['apps', 'answer', 'apr_1', '--json', '{"outcome":"paid"}'],
    ]) {
      const h = harness([reply(200, { status: 'accepted' })]);
      h.signedIn();
      expect(await h.run(argv), argv.join(' ')).not.toBe(0);
      expect(h.http.requests).toHaveLength(0);
    }

    const late = harness([AppAnswers.alreadyAnswered()]);
    late.signedIn();
    expect(await late.run(['apps', 'answer', REQUEST, '--body', '{"outcome":"failed"}'])).toBe(1);
    expect(late.err()).toContain('This request already has a different answer, and the first answer stands.');
  });

  it("says a person may answer only a request that needs attention, and where to see those, when Siren refuses a hand answer", async () => {
    const early = harness([AppAnswers.notNeedingAttention()]);
    early.signedIn();
    expect(await early.run(['apps', 'answer', REQUEST, '--body', '{"outcome":"paid"}'])).toBe(1);
    expect(early.paths()).toEqual([`POST /apps/requests/${REQUEST}/answer`]);
    expect(early.err()).toBe(
      "siren: This request doesn't need an answer. A person may answer only a request that needs attention. The app may still answer this one. " +
        'Run siren apps requests --attention to list the ones that do.\n',
    );
  });

  it("prints Siren's message and its code for a refusal whose code the SDK does not know, and exits 1", async () => {
    const h = harness([AppAnswers.unknownRefusal()]);
    h.signedIn();
    expect(await h.run(['apps', 'answer', REQUEST, '--body', '{"outcome":"paid"}'])).toBe(1);
    expect(h.err()).toBe(
      `siren: Siren refused the answer. Siren refused this answer for a reason this SDK does not know. Siren's code: made_up_refusal_code. Run siren apps requests ${REQUEST} to see where it stands.\n`,
    );
  });

  it('sends a request again', async () => {
    const h = harness([reply(200, { ...row, sendCount: 2 }), found()]);
    h.signedIn();
    expect(await h.run(['apps', 'resend', REQUEST]), h.err()).toBe(0);
    expect(h.paths()).toEqual([`POST /apps/requests/${REQUEST}/resend`, LOOKUP]);
    expect(h.out()).toContain(`Sent ${REQUEST.slice(4, 12)} again`);
  });
});
