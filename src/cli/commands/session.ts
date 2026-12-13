import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { SirenError } from '../../errors';
import { APP_FILE_NAME } from '../app-file';
import { contextOf, jwtClaim, notSignedIn, planRefusal, tokenCheckRefusal, tokenFrom } from '../context';
import type { CommandContext, CommandInput } from '../context';
import type { StoredMembership } from '../credentials';
import type { CliIo } from '../io';
import { findOrg, membershipsOf, notAMember, orgList } from '../org';
import { SANDBOX_BASE_URL } from '../../http';
import { clean, styleFor, unbroken } from '../style';
import { loginView, passwordView } from '../login-view';
import type { LoginEnd } from '../login-view';
import type { Style } from '../style';
import { DeviceSignIn, PasswordSignIn, askLine, readPassword } from '../session-auth';
import type { Edition, EmailConfirmationWindow, LoginResult, Membership, PersonalToken, SessionTokens } from '../session-auth';
import { CliRefusal, CliUsageError, assertEditionAllowed, assertSessionMatches, assertTokenTarget, hostName, httpDetail } from '../targets';

/*
 * `siren signup`, `login`, `logout`, `orgs` and `use`: signing a person in
 * from a terminal and choosing the organization the other commands act on.
 * Contract: docs/architecture/apps-cli.md, "Signing in and the stored files"
 * and "Confirmation and plan answers".
 */

/**
 * `siren signup`: reads credentials.json first, so a file the tool would
 * refuse stops it before anything is sent, then reads the edition and
 * checks it against `--live`. From there it goes one of two ways.
 *
 * - On a live Siren, on any Siren whose sign-up needs a browser check, and
 *   with `--web` or `--no-browser`, the account is made in the browser
 *   ({@link signupInBrowser}). The tool asks for no name, email or
 *   password and sends none.
 * - On a sandbox it asks for what the flags left out and sends
 *   `POST /auth/register-org` once. It keeps the session Siren gives, or
 *   none when Siren wants the address confirmed first.
 *
 * Never prints a token.
 */
export async function signup(input: CommandInput): Promise<number> {
  // Echo goes off before anything is sent, so a password typed early is never shown or taken as an answer.
  const asks = input.values['password-stdin'] !== true && input.values.web !== true && input.values['no-browser'] !== true && input.io.interactive;
  const release = asks ? input.io.holdKeys?.() : undefined;
  try {
    return await signupHeld(input);
  } finally {
    release?.();
  }
}

async function signupHeld(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  const { io, values } = input;
  const passwordFromStdin = values['password-stdin'] === true;
  const asked = values.web === true || values['no-browser'] === true;
  // --live names a live Siren, whose sign-up asks for nothing here, so the flags a terminal sign-up needs are not asked for.
  if (!asked && run.target.live !== true) {
    needsFlags(io, [
      [values['org-name'], '--org-name <name>'],
      [values.email, '--email <address>'],
      [passwordFromStdin || undefined, '--password-stdin'],
    ]);
  }
  // A credentials file the tool would refuse stops the command here, before the password leaves the machine.
  await run.store.get(run.target.baseUrl);

  const edition = await run.targetEdition();
  assertEditionAllowed(run.target, edition, 'signup', 'Signing up on a live Siren');
  const note = run.editionNote();
  if (note !== undefined) run.warn(styleFor(io, 'stderr', {}).warning(note));

  // A live Siren's sign-up happens in the browser, where its security check runs, and no password is typed here.
  const why = asked ? 'asked' : edition === 'production' ? 'live' : run.signupNeedsBrowser() ? 'check' : undefined;
  if (why !== undefined) return signupInBrowser(input, edition, why);

  const orgName = text(values['org-name']) ?? (await askLine(io, 'Organization name: ', '--org-name'));
  const email = text(values.email) ?? (await askLine(io, 'Email: ', '--email'));
  const accepted =
    values['accept-terms'] === true ||
    (io.interactive && /^y(es)?$/i.test((await io.prompt("Do you accept Siren's Terms of Service and Privacy Policy? (y/N) ")).trim()));
  if (!accepted) {
    throw new CliRefusal("You need to accept Siren's terms to make an organization.", {
      why: 'Siren makes one only for a person who accepts its Terms of Service and Privacy Policy.',
      fix: run.command('signup --accept-terms'),
      fixWords: 'to accept them',
    });
  }
  if (orgName === '' || email === '') {
    throw new CliRefusal('Sign-up needs an organization name and an email.', {
      why: 'One of them was empty, so nothing was sent.',
      fix: run.command('signup --org-name Acme --email you@acme.com'),
    });
  }
  const password = await readPassword(io, passwordFromStdin);

  let registered;
  try {
    registered = await run.auth.registerOrg({ orgName, email, password, acceptTerms: true });
  } catch (error) {
    if (needsBrowserCheck(error)) {
      throw new CliRefusal(`${hostName(run.target.baseUrl)} takes sign-ups in the browser only.`, {
        why: 'Its sign-up runs a security check that a terminal cannot pass, so no organization was made.',
        fix: run.command('signup --web'),
        fixWords: 'to sign up in your browser',
      });
    }
    if ((error as SirenError).statusCode === 404) {
      throw new CliRefusal(`${hostName(run.target.baseUrl)} doesn't take sign-ups.`, {
        why: 'Its owner turned sign-up off.',
        fixLead: 'Ask its owner for an invite, then run',
        fix: run.command('login'),
      });
    }
    throw error;
  }

  const org = registered.org;
  // Pass 3 re-check, must-fix 2: the first success a newcomer sees, in the shape every success has.
  const out = styleFor(io, 'stdout', values);
  const made = `Made ${out.bold(clean(org.orgName))} (${clean(org.orgSlug)})`;
  const siren = `${hostName(run.target.baseUrl)}, ${edition === 'production' ? out.amber('live') : 'sandbox'}`;
  if (registered.tokens === null) {
    run.report(out, {
      headline: made,
      rows: [['Siren', siren], ['Email', clean(email)]],
      next: [{ text: `Open the email Siren sent to your inbox, and confirm the address` }, { text: out.command(run.command('login')) }],
    });
    return 0;
  }

  const session = await run.keep(registered.tokens, org, edition, email);
  run.report(out, {
    headline: made,
    rows: [['Signed in as', clean(session.email)], ['Siren', siren]],
    next: [{ text: out.command(run.commandAfterSignIn('apps init')), aside: 'write siren.app.json in this folder' }],
    // Review round 1, C18: a new sandbox has no program, so trigger and seed have nothing to credit until a recipe makes one.
    tips:
      edition === 'production'
        ? []
        : [
            `A new sandbox has no program yet. ${run.commandAfterSignIn('recipe catalog')} lists ready-made setups. Save one with ${run.commandAfterSignIn('recipe catalog basic-affiliate-program')} > recipe.json, then make it with ${run.commandAfterSignIn('recipe apply recipe.json')}.`,
          ],
  });
  const pending = confirmationLine(registered.emailConfirmation ?? registered.tokens.emailConfirmation, io.now());
  if (pending !== null) run.print(pending);
  return 0;
}

/**
 * True for Siren's refusal of a sign-up that carried no browser check: a
 * 400 whose message names the security check. Siren sends this to a
 * client that is not its sign-up page.
 */
export function needsBrowserCheck(error: unknown): boolean {
  return error instanceof SirenError && error.statusCode === 400 && /security check/i.test(error.message);
}

/**
 * `siren signup` in the browser. The tool asks Siren for a code, as
 * `siren login` does, and opens the approval page with `signup=1`, so a
 * signed-out person lands on Siren's sign-up page. They make the account
 * there, where the security check runs, and come back to the approval page,
 * which shows this machine's name and the same code. The tool's poll then
 * gets the session. With no browser here the person does all of it on
 * another device, such as a phone, from the link or its QR code.
 *
 * No name, email or password is asked for or sent, so the flags that carry
 * them are refused or set aside before anything is sent. With no terminal,
 * or in CI, nobody could finish it, so it is refused, naming SIREN_TOKEN.
 */
async function signupInBrowser(input: CommandInput, edition: Edition, why: 'asked' | 'live' | 'check'): Promise<number> {
  const run = contextOf(input);
  const { io, values } = input;
  const err = styleFor(io, 'stderr', {});
  const host = hostName(run.target.baseUrl);
  const where = why === 'live' ? `${host} is a live Siren, so sign-up` : why === 'check' ? `Sign-up on ${host} needs a browser check, so it` : 'This sign-up';
  if (values['password-stdin'] === true) {
    throw new CliUsageError(`${where} happens in your browser, and you type no password here. Run it again without --password-stdin.`);
  }
  if (!io.interactive || inCi(io.env)) {
    throw new CliUsageError(
      `${where} happens in a browser, and there is no terminal here to show its link in. Sign up at a terminal, then set SIREN_TOKEN here to a personal access token from the Siren dashboard.`,
    );
  }
  const unused = ['org-name', 'email', 'accept-terms'].filter((flag) => values[flag] !== undefined).map((flag) => `--${flag}`);
  if (unused.length > 0) {
    run.warn(err.warning(`${where} happens in your browser, which asks for the name, email, password and terms itself. ${unused.join(', ')} ${unused.length === 1 ? 'was' : 'were'} not sent.`));
  } else if (why !== 'asked') {
    run.warn(`${where} happens in your browser. You type no password here.`);
  }

  const again = run.command(`signup${why === 'asked' && values['no-browser'] !== true ? ' --web' : ''}${values['no-browser'] === true ? ' --no-browser' : ''}`);
  const view = loginView(io, values, true);
  let result: LoginResult;
  try {
    result = await new DeviceSignIn(again, view, { signup: true, openBrowser: values['no-browser'] !== true }).signIn(run.auth, io);
  } catch (error) {
    if (error instanceof SirenError && error.statusCode === 404) {
      throw new CliRefusal(`${host} has no browser sign-up.`, {
        why: 'It is an older Siren, or its owner turned it off, so nothing was sent.',
        fixLead: 'Ask its owner for an invite, then run',
        fix: run.command('login'),
      });
    }
    throw signInRefusal(error, again, run.target.baseUrl);
  }
  try {
    return await keepLogin(input, result, edition, styleFor(io, 'stdout', {}), view);
  } catch (error) {
    await view.failed();
    throw error;
  }
}

/**
 * True when `siren login` with these flags logs in by a code approved in
 * the browser: neither `--password` nor `--password-stdin`.
 */
export function usesBrowserSignIn(values: Readonly<Record<string, unknown>>): boolean {
  return values.password !== true && values['password-stdin'] !== true;
}

/** True when CI names a build machine: set, and not empty, `false` or `0`. */
function inCi(env: Readonly<Record<string, string | undefined>>): boolean {
  return env.CI !== undefined && env.CI !== '' && env.CI !== 'false' && env.CI !== '0';
}

/**
 * `siren login`: logs in the person, not one organization. Reads
 * credentials.json first, as `signup` does, then reads the edition, which
 * the session keeps. It needs no `--live`, since signing in changes nothing
 * in an organization. With no password flag it logs in by a code the
 * person approves in the browser ({@link DeviceSignIn}), and on a Siren
 * with no browser login it says so in one line and asks for the email and
 * password in the same run (review round 1, C1). With
 * `--password` or `--password-stdin` it asks for or reads the email and
 * password. Either way it keeps every organization the person belongs to,
 * and each later command picks one (CommandContext `pickOrg`). With no
 * terminal, or in CI, the browser login is refused before anything is
 * sent, naming SIREN_TOKEN. Keeps the session and never the verification
 * token or the device code.
 */
export async function login(input: CommandInput): Promise<number> {
  // The password login turns echo off before it sends or draws anything, so a password typed early is
  // never shown, and the prompts drop it rather than take it as an answer.
  const asks = !usesBrowserSignIn(input.values) && input.values['password-stdin'] !== true && input.io.interactive;
  const release = asks ? input.io.holdKeys?.() : undefined;
  try {
    return await loginHeld(input);
  } finally {
    release?.();
  }
}

async function loginHeld(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  const { io, values } = input;
  const passwordFromStdin = values['password-stdin'] === true;
  const browser = usesBrowserSignIn(values);
  if (browser && values.email !== undefined) {
    throw new CliUsageError('--email goes with --password or --password-stdin. With neither, you log in in the browser.');
  }
  if (!browser && values['no-browser'] === true) {
    throw new CliUsageError('--no-browser goes with the browser login. --password and --password-stdin open no browser already.');
  }
  if (browser && (!io.interactive || inCi(io.env))) {
    // Every-command run, round 2, B42: with SIREN_TOKEN set already, the line never says to set it.
    throw new CliUsageError(
      tokenFrom(io.env) !== undefined
        ? 'There is no terminal here to approve a login from. SIREN_TOKEN is set, so commands use it already. To log in as well, pass --password-stdin and --email.'
        : 'There is no terminal here to approve a login from. Set SIREN_TOKEN to a personal access token from the Siren dashboard, or pass --password-stdin and --email.',
    );
  }
  if (!browser) {
    needsFlags(io, [
      [values.email, '--email <address>'],
      [passwordFromStdin || undefined, '--password-stdin'],
    ]);
  }
  // A credentials file the tool would refuse stops the command here, before the password leaves the machine.
  await run.store.get(run.target.baseUrl);

  // Logging in changes nothing in an organization, so it needs no --live on a live Siren (review round 1, C1).
  const edition = await run.targetEdition();
  const note = run.editionNote();
  if (note !== undefined) run.warn(styleFor(io, 'stderr', {}).warning(note));
  // Review round 2, C2-9: after a logout, bare login goes back to the Siren the person used, never to the public
  // sandbox, and says so before it asks for anything.
  if (run.target.signedOut === true && run.target.baseUrl !== SANDBOX_BASE_URL) {
    run.warn(styleFor(io, 'stderr', {}).warning(`Logging in to ${hostName(run.target.baseUrl)}, the Siren you last used. ${unbroken('siren login --sandbox')} logs in to the sandbox instead.`));
  }

  const style = styleFor(io, 'stdout', {});
  const host = new URL(run.target.baseUrl).host;
  const view = browser ? loginView(io, values) : undefined;
  // --password asks beside the logo where it may play. --password-stdin asks nothing.
  let prompts = !browser && !passwordFromStdin ? passwordView(io, values, host) : undefined;
  let end: LoginEnd | undefined = view ?? prompts;
  let result: LoginResult;
  try {
    if (view !== undefined) {
      try {
        result = await new DeviceSignIn(run.command(`login${values['no-browser'] === true ? ' --no-browser' : ''}`), view, { openBrowser: values['no-browser'] !== true }).signIn(run.auth, io);
      } catch (error) {
        // A Siren without browser login answers POST /auth/cli/code with 404 before anything shows, so the same command asks for the password instead.
        if (!(error instanceof SirenError && error.statusCode === 404)) throw error;
        run.warn(styleFor(io, 'stderr', {}).warning(`${host} has no browser login yet, so siren asks for your email and password.`));
        prompts = passwordView(io, values, host);
        end = prompts;
        result = await new PasswordSignIn(prompts).signIn(run.auth, io, { passwordFromStdin: false });
      }
    } else {
      result = await new PasswordSignIn(prompts).signIn(run.auth, io, { email: text(values.email), passwordFromStdin });
    }
  } catch (error) {
    // The device login drifts its halves away itself. The password login's go here, before the ✗ line.
    await prompts?.failed();
    throw signInRefusal(error, run.command('login'), run.target.baseUrl);
  }
  try {
    return await keepLogin(input, result, edition, style, end);
  } catch (error) {
    // The approval landed, but keeping the session failed: the halves drift away before the ✗ line.
    await end?.failed();
    throw error;
  }
}

/** Keeps the session a login gave, says who is logged in, and grips the logo when the login was in the browser. */
async function keepLogin(input: CommandInput, result: LoginResult, edition: Edition, style: Style, view: LoginEnd | undefined): Promise<number> {
  const run = contextOf(input);
  const { io } = input;

  const memberships = result.memberships;
  let tokens: SessionTokens;
  let org: Membership | undefined;
  const wanted = typeof input.values.org === 'string' ? input.values.org : undefined;
  if (wanted !== undefined && findOrg(memberships, wanted) === undefined) {
    throw new CliRefusal(`You're not in an organization named ${wanted}.`, { why: `--org names it. Yours: ${orgList(memberships)}.`, fix: run.command('login'), fixWords: 'without --org' });
  }
  if (result.kind === 'session') {
    tokens = result.tokens;
    const orgId = jwtClaim(tokens.accessToken, 'orgId');
    org = memberships.find((membership) => membership.orgId === orgId) ?? memberships[0];
  } else {
    // A person in several organizations: --org, else the first, starts the session, and each command switches to the one it needs.
    org = wanted === undefined ? memberships[0] : findOrg(memberships, wanted);
    if (org !== undefined) {
      try {
        tokens = await run.auth.selectOrg(result.verificationToken, org.orgId);
      } catch (error) {
        throw signInRefusal(error, run.command('login'), run.target.baseUrl);
      }
    }
  }
  if (org === undefined) {
    throw new CliRefusal("Your account isn't in an organization.", {
      why: 'Siren logged you in but named none.',
      fixLead: 'Ask an admin to invite you, or run',
      fix: run.command('signup'),
    });
  }

  const session = await run.keep(tokens!, org, edition, tokens!.user.email, memberships);
  const count = `${memberships.length} ${memberships.length === 1 ? 'organization' : 'organizations'}`;
  const line = `Logged in as ${style.bold(session.email)} · ${count}`;
  if (view !== undefined) await view.approved(line);
  else io.stdout(`${style.success(line)}\n`);
  const pending = confirmationLine(tokens!.emailConfirmation, io.now());
  if (pending !== null) run.print(pending);
  if (io.env.SIREN_TOKEN !== undefined && io.env.SIREN_TOKEN !== '') {
    run.warn('SIREN_TOKEN is set, so the other commands use it rather than this session. Unset SIREN_TOKEN to use the session.');
  }
  // CLI pass 3, should-fix 14: what comes next, as the bare screen says it. A folder with siren.app.json is one step further on.
  const hasFile = await access(join(io.cwd, APP_FILE_NAME)).then(() => true, () => false);
  const next = hasFile
    ? { text: style.command(run.commandAfterSignIn('apps apply')), aside: 'declare the app on Siren and save its key' }
    : { text: style.command(run.commandAfterSignIn('apps init')), aside: 'write siren.app.json in this folder' };
  // Through a pipe the Next step goes to standard error with the other notes (review round 2, C2-17).
  if (style.rich) io.stdout(style.report({ headline: '', mark: false, next: [next] }).replace(/^\n/, ''));
  else io.stderr(style.report({ headline: '', mark: false, next: [next] }).replace(/^\n+/, ''));
  return 0;
}

/**
 * `siren logout`: reads the edition the target reports, then revokes the
 * access and refresh tokens with `POST /auth/logout` and forgets this
 * Siren's session, even when Siren refuses. Needs no `--live`, since it
 * sends only the session's own tokens. When the target is now another
 * edition than the session was made for, or its edition cannot be read, it
 * sends the tokens nowhere and forgets the session on this machine.
 */
export async function logout(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  const session = await run.store.get(run.target.baseUrl);
  const host = new URL(run.target.baseUrl).host;
  if (session === null) {
    // CLI pass 3: being logged out already is the state the person wanted, so an amber ! in place of a red ✗. The exit stays 1, as gh's does.
    input.io.stderr(`${styleFor(input.io, 'stderr', input.values).warning(`You weren't logged in to ${host}, so there was nothing to log out of.`)}\n`);
    return 1;
  }
  const out = styleFor(input.io, 'stdout', input.values);
  const done = () => run.print(out.success(`Logged out of ${out.bold(host)}.`));
  run.adopt(session);
  let edition;
  try {
    edition = await run.targetEdition();
  } catch (error) {
    run.warn(`Siren did not confirm the sign-out: ${messageOf(error)} This machine forgets the session anyway.`);
    await run.store.remove(run.target.baseUrl);
    done();
    return 0;
  }
  try {
    assertSessionMatches(run.target, session, edition);
  } catch (mismatch) {
    await run.store.remove(run.target.baseUrl);
    run.print(out.success(`Forgot the session for ${out.bold(host)} on this machine. ${messageOf(mismatch)}`));
    return 0;
  }
  try {
    await run.auth.logout(session.accessToken, session.refreshToken);
  } catch (error) {
    run.warn(`Siren did not confirm the sign-out: ${messageOf(error)} This machine forgets the session anyway.`);
  }
  await run.store.remove(run.target.baseUrl);
  done();
  return 0;
}

/**
 * `siren whoami [--json]`: which credential the commands use, who it acts
 * as, in which organization and role, and whether that Siren is a sandbox
 * or live. With SIREN_TOKEN set, that is the token, which wins over
 * credentials.json: it reads the edition and `GET /personal-tokens/current`
 * and names the token by its name and last four characters. Otherwise it
 * reads credentials.json only, sends nothing, and exits 1 when no session is
 * kept for that Siren. Never prints a token.
 */
export async function whoami(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  const token = tokenFrom(input.io.env);
  if (token !== undefined) return whoamiToken(run, token, input.values.json === true);
  const session = await run.store.get(run.target.baseUrl);
  if (session === null) throw await notSignedIn(run.store, run.target, run.command('login'));
  const edition = session.edition === 'production' ? 'live' : 'sandbox';
  // Every-command run, B1: the organization the other commands act in, which --org, SIREN_ORG and the app file
  // choose, and none when several are kept and nothing names one, since those commands then refuse or ask.
  const memberships = membershipsOf(session);
  const picked = await run.orgPicked(memberships);
  if (typeof picked === 'object' && 'missing' in picked) throw notAMember(picked.missing, memberships, run.command('orgs'));
  const org = picked === 'several' ? undefined : picked;
  if (input.values.json === true) {
    run.print(
      JSON.stringify(
        {
          source: 'session',
          email: session.email,
          org: org === undefined ? null : { id: org.orgId, name: org.orgName, slug: org.orgSlug || null },
          role: org === undefined ? session.role : org.role,
          baseUrl: run.target.baseUrl,
          edition,
          sessionFile: run.store.path,
        },
        null,
        2,
      ),
    );
    return 0;
  }
  const out = styleFor(input.io, 'stdout', input.values);
  const slugOf = (membership: StoredMembership) => clean(membership.orgSlug || String(membership.orgId));
  const others = memberships.filter((membership) => membership.orgId !== org?.orgId).map(slugOf);
  const rows: Array<readonly [string, string]> = [
    ...(org === undefined
      ? [['Org', 'none named'] as const, ['Yours', others.join(', ')] as const]
      : [
          ['Org', `${clean(org.orgName)} (${slugOf(org)}) · ${clean(org.role)}`] as const,
          ...(others.length > 0 ? [['Also in', others.join(', ')] as const] : []),
        ]),
    ['Siren', sirenRow(out, run.target.baseUrl, edition)],
    // Review round 1, C27: in a terminal, ~ stands for the home folder, so the path fits the line.
    ['Session', out.rich ? homeShort(run.store.path, input.io.env.HOME) : run.store.path],
  ];
  run.print(out.report({ headline: `Logged in as ${out.bold(clean(session.email))}`, rows }).replace(/\n$/, ''));
  if (org === undefined) run.hint(out, 'Each command picks one with --org <slug>, SIREN_ORG, or "org" in siren.app.json.');
  return 0;
}

/** `whoami` with SIREN_TOKEN set: what Siren says about the token, which no command line flag hides. */
async function whoamiToken(run: CommandContext, token: string, json: boolean): Promise<number> {
  // Navigator problem 11684: the token goes only to the Siren it was paired with.
  assertTokenTarget(run.target, run.io.env);
  const edition = (await run.targetEdition()) === 'production' ? 'live' : 'sandbox';
  let about: PersonalToken;
  try {
    about = await run.auth.personalToken(token);
  } catch (error) {
    throw tokenCheckRefusal(error, run.command('login')) ?? error;
  }
  const expires = about.expiresAt === null ? null : about.expiresAt.slice(0, 10);
  if (json) {
    run.print(
      JSON.stringify(
        {
          source: 'SIREN_TOKEN',
          email: about.user.email,
          org: { id: about.org.orgId, name: about.org.orgName, slug: about.org.orgSlug || null },
          role: about.user.role,
          baseUrl: run.target.baseUrl,
          edition,
          token: { id: about.id, name: about.name, lastFour: about.lastFour, expiresAt: about.expiresAt },
        },
        null,
        2,
      ),
    );
    return 0;
  }
  const out = styleFor(run.io, 'stdout', {});
  const slug = about.org.orgSlug ? ` (${clean(about.org.orgSlug)})` : '';
  const rows: Array<readonly [string, string]> = [
    ['Token', `ending ${clean(about.lastFour)}, ${expires === null ? 'never expires' : `expires ${clean(expires)}`}`],
    ['User', `${clean(about.user.email)}${about.user.role ? ` · ${clean(about.user.role)}` : ''}`],
    ['Org', `${clean(about.org.orgName)}${slug}`],
    ['Siren', sirenRow(out, run.target.baseUrl, edition)],
  ];
  run.print(
    out.report({ headline: `Using SIREN_TOKEN "${out.bold(clean(about.name))}"`, rows, tips: ['SIREN_TOKEN wins over the session file while it is set.'] }).replace(/\n$/, ''),
  );
  return 0;
}


/** `siren orgs`: the organizations the person belongs to, as an aligned table. Each command picks one with --org, SIREN_ORG or the app file. */
export async function orgs(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  await run.signedIn({ org: false });
  const memberships = await run.withAccessToken((token) => run.auth.memberships(token));
  if (input.values.json === true) {
    // Every list's --json puts its rows under items, as the record lists do (test agents, round 4).
    run.print(JSON.stringify({ items: memberships.map(({ orgId, orgName, orgSlug, role }) => ({ orgId, orgName, orgSlug, role })) }, null, 2));
    return 0;
  }
  const style = styleFor(input.io, 'stdout', input.values);
  const inUse = await run.orgInUse(memberships.map(({ orgId, orgName, orgSlug, role }) => ({ orgId, orgName, orgSlug, role })));
  const rows = memberships.map((membership) => {
    const used = membership.orgId === inUse?.orgId;
    const mark = used ? (style.rich ? style.green('●') : '*') : ' ';
    const slug = clean(membership.orgSlug);
    return [mark, used ? style.bold(slug) : slug, clean(membership.orgName), clean(membership.role)] as const;
  });
  const width = style.rich ? style.width : Number.POSITIVE_INFINITY;
  for (const line of style.table(['', 'ORG', 'NAME', 'ROLE'], rows, width)) run.print(line);
  // Every-command run, B3: a name that is none of these says so, and exits 1 as every other command would.
  const picked = await run.orgPicked(memberships.map(({ orgId, orgName, orgSlug, role }) => ({ orgId, orgName, orgSlug, role })));
  if (typeof picked === 'object' && 'missing' in picked) {
    const where = picked.missing.source === 'file' ? `"org" in ${picked.missing.from}` : picked.missing.from;
    run.aside(style, `${where} names ${clean(picked.missing.name)}, and you are not in it.`);
    return 1;
  }
  if (inUse === undefined && memberships.length > 1) {
    if (style.rich) run.print('');
    run.hint(style, 'Each command picks one with --org <slug>, SIREN_ORG, or "org" in siren.app.json.');
  }
  return 0;
}

/**
 * The line a session that still waits for its address to be confirmed gets,
 * with the days Siren gives before it closes the account, or null when it
 * does not wait.
 */
export function confirmationLine(window: EmailConfirmationWindow | undefined, nowMs: number): string | null {
  if (window === undefined) return null;
  const days = window.daysUntilClosed ?? Math.max(0, Math.ceil((window.deadline - nowMs / 1000) / 86400));
  return `Confirm your address from the email Siren sent. Siren closes the account in ${days} ${days === 1 ? 'day' : 'days'} if nobody confirms it.`;
}

/**
 * The one line Siren's sign-in refusals get: an address to confirm, or a
 * plan to choose or renew, with `login` the `siren login` line for this
 * Siren. Any other error is answered as it is, so a wrong password shows
 * Siren's own message.
 */
function signInRefusal(error: unknown, login: string, baseUrl: string): unknown {
  const code = error instanceof SirenError ? error.code : undefined;
  if (code === 'email_unconfirmed') {
    return new CliRefusal("Your email address isn't confirmed yet.", {
      why: 'Siren logs you in once you confirm it.',
      fixLead: 'Open the email Siren sent to your inbox, confirm the address, then run',
      fix: login,
      fixWords: 'again',
    });
  }
  const plan = planRefusal(code, login);
  if (plan !== undefined) return plan;
  if (error instanceof SirenError && error.statusCode === 401) {
    // Siren's own words say two things in one line (catalog mockup 4), so the tool splits them.
    return new CliRefusal("Siren didn't accept that email and password.", {
      why: 'Either is wrong, or this account has no password yet.',
      fixLead: 'Check your inbox for the set-up email, or run',
      fix: login,
      fixWords: 'again',
      detail: httpDetail(error, baseUrl),
    });
  }
  return error;
}

/**
 * Refuses, before anything is sent, a command run with no terminal that
 * would need to ask for one of these flags. Each pair is the value given
 * and the flag to name.
 */
function needsFlags(io: CliIo, flags: ReadonlyArray<readonly [unknown, string]>): void {
  if (io.interactive) return;
  const missing = flags.filter(([value]) => value === undefined).map(([, flag]) => flag);
  if (missing.length > 0) throw new CliUsageError(`Pass ${missing.join(' and ')}, since there is no terminal to ask in.`);
}

/** A string option's value, or undefined. */
function text(value: string | boolean | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** An error's message without the SDK's `Siren: ` prefix. */
function messageOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^Siren: /, '');
}

/** The Siren as a person reads it: its host and edition, with live in amber, since live is the one that makes a change risky. */
function sirenRow(out: Style, baseUrl: string, edition: string): string {
  return `${new URL(baseUrl).host} · ${edition === 'live' ? out.amber('live') : 'sandbox'}`;
}

/** `path` with the home folder written as `~`, as a shell prints it, or `path` when it lies elsewhere. */
function homeShort(path: string, home: string | undefined): string {
  if (home === undefined || home === '' || home === '/') return path;
  const base = home.replace(/\/+$/, '');
  return path === base || path.startsWith(`${base}/`) ? `~${path.slice(base.length)}` : path;
}
