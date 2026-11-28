import { describe, expect, it } from 'vitest';
import { COMMANDS, COMMAND_SPECS } from '../src/cli/run';
import type { HttpRequest, HttpResponse } from '../src/http';
import { APP_KEY, AppAnswers, appRecord, requestRow } from './apps-siren-answers';
import { ACCESS_1, AuthAnswers, EMAIL, PASSWORD, REFRESH_1, harness, membershipAcme, session, user } from './cli-fakes';
import { reply } from './http-fakes';

/*
 * Review round 2 (Source 16956): help examples that could not run as
 * printed, such as `siren apps requests <id> --json > request.json`. This
 * test runs every example in every command's help, and the Next lines that
 * bare `siren`, `siren login` and `siren apps init` print, at a terminal,
 * against a fake Siren, in a folder that holds siren.app.json and its env
 * file. A line fails when the tool can't read it (exit 2), when it holds a
 * placeholder such as <id>, or when the tool refuses it itself: a refusal
 * the tool names (a needed or misplaced --live, a missing argument), or any
 * failure with nothing sent. Siren's own answers may still refuse a line,
 * which a fake can't stand for.
 *
 * The fake answers the routes these commands send with a plausible record,
 * and any route it does not know with a generic answer, so a command added
 * later runs here with no new answer. A line that can't run here goes in
 * ALLOWED, with the reason.
 */

const SANDBOX = 'https://sandbox.sirenaffiliates.com/siren/v1';
const LIVE = 'https://uat.example.com/siren/v1';
const REQUEST_ID = 'apr_ec16a240198d5bc956c9a55c01103dd4';
const ENV_FILE = 'SIREN_API_KEY=sk_test_0a0a0a0a0a0a0a0a0a0a0a0a\nSIREN_SIGNING_SECRET=whsec_0a0a0a0a0a0a0a0a\n';
const APP_FILE = JSON.stringify({ version: 1, apps: { [APP_KEY]: { name: 'Acme payouts', url: 'https://acme.example/siren', features: {} } } }, null, 2);

/** Lines that can't run against the fake, each with the reason. Keep it short. */
const ALLOWED: Record<string, string> = {};

/** Commands that make the app file, so their examples run in an empty folder, as a person runs them. */
const MAKES_APP_FILE = new Set(['apps init', 'apps pull', 'signup']);

/** What the tool says when it refuses a command line itself, before Siren could answer. */
const LOCAL_REFUSAL = /has no command|isn't a flag|There is no option|needs a value|takes no value|arguments?, and got|Usage: siren|is a live Siren\.|doesn't apply/;

/** The words a shell passes for `line`, with quotes taken off and a `> file` redirect dropped. */
export function shellWords(line: string): string[] {
  const words: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (let match = pattern.exec(line); match !== null; match = pattern.exec(line)) words.push(match[1] ?? match[2] ?? match[3]!);
  const redirect = words.indexOf('>');
  return redirect === -1 ? words : words.slice(0, redirect);
}

/** A plausible answer for a route the fake has no record for: a list for a collection, a record for one item, a bare success for a write. */
function generic(request: HttpRequest): HttpResponse {
  const last = new URL(request.url).pathname.split('/').filter(Boolean).pop() ?? '';
  if (request.method !== 'GET') return reply(200, { id: 1, success: true });
  return /^[a-z-]+s$/.test(last) ? reply(200, []) : reply(200, { id: 1, name: 'Example', status: 'active' });
}

/** Siren's answers for the routes the apps commands send, else {@link generic}. */
function sirenAnswer(request: HttpRequest): HttpResponse {
  const path = new URL(request.url).pathname.replace(/^\/siren\/v1/, '');
  const route = `${request.method} ${path}`;
  const id = /^\/apps\/requests\/(apr_[0-9a-f]+)/.exec(path)?.[1] ?? REQUEST_ID;
  const detail = { ...requestRow({ id }), data: { payoutId: 88 }, answer: null, answeredByUser: null };
  const app = `/apps/${APP_KEY}`;
  if (route === 'POST /auth/register-org') return AuthAnswers.registered();
  if (route.startsWith('POST /auth/refresh')) return AuthAnswers.tokens();
  if (route.startsWith('POST /auth/logout')) return AuthAnswers.loggedOut();
  if (route.startsWith('POST /auth/')) return reply(200, { accessToken: ACCESS_1, refreshToken: REFRESH_1, user, memberships: [membershipAcme], status: 'approved' });
  if (route.startsWith('GET /auth/memberships')) return AuthAnswers.memberships();
  if (route === 'GET /apps/scopes') return AppAnswers.scopes();
  if (route === 'GET /apps/events') return AppAnswers.events();
  if (route === 'GET /apps/requests') return reply(200, { requests: [requestRow({ id: REQUEST_ID })], total: 1 });
  if (/^GET \/apps\/requests\/[^/]+\/sends/.test(route)) return reply(200, []);
  if (/^GET \/apps\/requests\/[^/]+$/.test(route)) return reply(200, detail);
  if (/^POST \/apps\/requests\/[^/]+\/answer$/.test(route)) return reply(200, { status: 'accepted' });
  if (/^POST \/apps\/requests\/[^/]+\/resend$/.test(route)) return reply(200, { ...detail, status: 'pending' });
  if (route === 'GET /apps') return reply(200, [appRecord()]);
  if (route === `DELETE ${app}`) return reply(200, { success: true });
  if (route.startsWith(`POST ${app}/`)) return reply(200, { ...appRecord(), rawKey: 'sk_test_1b1b1b1b1b1b1b1b1b1b1b1b', signingSecret: 'whsec_1b1b1b1b1b1b1b1b' });
  if (route === `GET ${app}` || route === `PUT ${app}`) return reply(200, appRecord());
  return generic(request);
}

/** What a person types at each question: yes, the app's key when asked to type it, their email and organization. */
function answerTo(question: string): string {
  if (/[[(]y\/N[)\]]/i.test(question)) return 'y';
  if (/^Key:/.test(question)) return APP_KEY;
  if (/mail/i.test(question)) return EMAIL;
  if (/organization|org/i.test(question)) return 'Acme';
  return '';
}

/**
 * A terminal in a folder with the app file and its key, signed in to the
 * sandbox, or to a live Siren for a line with --live. A line that makes the
 * app file gets an empty folder, and `signedOut` a machine with no session.
 */
function folder(argv: readonly string[], options: { signedOut?: boolean } = {}) {
  const live = argv.includes('--live');
  const command = argv[0] === 'apps' ? `apps ${argv[1] ?? ''}` : (argv[0] ?? '');
  const h = harness([], {
    edition: live ? 'production' : 'sandbox',
    env: { SIREN_APP_URL: 'https://acme.example/siren', ...(live ? { SIREN_BASE_URL: LIVE } : {}) },
    interactive: true,
    stdin: PASSWORD,
    // A command that keeps watching, such as --follow, stops after a few waits.
    onSleep: (count, abort) => {
      if (count > 3) abort();
    },
  });
  h.http.send = async (request: HttpRequest) => {
    h.http.requests.push(request);
    return sirenAnswer(request);
  };
  h.io.prompt = async (question) => answerTo(question);
  h.io.promptSecret = async () => PASSWORD;
  if (options.signedOut !== true) h.signedIn(live ? { [LIVE]: session({ baseUrl: LIVE, edition: 'production' }) } : { [SANDBOX]: session() });
  if (!MAKES_APP_FILE.has(command)) {
    h.write('siren.app.json', APP_FILE);
    h.write(live ? '.env.live' : '.env.sandbox', ENV_FILE);
  }
  h.write('answer.json', JSON.stringify({ outcome: 'paid', reference: 'TX-1' }));
  return h;
}

/** Runs `line` as printed, and says why it could not run, or undefined when it ran. */
async function unrunnable(line: string, options: { signedOut?: boolean } = {}): Promise<string | undefined> {
  if (/<[^>]+>/.test(line)) return `${line}: holds a placeholder`;
  const words = shellWords(line);
  if (words[0] !== 'siren') return `${line}: is not a siren command`;
  const argv = words.slice(1);
  const h = folder(argv, options);
  const code = await h.run(argv);
  if (code === 2) return `${line}: exit 2\n${h.err()}`;
  if (LOCAL_REFUSAL.test(h.err())) return `${line}: refused here\n${h.err()}`;
  const offline = argv[0] === 'apps' && argv[1] === 'init';
  if (code !== 0 && h.paths().length === 0 && !offline) return `${line}: failed with nothing sent\n${h.err()}`;
  if (code !== 0 && offline) return `${line}: failed\n${h.err()}`;
  return undefined;
}

/** Each `siren ...` command a Next line or hint names, up to the sentence after it. */
function nextLines(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/(?:^|[\s(])(siren (?:[a-z-]+)(?: (?:--?[a-z-]+|[a-z0-9][\w.:/-]*))*)/gm)) found.push(match[1]!);
  return found.map((line) => line.replace(/ (to|again|without|lists|shows|sends|would|and|or|for|so|then|which|first|once|when|here|there|now|makes|saves|applies)\b.*$/, ''));
}

const EXAMPLES = COMMANDS.flatMap((command) => (COMMAND_SPECS[command].examples ?? []).map((line) => ({ command, line })));

describe('review round 2: every help example runs as printed', () => {
  it('has an example for every command', () => {
    for (const command of COMMANDS) expect(COMMAND_SPECS[command].examples?.length ?? 0, command).toBeGreaterThan(0);
  });

  for (const { command, line } of EXAMPLES) {
    it(`${command}: ${line}`, async () => {
      if (ALLOWED[line] !== undefined) return;
      expect(await unrunnable(line)).toBeUndefined();
    });
  }

  it('keeps ALLOWED to lines that are still examples', () => {
    for (const line of Object.keys(ALLOWED)) expect(EXAMPLES.map((example) => example.line)).toContain(line);
  });
});

describe('review round 2: the Next lines of the first screens run as printed', () => {
  it('bare siren, signed out and signed in', async () => {
    for (const signedOut of [true, false]) {
      const h = folder([], { signedOut });
      expect(await h.run([])).toBe(0);
      const lines = nextLines(h.printed());
      expect(lines.length, h.printed()).toBeGreaterThan(0);
      // The screen names login first, so a person runs every other line after it, signed in.
      for (const line of lines) expect(await unrunnable(line, { signedOut: signedOut && /^siren (login|signup)\b/.test(line) }), h.printed()).toBeUndefined();
    }
  });

  it('siren login', async () => {
    const h = folder(['login'], { signedOut: true });
    expect(await h.run(['login', '--email', EMAIL, '--password-stdin']), h.err()).toBe(0);
    const lines = nextLines(h.printed());
    expect(lines.length, h.printed()).toBeGreaterThan(0);
    for (const line of lines) expect(await unrunnable(line), h.printed()).toBeUndefined();
  });

  it('siren apps init', async () => {
    const h = folder(['apps', 'init']);
    expect(await h.run(['apps', 'init', '--key', APP_KEY]), h.err()).toBe(0);
    const lines = nextLines(h.printed());
    expect(lines.length, h.printed()).toBeGreaterThan(0);
    for (const line of lines) expect(await unrunnable(line), h.printed()).toBeUndefined();
  });
});
