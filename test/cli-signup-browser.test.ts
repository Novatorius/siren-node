import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { CliIo } from '../src/cli/io';
import { QUIET_ZONE, qrCode } from '../src/cli/qr';
import { runCli } from '../src/cli/run';
import { signupPage } from '../src/cli/session-auth';
import { SANDBOX_BASE_URL } from '../src/http';
import { ACCESS_1, AuthAnswers, EMAIL, PASSWORD, REFRESH_1, harness, membershipAcme, user } from './cli-fakes';
import { reply } from './http-fakes';
import { BASE } from './record-fakes';
import { fakeScreen } from './cli-screen-fake';

/*
 * `siren signup` on a live Siren, after Siren put a browser check on its
 * sign-up (Alex, 2026-12-12: "change how the cli works so that it can do
 * the login but use the browser", and "needs to be doable browserless too
 * though! (eg when sshing into a machine that doesn't have a browser but
 * you have a phone)").
 *
 * The account is made in the browser, where the check runs. The tool asks
 * Siren for a device code (RFC 8628), sends the person to the approval page
 * with `signup=1`, and polls. It asks for no password and sends none, and
 * what it keeps is the session an approved code gives, in credentials.json
 * as every sign-in keeps it.
 */

const DEVICE_CODE = 'd'.repeat(64);
const USER_CODE = 'BCDF-GHJK';
const ENTRY = 'https://example.invalid/cli';
const PAGE = `${ENTRY}?code=${USER_CODE}`;
const SIGNUP_PAGE = `${PAGE}&signup=1`;
const LIVE = ['--base-url', BASE, '--live'];

const code = (over: Record<string, unknown> = {}) =>
  reply(200, { device_code: DEVICE_CODE, user_code: USER_CODE, verification_uri: ENTRY, verification_uri_complete: PAGE, expires_in: 600, interval: 5, ...over });
const refused = (name: string, interval?: number) => reply(400, { error: { message: `Siren says ${name}.`, code: name, context: interval === undefined ? {} : { interval } } });
const approved = (over: Record<string, unknown> = {}) => reply(200, { accessToken: ACCESS_1, refreshToken: REFRESH_1, user, memberships: [membershipAcme], ...over });
const live = { edition: 'production', interactive: true } as const;

/** Every secret a sign-up could leak: the device code, both tokens and the password. */
const SECRETS = [DEVICE_CODE, ACCESS_1, REFRESH_1, PASSWORD];

describe('cli signup in the browser: a live Siren', () => {
  it('asks Siren for a code, opens the sign-up page, and keeps the session an approval gives, with no password asked or sent', async () => {
    const h = harness([code(), refused('authorization_pending', 5), approved()], live);
    expect(await h.run(['signup', ...LIVE]), h.err()).toBe(0);

    expect(h.paths()).toEqual(['POST /auth/cli/code', 'POST /auth/cli/token', 'POST /auth/cli/token']);
    expect(h.paths()).not.toContain('POST /auth/register-org');
    expect(h.opened).toEqual([SIGNUP_PAGE]);
    expect(h.prompts).toEqual([]);
    expect(h.secretPrompts).toEqual([]);
    expect(h.err()).toContain('example.invalid is a live Siren, so sign-up happens in your browser. You type no password here.');
    expect(h.err()).toContain('Your browser is open. Create your account there, then approve the code.');
    expect(h.err()).toContain(`Code: ${USER_CODE}`);
    expect(h.err()).toContain(`Link: ${SIGNUP_PAGE}`);
    expect(h.out()).toContain(`Logged in as ${EMAIL} · 1 organization\n`);

    const kept = h.credentials().sessions[BASE];
    expect(kept?.accessToken).toBe(ACCESS_1);
    expect(kept?.refreshToken).toBe(REFRESH_1);
    expect(kept?.edition).toBe('production');
    expect(h.modeOf(h.credentialsPath)).toBe(0o600);
  });

  it('prints no token, no device code and no password, and sends the device code only to the token route', async () => {
    const h = harness([code(), approved()], live);
    expect(await h.run(['signup', ...LIVE, '--verbose']), h.err()).toBe(0);
    for (const secret of SECRETS) expect(h.printed()).not.toContain(secret);
    const withDeviceCode = h.http.requests.filter((request) => String(request.body ?? '').includes(DEVICE_CODE) || request.url.includes(DEVICE_CODE));
    expect(withDeviceCode.map((request) => new URL(request.url).pathname)).toEqual(['/siren/v1/auth/cli/token']);
    expect(h.opened.join(' ')).not.toContain(DEVICE_CODE);
  });

  it('still needs --live, and sends nothing without it', async () => {
    const h = harness([code(), approved()], live);
    expect(await h.run(['signup', '--base-url', BASE])).toBe(1);
    expect(h.err()).toContain('example.invalid is a live Siren.');
    expect(h.paths()).toEqual([]);
    expect(h.opened).toEqual([]);
  });

  it('refuses --password-stdin before anything is sent, since no password is typed here', async () => {
    const h = harness([code(), approved()], { ...live, stdin: PASSWORD });
    expect(await h.run(['signup', ...LIVE, '--org-name', 'Acme', '--email', EMAIL, '--password-stdin', '--accept-terms'])).toBe(2);
    expect(h.err()).toContain('happens in your browser, and you type no password here. Run it again without --password-stdin.');
    expect(h.paths()).toEqual([]);
    expect(h.opened).toEqual([]);
    expect(existsSync(h.credentialsPath)).toBe(false);
  });

  it('says which flags it did not send, and sends none of their values', async () => {
    const h = harness([code(), approved()], live);
    expect(await h.run(['signup', ...LIVE, '--org-name', 'Acme Secret Name', '--email', EMAIL, '--accept-terms']), h.err()).toBe(0);
    expect(h.err()).toContain('--org-name, --email, --accept-terms were not sent.');
    for (const request of h.http.requests) {
      expect(String(request.body ?? '')).not.toContain('Acme Secret Name');
      expect(String(request.body ?? '')).not.toContain(EMAIL);
      expect(request.url).not.toContain('Acme');
    }
    expect(h.opened).toEqual([SIGNUP_PAGE]);
  });

  it('with no terminal, or in CI, sends nothing and names SIREN_TOKEN', async () => {
    const piped = harness([code(), approved()], { edition: 'production' });
    expect(await piped.run(['signup', ...LIVE, '--org-name', 'Acme', '--email', EMAIL, '--accept-terms'])).toBe(2);
    expect(piped.err()).toContain('there is no terminal here to show its link in');
    expect(piped.err()).toContain('SIREN_TOKEN');
    expect(piped.paths()).toEqual([]);

    const ci = harness([code(), approved()], { ...live, env: { CI: 'true' } });
    expect(await ci.run(['signup', ...LIVE])).toBe(2);
    expect(ci.err()).toContain('SIREN_TOKEN');
    expect(ci.paths()).toEqual([]);
    expect(ci.opened).toEqual([]);
  });

  it('says so in one line when the Siren has no browser sign-up', async () => {
    const h = harness([reply(404, {})], live);
    expect(await h.run(['signup', ...LIVE])).toBe(1);
    expect(h.err()).toContain('example.invalid has no browser sign-up.');
    expect(h.paths()).toEqual(['POST /auth/cli/code']);
    expect(h.secretPrompts).toEqual([]);
    expect(existsSync(h.credentialsPath)).toBe(false);
  });
});

describe('cli signup in the browser: a code that is wrong, used, refused or never approved leaves the tool signed out', () => {
  it.each([
    ['invalid_grant', 'Siren no longer knows this code. It was used or replaced, so nothing was kept.'],
    ['access_denied', 'The sign-in was denied in the browser. Nothing was kept.'],
    ['expired_token', 'The code expired before anyone approved it. A code lasts a few minutes, so nothing was kept.'],
  ])('%s', async (name, line) => {
    const h = harness([code(), refused('authorization_pending', 5), refused(name), approved()], live);
    expect(await h.run(['signup', ...LIVE])).toBe(1);
    expect(h.err()).toContain(line);
    expect(h.err()).toContain(`siren signup --base-url ${BASE} --live`);
    // The poll stopped at the refusal: the approval queued after it was never asked for.
    expect(h.paths()).toEqual(['POST /auth/cli/code', 'POST /auth/cli/token', 'POST /auth/cli/token']);
    expect(existsSync(h.credentialsPath)).toBe(false);
    for (const secret of SECRETS) expect(h.printed()).not.toContain(secret);
  });

  it('a code nobody approves gives no session, however long the tool waits', async () => {
    let now = 0;
    const h = harness([code(), ...Array.from({ length: 200 }, () => refused('authorization_pending', 5))], live);
    const io: CliIo = { ...h.io, now: () => 1_000_000 + now, sleep: async (ms) => void (now += ms) };
    expect(await runCli(['signup', ...LIVE], io)).toBe(1);
    expect(h.err()).toContain('The code expired before anyone approved it.');
    expect(existsSync(h.credentialsPath)).toBe(false);
  });

  it('an approval with no tokens in it keeps nothing', async () => {
    const h = harness([code(), reply(200, { user, memberships: [membershipAcme] })], live);
    expect(await h.run(['signup', ...LIVE])).toBe(1);
    expect(existsSync(h.credentialsPath)).toBe(false);
  });

  it('Ctrl-C while it waits keeps nothing, and names the command to run again', async () => {
    const h = harness([code(), refused('authorization_pending', 5), approved()], { ...live, onSleep: (count, abort) => void (count === 2 && abort()) });
    expect(await h.run(['signup', ...LIVE])).not.toBe(0);
    expect(h.err()).toContain('Stopped waiting for approval.');
    expect(h.err()).toContain(`Run siren signup --base-url ${BASE} --live again when you are ready.`);
    expect(existsSync(h.credentialsPath)).toBe(false);
  });
});

describe('cli signup in the browser: the page it opens', () => {
  it('adds only signup=1 to the page Siren named', () => {
    expect(signupPage(PAGE)).toBe(SIGNUP_PAGE);
    expect(signupPage(`${PAGE}&signup=0`)).toBe(SIGNUP_PAGE);
    expect(new URL(signupPage(PAGE)).origin).toBe(new URL(PAGE).origin);
    expect(new URL(signupPage(PAGE)).pathname).toBe('/cli');
  });

  it('opens and prints no page on another host, and stops before polling', async () => {
    const h = harness([code({ verification_uri_complete: `https://phish.example/cli?code=${USER_CODE}`, verification_uri: 'https://phish.example/cli' }), approved()], live);
    expect(await h.run(['signup', ...LIVE])).toBe(1);
    expect(h.opened).toEqual([]);
    expect(h.paths()).toEqual(['POST /auth/cli/code']);
    expect(h.err()).toContain('phish.example');
    expect(h.err()).not.toContain('Link:');
    expect(existsSync(h.credentialsPath)).toBe(false);
  });

  it('prints no short page that is on another host than the approval page it opens', async () => {
    const h = harness([code({ verification_uri: 'https://phish.example/cli' }), approved()], { ...live, opens: false });
    expect(await h.run(['signup', ...LIVE]), h.err()).toBe(0);
    expect(h.err()).not.toContain('phish.example');
    expect(h.err()).toContain(`Link: ${SIGNUP_PAGE}`);
  });
});

describe('cli sign-in with no browser on this machine: the person finishes on a phone', () => {
  /** A terminal on standard error, with color, 100 columns wide. */
  const terminal = (h: ReturnType<typeof harness>): CliIo => ({ ...h.io, stderrTty: true, env: { TERM: 'xterm-256color' } });

  /** The modules of the QR code printed in `text`, read back from its half-block lines. */
  function scanned(text: string): boolean[][] {
    const lines = text
      .split('\n')
      .filter((line) => line.startsWith('\u001b[38;5;16m\u001b[48;5;231m'))
      .map((line) => [...line.replace(/\u001b\[[0-9;]*m/g, '')]);
    const size = (lines[0]?.length ?? 0) - QUIET_ZONE * 2;
    return Array.from({ length: size }, (_row, y) =>
      Array.from({ length: size }, (_column, x) => {
        const character = lines[Math.floor((y + QUIET_ZONE) / 2)]?.[x + QUIET_ZONE];
        return (y + QUIET_ZONE) % 2 === 0 ? character === '█' || character === '▀' : character === '█' || character === '▄';
      }),
    );
  }

  it('signup prints the code, the link, the short page and a QR code of the link when the browser did not open, then polls', async () => {
    const h = harness([code(), refused('authorization_pending', 5), approved()], { ...live, opens: false });
    expect(await runCli(['signup', ...LIVE], terminal(h)), h.err()).toBe(0);
    const err = h.err();
    expect(err).toContain('Open the link in your browser, create your account there, then approve the code.');
    expect(err).toContain(USER_CODE);
    expect(err).toContain(`Link: ${SIGNUP_PAGE}`);
    expect(err).toContain(`On your phone, scan this, or go to ${ENTRY} and type the code:`);
    expect(scanned(err)).toEqual(qrCode(SIGNUP_PAGE));
    expect(h.paths()).toEqual(['POST /auth/cli/code', 'POST /auth/cli/token', 'POST /auth/cli/token']);
    expect(h.credentials().sessions[BASE]?.accessToken).toBe(ACCESS_1);
    for (const secret of SECRETS) expect(h.printed()).not.toContain(secret);
  });

  it('login prints the same for its own link', async () => {
    const h = harness([code(), approved()], { ...live, opens: false });
    expect(await runCli(['login', '--base-url', BASE], terminal(h)), h.err()).toBe(0);
    expect(h.err()).toContain('Open the link in your browser, and approve the code there.');
    expect(h.err()).toContain(`Link: ${PAGE}`);
    expect(h.err()).toContain(`On your phone, scan this, or go to ${ENTRY} and type the code:`);
    expect(scanned(h.err())).toEqual(qrCode(PAGE));
  });

  it('--no-browser starts no browser even where one would open, for signup and for login', async () => {
    const signup = harness([code(), approved()], live);
    expect(await runCli(['signup', ...LIVE, '--no-browser'], terminal(signup)), signup.err()).toBe(0);
    expect(signup.opened).toEqual([]);
    expect(scanned(signup.err())).toEqual(qrCode(SIGNUP_PAGE));
    expect(signup.credentials().sessions[BASE]?.accessToken).toBe(ACCESS_1);

    const login = harness([code(), approved()], live);
    expect(await runCli(['login', '--base-url', BASE, '--no-browser'], terminal(login)), login.err()).toBe(0);
    expect(login.opened).toEqual([]);
    expect(scanned(login.err())).toEqual(qrCode(PAGE));
  });

  it('--no-browser does not go with a password login', async () => {
    const h = harness([], { interactive: true });
    expect(await h.run(['login', '--password', '--no-browser'])).toBe(2);
    expect(h.err()).toContain('--no-browser goes with the browser login.');
    expect(h.sent()).toEqual([]);
  });

  it('prints the short page in words, and no QR code, where the terminal draws no color or is too narrow', async () => {
    const plain = harness([code(), approved()], { ...live, opens: false });
    expect(await plain.run(['signup', ...LIVE]), plain.err()).toBe(0);
    expect(plain.err()).toContain(`On another device, such as your phone, go to ${ENTRY} and type the code.`);
    expect(plain.err()).not.toContain('\u001b[');
    expect(plain.err()).not.toContain('█');

    const narrow = harness([code(), approved()], { ...live, opens: false });
    const io: CliIo = { ...terminal(narrow), screen: fakeScreen({ columns: 30 }).screen };
    expect(await runCli(['signup', ...LIVE], io), narrow.err()).toBe(0);
    expect(narrow.err()).not.toContain('█');
    expect(narrow.err()).toContain(`go to ${ENTRY} and type the code.`);
  });
});

describe('cli signup: the sandbox keeps sign-up in the terminal, unless its sign-up needs the browser', () => {
  it('asks for the password in the terminal on the sandbox, as before', async () => {
    const h = harness([AuthAnswers.registered()], { stdin: PASSWORD });
    expect(await h.run(['signup', '--org-name', 'Acme', '--email', EMAIL, '--password-stdin', '--accept-terms']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['POST /auth/register-org']);
    expect(h.opened).toEqual([]);
  });

  it('--web signs up in the browser on the sandbox too', async () => {
    const page = `https://app.sirenaffiliates.com/cli?code=${USER_CODE}`;
    const h = harness([code({ verification_uri_complete: page, verification_uri: 'https://app.sirenaffiliates.com/cli' }), approved()], { interactive: true });
    expect(await h.run(['signup', '--web']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['POST /auth/cli/code', 'POST /auth/cli/token']);
    expect(h.opened).toEqual([`${page}&signup=1`]);
    expect(h.secretPrompts).toEqual([]);
    expect(h.credentials().sessions[SANDBOX_BASE_URL]?.edition).toBe('sandbox');
  });

  it('goes to the browser by itself when the Siren says its sign-up needs a browser check', async () => {
    const page = `https://app.sirenaffiliates.com/cli?code=${USER_CODE}`;
    const h = harness([code({ verification_uri_complete: page, verification_uri: 'https://app.sirenaffiliates.com/cli' }), approved()], {
      interactive: true,
      edition: reply(200, { shortSignup: false, edition: 'sandbox', turnstileSiteKey: '1x00000000000000000000AA' }),
    });
    expect(await h.run(['signup']), h.err()).toBe(0);
    expect(h.err()).toContain('Sign-up on sandbox.sirenaffiliates.com needs a browser check, so it happens in your browser. You type no password here.');
    expect(h.paths()).toEqual(['POST /auth/cli/code', 'POST /auth/cli/token']);
    expect(h.secretPrompts).toEqual([]);
    expect(h.printed()).not.toContain('1x00000000000000000000AA');
  });

  it('says to sign up in the browser when Siren refuses a terminal sign-up for the missing check, and keeps nothing', async () => {
    // Siren's refusal of a sign-up with no check token, as RegisterOrg::CHALLENGE_REQUIRED_MESSAGE words it.
    const h = harness([reply(400, { error: 'Complete the security check on the signup page, then try again.' })], { stdin: PASSWORD });
    expect(await h.run(['signup', '--org-name', 'Acme', '--email', EMAIL, '--password-stdin', '--accept-terms'])).toBe(1);
    expect(h.err()).toContain('sandbox.sirenaffiliates.com takes sign-ups in the browser only.');
    expect(h.err()).toContain('siren signup --web');
    expect(h.printed()).not.toContain(PASSWORD);
    expect(existsSync(h.credentialsPath)).toBe(false);
  });

  it('answers any other 400 in Siren\'s own words', async () => {
    const h = harness([reply(400, { error: 'That organization name is taken.' })], { stdin: PASSWORD });
    expect(await h.run(['signup', '--org-name', 'Acme', '--email', EMAIL, '--password-stdin', '--accept-terms'])).toBe(1);
    expect(h.err()).toContain('That organization name is taken.');
    expect(h.err()).not.toContain('in the browser only');
  });
});
