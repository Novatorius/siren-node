import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { CallbackAccessTokenSource } from '../../auth/callback-access-token-source';
import { createHttpTransport } from '../../client';
import { ConflictError, NotFoundError, SirenError, appErrorCode } from '../../errors';
import { RESERVED_APP_KEYS, RESERVED_APP_KEY_WORDS } from '../../resources/apps';
import type { App, AppFeature, AppFeatureDeclaration, AppRequestRecord } from '../../record-types';
import { FeatureKind } from '../../taxonomy';
import { APP_FILE_NAME, APP_FILE_SCHEMA_PATH, RECIPE_NOTE, appFileTemplate, declarationFor, parseAppFile, placeIn } from '../app-file';
import { appChanges, changeFeature, droppedLine, droppedRecordWords, droppedRecords, storedScopes } from '../app-changes';
import type { ChangeFeature, DroppedRecord, HeldBack } from '../app-changes';
import { clearingLines, holdsBack, openRequestOf, readWaiting, waitingOf, waitingRefusal, withStandings } from '../app-waits';
import type { OpenRequest } from '../app-waits';
import { recordLink } from '../links';
import { APP_KINDS, kindLabel, kindName } from '../app-kinds';
import { contextOf } from '../context';
import { askProgramId, askProgramsOf, awardTransaction, shortId } from './requests';
import { askOrg, findOrg, membershipsOf, orgList } from '../org';
import { askStanding, paysNoConversionType, pickingRecords, pickingWords, recordsPicking, unpickLines, unpickedSummary } from '../feature-picks';
import type { PickingRecord } from '../feature-picks';
import { clean, printReport, styleFor, unbroken, visibleLength, wrapWords } from '../style';
import { DEV_TOOLS_WORDS } from '../sandboxes';
import { SANDBOX_BASE_URL } from '../../http';
import { isoTime, withIsoTimes } from '../times';
import type { Style } from '../style';
import type { CommandContext, CommandInput } from '../context';
import type { StoredSession } from '../credentials';
import { either, suggestions } from '../suggest';
import { CliRefusal, CliUsageError, commandLine, hostName } from '../targets';

/*
 * `siren apps init`, `apply`, `list`, `show`, `on`, `off`, `rotate-key`,
 * `rotate-secret` and `delete`: the app file, the app on Siren, and its key
 * and signing secret on this machine.
 * Contract: docs/architecture/apps-cli.md, "The commands" and "Signing in
 * and the stored files".
 *
 * The files this tool writes: siren.app.json and a line in .gitignore
 * (`apps init`), and the env file `.env.sandbox` or `.env.live` beside the
 * app file, mode 0600 (`apps apply`, `apps rotate-key`, `apps rotate-secret`).
 * credentials.json records the env file's path, never its contents.
 */

/** The three lines of an env file the tool owns. Every other line is kept as it is. */
const ENV_NAMES = ['SIREN_BASE_URL', 'SIREN_API_KEY', 'SIREN_SIGNING_SECRET'] as const;

/** An app key, as Siren's `AppService::KEY_PATTERN` reads it, at most 64 characters. */
const APP_KEY = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/**
 * The app key a command line names, or `CliUsageError` in the tool's words
 * for one Siren cannot hold, so the command answers 2 and sends nothing, not
 * the SDK's refusal, which names a method the person never typed.
 */
export function appKeyArgument(key: string): string {
  if (!isAppKey(key)) {
    throw new CliUsageError(
      `An app key is lowercase letters and digits joined by single dashes, at most 64 characters and never ${RESERVED_APP_KEY_WORDS}, and ${JSON.stringify(key)} is not one.`,
    );
  }
  return key;
}

/** True for a key Siren can hold: the pattern, at most 64 characters, and none of the words Siren keeps for its own routes. */
export function isAppKey(key: string): boolean {
  return key.length <= 64 && APP_KEY.test(key) && !(RESERVED_APP_KEYS as readonly string[]).includes(key);
}

/** The lines `apps init` keeps in .gitignore: the two env files apply writes, by name, and the temporary file each is written through. */
const IGNORED = ['.env.sandbox', '.env.live', '.env.*.tmp'];

/**
 * `siren apps init`: writes siren.app.json in the working folder from the
 * template, never over a file that is there, and adds the env files `apply`
 * writes to .gitignore by name, so their key stays out of git and a
 * committed `.env.example` stays in. Then says where `SIREN_APP_URL` goes,
 * how to add a feature, and how Siren reaches a handler on this machine.
 * Sends nothing.
 */
export async function appsInit(input: CommandInput): Promise<number> {
  const { io, values } = input;
  const typedKey = typeof values.key === 'string';
  const key = typedKey ? (values.key as string) : keyFromFolder(io.cwd);
  if (!isAppKey(key)) throw new CliUsageError(keyProblem(key, typedKey));
  const name = typeof values.name === 'string' && values.name.trim() !== '' ? values.name.trim() : key;

  const org = await orgForInit(input);
  const path = join(io.cwd, APP_FILE_NAME);
  try {
    await writeFile(path, appFileTemplate(key, name, org), { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new CliRefusal(`${APP_FILE_NAME} is already here.`, {
        why: 'init writes a new file only, so it left this one alone.',
        fix: input.command('apps apply'),
        fixWords: 'to send the one here',
      });
    }
    throw error;
  }
  const missing = await keepEnvFilesOutOfGit(io.cwd);
  const style = styleFor(io, 'stdout', {});
  // Live when --live was typed, or when the Siren a hint reaches is live, as after a live login: the hints then carry --live (review round 1, C10).
  const live = values.live === true || /(?:^| )--live(?: |$)/.test(input.command('apps apply'));
  printReport(io, style, {
      headline: `Created ${style.bold(APP_FILE_NAME)}`,
      rows: [
        ['App', key],
        ...(org === undefined ? [] : [['Org', org] as const]),
        ['Feature', `notify · ${kindName('postConversionAction')}`],
        ...(missing.length > 0 ? [['Ignored', `${missing.join(', ')} (added to .gitignore)`] as const] : []),
      ],
      // Review round 2, C2-2: siren listen runs on no Siren today, so init's Next never names it.
      // Review round 3, C3-12 and C3-n21: the address is said once, in a sentence, and Next holds only commands.
      // Review round 5, C5-n12: the step says what to set before it, since Next prints above the tips.
      next: [{ text: style.command(input.command('apps apply')), aside: 'once SIREN_APP_URL in .env names your https handler' }],
      tips: [
        ...(live ? [] : [`On a sandbox with ${DEV_TOOLS_WORDS.name}, the listen command can forward requests to your machine instead, and apply says whether this one has them.`]),
        // Review round 5, C5-5 and C5-n14: the file's $schema answers 404 until this version is published, so no editor completes
        // the features yet, and the tip names the command that lists the kinds a feature takes.
        `Add features in ${APP_FILE_NAME}. ${input.command('apps kinds')} lists the kinds.`,
      ],
    }, values.quiet === true);
  return 0;
}

/**
 * Which rule an app key breaks, in one sentence that names it (review round
 * 3, C3-n4). A key from the folder's name says so, since no --key was typed.
 */
export function keyProblem(key: string, typed: boolean): string {
  const shown = clean(key);
  const rule = (RESERVED_APP_KEYS as readonly string[]).includes(key.toLowerCase())
    ? `"${shown}" names one of Siren's own routes, so no app can take it`
    : [...key].length > 64
      ? 'an app key has at most 64 characters'
      : 'an app key is lowercase letters and digits, joined by single dashes, such as acme-payouts';
  return typed
    ? `--key ${shown} won't do: ${rule}.`
    : `This folder's name, ${shown}, won't do as the app key: ${rule}. Pass --key with another, such as --key acme-payouts.`;
}

/** Adds to `.gitignore` in `folder` each env file line apply writes and it lacks, and answers the lines added. */
async function keepEnvFilesOutOfGit(folder: string): Promise<string[]> {
  const ignorePath = join(folder, '.gitignore');
  const ignored = await readText(ignorePath);
  const have = (ignored ?? '').split(/\r?\n/);
  const missing = IGNORED.filter((line) => !have.includes(line));
  if (missing.length > 0) {
    await writeFile(ignorePath, `${ignored ?? ''}${ignored && !ignored.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`);
  }
  return missing;
}

/**
 * `siren apps pull <key> [file] [--url-env] [--yes] [--json]`: writes
 * siren.app.json, or the file named, from the app on Siren, so `siren apps
 * diff` finds nothing to change straight after (CLI pass 2, finding 6).
 * It reads `GET /apps/{key}` once. The file holds the name, the
 * description, the url, the key's scopes as Siren stores them, the
 * events, the problem contacts and each active feature with the settings
 * its kind takes. An archived feature is left out, since naming it brings
 * it back. `--url-env` writes `${SIREN_APP_URL}` in place of the url, and
 * a file it replaces whose url holds a `${...}` placeholder keeps that
 * placeholder, `--url-env` or not, so the dashboard's pull command never
 * writes one machine's address into a shared file. The
 * file names the organization for a person in several, so later commands
 * act in the same one. It asks before replacing a file, `--yes` skips the
 * question, and with no terminal and no `--yes` it writes nothing. Like
 * init, it keeps the env files apply writes out of git. It prints the
 * url's host, never the url.
 */
export async function appsPull(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  const { io, values } = input;
  const key = await appKeyFor(run, input, 'apps pull');
  const shown = input.args[1] ?? APP_FILE_NAME;
  const path = resolve(io.cwd, shown);
  const session = await run.signedIn();
  const app = await run.siren().apps.retrieve(key);
  const urlEnv = values['url-env'] === true;
  const org = membershipsOf(session).length > 1 ? (run.orgChoice?.org.orgSlug || String(run.orgChoice?.org.orgId ?? session.orgId)) : undefined;
  const before = await readText(path);
  // Apps screen review, round 3, CLI list item 3: a url the file fills from a variable stays a placeholder.
  const placeholder = urlPlaceholderIn(before, key);
  const file = pulledFile(app, org, placeholder ?? (urlEnv ? '${SIREN_APP_URL}' : undefined));
  const json = values.json === true;

  if (before !== undefined && values.yes !== true) {
    const again = run.command(`apps pull ${key}${input.args[1] === undefined ? '' : ` ${shown}`} --yes`);
    if (!io.interactive || json) {
      throw new CliRefusal(`Nothing written: ${shortPath(io.cwd, path)} is already there.`, { why: 'Pulling replaces it with the app on Siren.', fix: again });
    }
    const typed = (await io.prompt(`Replace ${shortPath(io.cwd, path)}? [y/N] `)).trim().toLowerCase();
    if (typed !== 'y' && typed !== 'yes') {
      const err = styleFor(io, 'stderr', values);
      io.stderr(err.rich ? `${err.dim('Nothing written.')}\n` : 'siren: Nothing was written.\n');
      return 1;
    }
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(file, null, 2)}\n`);
  const ignored = await keepEnvFilesOutOfGit(io.cwd);

  if (json) {
    run.print(JSON.stringify({ path: shortPath(io.cwd, path), file }, null, 2));
    return 0;
  }
  const out = styleFor(io, 'stdout', values);
  const active = app.features.filter((item) => item.status !== 'archived');
  const archived = app.features.filter((item) => item.status === 'archived');
  // Review round 2, C2-15: the whole address, path and all, as apply and show print it.
  const host = typeof app.url === 'string' && app.url !== '' ? (shownUrl(app.url) ?? hostOf(app.url)) : undefined;
  const rows: Array<readonly [string, string]> = [
    ...(org === undefined ? [] : [['Org', clean(org)] as const]),
    ['Features', active.length === 0 ? out.dim('none') : clean(active.map((item) => item.key).join(', '))],
    ...(host === undefined
      ? []
      : [['URL', placeholder !== undefined ? `${clean(placeholder)}, kept from the file` : urlEnv ? 'from SIREN_APP_URL' : `${clean(host)}, written in the file`] as const]),
    ...(archived.length > 0 ? [['Left out', `${clean(archived.map((item) => item.key).join(', '))}, archived`] as const] : []),
    ...(ignored.length > 0 ? [['Ignored', `${ignored.join(', ')} (added to .gitignore)`] as const] : []),
  ];
  const filled = host === undefined || placeholder === undefined ? undefined : await filledUrl(placeholder, dirname(path), io.env);
  const urlSet = (io.env.SIREN_APP_URL ?? '') !== '' || (await appVariableLines(dirname(path), '.env')).SIREN_APP_URL !== undefined;
  const tips = [
    // Review round 3, C3-n16: only when neither the shell nor .env beside the file sets it.
    ...(host !== undefined && placeholder === undefined && urlEnv && !urlSet ? ["Set SIREN_APP_URL to the app's url in .env or your shell before you run apply."] : []),
    ...(host !== undefined && placeholder === undefined && !urlEnv ? [`${unbroken('--url-env')} writes \${SIREN_APP_URL} in place of the url, for a url that differs per machine.`] : []),
    // The values never print, since the url may come from the environment.
    ...(filled !== undefined && filled !== app.url ? [`${clean(placeholder!)} here doesn't fill in the url Siren holds, so ${run.command(input.args[1] === undefined ? 'apps diff' : `apps diff ${shown}`)} shows the address change.`] : []),
  ];
  // Review round 2, C2-12: a pulled file has no key beside it unless this folder already held one.
  const envPath = join(dirname(path), run.envFileName());
  const keyTip = await missingKeyTip(run, key, shortPath(io.cwd, envPath), envPath, app.apiKey !== null && app.apiKey !== undefined);
  if (keyTip !== undefined) tips.push(keyTip);
  run.report(out, {
    headline: `Wrote ${out.bold(shortPath(io.cwd, path))} from ${out.bold(clean(key))}`,
    rows,
    next: [{ text: out.command(run.command(input.args[1] === undefined ? 'apps diff' : `apps diff ${shown}`)), aside: 'check the file matches Siren' }],
    tips,
  });
  return 0;
}

/**
 * The url of app `key` in the app file `text` when it holds a `${...}`
 * placeholder, such as `${SIREN_APP_URL}`, else undefined. Pull writes it
 * back as it was, so a pulled file never turns a placeholder into the
 * address one machine filled it with.
 */
function urlPlaceholderIn(text: string | undefined, key: string): string | undefined {
  if (text === undefined) return undefined;
  try {
    const url = (JSON.parse(text) as { apps?: Record<string, { url?: unknown }> }).apps?.[key]?.url;
    return typeof url === 'string' && url.includes('${') ? url : undefined;
  } catch {
    return undefined;
  }
}

/** `url` with each `${NAME}` filled from the shell, else from .env in `folder`, as apply fills it, or undefined when one is unset. */
async function filledUrl(url: string, folder: string, env: Readonly<Record<string, string | undefined>>): Promise<string | undefined> {
  const lines = await appVariableLines(folder, '.env');
  let complete = true;
  const filled = url.replace(/\$\{([^}]*)\}/g, (_whole, name: string) => {
    const value = env[name] !== undefined && env[name] !== '' ? env[name] : lines[name]?.value;
    if (value === undefined || value === '') complete = false;
    return value ?? '';
  });
  return complete ? filled : undefined;
}

/** The app file for `app` as Siren holds it, in the shape `parseAppFile` reads, with `url` in place of the address when given. */
function pulledFile(app: App, org: string | undefined, url: string | undefined): Record<string, unknown> {
  const hasAddress = typeof app.url === 'string' && app.url !== '';
  const scopes = app.apiKey === null || app.apiKey === undefined ? [] : storedScopes(app.apiKey.scopes ?? app.scopes ?? []);
  const features: Record<string, Record<string, unknown>> = {};
  for (const item of app.features) {
    if (item.status === 'archived') continue;
    features[item.key] = pulledFeature(item);
  }
  const body: Record<string, unknown> = {
    name: app.name,
    ...(app.description ? { description: app.description } : {}),
    ...(hasAddress ? { url: url ?? app.url } : {}),
    ...(scopes.length > 0 ? { scopes } : {}),
    ...(hasAddress && Array.isArray(app.events) && app.events.length > 0 ? { events: [...app.events] } : {}),
    ...(Array.isArray(app.contacts) && app.contacts.length > 0 ? { contacts: [...app.contacts] } : {}),
    ...(Object.keys(features).length > 0 ? { features } : {}),
  };
  return { $schema: APP_FILE_SCHEMA_PATH, version: 1, ...(org === undefined ? {} : { org }), description: RECIPE_NOTE, apps: { [app.key]: body } };
}

/** One feature for the file: its kind and name, its description when it has one, and the settings its kind takes. */
function pulledFeature(item: AppFeature): Record<string, unknown> {
  const settings = item.settings ?? {};
  const feature: Record<string, unknown> = { kind: item.kind, name: item.name };
  if (item.description) feature.description = item.description;
  if (item.kind === FeatureKind.PayoutMethod && settings.currencies !== undefined) feature.currencies = [...settings.currencies];
  if (settings.answerWindowMinutes !== undefined) feature.answerWindowMinutes = settings.answerWindowMinutes;
  if (item.kind === FeatureKind.MetricCalculation && settings.scoresMoney === true) feature.scoresMoney = true;
  if (item.kind === FeatureKind.IncentiveType && settings.conversionTypes !== undefined) feature.conversionTypes = [...settings.conversionTypes];
  if (item.kind === FeatureKind.CustomEvent) {
    if (settings.fields !== undefined && Object.keys(settings.fields).length > 0) feature.fields = structuredClone(settings.fields);
    if (settings.domains !== undefined && settings.domains.length > 0) feature.domains = [...settings.domains];
  }
  return feature;
}

/** The host of `url`, or the url's text when it is no url. */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** "Acme (acme), live": the organization a write acts in, and whether it is live, for the question before the write. */
export function orgNamed(session: { orgName: string; orgSlug?: string; orgId: number; edition: string }): string {
  return `${clean(session.orgName)} (${session.orgSlug === undefined ? session.orgId : clean(session.orgSlug)}), ${session.edition === 'production' ? 'live' : 'sandbox'}`;
}

/**
 * The organization `apps init` writes as "org": the one --org names, else,
 * for a person in several, the one they pick when asked in a terminal.
 * None for a person in one organization, for a person not logged in, and
 * with no terminal to ask in. Reads credentials.json and sends nothing.
 */
async function orgForInit(input: CommandInput): Promise<string | undefined> {
  const flag = typeof input.values.org === 'string' && input.values.org !== '' ? input.values.org : undefined;
  const session = (await input.kept?.()) ?? null;
  if (session === null) return flag;
  const memberships = membershipsOf(session);
  if (flag !== undefined) {
    const found = findOrg(memberships, flag);
    if (found === undefined) {
      throw new CliRefusal(`You're not in an organization named ${flag}.`, { why: `--org names it. Yours: ${orgList(memberships)}.`, fix: input.command('orgs'), fixWords: 'to list them' });
    }
    return found.orgSlug || String(found.orgId);
  }
  if (memberships.length < 2 || !input.io.interactive) return undefined;
  const chosen = await askOrg(input.io, memberships, session.orgId);
  return chosen.orgSlug || String(chosen.orgId);
}

/**
 * The `SIREN_APP_` lines of the env file `name` in `folder`, as
 * `NAME=value`, `export NAME=value`, or with the value in quotes, each with
 * its value and the line it is on. The last line wins, as dotenv reads it.
 * Every other line is let go. Empty when there is no such file.
 */
async function appVariableLines(folder: string, name: string): Promise<Record<string, { value: string; line: number }>> {
  const text = await readText(join(folder, name));
  const found: Record<string, { value: string; line: number }> = {};
  for (const [index, line] of (text ?? '').split(/\r?\n/).entries()) {
    const match = /^\s*(?:export\s+)?(SIREN_APP_[A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    let value = match[2]!;
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    found[match[1]!] = { value, line: index + 1 };
  }
  return found;
}

/**
 * An app's url as the tool shows it: the scheme, host and path, so a wrong
 * path shows (review round 2, C2-15). A query, a fragment and a user name
 * or password in the url are left out, since they may hold a secret.
 */
export function shownUrl(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname === '/' ? '' : parsed.pathname}`;
  } catch {
    return undefined;
  }
}

/**
 * True when an app's url names this machine's own address: `localhost` or
 * `127.0.0.1`, as a person writes it for a server they run. A Siren in a
 * container reads that address as the container itself, so apply says so
 * once, before it sends, and names `host.docker.internal`. The url itself is
 * never printed.
 */
function onThisMachine(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === 'localhost' || host === '127.0.0.1';
  } catch {
    return false;
  }
}

/**
 * `siren apps apply [file] [--yes]`: checks the app file, reads the app as
 * Siren holds it with `GET /apps/{key}`, prints each change applying the
 * file would make, and asks
 * before it writes, since the last write wins. It cannot tell a change made
 * in the dashboard from an edit to the file (AP-A1776), so it claims neither. `--yes` skips the question,
 * and with no terminal and no `--yes` it refuses. With nothing to change it
 * says so and writes nothing. Then it declares the app with
 * `PUT /apps/{key}` once, and prints the app without its url. On the first
 * declaration it writes the key and signing secret Siren shows once to the
 * env file beside the app file, and prints the key's prefix and the file's
 * absolute path. On a later one it leaves the env file alone, and says so
 * when that file holds no key. Records the env file's path for `rotate`.
 *
 * Before sending it refuses an env path it could not write as a regular
 * file (AP-A904), and an env file that holds the key of another Siren, so a key is never written through a
 * link and never replaces a key this machine still needs.
 */
export async function appsApply(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  const { io } = input;
  const json = input.values.json === true;
  const plan = await readPlan(input, run, 'apply');
  const { shown, path, parsed, shell, session, key, params, changes, lines, envPath } = plan;
  const out = styleFor(io, 'stdout', input.values);
  const err = styleFor(io, 'stderr', input.values);
  const listens = params.url == null && session.edition !== 'production';
  if (lines.length === 0) {
    if (json) run.print(JSON.stringify({ plan: planData(plan), applied: false }, null, 2));
    else {
      run.print(out.success(`${out.bold(key)} already matches ${shown}. Nothing to send.`));
      keptLines(run, out, plan);
      offNote(run, out, plan);
      // Review round 2, C2-12: a fresh checkout matches Siren but holds no key, since the env file stays out of git.
      const current = plan.current;
      const tip = current === undefined || current === null ? undefined : await missingKeyTip(run, key, shortPath(io.cwd, envPath), envPath, current.apiKey !== null && current.apiKey !== undefined);
      if (tip !== undefined) run.hint(out, tip);
    }
    return 0;
  }
  const org = orgNamed(session);
  if (json && input.values.yes !== true) {
    // A script gets the plan, and nothing is sent without --yes, as with no terminal.
    run.print(JSON.stringify({ plan: planData(plan), applied: false }, null, 2));
    return 1;
  }
  if (!json) printPlan(run, out, plan);
  if (input.values.yes !== true) {
    const question = changes.isNew ? `Make ${key} in ${org}? [y/N] ` : `Apply to ${org}? [y/N] `;
    if (!io.interactive) {
      const again = run.command(input.args[0] === undefined ? 'apps apply --yes' : `apps apply ${shown} --yes`);
      io.stderr(
        err.rich
          ? `${err.warning("Nothing sent: there's no terminal to ask in.")}\n${err.next(`${err.command(again)} applies the plan without asking`)}\n`
          : `siren: Nothing was sent, since there's no terminal to ask in. Run ${again} to apply the plan without asking.\n`,
      );
      return 1;
    }
    // Review round 3, C3-n6: apply keeps dashboard features, so the warning names what it does replace.
    // Review round 4, C4-n3: wrapped, so it fits the terminal.
    if (!changes.isNew) run.print(out.dim(out.wrap('', "This replaces any dashboard change to the names and settings of the file's features.", '')));
    const typed = (await io.prompt(question)).trim().toLowerCase();
    if (typed !== 'yes' && typed !== 'y') {
      io.stderr(err.rich ? `${err.dim('Nothing sent.')}\n` : 'siren: Nothing was sent.\n');
      return 1;
    }
  }
  void path;

  const siren = run.siren();
  const spinner = err.rich ? err.spinner(changes.isNew ? `Making ${key}` : `Applying ${shown}`, (text) => io.stderr(text)) : undefined;
  let app: Awaited<ReturnType<typeof siren.apps.declare>>;
  try {
    app = await siren.apps.declare(key, params);
  } catch (error) {
    // Review round 11: Siren refuses a removal while open requests wait on the feature, and names each one.
    const waiting = waitingOf(error);
    if (waiting !== undefined) throw await waitingRefusal(run, error as SirenError, waiting, run.command(`apps apply${fileWord(input)}`));
    throw noAddressRefusal(run, error, params) ?? error;
  } finally {
    spinner?.cancel();
  }

  const envName = shortPath(io.cwd, envPath);
  const rows: Array<readonly [string, string]> = [];
  const tips: string[] = [];
  let saved: string | false = '';
  if (app.created) saved = await saveSecrets(run, key, envPath, { rawKey: app.rawKey, signingSecret: app.signingSecret }, false);
  // A later declaration that gave the app its first address answers the address's secret once.
  else if (app.signingSecret !== undefined) saved = await saveSecrets(run, key, envPath, { signingSecret: app.signingSecret }, false);
  await run.remember(key, envPath);
  if (saved === false) return 1;
  if (json) {
    // The key and secret went to the env file. They never print, here or anywhere.
    const { rawKey: _rawKey, signingSecret: _signingSecret, ...shownApp } = app as typeof app & { rawKey?: unknown; signingSecret?: unknown };
    run.print(JSON.stringify({ plan: planData(plan), applied: true, app: shownApp }, null, 2));
    return 0;
  }
  if (saved !== '') rows.push([app.created ? 'Key' : 'Secret', saved]);
  // Review round 4, C4-7: the plan already named every change, so the answer lists only the features this apply
  // made, adopted, changed or archived, each with the ref a record picks it by. An unchanged feature stays out.
  const touched = new Set(plan.lineFeatures.filter((feature): feature is ChangeFeature => feature !== null).map((feature) => `${feature.kind} ${feature.key}`));
  // A feature whose state Siren changed shows too, and one the plan can't use keeps its row, since that mark is a warning.
  const held = new Map((plan.current?.features ?? []).map((item) => [item.key, item]));
  const moved = (item: AppFeature) => held.get(item.key)?.status !== item.status;
  for (const item of app.features) if (app.created || touched.has(`${item.kind} ${item.key}`) || moved(item) || planMark(item) !== '') rows.push([clean(item.key), featureRow(item)]);
  const eventsChanged = app.created || plan.lineFeatures.some((feature, at) => feature === null && /\bevents?\b/.test(plan.lines[at] ?? ''));
  if ((eventsChanged || planMark(app.eventsAccess) !== '') && Array.isArray(app.events) && app.events.length > 0) rows.push(['Events', `${clean(app.events.join(', '))}${planMark(app.eventsAccess, ', so Siren does not send them')}`]);
  // The address's source matters when the address is new or moved, not on every apply.
  const addressChanged = app.created || plan.lineFeatures.some((feature, at) => feature === null && /\baddress\b|sends its requests/.test(plan.lines[at] ?? ''));
  if (addressChanged) for (const name of parsed.filled) rows.push(['URL from', `${name}${shell(name) ? '' : ' in .env'}`]);
  if (app.features.some((item) => item.status === 'archived')) {
    const again = unbroken(run.command(input.args[0] === undefined ? 'apps apply' : `apps apply ${shown}`));
    // Review round 11: Siren refuses to archive a feature an open request waits on, so only a record keeps one archived.
    tips.push(`Siren keeps an archived feature while a record selects it, and never calls it. Name it in ${shown} again and run ${again} to bring it back.`);
  }
  if (!app.created) {
    const tip = await missingKeyTip(run, key, envName, envPath, app.apiKey !== null && app.apiKey !== undefined);
    if (tip !== undefined) tips.push(tip);
  }
  // Review round 1, C3: a feature no record picks never fires, so say which, and how to pick each.
  // Review round 4, C4-7: only for the features this apply made or adopted, so the line prints once and not on
  // every apply. apps show still names every unpicked feature.
  const before = new Map((plan.current?.features ?? []).map((item) => [item.key, item]));
  const fresh = (item: AppFeature) => app.created || !before.has(item.key) || (touched.has(`${item.kind} ${item.key}`) && before.get(item.key)?.origin === 'dashboard');
  const unpicked = unpickedSummary(app.features.filter((item) => item.status === 'active' && fresh(item) && recordsPicking(before.get(item.key)) === 0));
  if (unpicked !== undefined) tips.push(clean(unpicked));
  // Review round 1, C24: name the env file the handler loads, and no server file init never wrote.
  if (app.created) tips.push(`Your handler reads its key and secret from ${envName}. With Node, start it with --env-file=${envName}.`);
  const next = app.created
    ? [
        // An app with no address on a sandbox gets its requests through siren listen. Review round 1, C10: a command that runs as printed.
        ...(listens ? [{ text: out.command(run.command('listen --forward-to localhost:3000/siren')) }] : []),
        // A read, which needs no --live.
        { text: out.command(commandLine(run.target, 'apps requests --follow', false)), aside: 'watch what Siren sends it' },
      ]
    : [];
  // Review round 2, C2-17: through a pipe the Next steps and tips go to standard error.
  run.report(out, { headline: `${app.created ? 'Made' : 'Updated'} ${out.bold(key)} in ${clean(session.orgName)}`, rows, next, tips });
  return 0;
}

/**
 * The app file as typed after apply or diff, quoted for a shell, or nothing
 * for the default, so a hint runs on the same file (review round 4, C4-6).
 */
function fileWord(input: CommandInput): string {
  const typed = input.args[0];
  if (typed === undefined) return '';
  return ` ${/^[\w@%+=:,./-]+$/.test(typed) ? typed : `'${typed.replace(/'/g, `'\\''`)}'`}`;
}

/** What apply would do: the file it read, the app it names, and the changes Siren would take. */
interface Plan {
  shown: string;
  path: string;
  parsed: ReturnType<typeof parseAppFile> & { file: NonNullable<ReturnType<typeof parseAppFile>['file']> };
  shell: (name: string) => boolean;
  session: StoredSession;
  key: string;
  params: ReturnType<typeof declarationFor>['params'];
  changes: ReturnType<typeof appChanges>;
  /** The app as Siren held it before, with each feature's `usedBy`, or undefined for a new app. */
  current?: App;
  lines: string[];
  /** Beside each of `lines`, the feature it is about, or null for a line about the app. */
  lineFeatures: Array<ChangeFeature | null>;
  /** Under each line, the records it names: for a dropped feature, each record that selects it, and how many more `usedBy` left out. */
  details: Array<{ records: DroppedRecord[]; more: number; openAsks: number; refused?: boolean; waiting?: OpenRequest[]; after?: string; steps?: string[] }>;
  envPath: string;
  /** False when Siren holds the app and it is off, true when it is on, undefined for a new app. */
  on: boolean | undefined;
}

/**
 * Reads the app file and the app on Siren, and works out what apply would
 * change. Apply first checks the env file it will write to. Diff writes
 * nothing, so it skips that check.
 */
async function readPlan(input: CommandInput, run: CommandContext, mode: 'apply' | 'diff'): Promise<Plan> {
  const { io } = input;
  const shown = input.args[0] ?? APP_FILE_NAME;
  const path = resolve(io.cwd, shown);
  const text = await readText(path);
  if (text === undefined) {
    throw new CliRefusal(`There's no ${shortPath(io.cwd, path)} here.`, {
      why: `${mode} reads the app from ${shown === APP_FILE_NAME ? APP_FILE_NAME : 'the file named'}, so nothing was sent.`,
      fix: run.command('apps init'),
      fixWords: `to write ${APP_FILE_NAME}`,
    });
  }

  // The shell wins over .env beside the file, as Node's --env-file and dotenv do.
  const folder = dirname(path);
  const lines = await appVariableLines(folder, '.env');
  const fromFile = Object.fromEntries(Object.entries(lines).map(([name, { value }]) => [name, value]));
  const shell = (name: string) => io.env[name] !== undefined && io.env[name] !== '';
  const variables = { ...fromFile, ...Object.fromEntries(Object.entries(io.env).filter(([name]) => shell(name))) };
  let parsed = parseAppFile(text, variables);
  // On a sandbox, siren listen carries the requests, so an app may go without a url.
  run.appFilePath = path;
  const withoutUrl = parsed.file === null ? parseAppFile(text, variables, { urlMayBeUnset: true }) : undefined;
  // The edition the target reports, so a file problem shows before anyone is asked to sign in (review of PR 94).
  // Review round 3, C3-n1: --live names a live Siren, where an app needs its url, so the file problem shows with nothing sent.
  // Review round 4, C4-n1: a Siren that can't be reached names no edition, and the file problem shows, as a live
  // Siren's would, in place of "Can't reach". The sandbox's own address needs no read.
  if (withoutUrl?.file && !run.target.live) {
    const edition = run.target.baseUrl === SANDBOX_BASE_URL ? 'sandbox' : await run.targetEdition().catch(() => undefined);
    if (edition !== undefined && edition !== 'production') parsed = withoutUrl;
  }
  if (parsed.file === null) {
    // Apps screen review, round 2, item 5: a value that came from .env is fixed there, so the problem names .env and its line.
    const envFile = shortPath(io.cwd, join(folder, '.env'));
    // CLI pass 3, must-fix 3: the problems print under the ✗ headline, each at its place.
    const problems = parsed.problems.map((problem) => {
      // CLI pass 2, finding 11: a message that already starts with its path, or a shorter part of it, names its place once.
      const segments = problem.path.split('.');
      const named = segments.some((_, at) => problem.message.startsWith(segments.slice(0, at + 1).join('.')));
      const message = `${problem.path === '' || named ? '' : `${problem.path}: `}${problem.message}`;
      const vars = problem.variables ?? [];
      const inEnvFile = vars.length > 0 && vars.every((name) => !shell(name) && lines[name] !== undefined);
      const at = inEnvFile ? `${envFile}:${lines[vars[0]!]!.line}` : vars.length > 0 && vars.every(shell) ? 'your shell' : `${shown}:${problem.line}:${problem.column}`;
      return { at, message, variables: problem.variables };
    });
    // A variable set only in the env file apply writes keys to is one apply never reads for the app file.
    const keyFiles = await Promise.all(['.env.live', '.env.sandbox'].map(async (name) => ({ name: shortPath(io.cwd, join(folder, name)), held: await appVariableLines(folder, name) })));
    const misplaced = (variable: string) => keyFiles.find(({ held }) => held[variable] !== undefined)?.name;
    // Review round 3, C3-n2: a value that is wrong in .env makes .env the file with the problem.
    const inEnv = problems.every((problem) => problem.at.startsWith(`${envFile}:`));
    throw new CliRefusal(`${inEnv ? envFile : shown} has ${problems.length === 1 ? 'a problem' : `${problems.length} problems`}.`, {
      // Review round 3, C3-12: three words carry what the sentence did on every refusal.
      why: 'Nothing was sent.',
      problems,
      // Pass 3 re-check, should-fix 9: a variable that isn't set is fixed in .env, and the file is fine.
      fixLead: unsetVariables(problems, envFile, misplaced) ?? badVariables(problems, shell, envFile) ?? `Fix ${problems.length === 1 ? 'it' : 'them'} in ${shown}, then run`,
      fix: run.command(`${mode === 'apply' ? 'apps apply' : 'apps diff'}${fileWord(input)}`),
      fixWords: 'again',
    });
  }

  const session = await run.signedIn();
  const { key, params } = declarationFor(parsed.file);
  // --json prints the plan and nothing else, so this line goes only to a reader.
  if (input.values.json !== true) for (const name of parsed.unset ?? []) run.print(`${name} is not set, so ${key} has no address. On a sandbox, siren listen sends its requests to your machine.`);
  if (params.url != null && onThisMachine(params.url)) {
    // Every-command run, round 2, B33: only a Siren on this machine runs in a container here. One elsewhere can't
    // reach this machine's own address at all.
    run.warn(
      onThisMachine(run.target.baseUrl)
        ? "siren: The app's url is on this machine's own address, which a Siren running in a container cannot reach. " +
            'Use host.docker.internal in its place, and see "Running against your own Siren Cloud" in the README.'
        : `siren: The app's url is on this machine's own address, which ${hostName(run.target.baseUrl)} cannot reach, since it runs elsewhere. ` +
            'siren listen brings its requests here, or give the app an https url that reaches this machine.',
    );
  }
  const envPath = join(dirname(path), run.envFileName());
  if (mode === 'apply') {
    const problem = await envFileProblem(envPath);
    if (problem !== undefined) {
      throw new CliRefusal(`The tool can't write the key to ${shortPath(io.cwd, envPath)}.`, {
        why: `${problem.line} Nothing was sent.`,
        fixLead: 'Fix the file, then run',
        fix: run.command(`apps apply${fileWord(input)}`),
        fixWords: 'again',
      });
    }
    const held = await envValue(envPath, 'SIREN_BASE_URL');
    if (held !== undefined && held !== run.target.baseUrl) {
      const file = shortPath(io.cwd, envPath);
      throw new CliRefusal(`${file} holds a key for another Siren, ${hostName(held)}.`, {
        why: `Writing this app's key there would lose it, so nothing was sent.`,
        fixLead: `Move ${file} aside to keep its key, then run`,
        fix: run.command(`apps apply${fileWord(input)}`),
        fixWords: 'again',
      });
    }
  }
  const current = await run
    .siren()
    .apps.retrieve(key)
    .catch((error: unknown) => {
      if (error instanceof NotFoundError) return undefined;
      throw error;
    });
  await checkNames(run, input, shown, current, params);
  refuseKeptNames(run, mode, shown, text, key, current, params);
  const changes = appChanges(current, params);
  if (current !== undefined && (current.apiKey === null || current.apiKey === undefined) && (params.scopes ?? []).length > 0) {
    run.warn(
      `siren: ${shown} names scopes, and ${key} holds no key, so they reach nothing. ` +
        `Make one with ${run.command(`apps add-key ${key}`)}, then run ${run.command(`apps apply${fileWord(input)}`)} again to give it these scopes.`,
    );
  }
  // `GET /apps/{key}` gives each feature its `uses` for a person who may change the app (GetApp.php),
  // so apply reads no feature route, which a personal access token cannot reach.
  // Review round 8, C8-1: Siren's `uses` counts a feature's open asks with its records, and `openRequests` holds the
  // asks apart, so the records are the difference, as the delete reads them (review round 7, C7-2).
  const open = changes.dropped.map(({ item }) => (typeof item.uses === 'number' && typeof item.openRequests === 'number' ? Math.max(0, Math.min(item.openRequests, item.uses)) : 0));
  const uses = changes.dropped.map(({ item }, at) => (typeof item.uses === 'number' ? item.uses - open[at]! : undefined));
  changes.dropped.forEach(({ item }, at) => refuseKindChange(item, uses[at], params.features ?? [], shown));
  // Review round 11, R11-3: Siren refuses to archive or delete a feature while an open ask or a tell not yet delivered
  // waits on it (PR 1188, 76a3212fa0 and 7cf342c255), so the plan reads every open request of the app, of every open
  // status and both modes, and says beforehand which removals Siren will refuse, with what clears each request.
  const held = await heldBackBy(run, current, changes.dropped.map(({ item }) => item));
  // Apps screen review, round 2, item 2: each record that selects a dropped feature, named and linked, with what it loses.
  const org = session.orgSlug;
  const pages: Readonly<Record<string, string>> = { program: 'program', distributor: 'distributor', programGroup: 'program_group', collaboratorGroup: 'collaborator_group' };
  const linked = (record: string, id: number | string) => (org === undefined || org === '' || pages[record] === undefined ? undefined : recordLink(run.target.baseUrl, io.env, org, pages[record]!, id));
  const removals = changes.dropped.map(({ item }, at) =>
    droppedLine(
      item,
      uses[at],
      clean(current?.name ?? key),
      droppedRecords(item).map((use) => {
        const url = linked(use.record, use.id);
        return { ...use, ...(use.name === undefined ? {} : { name: clean(use.name) }), ...(url === undefined ? {} : { url }) };
      }),
      open[at],
      held[at],
    ),
  );
  const on = current === undefined ? undefined : current.status === 'active';
  return {
    shown,
    path,
    parsed: parsed as Plan['parsed'],
    shell,
    session,
    key,
    params,
    changes,
    lines: [...changes.lines, ...removals.map(({ line }) => line)],
    lineFeatures: [...changes.lineFeatures, ...changes.dropped.map(({ item }) => changeFeature(item))],
    details: [
      ...changes.lines.map(() => ({ records: [], more: 0, openAsks: 0 })),
      ...removals.map(({ records, more, openAsks, refused, waiting, after, steps }) => ({
        records,
        more,
        openAsks,
        ...(refused === true ? { refused } : {}),
        ...(waiting === undefined ? {} : { waiting }),
        ...(after === undefined ? {} : { after }),
        ...(steps === undefined ? {} : { steps }),
      })),
    ],
    envPath,
    on,
    current,
  };
}

/**
 * For each dropped feature, the open requests that make Siren refuse its
 * removal, or undefined when none waits or the read failed (review round
 * 11, R11-3). The plan read only the tells Siren held for a person before,
 * and only when Siren's `needsAttention` counted one, so a tell still being
 * sent was deleted with its feature in silence. It reads every open status
 * now, asks and tells, as Siren's guard counts them, each ask with its
 * program's standing, so each line names a command Siren takes.
 */
async function heldBackBy(run: CommandContext, app: App | undefined, dropped: readonly AppFeature[]): Promise<Array<HeldBack | undefined>> {
  if (app === undefined || dropped.length === 0) return dropped.map(() => undefined);
  // Siren's `openRequests` counts a feature's open asks, and a tell kind's tells are counted nowhere, so the read
  // runs for a feature with open asks and any feature Siren tells through. A Siren that counts no open asks is one
  // from before the guard, which refuses nothing.
  const tells = new Set(APP_KINDS.filter((entry) => entry.mode === 'tell').map((entry) => entry.kind));
  const mayWait = (item: AppFeature) => tells.has(item.kind) || (typeof item.openRequests === 'number' && item.openRequests > 0);
  if (!dropped.some(mayWait)) return dropped.map(() => undefined);
  const rows = await openRequestsOf(run, app.id);
  if (rows === undefined) return dropped.map(() => undefined);
  const mine = dropped.map((item) => rows.filter((row) => row.feature === item.ref));
  const read = await withStandings(run, mine.flat().map(openRequestOf), mine.flat(), [app]);
  const byId = new Map(read.map((one) => [one.id, one]));
  return mine.map((own) => {
    if (own.length === 0) return undefined;
    const requests = own.map((row) => byId.get(row.id)!);
    return { requests, count: requests.length, steps: clearingLines(requests, requests.length, (words) => run.command(words)) };
  });
}

/**
 * CLI pass 2, finding 5: checks each scope and event the file names, and
 * the app does not hold yet, against the lists the Siren in use serves
 * (`GET /apps/scopes` and `GET /apps/events`), so a typo is refused before
 * the plan with the nearest real name, not by Siren after the question.
 * A list it cannot read, as with a token that may not, leaves the check
 * to Siren. A wildcard scope such as `*` is Siren's to judge too. Prints
 * one line per problem, as the file check does, then refuses.
 */
async function checkNames(run: CommandContext, input: CommandInput, shown: string, current: App | undefined, params: Plan['params']): Promise<void> {
  const heldScopes = new Set<string>(current === undefined ? [] : (current.apiKey?.scopes ?? current.scopes ?? []));
  const heldEvents = new Set<string>(current?.events ?? []);
  // Compared as Siren stores them, so a scope `*` already covers is not new.
  const newScopes = storedScopes(params.scopes ?? []).filter((scope) => !heldScopes.has(scope) && !scope.includes('*'));
  const newEvents = (params.events ?? []).filter((event) => !heldEvents.has(event));
  const problems: string[] = [];
  const siren = run.siren();
  if (newScopes.length > 0) {
    const groups = await siren.apps.scopes().catch(() => undefined);
    const known = groups === undefined ? undefined : Object.values(groups).flatMap((entries) => (entries ?? []).map((entry) => entry.scope));
    for (const scope of known === undefined ? [] : newScopes.filter((scope) => !known.includes(scope))) {
      const offer = suggestions(scope, known!, /:/);
      problems.push(`scopes: "${clean(scope)}" is not a scope an app's key may hold.${offer.length === 0 ? '' : ` Did you mean ${either(offer)}?`}`);
    }
  }
  if (newEvents.length > 0) {
    const catalog = await siren.apps.events().catch(() => undefined);
    const known = catalog?.map((entry) => entry.event);
    for (const event of known === undefined ? [] : newEvents.filter((event) => !known.includes(event))) {
      const offer = suggestions(event, known!, /\./);
      problems.push(`events: Siren sends no event "${clean(event)}".${offer.length === 0 ? '' : ` Did you mean ${either(offer)}?`}`);
    }
  }
  if (problems.length === 0) return;
  const scopesWrong = problems.some((problem) => problem.startsWith('scopes:'));
  const eventsWrong = problems.some((problem) => problem.startsWith('events:'));
  const list = scopesWrong && eventsWrong ? 'apps scopes' : scopesWrong ? 'apps scopes' : 'apps events';
  throw new CliRefusal(`${shown} has ${problems.length === 1 ? 'a problem' : `${problems.length} problems`}.`, {
    why: `Siren offers no such ${scopesWrong && eventsWrong ? 'scope or event' : scopesWrong ? 'scope' : 'event'}, so nothing was sent.`,
    problems: problems.map((problem) => ({ at: shown, message: problem })),
    fix: run.command(list),
    fixWords: scopesWrong && eventsWrong ? `and ${run.command('apps events')} to list what Siren offers` : 'to list what Siren offers',
  });
}

/**
 * Refuses a file feature named like an active dashboard feature the file
 * leaves out, case and surrounding spaces aside, before anything is sent
 * (review round 3, C3-2). Apply keeps such a feature, so both would reach
 * the pickers under one name, and `apps pull` would then write a file the
 * tool refuses. Siren refuses the pair too, from PR 1188's fe8c94568e, and
 * an older Siren takes it, so the tool checks first. A feature the file
 * names by its kind and key is the same feature, and adopts it.
 */
function refuseKeptNames(run: CommandContext, mode: 'apply' | 'diff', shown: string, text: string, key: string, current: App | undefined, params: Plan['params']): void {
  if (current === undefined) return;
  const wanted = params.features ?? [];
  const named = new Set(wanted.map((feature) => `${feature.kind} ${feature.key}`));
  const kept = current.features.filter((item) => item.origin === 'dashboard' && item.status !== 'archived' && !named.has(`${item.kind} ${item.key}`));
  const fold = (name: string) => name.trim().toLowerCase();
  const problems = wanted.flatMap((feature) => {
    const clash = kept.find((item) => fold(item.name) === fold(feature.name));
    if (clash === undefined) return [];
    const path = `apps.${key}.features.${feature.key}.name`;
    const place = placeIn(text, path);
    return [
      {
        at: place === undefined ? shown : `${shown}:${place.line}:${place.column}`,
        message: `${path}: ${clean(clash.key)} (${clean(clash.ref)}), made in the dashboard, is already named "${clean(clash.name)}", and apply keeps it. Rename this feature, or name ${clean(clash.key)} in the file to adopt it.`,
      },
    ];
  });
  if (problems.length === 0) return;
  throw new CliRefusal(`${shown} has ${problems.length === 1 ? 'a problem' : `${problems.length} problems`}.`, {
    why: 'Two features of one app need different names, so the pickers can tell them apart. Nothing was sent.',
    problems,
    fixLead: `Fix ${problems.length === 1 ? 'it' : 'them'} in ${shown}, then run`,
    fix: run.command(`${mode === 'apply' ? 'apps apply' : 'apps diff'}${shown === APP_FILE_NAME ? '' : ` ${shown}`}`),
    fixWords: 'again',
  });
}

/** The plan as a person reads it: a header with the app and the organization, then one marked line per change. */
function printPlan(run: CommandContext, out: Style, plan: Plan): void {
  run.print(`${out.bold('Plan')}  ${out.bold(plan.key)} → ${orgNamed(plan.session)}`);
  run.print('');
  for (const [at, line] of plan.lines.entries()) {
    // A terminal gets lines that fit it. A pipe gets each change on one line, for a script to read.
    const [first = '', ...rest] = out.rich ? wrapWords(line, out.width - 4) : [line];
    run.print(`  ${planMarker(out, line)} ${first}`);
    for (const more of rest) run.print(`    ${more}`);
    const detail = plan.details[at] ?? { records: [], more: 0, openAsks: 0 };
    for (const record of [...detail.records.map(droppedRecordWords), ...(detail.more > 0 ? [`and ${detail.more} more`] : [])]) {
      const [head = '', ...tail] = out.rich ? wrapWords(record, out.width - 8) : [record];
      run.print(`      ${head}`);
      for (const more of tail) run.print(`        ${more}`);
    }
    // Review round 11, R11-3: why Siren refuses the removal, then the line that clears each request it waits on.
    if (detail.after !== undefined) for (const more of out.rich ? wrapWords(detail.after, out.width - 4) : [detail.after]) run.print(`    ${more.replace(/\u00a0/g, ' ')}`);
    for (const step of detail.steps ?? []) {
      const [head = '', ...tail] = out.rich ? wrapWords(step, out.width - 6) : [step];
      run.print(`      ${head.replace(/\u00a0/g, ' ')}`);
      for (const more of tail) run.print(`        ${more.replace(/\u00a0/g, ' ')}`);
    }
  }
  keptLines(run, out, plan);
  const address = plan.params.url == null ? undefined : shownUrl(plan.params.url);
  // Review round 3, C3-n3: the query stays hidden, and the line says so.
  const query = plan.params.url != null && /\?./.test(plan.params.url) ? ' (query left out)' : '';
  if (plan.changes.isNew && address !== undefined) run.print(`  ${out.dim('→')} sends its requests to ${address}${query}`);
  run.print('');
  offNote(run, out, plan);
}

/**
 * The features made in the dashboard that the file leaves out, which apply
 * keeps as they are (Apps screen review, round 2, item 1). They are no
 * change, so they print as a note, and through a pipe each is one line.
 */
function keptLines(run: CommandContext, out: Style, plan: Plan): void {
  // Several kept features share one line, since each line's hint is the same pull.
  const keys = plan.changes.keptFeatures.map((feature) => feature.key);
  const shown = keys.length > 1 ? [`keeps ${listedWords(keys)} from the dashboard. siren apps pull ${plan.key} --yes adds them to the file.`] : plan.changes.kept;
  for (const line of shown) {
    const [first = '', ...rest] = out.rich ? wrapWords(line, out.width - 4) : [line];
    run.print(`  ${out.dim('=')} ${first}`);
    for (const more of rest) run.print(`    ${more}`);
  }
}

/**
 * CLI pass 2, finding 10: a warning that the app is off, so its features
 * get nothing from Siren whatever the file says, and the command that
 * turns it on. Nothing for an app that is on or new.
 */
function offNote(run: CommandContext, out: Style, plan: Plan): void {
  if (plan.on !== false) return;
  run.print(out.warning(`${plan.key} is off, so Siren sends it nothing until ${out.command(run.command(`apps on ${plan.key}`))}.`));
}

/** The plan as data, for `--json`: the app, the organization, whether it is new or matches, and each change as add, remove or change. */
function planData(plan: Plan): Record<string, unknown> {
  const origin = plan.params.url == null ? null : (shownUrl(plan.params.url) ?? null);
  return {
    app: plan.key,
    org: { id: plan.session.orgId, name: plan.session.orgName, slug: plan.session.orgSlug ?? null },
    new: plan.changes.isNew,
    matches: plan.lines.length === 0,
    changes: plan.lines.map((text, at) => ({
      op: /^(adds|makes) /.test(text) ? 'add' : /^(removes|archives) /.test(text) ? 'remove' : 'change',
      text,
      feature: plan.lineFeatures[at] ?? null,
      ...((plan.details[at]?.records.length ?? 0) > 0 ? { records: plan.details[at]!.records, moreRecords: plan.details[at]!.more } : {}),
      ...((plan.details[at]?.openAsks ?? 0) > 0 ? { openAsks: plan.details[at]!.openAsks } : {}),
      // Review round 11, R11-3: Siren refuses this removal, and so the apply, while these requests are open.
      ...(plan.details[at]?.refused === true
        ? {
            refused: true,
            why: plan.details[at]!.after!.replace(/\u00a0/g, ' '),
            waitingRequests: (plan.details[at]!.waiting ?? []).map((one) => ({ id: one.id, mode: one.mode, status: one.status ?? null, feature: one.feature, saleId: one.saleId })),
            clear: (plan.details[at]!.steps ?? []).map((step) => step.replace(/\u00a0/g, ' ').trim()),
          }
        : plan.details[at]?.after !== undefined
          ? { note: plan.details[at]!.after!.replace(/\u00a0/g, ' ') }
          : {}),
    })),
    kept: plan.changes.kept.map((text, at) => ({ text, feature: plan.changes.keptFeatures[at] ?? null })),
    sendsTo: plan.changes.isNew ? origin : null,
    on: plan.on ?? null,
  };
}

/**
 * `siren apps diff [file]`: what apply would change, with nothing sent.
 * It reads the app from Siren, prints the plan or that the file matches,
 * and exits 0 when the file matches and 3 when apply would change
 * something, as `terraform plan -detailed-exitcode` and `git diff
 * --exit-code` do, so a CI check can tell a difference from a failure,
 * which keeps 1 and 2. It needs no --live, since it only reads.
 * `--json` prints the plan as data.
 */
export async function appsDiff(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  const plan = await readPlan(input, run, 'diff');
  if (input.values.json === true) {
    run.print(JSON.stringify(planData(plan), null, 2));
    return plan.lines.length === 0 ? 0 : 3;
  }
  const out = styleFor(input.io, 'stdout', input.values);
  if (plan.lines.length === 0) {
    run.print(out.success(`${out.bold(plan.key)} already matches ${plan.shown}. Nothing to send.`));
    keptLines(run, out, plan);
    offNote(run, out, plan);
    return 0;
  }
  printPlan(run, out, plan);
  // Through a pipe the hint goes to standard error, so standard output holds the plan alone (review round 2, C2-17).
  run.hint(out, `${out.command(run.command(input.args[0] === undefined ? 'apps apply' : `apps apply ${plan.shown}`))} makes these changes.`);
  return 3;
}

/** `+` for what a plan adds, `-` for what it removes, `~` for what it changes, colored when the terminal takes color. */
function planMarker(style: Style, line: string): string {
  if (/^(adds|makes) /.test(line)) return style.green('+');
  if (/^(removes|archives) /.test(line)) return style.red('-');
  return style.amber('~');
}

/** A feature's row after apply: its `app:{id}`, its kind, and any mark for its state or plan. */
function featureRow(item: AppFeature): string {
  const archived = item.status === 'archived' ? ' · archived' : '';
  return `${clean(item.ref)} · ${clean(kindName(item.kind))}${archived}${planMark(item)}`;
}

/** `path` relative to `cwd` when it is inside it, such as `.env.sandbox`, else the absolute path. */
function shortPath(cwd: string, path: string): string {
  const inside = relative(cwd, path);
  return inside !== '' && !inside.startsWith('..') && !isAbsolute(inside) ? inside : path;
}

/**
 * Refuses a file that gives a feature Siren holds a different kind (CLI pass
 * 2, finding 3). A kind locks once Siren makes the feature, so the plan
 * would delete it or archive it and make a new one with a new `app:{id}`,
 * and a record that stores the old id would keep pointing at the old one.
 * `uses` is how many records select it, without its open asks (review round
 * 8, C8-1), undefined when that read failed.
 */
function refuseKindChange(item: AppFeature, uses: number | undefined, wanted: readonly AppFeatureDeclaration[], shown: string): void {
  const next = wanted.find((feature) => feature.key === item.key && feature.kind !== item.kind);
  if (next === undefined) return;
  const article = (label: string) => (/^[AEIOU]/.test(label) ? 'an' : 'a');
  const was = kindLabel(item.kind);
  const now = kindLabel(next.kind);
  const consequence =
    uses === 0
      ? 'Nothing selects it today.'
      : uses === undefined
        ? 'A record that selects it would keep the old one.'
        : `The ${uses === 1 ? 'record that selects' : `${uses} records that select`} it would keep the old one.`;
  throw new CliRefusal(`${item.key} can't change kind.`, {
    why:
      `Siren holds it, ${item.ref}, as ${article(was)} ${was}, and ${shown} makes it ${article(now)} ${now}. ` +
      `A kind locks once made, so this would replace it with a new id. ${consequence} Nothing was sent.`,
    fixText: `Give the ${now} its own key in ${shown}, and keep or remove ${item.key} on its own.`,
  });
}


/**
 * `siren apps scopes [--json]`: the scopes an app's key may hold on this
 * Siren, from `GET /apps/scopes`, one line each with what it allows, or the
 * JSON Siren sent. CLI pass 2, finding 5.
 */
export async function appsScopes(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  await run.signedIn();
  const groups = await run.siren().apps.scopes();
  if (input.values.json === true) {
    run.print(JSON.stringify(groups, null, 2));
    return 0;
  }
  const out = styleFor(input.io, 'stdout', {});
  // An event scope's label is the event's name, such as Transaction, so ALLOWS says what the key may do with it (CLI pass 3).
  const allows = (entry: { resource: string; label: string }) => (entry.resource === 'events' ? `Send ${clean(entry.label).replace(/\bsale\b/gi, 'transaction').toLowerCase()} events` : clean(entry.label));
  const rows = Object.values(groups).flatMap((entries) => (entries ?? []).map((entry) => [clean(entry.scope), allows(entry)]));
  for (const line of out.table(['SCOPE', 'ALLOWS'], rows, widthOf(input, out))) run.print(line);
  // The review's question on two names for one event (review round 1): say which list each name goes in.
  run.aside(out, '');
  run.hint(out, out.dim(`siren.app.json lists these under "scopes". An event: scope, such as event:sale, lets the key send that event to Siren. The events Siren sends your app have other names, such as transaction.created, and go under "events", which ${unbroken(run.command('apps events'))} lists.`));
  return 0;
}

/**
 * `siren apps events [--json]`: the events Siren can send an app's address,
 * from `GET /apps/events`, one line each with what it means, in the order
 * the dashboard groups them, or the JSON Siren sent. CLI pass 2, finding 5.
 */
export async function appsEvents(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  await run.signedIn();
  const catalog = await run.siren().apps.events();
  if (input.values.json === true) {
    // Every list's --json puts its rows under items, as the record lists do (test agents, round 4).
    run.print(JSON.stringify(Array.isArray(catalog) ? { items: catalog } : catalog, null, 2));
    return 0;
  }
  const out = styleFor(input.io, 'stdout', {});
  const rows = catalog.map((entry) => [clean(entry.event), clean(entry.label)]);
  for (const line of out.table(['EVENT', 'MEANS'], rows, widthOf(input, out))) run.print(line);
  run.aside(out, '');
  run.hint(out, out.dim(`siren.app.json lists these under "events", and Siren sends each to the app's url. Sending an event to Siren takes a scope with another name, such as event:sale for a transaction, which goes under "scopes" and ${unbroken(run.command('apps scopes'))} lists.`));
  return 0;
}

/**
 * `siren apps kinds [--json]`: every kind of feature an app can have, from
 * the catalog this build carries (app-kinds.json, Siren's own), with the
 * name the dashboard shows and what Siren does with it. It sends nothing,
 * so it works before a sign-in and with no Siren in reach (review round 5,
 * C5-5: no command printed the kinds, and the schema an editor completes
 * them from isn't published yet).
 */
export async function appsKinds(input: CommandInput): Promise<number> {
  const { io, values } = input;
  if (values.json === true) {
    // Every list's --json puts its rows under items, as the record lists do (test agents, round 4).
    io.stdout(`${JSON.stringify({ items: APP_KINDS.map(({ kind, name, mode, description }) => ({ kind, name, mode, description })) }, null, 2)}\n`);
    return 0;
  }
  const out = styleFor(io, 'stdout', values);
  if (!out.rich) {
    const rows = APP_KINDS.map((entry) => [entry.kind, entry.name, entry.mode, entry.description]);
    for (const line of out.table(['KIND', 'DASHBOARD NAME', 'SIREN', 'WHAT IT DOES'], rows, widthOf(input, out))) io.stdout(`${line}\n`);
    io.stderr(`"kind" in ${APP_FILE_NAME} takes the first column. Under SIREN, tell means Siren tells the app, ask means it waits for the app's answer, and receive means the app sends Siren an event.\n`);
    return 0;
  }
  // Review round 5 fix walk: a table's last column at 80 columns was 14 wide, so each kind reads as its key and name on one line and its sentence under them.
  const blocks = APP_KINDS.map((entry) => [`${out.bold(entry.kind)}  ${entry.name}, ${entry.mode}`, out.wrap('  ', entry.description, '  ')].join('\n'));
  io.stdout(`${blocks.join('\n')}\n\n${out.dim(out.wrap('', `"kind" in ${APP_FILE_NAME} takes the bold key. Tell means Siren tells the app, ask means it waits for the app's answer, and receive means the app sends Siren an event.`, ''))}\n`);
  return 0;
}

/** `siren apps list [--json]`: a count line and a table of the apps, or the JSON Siren sent. */
export async function appsList(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  const session = await run.signedIn();
  // Review round 2, C2-34: newest first, as every other list prints, in the table and in --json.
  const apps = newestFirst(await run.siren().apps.list());
  if (input.values.json === true) {
    // Review round 2, C2-11: every time in --json is ISO 8601 with its offset.
    // Every list's --json puts its rows under items, as the record lists do (test agents, round 4).
    run.print(JSON.stringify({ items: withIsoTimes(apps) }, null, 2));
    return 0;
  }
  const out = styleFor(input.io, 'stdout', {});
  if (apps.length === 0) {
    // Pass 3 re-check, must-fix 2: a sentence that wrapped mid-word becomes a headline and a Next.
    const empty = out
      .report({
        headline: `No apps in ${orgNamed(session)} yet.`,
        mark: false,
        next: [
          { text: out.command(run.command('apps init')), aside: 'write siren.app.json in this folder' },
          { text: out.command(run.command('apps apply')), aside: 'declare the app on Siren and save its key' },
        ],
      })
      .replace(/\n$/, '');
    // An empty list puts nothing on standard output through a pipe, as the count goes to standard error (review round 2, C2-17).
    run.aside(out, empty);
    return 0;
  }
  run.aside(out, out.bold(`${apps.length} ${apps.length === 1 ? 'app' : 'apps'} in ${orgNamed(session)}`));
  if (out.rich) run.print('');
  const rows = apps.map((app) => {
    const count = attentionCount(app);
    return [
      clean(app.key),
      stateCell(out, app),
      String(app.features.length),
      // Review round 2, C2-34: through a pipe the column holds a number a script can read, 0 when none.
      !out.rich ? String(count) : count === 0 ? out.dim('–') : out.bold(out.amber(`${count} ${count === 1 ? 'request' : 'requests'}`)),
      addressCell(out, app),
    ];
  });
  for (const line of out.table(['APP', 'STATE', 'FEATURES', 'ATTENTION', 'ADDRESS'], rows, widthOf(input, out))) run.print(line);
  const waiting = apps.filter((app) => attentionCount(app) > 0);
  if (waiting.length === 1) attentionTip(run, out, waiting[0]!);
  else if (waiting.length > 1) {
    if (out.rich) run.print('');
    run.hint(out, `${out.command(run.command('apps requests --attention'))} lists the requests that need you.`);
  }
  return 0;
}

/** `siren apps show <key> [--json]`: the app in an aligned block, then its features as a table. */
/**
 * The app key in the app file at `path` when it holds one app, or
 * undefined: no file, one the tool can't read, or several apps. The file
 * is checked properly by apply, so this only reads the key.
 */
/**
 * "Set NAME in .env, then run" when every problem is a variable that isn't
 * set, naming the .env beside the app file, else undefined. A variable that
 * sits only in .env.live or .env.sandbox, the files apply writes the key to,
 * is named there, since apply reads the app file's variables from the shell
 * and .env alone (Apps screen review, round 2, item 5).
 */
function unsetVariables(problems: ReadonlyArray<{ message: string }>, envFile = '.env', misplaced: (name: string) => string | undefined = () => undefined): string | undefined {
  const names = problems.map((problem) => /needs the environment variable (SIREN_APP_[A-Z0-9_]+), which is not set/.exec(problem.message)?.[1]);
  if (names.some((name) => name === undefined)) return undefined;
  const unique = [...new Set(names as string[])];
  const listed = (list: string[]) => (list.length === 1 ? list[0]! : `${list.slice(0, -1).join(', ')} and ${list.at(-1)!}`);
  const elsewhere = unique.map((name) => ({ name, file: misplaced(name) })).filter((entry): entry is { name: string; file: string } => entry.file !== undefined);
  if (elsewhere.length > 0) {
    const where = [...new Set(elsewhere.map(({ file }) => file))];
    return `${listed(elsewhere.map(({ name }) => name))} ${elsewhere.length === 1 ? 'is' : 'are'} in ${listed(where)}, which holds the key and secret, and apply reads the app file's variables only from your shell and ${envFile}. Set ${listed(unique)} in ${envFile}, then run`;
  }
  return `Set ${listed(unique)} in ${envFile}, then run`;
}

/**
 * "Fix SIREN_APP_URL in .env, then run" when every problem is about a value
 * a variable filled, named where that variable is set: the shell, which wins,
 * or the .env file beside the app file (Apps screen review, round 2, item 5).
 * Undefined when any problem sits in the file itself.
 */
function badVariables(problems: ReadonlyArray<{ variables?: string[] }>, shell: (name: string) => boolean, envFile = '.env'): string | undefined {
  if (problems.some((problem) => problem.variables === undefined || problem.variables.length === 0)) return undefined;
  const names = [...new Set(problems.flatMap((problem) => problem.variables!))];
  const listed = (list: string[]) => (list.length === 1 ? list[0]! : `${list.slice(0, -1).join(', ')} and ${list.at(-1)!}`);
  const inShell = names.filter(shell);
  const inFile = names.filter((name) => !shell(name));
  const places = [...(inFile.length > 0 ? [`${listed(inFile)} in ${envFile}`] : []), ...(inShell.length > 0 ? [`${listed(inShell)} in your shell`] : [])];
  return `Fix ${places.join(' and ')}, then run`;
}

export async function appKeyInFolder(path: string): Promise<string | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as { apps?: unknown };
    const keys = typeof parsed.apps === 'object' && parsed.apps !== null && !Array.isArray(parsed.apps) ? Object.keys(parsed.apps) : [];
    return keys.length === 1 && isAppKey(keys[0]!) ? keys[0] : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The app a command acts on: the key typed, else the app siren.app.json in
 * this folder names, as apps show, diff and requests read it (review round
 * 3, C3-4). With neither, it says what is missing and gives the line to
 * type, never only a count of arguments.
 */
export async function appKeyFor(run: CommandContext, input: CommandInput, words: string, appFile = run.appFilePath): Promise<string> {
  const given = input.args[0] ?? (await appKeyInFolder(appFile));
  if (given === undefined) {
    throw new CliUsageError(`Name the app, such as ${commandLine(run.target, `${words} acme-payouts`, false)}. In an app's folder, the app ${APP_FILE_NAME} names is the default.`);
  }
  const key = appKeyArgument(given);
  run.appKey = key;
  return key;
}

export async function appsShow(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  // Pass 3 re-check, should-fix 8: in an app's folder, the app is siren.app.json's, as apps requests reads it.
  const key = await appKeyFor(run, input, 'apps show');
  await run.signedIn();
  const app = await run.siren().apps.retrieve(key);
  if (input.values.json === true) {
    // Review round 2, C2-11: every time in --json is ISO 8601 with its offset.
    run.print(JSON.stringify(withIsoTimes(app), null, 2));
    return 0;
  }
  const out = styleFor(input.io, 'stdout', {});
  const prefix = app.apiKey?.prefix ?? app.apiKeyPrefix;
  const events = Array.isArray(app.events) ? app.events : [];
  const rows: Array<readonly [string, string]> = [
    ['State', stateCell(out, app)],
    ['Address', addressCell(out, app)],
    ...(typeof prefix === 'string' && prefix !== '' ? [['Key', `${prefix}…`] as const] : [['Key', out.dim('none')] as const]),
    ...(events.length > 0 ? [['Events', `${clean(events.join(', '))}${planMark(app.eventsAccess, ', so Siren does not send them')}`] as const] : []),
  ];
  // Each feature's kind reads "Post-conversion action (postConversionAction)" when the line fits.
  // When it does not, the code name goes before NAME is cut.
  const width = widthOf(input, out);
  // Review round 1, C3: how many records pick each feature, when Siren says, since one no record picks never fires.
  const counted = app.features.some((item) => Array.isArray(item.usedBy) || typeof item.uses === 'number');
  // Review round 2, C2-4: PICKED BY names each record, such as program 26 · CLI review r2, and not only how many.
  const names = await namedPicks(run, app.features.flatMap(pickingRecords));
  const pickedCell = (item: AppFeature) => {
    const count = recordsPicking(item);
    if (count === 0) return out.rich ? out.dim('none') : 'none';
    // Only the incentive structure's pick says the program pays nothing, since that is the feature Siren never asks.
    const records = pickingRecords(item)
      .map((use) => names.get(`${use.record} ${String(use.id)}`) ?? use)
      .map((use) => (item.kind === 'incentiveType' ? use : { ...use, paysNothing: false }));
    if (records.length === 0) return String(count);
    const shown = records.slice(0, 3).map((use) => clean(pickingWords(use)));
    return `${shown.join(', ')}${records.length > 3 ? ` and ${records.length - 3} more` : ''}`;
  };
  const featureRows = (label: (kind: string) => string) =>
    app.features.map((item) => [
      clean(item.ref),
      clean(item.key),
      clean(label(item.kind)),
      ...(counted ? [pickedCell(item)] : []),
      // Review round 3, C3-n9: through a pipe the state has a column of its own, so a script never reads it out of NAME.
      ...(out.rich ? [] : [clean(item.status)]),
      `${clean(item.name)}${out.rich && item.status === 'archived' ? out.dim(' · archived') : ''}${planMark(item).replace(/^ {2}/, ' · ')}`,
    ]);
  const HEADERS = ['ID', 'KEY', 'KIND', ...(counted ? ['PICKED BY'] : []), ...(out.rich ? [] : ['STATE']), 'NAME'];
  const full = featureRows(kindLabel);
  const fitsFull = out.table(HEADERS, full, Number.POSITIVE_INFINITY).every((line) => visibleLength(line) <= width);
  // Review round 4, C4-7: a narrow terminal gets the short kind names, with no Kinds row that names them again.
  const features = fitsFull ? full : featureRows(kindName);

  // The demo printed "cli-demo  cli-demo" for an app named after its key, so the name shows only when it differs.
  const named = clean(app.name) === clean(app.key) || clean(app.name) === '' ? '' : `  ${clean(app.name)}`;
  run.print(out.report({ headline: `${out.bold(clean(app.key))}${named}`, rows, mark: false }).replace(/\n$/, ''));
  if (app.features.length > 0) {
    run.print('');
    for (const line of out.table(HEADERS, features, width)) run.print(line);
  }
  // Review round 8, C8-n2: a feature no record picks still has its open asks sent, so it gets its own line, never "never calls it".
  const asking = (item: AppFeature) => (typeof item.openRequests === 'number' ? item.openRequests : 0);
  const quiet = counted ? app.features.filter((item) => item.status === 'active' && recordsPicking(item) === 0 && asking(item) === 0) : [];
  // Review round 9, C9-n2: Siren's openRequests counts asks only, so an open tell for a feature nothing picks is read too.
  const tells = quiet.length > 0 && attentionCount(app) > 0 ? await heldTellsOf(run, app.id) : [];
  const told = quiet.filter((item) => tells.some((tell) => tell.feature === item.ref));
  const unpicked = unpickedSummary(quiet.filter((item) => !told.includes(item)));
  const stillAsked = counted ? app.features.filter((item) => item.status === 'active' && recordsPicking(item) === 0 && asking(item) > 0) : [];
  if ((unpicked !== undefined || stillAsked.length > 0 || told.length > 0) && out.rich) run.print('');
  if (unpicked !== undefined) run.hint(out, clean(unpicked));
  for (const item of told) {
    const mine = tells.filter((tell) => tell.feature === item.ref);
    const one = mine.length === 1;
    const list = one ? run.command(`apps requests ${shortId(mine[0]!.id)}`) : run.command(`apps requests --app ${clean(app.key)}`);
    run.aside(
      out,
      out.next(
        `No record picks ${clean(item.key)} now, and Siren holds ${one ? `its tell ${shortId(mine[0]!.id)}` : `its ${mine.length} tells`} for you, which ${one ? 'goes' : 'go'} to the app if ${one ? "it's" : "they're"} sent again. ${out.command(unbroken(list))} ${one ? 'shows it' : 'lists them'}.`,
      ),
    );
  }
  for (const item of stillAsked) {
    const count = asking(item);
    // An incentive type's asks for programs that pay another way now are dropped by Siren (PR 1188's 289fa1603d).
    if (item.kind === 'incentiveType') {
      run.hint(out, `No program pays through ${clean(item.key)} now, so Siren drops its ${count === 1 ? 'open ask' : `${count} open asks`}, and ${count === 1 ? 'that transaction earns' : 'those transactions earn'} nothing from the app.`);
      continue;
    }
    run.aside(
      out,
      out.next(
        `No record picks ${clean(item.key)} now, and Siren still sends its ${count === 1 ? 'open ask' : `${count} open asks`} until ${count === 1 ? "it's" : "they're"} answered or closed. ${out.command(unbroken(run.command(`apps requests --app ${clean(app.key)}`)))} lists ${count === 1 ? 'it' : 'them'}.`,
      ),
    );
  }
  if (attentionCount(app) > 0) attentionTip(run, out, app);
  return 0;
}

/** How many of the app's requests need a person, or 0 when Siren sends no count. */
/**
 * What to do when the env file beside the app file holds no key for an app
 * Siren has, as a fresh clone, a teammate, a CI job or a coding agent's
 * checkout finds it, since the env file stays out of git (review round 2,
 * C2-12). Undefined when the file holds the key and its signing secret.
 * `holdsKey` is whether Siren says the app has a key. A running service
 * may hold that key, so the tip says rotating revokes it (CLI pass 2,
 * finding 2), and add-key makes a first key only.
 */
async function missingKeyTip(run: CommandContext, key: string, envName: string, envPath: string, holdsKey: boolean): Promise<string | undefined> {
  const hasKey = (await envValue(envPath, 'SIREN_API_KEY')) !== undefined;
  const hasSecret = (await envValue(envPath, 'SIREN_SIGNING_SECRET')) !== undefined;
  if (hasKey && hasSecret) return undefined;
  // An app made in the dashboard may hold no key, and Siren refuses to rotate one it lacks (409 `app_key_missing`).
  if (!holdsKey) return `${key} holds no key, so ${envName} has none. ${unbroken(run.command(`apps add-key ${key}`))} makes one and saves it there.`;
  // Review round 3, C3-12: one sentence for what is missing, and one for the command that fills it.
  if (hasKey) return `${envName} holds no signing secret for ${key}. ${unbroken(run.command(`apps rotate-secret ${key}`))} saves a new one here, and every other copy then needs it.`;
  return `${envName} holds no key for ${key}. If this folder needs one, ${unbroken(run.command(`apps rotate-key ${key}`))} saves a new one here and revokes the one in use.`;
}

/** The apps newest first, by when Siren made them, then by id, as the other lists print. */
function newestFirst(apps: readonly App[]): App[] {
  const made = (app: App) => (typeof app.dateCreated === 'string' ? (isoTime(app.dateCreated) ?? app.dateCreated) : '');
  return [...apps].sort((a, b) => (made(a) === made(b) ? Number(b.id) - Number(a.id) : made(a) < made(b) ? 1 : -1));
}

/** The most records a view reads names for, so a feature picked by many costs a few reads at most. */
const NAMED_PICKS = 10;

/**
 * `uses` with each program's, distributor's, program group's or
 * collaborator group's name and status, read from Siren for the first
 * {@link NAMED_PICKS}. A read that fails leaves the record unnamed, so a
 * view never fails for want of a name (review round 2, C2-4).
 */
async function namedPicks(run: CommandContext, uses: readonly PickingRecord[]): Promise<Map<string, PickingRecord>> {
  const siren = run.siren();
  const readers: Record<string, ((id: number) => Promise<{ name?: unknown; status?: unknown }>) | undefined> = {
    // Review round 4, C4-1: Siren's default fields leave the incentive's settings out, so the read names them.
    program: (id) => siren.programs.retrieve(id, { fields: ['id', 'name', 'status', 'incentiveType', 'incentiveTypeArgs'] }) as Promise<{ name?: unknown; status?: unknown }>,
    distributor: (id) => siren.distributors.retrieve(id) as Promise<{ name?: unknown; status?: unknown }>,
    // GET /apps/{key} names these programGroup and collaboratorGroup (AppService::usedBy()).
    programGroup: (id) => siren.programGroups.retrieve(id) as Promise<{ name?: unknown; status?: unknown }>,
    collaboratorGroup: (id) => siren.collaboratorGroups.retrieve(id) as Promise<{ name?: unknown; status?: unknown }>,
  };
  const unique = [...new Map(uses.map((use) => [`${use.record} ${String(use.id)}`, use])).values()];
  const named = await Promise.all(
    unique.map(async (use, at) => {
      const read = readers[use.record];
      const id = Number(use.id);
      if (at >= NAMED_PICKS || read === undefined || !Number.isInteger(id)) return use;
      try {
        const record = await read(id);
        // Review round 4, C4-1: a program paid by an app that names no conversion type never asks it, so its pick says so.
        const nothing = use.record === 'program' && paysNoConversionType(record as { incentiveType?: unknown; incentiveTypeArgs?: unknown });
        return {
          ...use,
          ...(typeof record.name === 'string' ? { name: clean(record.name) } : {}),
          ...(typeof record.status === 'string' ? { status: record.status } : {}),
          ...(nothing ? { paysNothing: true } : {}),
        };
      } catch {
        return use;
      }
    }),
  );
  return new Map(named.map((use) => [`${use.record} ${String(use.id)}`, use]));
}

function attentionCount(app: App): number {
  return typeof app.needsAttention === 'number' && app.needsAttention > 0 ? app.needsAttention : 0;
}

/** `● on` green or `○ off` dim in a terminal, `on` or `off` elsewhere. */
function stateCell(style: Style, app: App): string {
  if (app.status === 'active') return style.rich ? style.green('● on') : 'on';
  return style.rich ? style.dim('○ off') : 'off';
}

/** The host Siren sends the app's requests to, or `key only` for an app with no address. Never the whole url. */
function addressCell(style: Style, app: App): string {
  if (typeof app.url !== 'string' || app.url === '') return style.dim('key only');
  // Review round 2, C2-15: the whole address Siren sends to, path and all, so a wrong path shows.
  const shown = shownUrl(app.url);
  return shown === undefined ? style.dim('an address') : clean(shown);
}

/** The widest a table may be: the terminal's columns, 80 in a terminal of unknown size, and no limit in a pipe. */
function widthOf(_input: CommandInput, style: Style): number {
  return style.rich ? style.width : Number.POSITIVE_INFINITY;
}

/** The tip under an app with requests that need a person: how many, and the command that lists them. */
function attentionTip(run: CommandContext, out: Style, app: App): void {
  const count = attentionCount(app);
  if (out.rich) run.print('');
  run.hint(out, `${out.command(run.command(`apps requests --app ${app.key} --attention`))} lists the ${count} that ${count === 1 ? 'needs' : 'need'} you.`);
}

/** `siren apps on <key>`: turns the app on. */
export function appsOn(input: CommandInput): Promise<number> {
  return setStatus(input, 'active');
}

/** `siren apps off <key>`: turns the app off. Siren stops calling it. */
export function appsOff(input: CommandInput): Promise<number> {
  return setStatus(input, 'inactive');
}

/**
 * `siren apps rotate-key <key> [--app-file <path>] [--yes]`: gives the app a
 * new key with `POST /apps/{key}/key/rotate`, and writes it to the env file
 * as `SIREN_API_KEY`. Siren revokes the old key at once, so it asks first.
 */
export function appsRotateKey(input: CommandInput): Promise<number> {
  return rotatePart(input, 'key');
}

/**
 * `siren apps rotate-secret <key> [--app-file <path>] [--yes]`: gives the
 * app's address a new signing secret with `POST /apps/{key}/secret/rotate`,
 * and writes it to the env file as `SIREN_SIGNING_SECRET`. Siren signs with
 * the new secret at once, so it asks first.
 */
export function appsRotateSecret(input: CommandInput): Promise<number> {
  return rotatePart(input, 'secret');
}

/**
 * `siren apps add-key <key> [--app-file <path>]`: makes a key for an app
 * that holds none with `POST /apps/{key}/key`, and writes it to the env
 * file as `SIREN_API_KEY`. The key holds no scopes until the next
 * `siren apps apply` gives it the file's. Nothing is revoked, so it does not
 * ask. Siren answers 409 `app_key_exists` for an app that holds a key.
 */
export function appsAddKey(input: CommandInput): Promise<number> {
  return rotatePart(input, 'add-key');
}

/**
 * Rotates one secret, or makes the key, and writes it to the env file `apply` recorded, or
 * beside the app file `--app-file` names, replacing only its own line and
 * `SIREN_BASE_URL`, mode 0600, through a temporary file and a rename. With
 * neither it refuses before sending, since Siren shows the new secret once
 * and it would have nowhere known to go. It asks before sending, since the
 * old secret stops working at once: `--yes` skips the question, and with no
 * terminal and no `--yes` it refuses.
 */
async function rotatePart(input: CommandInput, part: 'key' | 'secret' | 'add-key'): Promise<number> {
  const run = contextOf(input);
  const { io, values } = input;
  const command = part === 'key' ? 'apps rotate-key' : part === 'secret' ? 'apps rotate-secret' : 'apps add-key';
  const key = await appKeyFor(run, input, command, typeof values['app-file'] === 'string' ? resolve(io.cwd, values['app-file']) : run.appFilePath);
  const session = await run.signedIn();

  let envPath: string | undefined;
  if (typeof values['app-file'] === 'string') {
    const appFile = resolve(io.cwd, values['app-file']);
    if (!(await isFile(appFile))) {
      throw new CliRefusal(`There's no ${shortPath(io.cwd, appFile)} here.`, {
        why: '--app-file names the app file whose folder holds the key, so nothing was sent.',
        fix: run.command(`${command} ${key} --app-file <path to siren.app.json>`),
      });
    }
    envPath = join(dirname(appFile), run.envFileName());
  } else {
    // Review round 2, C2-12: a fresh checkout has no record of the env file, so the app file here that names the app says where it goes.
    envPath = session.envFiles?.[key] ?? ((await appKeyInFolder(run.appFilePath)) === key ? join(dirname(run.appFilePath), run.envFileName()) : undefined);
  }
  if (envPath === undefined) {
    // Every-command run, B5: Siren's own word comes first, so an app it lacks, or a key-only app's missing secret, reads
    // as that, not as a lost env file. The read changes nothing.
    let app: App;
    try {
      app = await run.siren().apps.retrieve(key);
    } catch (error) {
      if (error instanceof NotFoundError) {
        throw new CliRefusal(`${clean(session.orgName)} has no app ${key}.`, { why: 'Nothing was sent.', fix: run.command('apps list'), fixWords: 'to list the apps' });
      }
      throw error;
    }
    if (part === 'secret' && app.address === null) throw noSecretRefusal(run, key);
    throw new CliRefusal(`The tool doesn't know where ${key}'s ${part === 'secret' ? 'signing secret' : 'key'} is kept.`, {
      why: 'This machine has no record of its env file, so nothing changed.',
      fix: run.command(`${command} ${key} --app-file <path to siren.app.json>`),
      fixWords: 'to put the new one beside that file',
    });
  }
  const what = part === 'key' ? 'the old key' : part === 'secret' ? 'the old signing secret' : 'the app';
  const problem = await envFileProblem(envPath);
  const still = part === 'add-key' ? '' : `, and ${what} still works`;
  if (problem !== undefined) {
    throw new CliRefusal(`The tool can't write to ${shortPath(io.cwd, envPath)}.`, {
      why: `${problem.line} Nothing was sent${still}.`,
      fixLead: 'Fix the file, then run',
      fix: run.command(`${command} ${key}`),
      fixWords: 'again',
    });
  }
  const held = await envValue(envPath, 'SIREN_BASE_URL');
  if (held !== undefined && held !== run.target.baseUrl) {
    const file = shortPath(io.cwd, envPath);
    throw new CliRefusal(`${file} holds a key for another Siren, ${hostName(held)}.`, {
      why: `Writing ${key}'s ${part === 'secret' ? 'secret' : 'key'} there would lose it, so nothing was sent${still}.`,
      fixLead: `Move ${file} aside to keep its key, then run`,
      fix: run.command(`${command} ${key}`),
      fixWords: 'again',
    });
  }
  const out = styleFor(io, 'stdout', values);
  if (part !== 'add-key' && values.yes !== true) {
    const why = part === 'key' ? 'The old key stops working at once.' : 'Siren signs with the new secret at once, and the app refuses requests until it reads it.';
    if (!io.interactive) throw new CliRefusal('Nothing sent: rotating needs a yes.', { why, fix: run.command(`${command} ${key} --yes`) });
    run.print(
      out.warning(
        part === 'key'
          ? 'Rotating the key revokes the old one at once, so anything still using it stops working.'
          : 'Rotating the signing secret makes Siren sign with the new one at once.',
      ),
    );
    const typed = (await io.prompt(`Rotate it in ${orgNamed(run.current())}? [y/N] `)).trim().toLowerCase();
    if (typed !== 'yes' && typed !== 'y') {
      // Saying no is the person's choice, so it reads as a quiet line, with exit 1 kept for scripts.
      const err = styleFor(io, 'stderr', values);
      io.stderr(err.rich ? `${err.dim(`Nothing sent. ${what.charAt(0).toUpperCase()}${what.slice(1)} still works.`)}\n` : `siren: Nothing was sent, and ${what} still works.\n`);
      return 1;
    }
  }

  const siren = run.siren();
  let secrets: ShownSecrets;
  try {
    secrets =
      part === 'key'
        ? { rawKey: (await siren.apps.rotateKey(key)).rawKey }
        : part === 'secret'
          ? { signingSecret: (await siren.apps.rotateSecret(key)).signingSecret }
          : { rawKey: (await siren.apps.createKey(key)).rawKey };
  } catch (error) {
    throw partRefusal(run, key, error) ?? error;
  }
  const saved = await saveSecrets(run, key, envPath, secrets, part !== 'add-key');
  await run.remember(key, envPath);
  if (saved === false) return 1;
  const report =
    part === 'key'
      ? { headline: `Rotated the key of ${out.bold(key)}`, rows: [['Key', saved]] as const, tips: ['Siren revoked the old key. Restart your app so it reads the new one.'] }
      : part === 'secret'
        ? {
            headline: `Rotated the signing secret of ${out.bold(key)}`,
            rows: [['Secret', saved.replace(/^the new signing secret /, '')]] as const,
            tips: ['Siren signs with the new secret from now on. Restart your app so it reads it.'],
          }
        : {
            headline: `Made a key for ${out.bold(key)}`,
            rows: [['Key', saved]] as const,
            next: [{ text: out.command(run.command('apps apply')), aside: 'give the key the scopes your app file names' }],
          };
  run.report(out, report);
  return 0;
}

/**
 * The tool's words for Siren's 409 when the app lacks the part a command
 * changes, or already holds the key `add-key` would make
 * (AppPartRefusedException on Siren's feat/apps at c8dbb1ab3), naming the
 * one command that fits the app. Undefined for any other error.
 */
/** The refusal for a key-only app's signing secret, which it has none of. */
function noSecretRefusal(run: CommandContext, key: string): CliRefusal {
  return new CliRefusal(`${key} has no address, so it has no signing secret.`, {
    why: "Siren signs only what it sends to an app's url, so nothing changed.",
    fixLead: 'Give it a url in its app file, then run',
    fix: run.command('apps apply'),
  });
}

function partRefusal(run: CommandContext, key: string, error: unknown): CliRefusal | undefined {
  if (!(error instanceof ConflictError)) return undefined;
  switch (appErrorCode(error)) {
    case 'app_key_missing':
      return new CliRefusal(`${key} has no key yet.`, { why: "There's nothing to rotate, so nothing changed.", fix: run.command(`apps add-key ${key}`), fixWords: 'to make one' });
    case 'app_key_exists':
      return new CliRefusal(`${key} already has a key.`, {
        why: 'add-key makes a first key only, so nothing changed.',
        fix: run.command(`apps rotate-key ${key}`),
        fixWords: 'to replace it. The old one stops working at once',
      });
    case 'app_address_missing':
      return noSecretRefusal(run, key);
    default:
      return undefined;
  }
}

/**
 * `siren apps delete <key> --yes`: deletes the app and revokes its key.
 * Without `--yes` it asks for the key in a terminal, and refuses elsewhere.
 * A 409 `app_in_use` names the records that still use its features, with
 * `siren apps off`, and the open asks, with `siren apps requests --app`.
 */
export async function appsDelete(input: CommandInput): Promise<number> {
  const run = contextOf(input);
  const { io, values } = input;
  const key = await appKeyFor(run, input, 'apps delete');
  // CLI pass 3, should-fix 12: the question names the organization, as every other write question does,
  // so it asks after the organization is settled, and the warning goes on a line of its own.
  // Review round 5, C5-4: the session comes first, so the refusal for want of a yes names --live where it is needed,
  // and its line runs as printed on the first try.
  const session = await run.signedIn();
  const asking = values.yes !== true && io.interactive;
  if (values.yes !== true) {
    let typed: string | undefined;
    if (asking) {
      // Pass 3 re-check, must-fix 2: the question is its own wrapped lines, and the answer goes on a short prompt,
      // so a long key and organization never push the typed answer past 80 columns.
      const out = styleFor(io, 'stdout', values);
      run.print(out.warning(`Deleting ${out.bold(key)} from ${orgNamed(session)} can't be undone.`));
      run.print(out.rich ? out.wrap('  ', `It revokes the key. Type ${out.bold(key)} to delete it.`) : `It revokes the key. Type ${key} to delete it.`);
      // Review round 8, C8-n6: "App key", so no one pastes the API key here and prints it on the screen.
      typed = (await io.prompt('App key: ')).trim();
    }
    if (typed !== key) {
      throw new CliRefusal(io.interactive ? `Nothing deleted: you typed something other than ${key}.` : 'Nothing deleted: deleting needs a yes.', {
        why: 'It revokes the key and cannot be undone.',
        // Pass 3 re-check, should-fix 13: after a wrong answer, ask again, and never skip the check that failed.
        ...(io.interactive ? { fix: run.command(`apps delete ${key}`), fixWords: 'to be asked again' } : { fix: run.command(`apps delete ${key} --yes`) }),
      });
    }
  }
  try {
    await run.siren().apps.delete(key);
  } catch (error) {
    if (error instanceof ConflictError && appErrorCode(error) === 'app_in_use') throw await inUseRefusal(run, key, error);
    throw error;
  }
  const out = styleFor(io, 'stdout', values);
  run.print(out.success(`Deleted ${out.bold(key)}. Its key no longer works.`));
  // Review round 2, C2-32: the env file kept the revoked key and secret, and nothing said so. The tool takes out
  // the two lines it wrote there, leaving every other line, and says which file changed.
  const envPath = await envFileOf(run, key);
  if (envPath !== undefined) {
    const where = shortPath(io.cwd, envPath);
    try {
      if (await dropEnvLines(envPath, ['SIREN_API_KEY', 'SIREN_SIGNING_SECRET'])) run.hint(out, `Took the revoked key and signing secret out of ${where}.`);
    } catch {
      run.aside(out, out.warning(`${where} still holds the revoked key and signing secret. Take out SIREN_API_KEY and SIREN_SIGNING_SECRET there.`));
    }
  }
  return 0;
}

/**
 * The env file that holds `key`'s key on this machine: the one the session
 * recorded when apply or rotate wrote it, else the one beside the app file
 * in this folder when that file names `key`. Undefined when there is none.
 */
async function envFileOf(run: CommandContext, key: string): Promise<string | undefined> {
  const recorded = run.current().envFiles?.[key];
  if (recorded !== undefined && (await isFile(recorded))) return recorded;
  if ((await appKeyInFolder(run.appFilePath)) !== key) return undefined;
  const beside = join(dirname(run.appFilePath), run.envFileName());
  return (await isFile(beside)) ? beside : undefined;
}

/**
 * Takes the lines that set `names` out of the env file at `path`, keeping
 * every other line, through a new file of mode 0600 and a rename, as
 * {@link writeEnvLines} writes. Answers whether a line went. Refuses a
 * symbolic link or a file that is not a regular one.
 */
async function dropEnvLines(path: string, names: readonly string[]): Promise<boolean> {
  const problem = await envFileProblem(path);
  if (problem !== undefined && problem.kind === 'link') throw new Error(problem.line);
  const text = (await readText(path)) ?? '';
  const lines = text === '' ? [] : text.replace(/\n$/, '').split('\n');
  const kept = lines.filter((line) => !names.some((name) => line.startsWith(`${name}=`)));
  if (kept.length === lines.length) return false;
  const temporary = join(dirname(path), `${basename(path)}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await writeFile(temporary, kept.length === 0 ? '' : `${kept.join('\n')}\n`, { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  return true;
}

/**
 * `  requires Pro` beside a feature or the events the plan cannot use, read
 * from Siren's `entitled` and `requiredPlan` (AppPlanAccess on Siren's
 * int/preview-apps). The plan is the one Siren names, never a guess: when
 * `requiredPlan` is null the mark says only that the plan cannot use it.
 * Nothing when Siren sends no `entitled`, as an older Siren does not.
 */
function planMark(access: { entitled?: unknown; requiredPlan?: unknown } | undefined, then = ''): string {
  if (access === undefined || access === null || access.entitled !== false) return '';
  const plan = typeof access.requiredPlan === 'string' && access.requiredPlan !== '' ? access.requiredPlan : undefined;
  if (plan === undefined) return `  your plan cannot use it${then}`;
  const named = clean(plan);
  return `  requires ${named.charAt(0).toUpperCase()}${named.slice(1)}${then}`;
}

/**
 * The kinds whose ask holds a transaction's obligation while Siren waits for the app's
 * answer, as the dashboard's Turn off dialog names them (Siren's
 * frontend/src/platform/saas/apps/apps.ts, `SALE_HOLDING_KINDS`).
 */
const SALE_HOLDING_KINDS: readonly string[] = ['incentiveType', 'incentiveResolver', 'transactionFilter', 'engagementCalculation', 'engagementFilter', 'programGroupSorter'];

/**
 * What turning `app` off does, in one line, in the dashboard's words (review
 * round 3, C3-7). An app with a feature that holds a transaction's obligation names how
 * many transactions wait on it now, from Siren's `waitingSales`, and how long each
 * waits: 24 hours, with the time the app is off left out, and never more
 * than 7 days (Siren PR 1188, Alex's ruling of 2026-11-28). Any other app's
 * calls wait to be sent again once it is on.
 */
export function offWords(app: Pick<App, 'name' | 'key' | 'features' | 'waitingSales'>): string {
  const name = clean(app.name || app.key);
  if (!app.features.some((item) => item.status === 'active' && SALE_HOLDING_KINDS.includes(item.kind))) {
    return `Each call Siren skips waits as Needs attention, to send again once ${name} is on.`;
  }
  const waiting = typeof app.waitingSales === 'number' ? app.waitingSales : undefined;
  // Review round 5, C5-6: with no transaction waiting, how long one would wait is said nowhere it matters, so it goes.
  if (waiting === 0) return `No transaction waits on ${name} now.`;
  const now = waiting === undefined ? '' : `${waiting === 1 ? '1 transaction waits' : `${waiting} transactions wait`} on ${name} now. `;
  return `${now}A transaction waits 24 hours for its answer, not counting time off, and never more than 7 days.`;
}

/**
 * Turns the app on or off and prints its new state. Turning off reads the
 * app first, so it can say what waits on it, and on a live organization it
 * asks, as the other live changes do: `--yes` skips the question, and with
 * no terminal and no `--yes` nothing changes (review round 3, C3-7).
 */
async function setStatus(input: CommandInput, status: 'active' | 'inactive'): Promise<number> {
  const run = contextOf(input);
  const { io, values } = input;
  const key = await appKeyFor(run, input, status === 'active' ? 'apps on' : 'apps off');
  const session = await run.signedIn();
  const out = styleFor(io, 'stdout', values);
  let words: string | undefined;
  if (status === 'inactive') {
    const before = await run.siren().apps.retrieve(key);
    words = offWords(before);
    if (before.status === 'active' && session.edition === 'production' && values.yes !== true) {
      const again = run.command(`apps off ${key} --yes`);
      if (!io.interactive) {
        throw new CliRefusal('Nothing was turned off.', { why: `Turning off ${key} in ${orgNamed(session)} needs a yes, and there is no terminal to ask in. ${words}`, fix: again });
      }
      // Review round 4, C4-n15: the line before the question hangs no indent under an unmarked first line.
      run.print(out.rich ? out.wrap('', words, '') : words);
      const typed = (await io.prompt(`Turn off ${key} in ${orgNamed(session)}? [y/N] `)).trim().toLowerCase();
      if (typed !== 'y' && typed !== 'yes') {
        const err = styleFor(io, 'stderr', values);
        io.stderr(err.rich ? `${err.dim('Nothing was turned off.')}\n` : 'siren: Nothing was turned off.\n');
        return 1;
      }
      words = undefined;
    }
  }
  const app = await run.siren().apps.setStatus(key, status);
  const shown = out.bold(clean(app.key));
  if (app.status === 'active') {
    // Review round 4, C4-3: Siren holds the requests it skipped while the app was off for a person, and turning
    // the app on sends none of them, so the answer says how many wait, from Siren's needsAttention.
    const held = attentionCount(app);
    run.print(out.success(`${shown} is on. Siren sends it new requests.`));
    if (held > 0) {
      // Review round 5, C5-4: the command goes on its own line, whole, never inside wrapped words.
      const line = `${held === 1 ? '1 request waits' : `${held} requests wait`} for you, and turning it on doesn't send ${held === 1 ? 'it' : 'them'}.`;
      run.print(out.rich ? out.wrap('  ', line) : line);
      run.hint(out, `${out.command(unbroken(run.command(`apps requests --app ${clean(app.key)} --attention`)))} lists ${held === 1 ? 'it' : 'them'}.`);
    }
    return 0;
  }
  run.print(out.success(`${shown} is off. Siren sends it nothing.`));
  // Review round 4, C4-7: the waiting line is part of the answer, so through a pipe it goes to standard output with it.
  if (words !== undefined) run.print(out.rich ? out.wrap('  ', words) : words);
  // Pass 3 re-check, should-fix 12: the command that undoes it goes on a tip, as other commands' do.
  run.hint(out, `${out.command(run.command(`apps on ${clean(app.key)}`))} turns it back on.`);
  return 0;
}

/**
 * The statuses of an ask that holds its app's delete, as Siren counts them
 * (AppOpenRequests::OPEN_STATUSES on Siren PR 1188). A tell never holds it.
 */
const OPEN_ASK_STATUSES = ['pending', 'sent', 'answered', 'applying', 'needs_attention'] as const;

/**
 * The statuses a person may close an ask from (AppRequestCloser::CLOSABLE on
 * Siren PR 1188), when it holds no answer and is no payout's.
 */
const CLOSABLE_STATUSES: readonly string[] = ['pending', 'sent', 'delivered', 'needs_attention'];

/** The app's open asks, newest first, read once per open status, or undefined when a read fails. */
async function openAsksOf(run: CommandContext, appId: number): Promise<AppRequestRecord[] | undefined> {
  const siren = run.siren();
  try {
    const pages = await Promise.all(OPEN_ASK_STATUSES.map((status) => siren.apps.requests.list({ appId, status, limit: 100 })));
    return pages
      .flat()
      .filter((row) => row.mode === 'ask')
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  } catch {
    return undefined;
  }
}

/**
 * Every open request of the app that holds a removal back, asks and tells,
 * oldest first, or undefined when a read fails (review round 11, R11-3).
 */
async function openRequestsOf(run: CommandContext, appId: number): Promise<AppRequestRecord[] | undefined> {
  const siren = run.siren();
  try {
    const pages = await Promise.all(OPEN_ASK_STATUSES.map((status) => siren.apps.requests.list({ appId, status, limit: 100 })));
    return pages
      .flat()
      .filter(holdsBack)
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  } catch {
    return undefined;
  }
}

/**
 * The app's tells Siren holds for a person, or none when the read fails
 * (review round 9, C9-n2). A resend still sends one, whatever picks its
 * feature now.
 */
async function heldTellsOf(run: CommandContext, appId: number): Promise<AppRequestRecord[]> {
  try {
    return (await run.siren().apps.requests.list({ appId, status: 'needs_attention', limit: 100 })).filter((row) => row.mode === 'tell');
  } catch {
    return [];
  }
}

/** Most close lines a refusal prints. The rest are counted, with the list that shows them. */
const CLOSE_LINES = 5;

/**
 * The lines that end the app's open asks (review round 7, C7-2): one
 * `apps close` line for each ask a person may close, which runs as printed,
 * and a line for each that waits on Siren, such as an answer being applied.
 * Two or more close lines share one sentence above them (review round 8,
 * C8-n1). `closing` lists the short ids the close lines end, for the
 * delete's lead, and `rest` counts the closable asks past them.
 */
function openAskSteps(run: CommandContext, key: string, asks: readonly AppRequestRecord[]): { steps: string[]; closing: string[]; rest: number } {
  const steps: string[] = [];
  const closing: string[] = [];
  const closable = asks.filter((ask) => CLOSABLE_STATUSES.includes(ask.status) && (ask.answeredBy === null || ask.answeredBy === undefined) && ask.kind !== 'payoutMethod' && ask.kind !== 'fulfillmentMethod');
  const waiting = asks.filter((ask) => !closable.includes(ask));
  const shown = closable.slice(0, CLOSE_LINES);
  const transactions = shown.filter((ask) => awardTransaction(ask.subject) !== undefined).length;
  if (shown.length === 1) {
    const short = shortId(shown[0]!.id);
    closing.push(short);
    steps.push(`Close ${short} first${transactions === 1 ? ', and its transaction creates no obligation from the app' : ''}: ${unbroken(run.command(`apps close ${short} --yes`))}`);
  } else if (shown.length > 1) {
    const about = transactions === shown.length ? ', and their transactions earn nothing from the app' : transactions > 0 ? ', and the transactions they ask about earn nothing from the app' : '';
    steps.push(`Close ${closable.length > CLOSE_LINES ? `these ${shown.length} asks` : 'these asks'} first${about}:`);
    for (const ask of shown) {
      const short = shortId(ask.id);
      closing.push(short);
      // Indented with no-break spaces, which print as spaces, so each command sits under the sentence whole.
      steps.push(`\u00a0\u00a0${unbroken(run.command(`apps close ${short} --yes`))}`);
    }
  }
  const rest = Math.max(0, closable.length - CLOSE_LINES);
  if (rest > 0) {
    steps.push(`${rest} more ${rest === 1 ? 'ask waits' : 'asks wait'} to be closed, which ${unbroken(run.command(`apps requests --app ${key}`))} lists.`);
  }
  for (const ask of waiting) {
    const short = shortId(ask.id);
    if (ask.status === 'answered' || ask.status === 'applying') steps.push(`Siren is applying the app's answer to ${short}, which ends it.`);
    else if (ask.kind === 'payoutMethod' || ask.kind === 'fulfillmentMethod') steps.push(`Answer ${short} by hand with what the app did, which ${unbroken(run.command(`apps requests ${short}`))} shows.`);
    else steps.push(`Send ${short} again to apply the answer it holds: ${unbroken(run.command(`apps resend ${short}`))}`);
  }
  return { steps, closing, rest };
}

/**
 * The lines a delete that records or open asks still hold gets. Siren's
 * 409 counts, for each feature, the records that select it and its open
 * asks together in `uses`, and the app's open asks again in `openRequests`
 * (AppService::uses and assertNotInUse on Siren PR 1188). So the tool reads
 * the app with `GET /apps/{key}`, whose features hold `uses` and
 * `openRequests` apart, and takes the records as the difference (review
 * round 7, C7-2). It reads the open asks by status and prints the line that
 * closes each one. An app that is on and has records is told it can turn
 * off instead, and one already off is told to change the records. When the
 * app read fails, both ways are named.
 */
export async function inUseRefusal(run: CommandContext, key: string, error: SirenError, again?: string): Promise<CliRefusal> {
  const data = (typeof error.data === 'object' && error.data !== null ? error.data : {}) as { uses?: unknown; openRequests?: unknown };
  const counted = typeof data.uses === 'object' && data.uses !== null && !Array.isArray(data.uses) ? Object.entries(data.uses as Record<string, unknown>) : [];
  const app = await run
    .siren()
    .apps.retrieve(key)
    .catch(() => undefined);
  // Each feature's records, without its open asks, which Siren's uses also counts.
  const recordsOf = (ref: string, count: unknown): number => {
    const item = app?.features.find((feature) => feature.ref === ref);
    if (item === undefined || typeof item.uses !== 'number') return typeof count === 'number' ? count : 0;
    return Math.max(0, item.uses - (typeof item.openRequests === 'number' ? item.openRequests : 0));
  };
  const uses = counted.map(([ref, count]) => [ref, recordsOf(ref, count)] as const).filter(([, count]) => count > 0);
  const listed = waitingOf(error);
  const open = listed?.count ?? (typeof data.openRequests === 'number' ? data.openRequests : 0);
  const asks = listed === undefined && open > 0 && app !== undefined ? await openAsksOf(run, app.id) : undefined;
  // Review round 11: a Siren whose app_in_use lists the requests that wait gets each one's own clearing line, as
  // app_requests_waiting does.
  const ending =
    listed !== undefined
      ? { steps: clearingLines(await readWaiting(run, listed, app === undefined ? undefined : [app]), listed.count, (words) => run.command(words)), closing: listed.requests.slice(0, 5).map((one) => shortId(one.id)), rest: Math.max(0, listed.count - 5) }
      : asks === undefined || asks.length === 0
        ? { steps: [], closing: [], rest: 0 }
        : openAskSteps(run, key, asks);
  // Review round 8, C8-n1: with more asks than close lines, the delete waits for the rest too, so its lead says so.
  // Review round 12, R12-n4: the requests Siren lists clear by an answer or a send as well as a close. An older
  // Siren's asks get close lines only.
  const thenRun = ending.rest === 0 ? 'Then run' : listed === undefined ? 'Once every open ask is closed, run' : 'Once every open request is cleared, run';
  const why: string[] = [];
  if (uses.length > 0) why.push(`Records still select its features: ${uses.map(([ref, count]) => `${ref} (${String(count)})`).join(', ')}.`);
  if (open > 0) {
    // The asks as read, when they were, since an ask may end or start between the 409 and the read.
    const ids = listed !== undefined ? listed.requests.map((one) => one.id) : (asks ?? []).map((ask) => ask.id);
    const count = listed !== undefined ? listed.count : asks !== undefined && asks.length > 0 ? asks.length : open;
    const noun = listed !== undefined ? (count === 1 ? 'open request' : 'open requests') : count === 1 ? 'open ask' : 'open asks';
    const named = ids.length > 0 && ids.length <= CLOSE_LINES && ids.length === count ? `: ${listedWords(ids.map(shortId))}` : '';
    why.push(named === '' ? `It has ${count} ${noun}, which ${run.command(`apps requests --app ${key}`)} lists.` : `It has ${count} ${noun}${named}.`);
  }
  if (why.length === 0) why.push(error.message);
  const headline = `${key} is still in use, so Siren kept it.`;
  // Review round 12, R12-3: the raw `delete /apps/<key>` gives the same refusal, with its own command to run again.
  const deleteAgain = again ?? run.command(`apps delete ${key} --yes`);
  if (uses.length === 0) {
    if (ending.steps.length > 0) return new CliRefusal(headline, { why: why.join(' '), steps: ending.steps, fixLead: thenRun, fix: deleteAgain });
    return new CliRefusal(headline, { why: why.join(' '), fixLead: 'Answer its open asks, or wait for them to end, then run', fix: deleteAgain });
  }
  const status = app?.status;
  // Review round 2, C2-4: the refusal names each record that still picks a feature, and the line that unpicks it where this build has one.
  const picks = (app?.features ?? []).flatMap((item) => pickingRecords(item).map((use) => ({ use, ref: item.ref, kind: item.kind })));
  const steps: string[] = [];
  /** The programs that still pay through the app once their lines run. */
  const paying: string[] = [];
  if (picks.length > 0) {
    const names = await namedPicks(run, picks.map(({ use }) => use));
    // Review round 3, C3-3: one line per record, taking every feature of this app off it at once.
    const records = new Map<string, { use: PickingRecord; features: Array<{ ref: string; kind: string }> }>();
    for (const { use, ref, kind } of picks) {
      const id = `${use.record} ${String(use.id)}`;
      const entry = records.get(id) ?? { use: names.get(id) ?? use, features: [] };
      entry.features.push({ ref, kind });
      records.set(id, entry);
    }
    const groups = [...records.values()];
    paying.push(...groups.filter(({ use, features }) => use.record === 'program' && features.some((feature) => feature.kind === 'incentiveType')).map(({ use }) => String(use.id)));
    // A deleted program still holds its picks, so it says so.
    why.splice(0, 1, ...groups.map(({ use, features }) => `${upperFirst(clean(pickingWords(use))).replace(/, deleted$/, ', though deleted,')} still selects ${listedWords(features.map((feature) => feature.ref))}.`));
    const http = createHttpTransport({ accessToken: new CallbackAccessTokenSource(() => run.accessToken(), () => run.refresh()), httpClient: run.io.httpClient, baseUrl: run.target.baseUrl });
    const read = (path: string, query: Record<string, string>) => http.requestData<unknown>({ method: 'GET', path, query, retriable: true });
    for (const lines of await Promise.all(groups.map(({ use, features }) => unpickLines(use, features, (words) => unbroken(run.command(words)), read)))) if (lines !== undefined) steps.push(...lines);
  }
  if (steps.length > 0) {
    // Review round 5, C5-4: a program that still pays through the app keeps it after the first line, so the delete
    // waits until that program pays another way, and "then" is said only when the lines before it are enough.
    // Each record's line on its own, and the lines that end its open asks (review round 7, C7-2), then the delete,
    // with turning it off as the other way. The delete's lead names the asks the close lines end.
    // Review round 8, C8-n1: with more open asks than close lines, the lead waits for every one, so the delete it prints runs.
    // Review round 11: the requests come first, since Siren refuses to move a program off the app while one of its asks waits.
    // Review round 12, R12-n4: the requests Siren lists clear by an answer or a send as well as a close. An older
    // Siren's asks get close lines only, so they are closed.
    const done = listed === undefined ? 'closed' : 'cleared';
    const closed = ending.rest > 0 ? (listed === undefined ? ' and every open ask is closed' : ' and every open request is cleared') : ending.closing.length === 0 ? '' : ` and ${ending.closing.length === 1 ? `${ending.closing[0]!} is` : `${listedWords(ending.closing)} are`} ${done}`;
    return new CliRefusal(headline, {
      why: why.join(' '),
      steps: listed === undefined ? [...steps, ...ending.steps] : [...ending.steps, ...steps],
      ...(paying.length === 0
        ? { fixLead: thenRun, fix: deleteAgain, fixWords: 'again' }
        : { fixLead: `Once ${paying.length === 1 ? `program ${paying[0]} pays` : `programs ${listedWords(paying)} pay`} another way${closed}, run`, fix: deleteAgain }),
      // Review round 5, C5-6: the other way in one short line.
      ...(status === 'inactive' ? {} : { note: `${run.command(`apps off ${key}`)} turns it off and keeps what it did.` }),
    });
  }
  const change = 'change each record that selects those features to another choice, then run';
  const askSteps = ending.steps.length === 0 ? {} : { steps: ending.steps };
  if (status === 'active' || status === undefined) {
    return new CliRefusal(headline, {
      why: why.join(' '),
      ...askSteps,
      ...(status === undefined ? { fixLead: 'If it is on, run' } : {}),
      fix: run.command(`apps off ${key}`),
      fixWords: `to stop Siren calling it now and keep what it already did. To delete it, ${change} ${deleteAgain}`,
    });
  }
  return new CliRefusal(headline, {
    why: [...why, 'It is already off, so Siren no longer calls it.'].join(' '),
    ...askSteps,
    fixLead: `To delete it, ${change}`,
    fix: deleteAgain,
  });
}

/** `a`, `a and b`, `a, b and c`. */
function listedWords(words: readonly string[]): string {
  return words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)!}`;
}

/** The text with its first letter in capitals. */
function upperFirst(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The secrets one answer showed once. An app with no address gets no signing secret. */
interface ShownSecrets {
  rawKey?: string;
  signingSecret?: string;
}

/**
 * Writes the key, the secret or both, as Siren showed them once, to the env
 * file, replacing only `SIREN_BASE_URL` and the lines it has a value for,
 * mode 0600, and prints the key's prefix and the file's absolute path. It
 * never writes an empty line for a secret Siren did not send. `apply` and `rotate` have already refused a file
 * that holds another Siren's key. When a write the checks before sending
 * could not foresee fails, says on standard error that Siren issued a secret
 * it could not save and names `siren apps rotate-key` or `rotate-secret`,
 * which issue a new one, and, after a rotation, that the old one left in
 * the file is revoked. Never
 * prints either value, and answers false.
 */
export async function saveSecrets(run: CommandContext, key: string, envPath: string, secrets: ShownSecrets, revoked: boolean): Promise<string | false> {
  const { rawKey, signingSecret } = secrets;
  const both = rawKey !== undefined && signingSecret !== undefined;
  try {
    await writeEnvLines(envPath, {
      SIREN_BASE_URL: run.target.baseUrl,
      ...(rawKey === undefined ? {} : { SIREN_API_KEY: rawKey }),
      ...(signingSecret === undefined ? {} : { SIREN_SIGNING_SECRET: signingSecret }),
    });
  } catch (error) {
    const what = both ? 'a new key and signing secret' : rawKey !== undefined ? 'a new key' : 'a new signing secret';
    const again = [
      ...(rawKey !== undefined ? [`${run.command(`apps rotate-key ${key}`)} to issue a new key`] : []),
      ...(signingSecret !== undefined ? [`${run.command(`apps rotate-secret ${key}`)} to issue a new signing secret`] : []),
    ];
    const old = rawKey !== undefined ? 'The old key' : 'The old signing secret';
    run.warn(
      `Siren issued ${what} for ${key}, and ${both ? 'they' : 'it'} could not be saved to ${envPath} (${(error as Error).message}). ` +
        (revoked ? `${old} in ${envPath} was revoked when Siren rotated it, so stop using it. ` : '') +
        `Siren shows each secret only once, so ${both ? 'they are' : 'it is'} lost. Run ${again.join(', and ')}.`,
    );
    return false;
  }
  const where = shortPath(run.io.cwd, envPath);
  if (both) return `${rawKey.slice(0, 16)}… in ${where}, with its signing secret`;
  if (rawKey !== undefined) return `${rawKey.slice(0, 16)}… in ${where}`;
  return `the new signing secret in ${where}`;
}

/**
 * Replaces each line `entries` names, or adds it at the end, keeping every
 * other line, the lines it leaves out included. Writes the whole text to a new file made with mode 0600
 * beside it and renames that over the env file, as `CredentialStore` writes
 * credentials.json, so the key is never in a wider file, a crash leaves the
 * old file whole, and a link planted at the path is replaced, not followed.
 * Refuses a path that is a symbolic link or not a regular file.
 */
async function writeEnvLines(path: string, entries: Readonly<Partial<Record<(typeof ENV_NAMES)[number], string>>>): Promise<void> {
  const problem = await envFileProblem(path);
  if (problem !== undefined) throw new Error(problem.line);
  const text = (await readText(path)) ?? '';
  const lines = text === '' ? [] : text.replace(/\n$/, '').split('\n');
  for (const name of ENV_NAMES) {
    const value = entries[name];
    if (value === undefined) continue;
    const at = lines.findIndex((line) => line.startsWith(`${name}=`));
    if (at >= 0) lines[at] = `${name}=${value}`;
    else lines.push(`${name}=${value}`);
  }
  // `.env.sandbox.<hex>.tmp`, which the `.env.*` line apps init writes to .gitignore covers, so a
  // crash before the rename cannot leave a key git would stage.
  const temporary = join(dirname(path), `${basename(path)}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await writeFile(temporary, `${lines.join('\n')}\n`, { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/**
 * Why the tool cannot write a key to `path` as a regular file: it is a
 * symbolic link, it is there and not a regular file, its folder does not
 * exist, or its folder cannot be written to, which the rename needs. Or why
 * it will not: the file holds one of the names the tool writes on more than
 * one line. The tool would replace one, and a loader that reads the other,
 * as examples/apps/acme/env.mjs reads the last, would keep a key Siren just
 * revoked, so every command refuses before it sends.
 * Undefined when the path is a regular file or not there, in a folder the
 * tool can write to. `apply` and `rotate` ask before sending, by the
 * orchestrator's ruling in the slice 8 fix round (AP-A904), since Siren
 * issues a pair once.
 */
async function envFileProblem(path: string): Promise<{ kind: 'link' | 'other'; line: string } | undefined> {
  let found;
  try {
    found = await lstat(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
  }
  if (found?.isSymbolicLink()) {
    return { kind: 'link', line: `${path} is a symbolic link, and the tool writes a key only to a regular file it can see. Replace the link with a file.` };
  }
  if (found !== undefined && !found.isFile()) return { kind: 'other', line: `${path} is not a regular file, so the tool cannot write a key to it.` };
  const folder = dirname(path);
  try {
    await access(folder, constants.W_OK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'other', line: `${folder} does not exist, so the tool cannot write ${path}.` };
    return { kind: 'other', line: `The tool cannot write to ${folder}, so it cannot save ${path}.` };
  }
  if (found !== undefined) {
    const lines = ((await readText(path)) ?? '').split(/\r?\n/);
    for (const name of ENV_NAMES) {
      const at = lines.flatMap((line, index) => (line.startsWith(`${name}=`) ? [index + 1] : []));
      if (at.length > 1) {
        const shown = `${at.slice(0, -1).join(', ')} and ${at.at(-1)}`;
        return {
          kind: 'other',
          line: `${path} holds ${name} on lines ${shown}, and a program that reads it takes only one of them. Keep the line you use, delete the other, then run the command again.`,
        };
      }
    }
  }
  return undefined;
}

/** The value of `name` in the env file, or undefined when the file or the line is missing. */
async function envValue(path: string, name: string): Promise<string | undefined> {
  const text = await readText(path);
  const line = text?.split(/\r?\n/).find((entry) => entry.startsWith(`${name}=`));
  return line === undefined ? undefined : line.slice(name.length + 1);
}

/** A file's text, or undefined when there is no file. */
async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** True when `path` is a file. */
async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** An app key made from the working folder's name, for `apps init` without `--key`. */
function keyFromFolder(cwd: string): string {
  const key = basename(cwd).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64).replace(/-+$/, '');
  return key === '' || key === 'requests' ? 'my-app' : key;
}

/**
 * Review round 1, C2: a Siren that has no `siren listen` yet refuses an app
 * with features and no address, 409 `app_features_need_key_and_address`
 * (AppsOwnPartsFlowTest.php). Siren's sentence says what it lacks, not what
 * to do, so the tool says the fix: the address in SIREN_APP_URL. Undefined
 * for any other error, which prints as it always does.
 */
function noAddressRefusal(run: CommandContext, error: unknown, params: Plan['params']): CliRefusal | undefined {
  if (params.url != null || appErrorCode(error) !== 'app_features_need_key_and_address') return undefined;
  const data = (error as { data?: unknown }).data;
  const missing = typeof data === 'object' && data !== null ? (data as { missing?: unknown }).missing : undefined;
  if (Array.isArray(missing) && !missing.includes('address')) return undefined;
  return new CliRefusal(`${hostName(run.target.baseUrl)} needs an address for an app with features, so nothing was sent.`, {
    why: "This Siren doesn't have siren listen yet, so the app can't go without one.",
    fixLead: "Set SIREN_APP_URL to your handler's https address in .env, then run",
    fix: run.command('apps apply'),
    fixWords: 'again',
  });
}
