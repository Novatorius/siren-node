import { parseArgs } from 'node:util';
import type { ParseArgsConfig } from 'node:util';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { APP_FILE_NAME } from './app-file';
import * as apply from './commands/apply';
import * as listen from './commands/listen';
import * as logs from './commands/logs';
import * as appsTest from './commands/apps-test';
import * as fixtures from './commands/fixtures';
import * as simulate from './commands/simulate';
import * as conditionSets from './commands/condition-sets';
import * as enrollers from './commands/enrollers';
import * as explain from './commands/explain';
import * as open from './commands/open';
import * as recipes from './commands/recipes';
import * as docs from './commands/docs';
import * as planPreview from './commands/plan-preview';
import * as recipeSchema from './commands/recipe-schema-command';
import * as plans from './commands/plans';
import { fieldProblems, fieldsLine } from './validation';
import * as trigger from './commands/trigger';
import * as requests from './commands/requests';
import * as records from './commands/resources';
import { RESOURCE_COMMANDS } from './resources.generated';
import * as sandbox from './commands/sandbox';
import * as seed from './commands/seed';
import * as session from './commands/session';
import { CommandContext, tokenRefusal } from './context';
import type { CommandHandler } from './context';
import { CredentialStore } from './credentials';
import { firstRun, welcome } from './hook';
import type { HookCard } from './hook';
import type { CliIo } from './io';
import { CliRefusal, CliUsageError, LIVE_BASE_URL, commandLine, fixSentence, hostName, httpDetail, resolveTarget } from './targets';
import { nearest } from './suggest';
import { unknownCodeWords } from './refusal-fields';
import { waitingOf, waitingRefusal } from './app-waits';
import { Style, clean, hanging, styleFor, wrapWords } from './style';
import { DEV_TOOLS_WORDS } from './sandboxes';
import { ConnectionError, NotFoundError, SirenError, appErrorCode } from '../errors';
import { SANDBOX_BASE_URL } from '../http';
import type { Target, TargetFlags } from './targets';

/**
 * The version `siren --version` prints, the package's.
 */
export { CLI_VERSION } from './version';
import { CLI_VERSION } from './version';

/**
 * The commands, in the order `siren --help` lists them. The architecture
 * note (docs/architecture/apps-cli.md, "The commands") says what each one
 * sends and prints.
 */
export const COMMANDS = [
  'signup',
  'login',
  'logout',
  'whoami',
  'orgs',
  'apps init',
  'apps apply',
  'apps diff',
  'apps pull',
  'apps list',
  'apps show',
  'apps scopes',
  'apps events',
  'apps kinds',
  'apps requests',
  'apps answer',
  'apps resend',
  'apps close',
  'apps rotate-key',
  'apps rotate-secret',
  'apps add-key',
  'apps on',
  'apps off',
  'apps delete',
  'listen',
  'trigger',
  'trigger ask',
  'logs tail',
  'simulate',
  'fixtures',
  'apps test',
  'sandbox create',
  'sandbox list',
  'sandbox reset',
  'sandbox inbox',
  'seed',
  'recipe preview',
  'recipe check',
  'recipe apply',
  'recipe status',
  'recipe imports',
  'recipe undo',
  'recipe export',
  'recipe catalog',
  'recipe schema',
  'recipe show',
  'recipe fetch',
  'explain',
  'plan list',
  'plan create',
  'plan get',
  'plan update',
  'plan merge',
  'plan changes',
  'plan preview',
  'plan simulate',
  'plan launch',
  'plan undo',
  'plan delete',
  'docs get',
  'condition-sets list',
  'condition-sets get',
  'condition-sets matches',
  'condition-sets create',
  'condition-sets conditions',
  'enrollers list',
  'enrollers get',
  'enrollers log',
  'enrollers run',
  'enrollers create',
  'enrollers activate',
  'enrollers deactivate',
  'open',
] as const;

/** One of {@link COMMANDS}. */
export type Command = (typeof COMMANDS)[number];

type Options = NonNullable<ParseArgsConfig['options']>;

/**
 * The headings `siren --help` lists the commands under, in order, as gh
 * groups its own. Developer tools holds listen, trigger, logs and the other
 * commands that test an app against Siren. Records holds the commands
 * generated from Siren's API, which {@link recordRows} lists.
 */
// Plans come second, so a reader looking to set up, change or roll back a setup finds them first (test agents, round 7).
const GROUPS = ['Getting started', 'Plans', 'Recipes', 'Apps', 'Requests', 'Developer tools', 'Sandbox', 'Condition sets', 'Enrollers', 'Records', 'Account'] as const;

/** One command's line: its options, how many arguments follow its words, and its body. */
interface CommandSpec {
  /** The command with its arguments and options, as `--help` prints it. */
  usage: string;
  summary: string;
  /** The heading `siren --help` lists it under. */
  group: (typeof GROUPS)[number];
  /** The few words `siren --help` prints beside it, with no full stop. */
  short: string;
  options: Options;
  /** Each option as `--help` shows it, such as `--email <address>`, and one line about it. Every key of `options` has one. */
  flags: Readonly<Record<string, readonly [string, string]>>;
  /** One or two command lines that do something real. */
  examples: readonly string[];
  /** A write's body fields, each with the values or type it takes, which `--help` lists under Fields. */
  fields?: ReadonlyArray<readonly [string, string]>;
  /** The fewest and the most arguments after the command words. */
  positionals: readonly [number, number];
  /** True for a command that sends nothing and so needs no Siren address. */
  offline?: boolean;
  /** True for a command that changes nothing, which a live organization serves without `--live`. */
  readsOnly?: boolean;
  /** True for a write that changes only a saved plan, which a live organization takes without `--live` too. Launch and delete aren't. */
  stagesOnly?: boolean;
  /** True for a command whose route takes no personal access token, so it needs a signed-in session even with SIREN_TOKEN set. */
  sessionOnly?: boolean;
  run: CommandHandler;
}

/** The options every command takes. */
const GLOBAL: Options = {
  sandbox: { type: 'boolean' },
  live: { type: 'boolean' },
  'base-url': { type: 'string' },
  quiet: { type: 'boolean', short: 'q' },
  verbose: { type: 'boolean' },
  org: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
};

/** The shared options as every command's `--help` shows them. */
const GLOBAL_FLAGS: ReadonlyArray<readonly [string, string]> = [
  ['--sandbox', "Use Siren's sandbox, whatever you logged in to last"],
  ['--live', 'Change a live organization. Every change there needs it'],
  ['--base-url <url>', 'Use another Siren, such as siren.example.com'],
  ['--org <slug>', 'The organization to act in, when you have several'],
  ['-q, --quiet', 'Print the result alone, without the logo or Next steps'],
  ['--verbose', 'Show the detail behind an error'],
  ['-h, --help', 'Show help for a command'],
];

/** "--sandbox, --live, … and --help": each global flag's long name. */
function globalFlagNames(): string {
  const names = GLOBAL_FLAGS.map(([flag]) => /--[a-z-]+/.exec(flag)?.[0] ?? flag);
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** Where `siren --help` sends a person for more. */
const GUIDE_URL = 'https://github.com/Novatorius/siren-node#command-line-tool';

const APP_FILE_FLAG = ['--app-file <path>', 'The app file beside the env file, if apply saved none'] as const;
const YES_FLAG = ['--yes', 'Skip the question. Needed with no terminal'] as const;
const JSON_FLAG = ['--json', 'Print JSON for a script, and nothing else'] as const;

/** The options `trigger` and `simulate` share. */
const ACTIVITY_OPTIONS: Options = {
  collaborator: { type: 'string' },
  program: { type: 'string' },
  amount: { type: 'string' },
  currency: { type: 'string' },
  add: { type: 'string', multiple: true },
};

const ACTIVITY_FLAGS: Readonly<Record<string, readonly [string, string]>> = {
  collaborator: ['--collaborator <id>', 'Who to credit, the oldest active one if left out'],
  program: ['--program <id>', 'Credit someone in this program'],
  amount: ['--amount <4999>', "The transaction's total or the refund's part, a whole number in the currency's smallest unit: 4999 is $49.99. Siren uses 1000 ($10.00) when it's left out"],
  currency: ['--currency <code>', "A currency code, the organization's own if left out"],
  add: ['--add <key=value>', 'Set one field of the event. Repeat it for more'],
};

const SPECS: Record<Command, CommandSpec> = {
  signup: {
    usage: 'signup [flags]',
    summary:
      'Make an organization on Siren and log in to it. On the sandbox, siren asks for the name, email and password here. On a live Siren (--live), and on any Siren whose sign-up needs a browser check, you make the account in your browser and siren takes no password: it prints a code and a link, you sign up on the page the link opens, then approve the code there. With no browser on this machine, open the link or scan its QR code on your phone.',
    group: 'Getting started',
    short: 'Make an organization on Siren',
    options: {
      'org-name': { type: 'string' },
      email: { type: 'string' },
      'password-stdin': { type: 'boolean' },
      'accept-terms': { type: 'boolean' },
      web: { type: 'boolean' },
      'no-browser': { type: 'boolean' },
    },
    flags: {
      'org-name': ['--org-name <name>', "The new organization's name, asked when left out. Sandbox only"],
      email: ['--email <address>', 'Your email address, asked when left out. Sandbox only'],
      'password-stdin': ['--password-stdin', 'Read the password from standard input. Sandbox only'],
      'accept-terms': ['--accept-terms', "Accept Siren's Terms of Service and Privacy Policy. Sandbox only"],
      web: ['--web', 'Sign up in your browser, as a live Siren always does'],
      'no-browser': ['--no-browser', 'Sign up in a browser on another device, such as your phone. Opens none here, and prints the code, the link and its QR code'],
    },
    examples: ['siren signup --org-name "Acme" --email dev@acme.example', 'siren signup --live'],
    positionals: [0, 0],
    run: session.signup,
  },
  login: {
    usage: 'login [flags]',
    summary:
      'Log in by approving a code in your browser. With no browser on this machine, as over SSH, siren prints the code, a link and its QR code, and you approve on any device, such as your phone. --base-url logs in to another Siren, such as siren.example.com. Logging in changes nothing, so it needs no --live, even on a live Siren. Each change you then make there needs --live.',
    group: 'Getting started',
    short: 'Log in to Siren in your browser',
    options: { password: { type: 'boolean' }, email: { type: 'string' }, 'password-stdin': { type: 'boolean' }, 'no-browser': { type: 'boolean' } },
    flags: {
      password: ['--password', 'Log in with your email and password, with no browser'],
      'password-stdin': ['--password-stdin', 'Read the password from standard input, for scripts'],
      email: ['--email <address>', 'The email for --password, asked when left out'],
      'no-browser': ['--no-browser', 'Approve on another device, such as your phone. Opens no browser here, and prints the code, the link and its QR code'],
    },
    examples: ['siren login', 'siren login --password --base-url siren.example.com'],
    positionals: [0, 0],
    run: session.login,
  },
  logout: {
    usage: 'logout',
    summary: 'Log out, and forget the session on this machine.',
    group: 'Account',
    short: 'Log out, and forget the session here',
    options: {},
    flags: {},
    examples: ['siren logout'],
    positionals: [0, 0],
    run: session.logout,
  },
  whoami: {
    usage: 'whoami [flags]',
    summary: 'Show which credential the commands use, who it acts as, and on which Siren.',
    group: 'Account',
    short: 'Show who you are logged in as',
    options: { json: { type: 'boolean' } },
    flags: { json: JSON_FLAG },
    examples: ['siren whoami', 'siren whoami --json'],
    positionals: [0, 0],
    readsOnly: true,
    run: session.whoami,
  },
  orgs: {
    usage: 'orgs [flags]',
    summary: 'List your organizations, marking the one --org, SIREN_ORG or the app file picks.',
    group: 'Account',
    short: 'List your organizations',
    options: { json: { type: 'boolean' } },
    flags: { json: JSON_FLAG },
    examples: ['siren orgs', 'siren orgs --json'],
    positionals: [0, 0],
    readsOnly: true,
    sessionOnly: true,
    run: session.orgs,
  },

  'apps init': {
    usage: 'apps init [flags]',
    summary: 'Write siren.app.json here, and keep the env files apply writes out of git.',
    group: 'Getting started',
    short: 'Write siren.app.json in this folder',
    options: { key: { type: 'string' }, name: { type: 'string' } },
    flags: {
      key: ['--key <app key>', "The app's key, such as acme-payouts. Default: the folder"],
      name: ['--name <name>', 'The name the dashboard shows. Default: the key'],
    },
    examples: ['siren apps init', 'siren apps init --key acme-payouts --name "Acme payouts"'],
    positionals: [0, 0],
    offline: true,
    run: apply.appsInit,
  },
  'apps apply': {
    usage: 'apps apply [file] [flags]',
    summary: 'Show what siren.app.json changes, ask, then declare the app and save its key beside the file.',
    group: 'Getting started',
    short: 'Declare the app on Siren and save its key',
    options: { yes: { type: 'boolean' }, json: { type: 'boolean' } },
    flags: { yes: YES_FLAG, json: ['--json', 'Print the plan and the app as JSON'] },
    examples: ['siren apps apply', 'siren apps apply --live --yes'],
    positionals: [0, 1],
    run: apply.appsApply,
  },
  'apps pull': {
    usage: 'apps pull [key] [file] [flags]',
    summary: 'Write siren.app.json from an app on Siren, so apply and diff can manage it from this folder.',
    group: 'Apps',
    short: 'Write siren.app.json from an app on Siren',
    options: { yes: { type: 'boolean' }, json: { type: 'boolean' }, 'url-env': { type: 'boolean' } },
    flags: {
      'url-env': ['--url-env', 'Write ${SIREN_APP_URL} in place of the url'],
      yes: ['--yes', 'Replace the file without asking'],
      json: ['--json', 'Print where it wrote and the file as JSON'],
    },
    examples: ['siren apps pull acme-payouts', 'siren apps pull acme-payouts --url-env'],
    positionals: [0, 2],
    readsOnly: true,
    run: apply.appsPull,
  },
  'apps diff': {
    usage: 'apps diff [file] [flags]',
    summary: 'Show what apply would change, and send nothing. Exits 0 when the file matches Siren and 3 when it differs.',
    group: 'Apps',
    short: 'Show what apply would change',
    options: { json: { type: 'boolean' } },
    flags: { json: ['--json', 'Print the plan as JSON, with the same exit codes'] },
    examples: ['siren apps diff', 'siren apps diff --json'],
    positionals: [0, 1],
    readsOnly: true,
    run: apply.appsDiff,
  },
  'apps scopes': {
    usage: 'apps scopes [flags]',
    summary: "List the scopes an app's key may hold on this Siren, for \"scopes\" in siren.app.json.",
    group: 'Apps',
    short: "List the scopes an app's key may hold",
    options: { json: { type: 'boolean' } },
    flags: { json: JSON_FLAG },
    examples: ['siren apps scopes', 'siren apps scopes --json'],
    positionals: [0, 0],
    readsOnly: true,
    run: apply.appsScopes,
  },
  'apps events': {
    usage: 'apps events [flags]',
    summary: 'List the events Siren can send an app, for "events" in siren.app.json.',
    group: 'Apps',
    short: 'List the events Siren can send an app',
    options: { json: { type: 'boolean' } },
    flags: { json: JSON_FLAG },
    examples: ['siren apps events', 'siren apps events --json'],
    positionals: [0, 0],
    readsOnly: true,
    run: apply.appsEvents,
  },
  'apps kinds': {
    usage: 'apps kinds [flags]',
    summary: 'List the kinds of feature an app can have, for "kind" in siren.app.json. Sends nothing.',
    group: 'Apps',
    short: 'List the kinds of feature an app can have',
    options: { json: { type: 'boolean' } },
    flags: { json: JSON_FLAG },
    examples: ['siren apps kinds', 'siren apps kinds --json'],
    positionals: [0, 0],
    offline: true,
    run: apply.appsKinds,
  },
  'apps list': {
    usage: 'apps list [flags]',
    summary: 'List the apps and their features.',
    group: 'Apps',
    short: 'List the apps',
    options: { json: { type: 'boolean' } },
    flags: { json: JSON_FLAG },
    examples: ['siren apps list', 'siren apps list --json'],
    positionals: [0, 0],
    readsOnly: true,
    run: apply.appsList,
  },
  'apps show': {
    usage: 'apps show [key] [flags]',
    summary: 'Show one app and its features.',
    group: 'Apps',
    short: 'Show one app and its features',
    options: { json: { type: 'boolean' } },
    flags: { json: JSON_FLAG },
    examples: ['siren apps show acme-payouts'],
    positionals: [0, 1],
    readsOnly: true,
    run: apply.appsShow,
  },
  'apps requests': {
    usage: 'apps requests [<request id>] [flags]',
    summary: 'List what Siren sent the apps, or show one request with each send and answer.',
    group: 'Requests',
    short: 'List what Siren sent, or show one request',
    options: { app: { type: 'string' }, all: { type: 'boolean' }, attention: { type: 'boolean' }, follow: { type: 'boolean' }, json: { type: 'boolean' } },
    flags: {
      app: ['--app <key>', "Only this app's requests. In an app's folder, siren.app.json's app is the default"],
      all: ['--all', "Every app's requests, in an app's folder too"],
      attention: ['--attention', 'Only requests that need a person'],
      follow: ['--follow', 'Keep watching, and print each change. Ctrl-C stops'],
      // Review round 2, C2-25: the list takes --json too.
      json: ['--json', 'Print JSON: the list as an array, one line a change with --follow, or with a request id the whole request, its app and feature keys, and its sends'],
    },
    examples: ['siren apps requests --follow', 'siren apps requests ec16a240 --json > request.json'],
    positionals: [0, 1],
    readsOnly: true,
    run: requests.appsRequests,
  },
  'apps answer': {
    usage: 'apps answer <request id> (--body <json> | --file <path>)',
    summary: 'Answer an ask by hand, as a signed-in admin.',
    group: 'Requests',
    short: 'Answer an ask by hand',
    options: { body: { type: 'string' }, file: { type: 'string' } },
    flags: {
      // Review round 4, C4-n7: the body an incentive ask takes, in Siren's words (AppIncentiveTypeQuestion).
      body: ['--body <json>', 'The answer as JSON. An incentive ask takes "outcome" "award" or "none", and with "award" its "units", its "pool" in the currency\'s smallest unit, such as cents for USD, and the "engagementIds" it pays'],
      file: ['--file <path>', 'A file that holds the answer as JSON'],
    },
    // Review round 6, C6-n9: an answer is a change, so on a live Siren it takes --live, as apps close's examples show.
    examples: [`siren apps answer 182d1e9d --body '{"outcome":"none"}' --live`, 'siren apps answer 182d1e9d --file answer.json --live'],
    positionals: [1, 1],
    sessionOnly: true,
    run: requests.appsAnswer,
  },
  'apps close': {
    usage: 'apps close <request id> [flags]',
    summary: 'Close an open request by hand. An ask closed this way earns its transaction no obligation from the app.',
    group: 'Requests',
    short: 'Close a request without an answer',
    options: { yes: { type: 'boolean' } },
    flags: { yes: YES_FLAG },
    examples: ['siren apps close 96536d22 --live', 'siren apps close 96536d22 --yes --live'],
    positionals: [1, 1],
    run: requests.appsClose,
  },
  'apps resend': {
    usage: 'apps resend <request id>',
    summary: 'Send a request again. The id may be its first 8 characters, as apps requests prints it.',
    group: 'Requests',
    short: 'Send a request again',
    options: {},
    flags: {},
    examples: ['siren apps resend 182d1e9d --live', 'siren apps resend apr_0123456789abcdef0123456789abcdef --live'],
    positionals: [1, 1],
    run: requests.appsResend,
  },
  'apps rotate-key': {
    usage: 'apps rotate-key [key] [flags]',
    summary: 'Give the app a new key, revoke the old one, and save it where apply saved the first.',
    group: 'Apps',
    short: 'Replace the app\'s key and revoke the old one',
    options: { 'app-file': { type: 'string' }, yes: { type: 'boolean' } },
    flags: { 'app-file': APP_FILE_FLAG, yes: YES_FLAG },
    examples: ['siren apps rotate-key acme-payouts'],
    positionals: [0, 1],
    run: apply.appsRotateKey,
  },
  'apps rotate-secret': {
    usage: 'apps rotate-secret [key] [flags]',
    summary: "Give the app's address a new signing secret, and save it where apply saved the first.",
    group: 'Apps',
    short: 'Replace the address\'s signing secret',
    options: { 'app-file': { type: 'string' }, yes: { type: 'boolean' } },
    flags: { 'app-file': APP_FILE_FLAG, yes: YES_FLAG },
    examples: ['siren apps rotate-secret acme-payouts'],
    positionals: [0, 1],
    run: apply.appsRotateSecret,
  },
  'apps add-key': {
    usage: 'apps add-key [key] [flags]',
    summary: 'Make a key for an app that holds none, and save it where apply saved the first.',
    group: 'Apps',
    short: 'Make a key for an app that has none',
    options: { 'app-file': { type: 'string' } },
    flags: { 'app-file': APP_FILE_FLAG },
    examples: ['siren apps add-key acme-payouts'],
    positionals: [0, 1],
    run: apply.appsAddKey,
  },
  'apps on': {
    usage: 'apps on [key]',
    summary: 'Turn the app on.',
    group: 'Apps',
    short: 'Turn the app on',
    options: {},
    flags: {},
    examples: ['siren apps on acme-payouts'],
    positionals: [0, 1],
    run: apply.appsOn,
  },
  'apps off': {
    usage: 'apps off [key] [--yes]',
    summary: 'Turn the app off. Siren stops calling it, and says what waits on it.',
    group: 'Apps',
    short: 'Turn the app off',
    options: { yes: { type: 'boolean' } },
    flags: { yes: ['--yes', 'Skip the question a live organization asks. Needed with no terminal'] },
    examples: ['siren apps off acme-payouts', 'siren apps off acme-payouts --live --yes'],
    positionals: [0, 1],
    run: apply.appsOff,
  },
  'apps delete': {
    usage: 'apps delete [key] --yes [--live]',
    summary: 'Delete the app and revoke its key. It cannot be undone.',
    group: 'Apps',
    short: 'Delete the app and revoke its key',
    options: { yes: { type: 'boolean' } },
    flags: { yes: ['--yes', 'Say you mean it. The command refuses without it.'] },
    examples: ['siren apps delete acme-payouts --yes', 'siren apps delete acme-payouts --live --yes'],
    positionals: [0, 1],
    run: apply.appsDelete,
  },
  listen: {
    usage: 'listen [--forward-to <url>] [--app <key>] [--events <types>] [--json]',
    summary: "While it runs, send the app's asks, tells and events to a handler on this machine. Sandbox only.",
    group: 'Developer tools',
    short: 'Send the app\'s requests to this machine',
    options: { 'forward-to': { type: 'string' }, app: { type: 'string' }, events: { type: 'string' }, json: { type: 'boolean' } },
    sessionOnly: true,
    flags: {
      'forward-to': ['--forward-to <url>', "Where your handler runs, such as localhost:8787/siren. Defaults to the app file's localhost url."],
      app: ['--app <key>', 'The app to listen for. Defaults to the key in siren.app.json.'],
      events: ['--events <types>', 'Only these, as a comma list of event types and app.request.'],
      json: ['--json', 'Print one JSON object per line, for a script.'],
    },
    examples: ['siren listen --forward-to localhost:8787/siren', 'siren listen --forward-to localhost:8787/siren --events app.request --json'],
    positionals: [0, 0],
    run: listen.listen,
  },
  'logs tail': {
    usage: 'logs tail [flags]',
    summary: "Print what happens in the organization as it happens: app requests, deliveries, webhooks, events and API calls. Ctrl-C stops.",
    group: 'Developer tools',
    short: 'Watch requests, deliveries and API calls live',
    options: {
      app: { type: 'string' },
      feature: { type: 'string' },
      status: { type: 'string' },
      type: { type: 'string' },
      method: { type: 'string' },
      path: { type: 'string' },
      source: { type: 'string' },
      since: { type: 'string' },
      limit: { type: 'string' },
      expand: { type: 'boolean' },
      json: { type: 'boolean' },
    },
    flags: {
      app: ['--app <key>', "Only this app's entries"],
      feature: ['--feature <key>', "Only this feature's requests and deliveries"],
      status: ['--status <list>', 'ok, failed or refused, joined by commas'],
      type: ['--type <list>', 'request, delivery, webhook, event or api'],
      method: ['--method <verb>', 'Only API calls with this method'],
      path: ['--path <prefix>', 'Only API calls whose path starts so'],
      source: ['--source <list>', 'dashboard, api_key, app, cli or site'],
      since: ['--since <time>', 'Start back in time: 10m, 2h, 1d or an ISO time'],
      limit: ['--limit <n>', 'Stop after n entries'],
      expand: ['--expand', 'Show each entry\'s body'],
      json: ['--json', 'Print one JSON object a line, and nothing else'],
    },
    examples: ['siren logs tail --app acme-payouts --status failed', 'siren logs tail --since 1h --limit 50 --json'],
    positionals: [0, 0],
    readsOnly: true,
    run: logs.logsTail,
  },
  'apps test': {
    usage: 'apps test [key] [--json]',
    summary: "Send the app's address one signed test delivery, and print what it answered. On a live Siren it needs --live, since the delivery reaches the app.",
    group: 'Developer tools',
    short: "Send the app's address a test delivery",
    options: { json: { type: 'boolean' } },
    flags: { json: JSON_FLAG },
    examples: ['siren apps test', 'siren apps test acme-payouts --live'],
    positionals: [0, 1],
    run: appsTest.appsTest,
  },
  trigger: {
    usage: 'trigger <transaction|refund|visit|slug> [flags]',
    summary: "Make a transaction, refund, visit or custom event, named by its slug, in a sandbox, and print who earns what and what each app was sent, or why it was sent nothing.",
    group: 'Developer tools',
    short: 'Make test activity in a sandbox',
    options: { ...ACTIVITY_OPTIONS, opportunity: { type: 'string' }, transaction: { type: 'string' }, approve: { type: 'boolean' }, wait: { type: 'string' }, json: { type: 'boolean' } },
    flags: {
      ...ACTIVITY_FLAGS,
      approve: ['--approve', 'Approve the transaction\'s conversions too, so Siren tells the apps a program picks'],
      opportunity: ['--opportunity <id>', "A visit's opportunity to sell on, a new visit if left out"],
      transaction: ['--transaction <id>', 'The transaction a refund undoes, the newest if left out'],
      wait: ['--wait <seconds>', "How long to wait on an app's answer, 30 by default"],
      json: JSON_FLAG,
    },
    examples: ['siren trigger transaction --amount 4999 --approve', 'siren trigger refund --transaction 3307'],
    positionals: [1, 1],
    run: trigger.trigger,
  },
  'trigger ask': {
    usage: 'trigger ask <app> <feature> [--wait <seconds>] [--yes] [--json]',
    summary: "Send one feature its kind's sample ask, marked as a test, and print the answer. Nothing acts on it.",
    group: 'Developer tools',
    short: "Send a feature a test ask",
    options: { wait: { type: 'string' }, yes: { type: 'boolean' }, json: { type: 'boolean' } },
    flags: { wait: ['--wait <seconds>', 'How long to wait for the answer, 60 by default'], yes: ['--yes', 'Send a live sample without asking'], json: JSON_FLAG },
    examples: ['siren trigger ask acme-crm split-the-pool'],
    positionals: [2, 2],
    run: trigger.triggerAsk,
  },
  fixtures: {
    usage: 'fixtures <file.json> [--yes] [--json]',
    summary: "Run a file of trigger steps in order, each able to read an earlier step's answer.",
    group: 'Developer tools',
    short: 'Run a file of trigger steps',
    options: { yes: { type: 'boolean' }, json: { type: 'boolean' } },
    flags: { yes: ['--yes', 'Send live sample asks without asking'], json: JSON_FLAG },
    examples: ['siren fixtures checkout.json'],
    positionals: [1, 1],
    run: fixtures.fixtures,
  },
  simulate: {
    usage: 'simulate [<scenario.json|->] [flags]',
    summary:
      "Run a scenario through your organization's setup, keep nothing, and print the transaction, what each program counted, conversions, obligations, and why. Give Beacon's scenario document, {recipe?, actions}, or write one with the flags. The tool never picks who referred the transaction. It needs Siren's developer tools, which come in a later Siren release.",
    group: 'Developer tools',
    short: 'Show what a scenario would make, writing nothing',
    options: {
      'referred-by': { type: 'string' },
      direct: { type: 'boolean' },
      coupon: { type: 'string' },
      line: { type: 'string', multiple: true },
      close: { type: 'string' },
      'print-scenario': { type: 'boolean' },
      money: { type: 'string' },
      json: { type: 'boolean' },
    },
    flags: {
      'referred-by': ['--referred-by <id|email>', 'Who referred the transaction: an id, an export key, or an email or name'],
      direct: ['--direct', 'A transaction nobody referred'],
      coupon: ['--coupon <code>', 'A coupon used on the transaction'],
      line: ['--line <pairs>', 'A line item, such as "sku=TEE qty=2 price=2500", repeatable. price is a whole number in the currency\'s smallest unit: 2500 is $25.00. It also takes name, type, category and currency, the organization\'s own if left out'],
      close: ['--close <distributor>', "Close a distributor's period and show each share of the pot"],
      'print-scenario': ['--print-scenario', 'Print the scenario the flags write, and run nothing'],
      money: ['--money <formatted|raw>', 'How to print money. Default: formatted'],
      json: ['--json', "Print Siren's whole result"],
    },
    examples: ['siren simulate --referred-by 39 --line "sku=TEE qty=2 price=2500"', 'siren simulate transaction.json'],
    positionals: [0, 1],
    readsOnly: true,
    run: simulate.simulate,
  },
  'sandbox create': {
    usage: 'sandbox create --from <live org> [flags]',
    summary:
      "Copy a live organization's setup into a new sandbox organization: apps and their features, programs, groups and settings. Collaborators, keys, secrets and app addresses stay on the live Siren.",
    group: 'Sandbox',
    short: 'Copy a live setup into a sandbox',
    options: { from: { type: 'string' }, 'live-url': { type: 'string' }, name: { type: 'string' }, json: { type: 'boolean' } },
    flags: {
      from: ['--from <slug or id>', 'The live organization to copy'],
      'live-url': ['--live-url <url>', 'The live Siren, if not your one live session'],
      name: ['--name <name>', 'The new organization\'s name'],
      json: JSON_FLAG,
    },
    examples: ['siren sandbox create --from acme', 'siren sandbox create --from acme --live-url siren.acme.example'],
    positionals: [0, 0],
    run: sandbox.create,
  },
  'sandbox list': {
    usage: 'sandbox list [flags]',
    summary: 'List your sandbox organizations, and the live organization each was copied from.',
    group: 'Sandbox',
    short: 'List your sandbox organizations',
    options: { json: { type: 'boolean' } },
    flags: { json: JSON_FLAG },
    examples: ['siren sandbox list'],
    positionals: [0, 0],
    run: sandbox.list,
  },
  'sandbox reset': {
    usage: 'sandbox reset [flags]',
    summary:
      'Clear the sandbox organization\'s activity: conversions, obligations, transactions, payouts, requests and deliveries. Its setup stays. You type the slug to confirm.',
    group: 'Sandbox',
    short: 'Clear activity, keep setup',
    options: { yes: { type: 'boolean' }, confirm: { type: 'string' }, json: { type: 'boolean' } },
    flags: { yes: ['--yes', 'Clear it without asking. Needed with no terminal'], confirm: ['--confirm <slug>', 'The same yes as --yes, with the slug again. A wrong slug clears nothing'], json: JSON_FLAG },
    examples: ['siren sandbox reset --org acme-sandbox', 'siren sandbox reset --org acme-sandbox --yes'],
    positionals: [0, 0],
    run: sandbox.reset,
  },
  'sandbox inbox': {
    usage: 'sandbox inbox [<number>] [flags]',
    summary: 'List the emails the sandbox caught for the organization, or show one.',
    group: 'Sandbox',
    short: "Read the sandbox's caught emails",
    options: { limit: { type: 'string' }, json: { type: 'boolean' } },
    flags: { limit: ['--limit <n>', 'How many to list, 1 to 100 (20)'], json: JSON_FLAG },
    examples: ['siren sandbox inbox --org acme-sandbox', 'siren sandbox inbox 31'],
    positionals: [0, 1],
    run: sandbox.inbox,
  },
  seed: {
    usage: 'seed [flags]',
    summary: 'Fill the sandbox organization with sample transactions spread back over past months, and sample collaborators when it has too few.',
    group: 'Sandbox',
    short: 'Fill a sandbox with sample transactions',
    options: {
      transactions: { type: 'string' },
      collaborators: { type: 'string' },
      months: { type: 'string' },
      seed: { type: 'string' },
      'no-wait': { type: 'boolean' },
      json: { type: 'boolean' },
    },
    flags: {
      transactions: ['--transactions <n>', 'Transactions to send, 1 to 200 (50)'],
      collaborators: ['--collaborators <n>', 'Collaborators to credit, 1 to 25 (10)'],
      months: ['--months <n>', 'Months back to spread them, 1 to 6 (3)'],
      seed: ['--seed <n>', 'The same seed makes the same transactions'],
      'no-wait': ['--no-wait', 'Queue the job and stop'],
      json: JSON_FLAG,
    },
    examples: ['siren seed --org acme-sandbox', 'siren seed --transactions 120 --months 6'],
    positionals: [0, 0],
    run: seed.seed,
  },
  'recipe preview': {
    usage: 'recipe preview <json|file|-> [flags]',
    summary: 'Check what a recipe would make in this organization, and write nothing. Give inline JSON, a file path, or - for standard input. An API key needs recipes:read to check, export or browse the catalog.',
    group: 'Recipes',
    short: 'Show what a recipe would make',
    options: { 'configuration-only': { type: 'boolean' }, paused: { type: 'boolean' }, json: { type: 'boolean' } },
    flags: {
      'configuration-only': ['--configuration-only', 'Leave out the people, mappings and group members'],
      paused: ['--paused', 'Make every program and distributor inactive'],
      json: ['--json', "Print Siren's preview as JSON"],
    },
    examples: ['siren recipe preview launch.recipe.json', "siren recipe preview '{\"version\":1,\"programs\":{}}'"],
    positionals: [1, 1],
    readsOnly: true,
    sessionOnly: true,
    run: recipes.recipesPreview,
  },
  'recipe check': {
    usage: 'recipe check <json|file|-> [flags]',
    summary: 'Check what a recipe would make in this organization, and write nothing. Give inline JSON, a file path, or - for standard input. An API key needs recipes:read to check, export or browse the catalog.',
    group: 'Recipes',
    short: 'The same as recipe preview',
    options: { 'configuration-only': { type: 'boolean' }, paused: { type: 'boolean' }, json: { type: 'boolean' } },
    flags: {
      'configuration-only': ['--configuration-only', 'Leave out the people, mappings and group members'],
      paused: ['--paused', 'Make every program and distributor inactive'],
      json: ['--json', "Print Siren's preview as JSON"],
    },
    examples: ['siren recipe check launch.recipe.json', "siren recipe check '{\"version\":1,\"programs\":{}}'"],
    positionals: [1, 1],
    readsOnly: true,
    sessionOnly: true,
    run: recipes.recipesPreview,
  },
  'recipe apply': {
    usage: 'recipe apply <json|file|-> [flags]',
    summary: "Preview a recipe, ask, apply it, and follow the import to its end, then list each record it made by id. Siren applies the same recipe once, so a retry never imports it twice. Siren makes a recipe's programs, groups and distributors anew on each apply, so it stops before it would copy one this organization has, unless --copy. An API key needs recipes:apply to apply.",
    group: 'Recipes',
    short: 'Preview, ask, then apply a recipe',
    options: {
      yes: { type: 'boolean' },
      var: { type: 'string' },
      again: { type: 'boolean' },
      copy: { type: 'boolean' },
      'configuration-only': { type: 'boolean' },
      paused: { type: 'boolean' },
      'no-wait': { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      json: { type: 'boolean' },
    },
    flags: {
      yes: YES_FLAG,
      var: ['--var <key=id,…>', 'The record each of its variables uses, by id'],
      again: ['--again', 'Apply it again though it was applied before'],
      copy: ['--copy', 'Make the copies anyway, where a record here has the name of one it makes'],
      'configuration-only': ['--configuration-only', 'Leave out the people, mappings and group members'],
      paused: ['--paused', 'Make every program and distributor inactive'],
      'no-wait': ['--no-wait', 'Print the import id and stop, without following it'],
      'dry-run': ['--dry-run', 'Run the full check and send no write'],
      json: ['--json', 'Print the preview, or the finished import, as JSON'],
    },
    examples: ['siren recipe apply launch.recipe.json', "siren recipe apply '{\"version\":1,\"programs\":{}}' --dry-run"],
    positionals: [1, 1],
    sessionOnly: true,
    run: recipes.recipesApply,
  },
  'recipe status': {
    usage: 'recipe status <importId> [--json]',
    summary: 'Show one recipe import: how far each section got, the people added, updated, skipped and failed, and each failure.',
    group: 'Recipes',
    short: 'Show one recipe import',
    options: { json: { type: 'boolean' } },
    flags: { json: ['--json', 'Print the whole import, with every person, as JSON'] },
    examples: ['siren recipe status 7f3a9c0e5b1d4a2c8e6f0b9d3a7c5e1f'],
    positionals: [1, 1],
    readsOnly: true,
    sessionOnly: true,
    run: recipes.recipesStatus,
  },
  'recipe imports': {
    usage: 'recipe imports [--limit <n>] [--json]',
    summary: "List this organization's recent recipe imports, newest first.",
    group: 'Recipes',
    short: 'List recent recipe imports',
    options: { limit: { type: 'string' }, json: { type: 'boolean' } },
    flags: { limit: ['--limit <n>', 'How many, 1 to 100. Siren sends 25 unless told'], json: JSON_FLAG },
    examples: ['siren recipe imports --limit 5'],
    positionals: [0, 0],
    readsOnly: true,
    sessionOnly: true,
    run: recipes.recipesImports,
  },
  'recipe export': {
    usage: 'recipe export [options]',
    summary: "Print this organization's setup as a recipe, to save, edit, or apply elsewhere. What it leaves out, such as drafts, is named on standard error.",
    group: 'Recipes',
    short: "Print this organization's setup as a recipe",
    options: { include: { type: 'string' }, sizes: { type: 'boolean' }, program: { type: 'string' }, 'program-group': { type: 'string' }, collaborator: { type: 'string' }, 'collaborator-group': { type: 'string' }, distributor: { type: 'string' }, json: { type: 'boolean' } },
    flags: {
      include: ['--include <a,b>', 'Only these sections, such as programs,collaboratorGroups'],
      sizes: ['--sizes', 'Print how many records each section holds, and no recipe'],
      program: ['--program <id>', 'Export one program and its related records'],
      'program-group': ['--program-group <id>', 'Export one program group and its related records'],
      collaborator: ['--collaborator <id>', 'Export one collaborator and its related records'],
      'collaborator-group': ['--collaborator-group <id>', 'Export one collaborator group and its related records'],
      distributor: ['--distributor <id>', 'Export one distributor and its related records'],
      json: ['--json', 'With --sizes, print the counts as JSON'],
    },
    examples: ['siren recipe export > setup.recipe.json', 'siren recipe export --program 12'],
    positionals: [0, 0],
    readsOnly: true,
    sessionOnly: true,
    run: recipes.recipesExport,
  },
  'recipe catalog': {
    usage: 'recipe catalog [catalogId] [filters] [--json]',
    summary: "List Beacon's ready-made recipes, or print one to save, edit and apply.",
    group: 'Recipes',
    short: 'List or print ready-made recipes',
    options: {
      type: { type: 'string' },
      goal: { type: 'string' },
      tier: { type: 'string' },
      integrations: { type: 'string' },
      features: { type: 'string' },
      search: { type: 'string' },
      limit: { type: 'string' },
      json: { type: 'boolean' },
    },
    flags: {
      type: ['--type <type>', 'Such as affiliate or referral'],
      goal: ['--goal <goal>', 'What the program is for'],
      tier: ['--tier <tier>', 'The plan it needs'],
      integrations: ['--integrations <a,b>', 'The stores and tools it works with'],
      features: ['--features <a,b>', 'The Siren features it needs'],
      search: ['--search <words>', 'Words in its name or description'],
      limit: ['--limit <n>', 'How many, 1 to 100'],
      json: JSON_FLAG,
    },
    examples: ['siren recipe catalog --type referral', 'siren recipe catalog basic-affiliate-program > recipe.json'],
    positionals: [0, 1],
    readsOnly: true,
    sessionOnly: true,
    run: recipes.recipeCatalog,
  },
  'recipe schema': {
    usage: 'recipe schema [<part>] [--json]',
    summary: "Say what a recipe takes on this Siren: each part, such as programs, with what it is for. Name a part for each field its entries take, the values a field takes, and which fields an entry needs.",
    group: 'Recipes',
    short: 'Say what a recipe takes',
    options: { json: { type: 'boolean' } },
    flags: { json: ["--json", "Print Siren's whole answer"] },
    examples: ['siren recipe schema', 'siren recipe schema programs'],
    positionals: [0, 1],
    readsOnly: true,
    sessionOnly: true,
    run: recipeSchema.recipesSchema,
  },
  'recipe show': {
    usage: 'recipe show <catalogId>',
    summary: 'Print one ready-made recipe from the catalog, to save, edit and apply.',
    group: 'Recipes',
    short: 'Print one ready-made recipe',
    options: {},
    flags: {},
    examples: ['siren recipe show basic-affiliate-program > recipe.json'],
    positionals: [1, 1],
    readsOnly: true,
    sessionOnly: true,
    run: recipes.recipesShow,
  },
  'recipe fetch': {
    usage: 'recipe fetch <token|link>',
    summary: 'Print the recipe a Beacon handoff carries, from its token or the link Beacon gave.',
    group: 'Recipes',
    short: 'Print the recipe a Beacon handoff carries',
    options: {},
    flags: {},
    examples: ['siren recipe fetch eyJhbGciOiJIUzI1NiJ9.eyJyZWNpcGUiOjQyfQ.c2ln > beacon.recipe.json'],
    positionals: [1, 1],
    readsOnly: true,
    sessionOnly: true,
    run: recipes.recipesFetch,
  },
  explain: {
    usage: 'explain <type> <id> [flags]',
    // Review round 3, C3-12: one line, and the flags and examples say the rest.
    summary: 'Say why a transaction, conversion or obligation had its outcome.',
    group: 'Developer tools',
    short: 'Say why a transaction had its outcome',
    options: { chain: { type: 'boolean' }, money: { type: 'string' }, json: { type: 'boolean' } },
    flags: {
      chain: ['--chain', 'Show every step, from the transaction and each engagement to the payout'],
      money: ['--money <formatted|raw>', 'How to print money. Default: formatted'],
      json: JSON_FLAG,
    },
    examples: ['siren explain conversion 5640', 'siren explain transaction 7517 --chain'],
    positionals: [1, 2],
    readsOnly: true,
    run: explain.explainRecord,
  },
  'plan list': {
    usage: 'plan list [--json]',
    summary: "List this organization's saved plans: each one's id, name and version. A plan is a setup change saved as a recipe, which changes nothing until you launch it.",
    group: 'Plans',
    short: 'List the saved plans',
    options: { json: { type: 'boolean' } },
    flags: { json: JSON_FLAG },
    examples: ['siren plan list'],
    positionals: [0, 0],
    readsOnly: true,
    run: plans.planList,
  },
  'plan create': {
    usage: 'plan create [<file|->] [--name <name>] [flags]',
    summary: "Save a new plan, empty or holding a recipe from a file, standard input with -, or the catalog. The recipe's own name and description name the plan when --name and --description are left out. Nothing else in the organization changes until you launch it. siren recipe schema says what a recipe takes.",
    group: 'Plans',
    short: 'Save a new plan',
    options: { name: { type: 'string' }, description: { type: 'string' }, catalog: { type: 'string' }, json: { type: 'boolean' } },
    flags: {
      name: ['--name <name>', "The plan's name. Needed when the recipe has no name of its own"],
      description: ['--description <text>', "What the plan is for. The recipe's description when left out"],
      catalog: ['--catalog <slug>', 'Start from a ready-made recipe, in place of a file'],
      json: ['--json', 'Print the plan, with its recipe, as JSON'],
    },
    examples: ['siren plan create --name "Spring partners"', 'siren plan create launch.recipe.json --name "Partner launch"'],
    positionals: [0, 1],
    stagesOnly: true,
    run: plans.planCreate,
  },
  'plan get': {
    usage: 'plan get <id> [--json]',
    summary: "Show one plan: its name, its version, and how many records each part of its recipe holds. --json prints the recipe too.",
    group: 'Plans',
    short: 'Show one plan',
    options: { json: { type: 'boolean' } },
    flags: { json: ['--json', 'Print the plan, with its recipe, as JSON'] },
    examples: ['siren plan get 3', 'siren plan get 3 --json > plan.json'],
    positionals: [1, 1],
    readsOnly: true,
    run: plans.planGet,
  },
  'plan update': {
    usage: 'plan update <id> [<file|->] [flags]',
    summary: "Rename a plan, change its description, or replace its recipe with one from a file or standard input. Siren refuses a save that names an older version than the plan's.",
    group: 'Plans',
    short: "Change a plan's name or recipe",
    options: { version: { type: 'string' }, name: { type: 'string' }, description: { type: 'string' }, json: { type: 'boolean' } },
    flags: {
      version: ['--version <n>', "The version you read, from plan get. The plan's version now if left out"],
      name: ['--name <name>', 'A new name'],
      description: ['--description <text>', 'A new description'],
      json: ['--json', 'Print the saved plan as JSON'],
    },
    examples: ['siren plan update 3 --name "Spring partners, final"', 'siren plan update 3 launch.recipe.json --version 2'],
    positionals: [1, 2],
    stagesOnly: true,
    run: plans.planUpdate,
  },
  'plan merge': {
    usage: 'plan merge <id> [<file|->] [flags]',
    summary:
      'Merge a recipe from a file, standard input or the catalog into a plan. When Siren needs answers first, such as what to do where the recipe clashes with the plan, a terminal asks each question in turn. With no terminal it prints the questions and the --answer flags that answer them, and exits 2 with nothing merged. siren recipe schema says what a recipe takes.',
    group: 'Plans',
    short: 'Merge a recipe into a plan',
    options: { version: { type: 'string' }, catalog: { type: 'string' }, answer: { type: 'string', multiple: true }, json: { type: 'boolean' } },
    flags: {
      version: ['--version <n>', "The version you read, from plan get. The plan's version now if left out"],
      catalog: ['--catalog <slug>', 'A ready-made recipe, by its slug, in place of a file'],
      answer: ['--answer <key=value>', 'An answer to one of the questions. Repeat it for each'],
      json: ['--json', 'Print the merged plan, or the questions, as JSON'],
    },
    examples: ['siren plan merge 3 --catalog basic-affiliate-program', 'siren plan merge 3 launch.recipe.json --answer clash.programs.gold=keep'],
    positionals: [1, 2],
    stagesOnly: true,
    run: plans.planMerge,
  },
  'plan changes': {
    usage: 'plan changes <id> [--json]',
    summary: 'Show what launching a plan would do to each record, in words: what it makes, changes, removes and uses, what happens on a date, and anything that stops a launch. Writes nothing.',
    group: 'Plans',
    short: 'Show what launching a plan would change',
    options: { json: { type: 'boolean' } },
    flags: { json: ["--json", "Print Siren's whole report"] },
    examples: ['siren plan changes 3'],
    positionals: [1, 1],
    readsOnly: true,
    run: plans.planChanges,
  },
  'plan preview': {
    usage: 'plan preview <id> [--format text|mermaid] [--ascii] [--json]',
    summary:
      'Lay out what launching a plan would change: a table for each kind of record, how the records link as trees, the records nothing links to, the dates in order, and what Siren flags. --format mermaid prints the links as a Mermaid flowchart to paste into docs. Writes nothing.',
    group: 'Plans',
    short: 'Lay out a plan as tables and a graph',
    options: { format: { type: 'string' }, ascii: { type: 'boolean' }, json: { type: 'boolean' } },
    flags: {
      format: ['--format <text|mermaid>', 'text, the default, or a Mermaid flowchart of the links'],
      ascii: ['--ascii', 'Draw the trees with plain characters, as a terminal that is not UTF-8 gets'],
      json: ['--json', "Print Siren's whole report"],
    },
    examples: ['siren plan preview 3', 'siren plan preview 3 --format mermaid > plan.mmd'],
    positionals: [1, 1],
    readsOnly: true,
    run: planPreview.planPreview,
  },
  'plan simulate': {
    usage: 'plan simulate <id> [<scenario.json|->] [flags]',
    summary:
      "Run a transaction, or a scenario file, against a plan's recipe, keep nothing, and say what it would pay and why. --referred-by takes a person by their key in the plan's recipe, or one the organization has. Without --at, every program the plan makes counts as switched on. With --at, a program with a schedule pays only when it is switched on at that moment, so --at 2027-03-01T00:00:00Z checks a program that starts in March. It needs Siren's developer tools.",
    group: 'Plans',
    short: 'Show what a transaction would pay under a plan',
    options: {
      'referred-by': { type: 'string' },
      direct: { type: 'boolean' },
      coupon: { type: 'string' },
      line: { type: 'string', multiple: true },
      close: { type: 'string' },
      'print-scenario': { type: 'boolean' },
      at: { type: 'string' },
      json: { type: 'boolean' },
    },
    flags: {
      'referred-by': ['--referred-by <key|id>', "Who referred the transaction: a key in the plan's recipe, an id, or an email"],
      at: ['--at <now|date-time>', "Judge the plan's schedules at this moment: now, or a date-time with a time zone, such as 2027-03-01T00:00:00Z. A scheduled program pays only when it is on then"],
      direct: ['--direct', 'A transaction nobody referred'],
      coupon: ['--coupon <code>', 'A coupon used on the transaction'],
      line: ['--line <pairs>', 'A line item, such as "sku=TEE qty=2 price=2500". price is a whole number in the smallest unit: 2500 is $25.00'],
      close: ['--close <distributor>', "Close a distributor's period"],
      'print-scenario': ['--print-scenario', 'Print the scenario the flags write, and run nothing'],
      json: ['--json', "Print Siren's whole result"],
    },
    examples: ['siren plan simulate 3 --referred-by 39 --line "sku=TEE qty=1 price=8000"', 'siren plan simulate 3 transaction.json --at 2027-03-01T00:00:00Z'],
    positionals: [1, 2],
    readsOnly: true,
    run: plans.planSimulate,
  },
  'recipe undo': {
    usage: 'recipe undo <importId> [flags]',
    summary:
      "Undo, roll back or reverse a recipe import: save a new draft plan that takes away what the import made and puts back what it changed, then show what launching that would change. It works for an import a plan launched and one applied straight from a recipe. recipe imports lists the import ids. Nothing in the organization changes until you launch the new plan.",
    group: 'Recipes',
    short: 'Undo, roll back or reverse an import',
    options: { json: { type: 'boolean' } },
    flags: { json: ['--json', 'Print the new plan, with its recipe and notices, as JSON'] },
    examples: ['siren recipe undo 7f3a9c0e5b1d4a2c8e6f0b9d3a7c5e1f'],
    positionals: [1, 1],
    stagesOnly: true,
    run: plans.importUndo,
  },
  'plan undo': {
    usage: 'plan undo <id> [flags]',
    summary:
      "Undo, roll back or reverse a launch: save a new draft plan that takes away what launching plan <id> made and puts back what it changed, then show what launching that would change. It works after launch deleted the plan: recipe imports and recipe status name the plan. To start from an import, run recipe undo <importId>. Nothing in the organization changes until you launch the new plan.",
    group: 'Plans',
    short: "Undo, roll back or reverse a plan's launch",
    options: { json: { type: 'boolean' } },
    flags: { json: ['--json', 'Print the new plan, with its recipe and notices, as JSON'] },
    examples: ['siren plan undo 3'],
    positionals: [1, 1],
    stagesOnly: true,
    run: plans.planUndo,
  },
  'plan launch': {
    usage: 'plan launch <id> [flags]',
    summary:
      'Show what launching a plan would change, ask, then launch it at the version shown: Siren applies its recipe as one import and deletes the plan, and the command follows the import to its end. A plan with problems is refused before anything is sent. --yes needs --version, so it launches only the plan you checked.',
    group: 'Plans',
    short: 'Show the changes, ask, then launch a plan',
    options: { version: { type: 'string' }, yes: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, 'no-wait': { type: 'boolean' }, json: { type: 'boolean' } },
    flags: {
      version: ['--version <n>', 'The version you checked, from plan get or plan changes'],
      yes: YES_FLAG,
      'dry-run': ['--dry-run', 'Show the changes and launch nothing'],
      'no-wait': ['--no-wait', 'Print the import id and stop, without following it'],
      json: ['--json', 'Print the finished import as JSON'],
    },
    examples: ['siren plan launch 3', 'siren plan launch 3 --version 4 --yes'],
    positionals: [1, 1],
    run: plans.planLaunch,
  },
  'plan delete': {
    usage: 'plan delete <id> [flags]',
    summary: 'Delete a saved plan, after asking. Nothing else in the organization changes.',
    group: 'Plans',
    short: 'Delete a saved plan',
    options: { yes: { type: 'boolean' }, confirm: { type: 'string' }, 'dry-run': { type: 'boolean' }, json: { type: 'boolean' } },
    flags: { yes: YES_FLAG, confirm: ['--confirm <id>', 'The same yes as --yes, with the id again. A wrong id deletes nothing'], 'dry-run': ['--dry-run', 'Say what would be deleted, and delete nothing'], json: JSON_FLAG },
    examples: ['siren plan delete 3', 'siren plan delete 3 --yes'],
    positionals: [1, 1],
    run: plans.planDelete,
  },
  'docs get': {
    usage: 'docs get <slug> [--json]',
    summary: "Print one page of Siren's documentation as Markdown, by its slug: the part of its address after https://www.sirenaffiliates.com/documentation/, such as general/what-is-a-collaborator. The whole address works too.",
    group: 'Account',
    short: "Print a page of Siren's documentation",
    options: { json: { type: 'boolean' } },
    flags: { json: ['--json', "Print Siren's whole answer, with the page's excerpt and when it changed"] },
    examples: ['siren docs get general/what-is-a-collaborator'],
    positionals: [1, 1],
    readsOnly: true,
    run: docs.docsGet,
  },
  'condition-sets list': {
    usage: 'condition-sets list [--limit <n>] [--json]',
    summary: 'List the condition sets, the saved lists of conditions Siren checks each day, such as joined in the last 30 days, with when Siren last checked each.',
    group: 'Condition sets',
    short: 'List the condition sets',
    options: { limit: { type: 'string' }, json: { type: 'boolean' } },
    // Review round 2, C2-27: it takes --limit, as the other lists do.
    flags: { limit: ['--limit <n>', 'How many sets to list'], json: JSON_FLAG },
    examples: ['siren condition-sets list'],
    positionals: [0, 0],
    readsOnly: true,
    run: conditionSets.conditionSetsList,
  },
  'condition-sets get': {
    usage: 'condition-sets get <id> [--json]',
    summary: "Show one condition set: its conditions in Siren's words, when Siren last checked it, and the enrollers that use it.",
    group: 'Condition sets',
    short: 'Show one condition set',
    options: { json: { type: 'boolean' } },
    flags: { json: JSON_FLAG },
    examples: ['siren condition-sets get 1'],
    positionals: [1, 1],
    readsOnly: true,
    run: conditionSets.conditionSetsGet,
  },
  'condition-sets matches': {
    usage: 'condition-sets matches (<id> | <file> | -) [--limit <n>] [--json]',
    summary: "Count who matches a condition set now and name the first few. Given a file, or - for standard input, it counts who would match conditions not yet saved, reads each condition back as a sentence, and saves nothing. A money amount in a condition is a whole number in the currency's smallest unit: 5000 is $50.00.",
    group: 'Condition sets',
    short: 'Count and name who matches now',
    options: { limit: { type: 'string' }, json: { type: 'boolean' } },
    flags: { limit: ['--limit <n>', 'How many people to name, 1 to 25 (5)'], json: JSON_FLAG },
    examples: ['siren condition-sets matches 1', 'siren condition-sets matches draft.json'],
    positionals: [1, 1],
    readsOnly: true,
    run: conditionSets.conditionSetsMatches,
  },
  'condition-sets create': {
    usage: 'condition-sets create (<file> | -) [--json]',
    summary: "Make a condition set from JSON with name and conditions. siren condition-sets conditions lists the conditions and the values each takes, and siren condition-sets matches <file> counts its matches before you make it. A money amount in a condition is a whole number in the currency's smallest unit: 5000 is $50.00.",
    group: 'Condition sets',
    short: 'Make a condition set from JSON',
    options: { json: { type: 'boolean' } },
    flags: { json: JSON_FLAG },
    examples: ['siren condition-sets create joined-this-month.json'],
    positionals: [1, 1],
    run: conditionSets.conditionSetsCreate,
  },
  'condition-sets conditions': {
    usage: 'condition-sets conditions [--json]',
    summary: "List the conditions a set can use, each with its sentence and the values it takes. A money amount is a whole number in the currency's smallest unit: 5000 is $50.00, in the currency the condition names.",
    group: 'Condition sets',
    short: 'List the conditions a set can use',
    options: { json: { type: 'boolean' } },
    flags: { json: JSON_FLAG },
    examples: ['siren condition-sets conditions'],
    positionals: [0, 0],
    readsOnly: true,
    run: conditionSets.conditionSetsConditions,
  },
  'enrollers list': {
    usage: 'enrollers list [--status <status>] [--json]',
    summary: 'List the enrollers, the rules that add people to programs, distributors and groups, or take them out, when something happens to them.',
    group: 'Enrollers',
    short: 'List the enrollers',
    options: { status: { type: 'string' }, json: { type: 'boolean' } },
    flags: { status: ['--status <status>', 'Only enrollers in this status, such as active'], json: JSON_FLAG },
    examples: ['siren enrollers list', 'siren enrollers list --status active'],
    positionals: [0, 0],
    readsOnly: true,
    run: enrollers.enrollersList,
  },
  'enrollers get': {
    usage: 'enrollers get <id> [--json]',
    summary: 'Show one enroller: what starts it, what it does, and its latest log lines.',
    group: 'Enrollers',
    short: 'Show one enroller',
    options: { json: { type: 'boolean' } },
    flags: { json: JSON_FLAG },
    examples: ['siren enrollers get 1'],
    positionals: [1, 1],
    readsOnly: true,
    run: enrollers.enrollersGet,
  },
  'enrollers log': {
    usage: 'enrollers log <id> [--limit <n>] [--json]',
    summary: 'Show what an enroller did, newest first: who it added or took out, and why it skipped someone.',
    group: 'Enrollers',
    short: 'Show what an enroller did',
    options: { limit: { type: 'string' }, json: { type: 'boolean' } },
    flags: { limit: ['--limit <n>', 'How many lines, 1 to 100 (20)'], json: JSON_FLAG },
    examples: ['siren enrollers log 1'],
    positionals: [1, 1],
    readsOnly: true,
    run: enrollers.enrollersLog,
  },
  'enrollers run': {
    usage: 'enrollers run <id> [--yes] [--json]',
    summary: "Run an enroller now on everyone who matches. It says how many people would move first, then asks. It moves people, so a live organization needs --live.",
    group: 'Enrollers',
    short: 'Run an enroller now',
    options: { yes: { type: 'boolean' }, json: { type: 'boolean' } },
    flags: { yes: YES_FLAG, json: JSON_FLAG },
    examples: ['siren enrollers run 2'],
    positionals: [1, 1],
    run: enrollers.enrollersRun,
  },
  open: {
    usage: 'open <type> <id> [--browser]',
    summary: "Print a record's page in Siren's app, after checking that Siren holds the record. A payout prints its fulfillment's page, and an application the applications list. An app takes its key, or siren.app.json's app when left out.",
    group: 'Records',
    short: "Print a record's page in Siren's app",
    options: { browser: { type: 'boolean' } },
    flags: { browser: ['--browser', 'Open the page in your browser too'] },
    examples: ['siren open conversion 5640', 'siren open app acme-payouts'],
    positionals: [1, 2],
    readsOnly: true,
    run: open.openRecord,
  },
  'enrollers create': {
    usage: 'enrollers create (<file> | -) [--json]',
    summary: 'Make an enroller from JSON: name, triggerId and triggerArgs, and the programs, distributors or groups it adds people to or takes them out of. siren enrollers get <id> --json shows the fields.',
    group: 'Enrollers',
    short: 'Make an enroller from JSON',
    options: { json: { type: 'boolean' } },
    flags: { json: JSON_FLAG },
    examples: ['siren enrollers create welcome.json'],
    positionals: [1, 1],
    run: enrollers.enrollersCreate,
  },
  // Every-command run, B29: a new enroller is a draft, and run refused it with no command that changed that.
  'enrollers activate': {
    usage: 'enrollers activate <id> [--json]',
    summary: 'Turn an enroller on, so it acts when what starts it happens. A new enroller is a draft until then. It changes the organization, so a live one needs --live.',
    group: 'Enrollers',
    short: 'Turn an enroller on',
    options: { json: { type: 'boolean' } },
    flags: { json: JSON_FLAG },
    examples: ['siren enrollers activate 2'],
    positionals: [1, 1],
    run: enrollers.enrollersStatus('active'),
  },
  'enrollers deactivate': {
    usage: 'enrollers deactivate <id> [--json]',
    summary: 'Turn an enroller off, so it stops acting. It keeps its settings. It changes the organization, so a live one needs --live.',
    group: 'Enrollers',
    short: 'Turn an enroller off',
    options: { json: { type: 'boolean' } },
    flags: { json: JSON_FLAG },
    examples: ['siren enrollers deactivate 2'],
    positionals: [1, 1],
    run: enrollers.enrollersStatus('inactive'),
  },
};

/** The command table, for tests that hold other lists to it. */
export const COMMAND_SPECS: Readonly<Record<Command, Readonly<CommandSpec>>> = SPECS;

/** Every option any command takes, for the first read of the line, which finds the command. */
// `siren --version` stays the tool's version, a flag alone, though plan commands take --version <n> for the plan's: the strict read of each command uses that command's own options.
const ALL_OPTIONS: Options = Object.assign({}, GLOBAL, records.OPTIONS, ...Object.values(SPECS).map((spec) => spec.options), { version: { type: 'boolean', short: 'v' } });

/** `text` broken into lines of at most `width` characters, at spaces. */
const wrap = wrapWords;

/** The widest a flag or command name may be and keep its words beside it. A longer one gets a line of its own. */
const NAME_ROOM = 30;

/**
 * Two aligned columns under a heading, as gh prints them: the left one
 * padded to `column`, styled by `name`, and the right one wrapped beneath
 * itself to `width`, the terminal's width. A left side too long for the
 * column, such as a flag with a long list of values, takes a line of its
 * own with its words under it, so one long flag never squeezes the rest
 * (CLI review round 1, C20).
 */
function columns(rows: ReadonlyArray<readonly [string, string]>, column: number, name: (text: string) => string, width: number): string[] {
  const fits = rows.filter(([left]) => left.length + 4 <= NAME_ROOM);
  const at = Math.max(column, ...fits.map(([left]) => left.length + 4));
  return rows.flatMap(([left, right]) => {
    const [first = '', ...rest] = wrap(right, Math.max(width - at, 20));
    const under = rest.map((line) => `${' '.repeat(at)}${line}`);
    if (left.length + 4 > at) return [`  ${name(left)}`, `${' '.repeat(at)}${first}`, ...under];
    return [`  ${name(left)}${' '.repeat(at - 2 - left.length)}${first}`, ...under];
  });
}

/** A help section: its heading in capitals, bold in a terminal, then its lines and a blank line. */
function section(style: Style, heading: string, lines: readonly string[]): string[] {
  return [style.bold(heading.toUpperCase()), ...lines, ''];
}

/**
 * The note under a group whose commands need what not every Siren serves yet,
 * so siren --help doesn't present them as working everywhere (review round
 * 2, C2-2). The words live in DEV_TOOLS_WORDS.
 */
function groupNote(style: Style, group: (typeof GROUPS)[number]): string[] {
  // Source 18116: a plan removes and undoes as well as sets up, and siren --help said only the second.
  const note = group === 'Developer tools' ? DEV_TOOLS_WORDS.helpTools : group === 'Sandbox' ? DEV_TOOLS_WORDS.helpSandbox : group === 'Plans' ? PLAN_NOTE : undefined;
  return note === undefined ? [] : ['', ...hanging('  ', note, '  ', style.width).split('\n').map((line) => style.dim(line))];
}

/** The commands of `group` that `commands` holds, one aligned line each. */
function commandRows(style: Style, commands: readonly Command[]): string[] {
  return columns(
    commands.map((command) => [command, SPECS[command].short] as const),
    22,
    (text) => style.bold(text),
    style.width,
  );
}

/** The record commands, generated from Siren's API, as the top help lists them. */
function recordRows(style: Style): string[] {
  return columns(
    [
      ['<resource> <op>', 'List, get, create, update or delete a record'],
      ['get <path>', 'Read any route, such as get /programs'],
      ['post <path>', 'Write to any route, and put, patch and delete'],
      ['resources', 'List the resources and their operations'],
    ],
    22,
    (text) => style.bold(text),
    style.width,
  );
}

/** The lines of LEARN MORE. */
function learnMore(style: Style, perCommand: boolean): string[] {
  return [
    ...(perCommand ? [`  Run ${style.command('siren <command> --help')} for a command's flags and examples.`] : []),
    `  Read the guide at ${GUIDE_URL}`,
  ];
}

/** The text `siren --help` prints, modeled on gh's help. */
function helpText(style: Style): string {
  return [
    "Set up and change Siren's affiliate programs, plans and people, and its apps.",
    '',
    ...section(style, 'Usage', ['  siren <command> [flags]']),
    ...GROUPS.flatMap((group) =>
      group === 'Records'
        ? section(style, group, [...recordRows(style), ...commandRows(style, COMMANDS.filter((command) => SPECS[command].group === group))])
        : section(style, group, [...commandRows(style, COMMANDS.filter((command) => SPECS[command].group === group)), ...groupNote(style, group)]),
    ),
    ...section(style, 'Flags', columns([...GLOBAL_FLAGS, ['-v, --version', 'Show the version']], 22, (text) => text, style.width)),
    ...section(
      style,
      'Environment',
      columns(
        [
          ['SIREN_BASE_URL', 'The Siren to use when no flag names one'],
          ['SIREN_ORG', 'The organization to act in, when no flag names one'],
          ['SIREN_TOKEN', 'A personal access token, for scripts and CI'],
          ['SIREN_DASHBOARD_URL', "Siren's app, for links, when it isn't beside the API"],
          ['SIREN_DEBUG=1', 'The same as --verbose'],
          ['NO_COLOR, CI', 'Plain output, and no logo animation'],
        ],
        22,
        (text) => text,
        style.width,
      ),
    ),
    // Review round 6, C6-n9: apply is a change, so on a live Siren it takes --live.
    ...section(style, 'Examples', ['  $ siren login', '  $ siren apps init', '  $ siren apps apply', '  $ siren apps apply --live']),
    ...section(style, 'Learn more', learnMore(style, true)),
  ].join('\n');
}

/** The text `siren apps` prints: the app and request commands, in the same shape. */
/** The words that start a two-word command, such as `apps` in `siren apps list`. */
const GROUP_WORDS = ['apps', 'logs', 'sandbox', 'recipe', 'plan', 'condition-sets', 'enrollers'] as const;

/** The text `siren recipe` prints: what recipes are for, and the commands. */
function recipesHelpText(style: Style): string {
  return [
    ...wrap("Preview and apply a recipe, a file that sets up programs, groups and people at once, follow its import, undo it, and export this organization's setup as one. An API key needs recipes:read to check, export or browse the catalog, and recipes:apply to apply.", style.width),
    '',
    ...section(style, 'Usage', ['  siren recipe <command> [flags]']),
    ...section(style, 'Recipe', commandRows(style, COMMANDS.filter((command) => command.startsWith('recipe ')))),
    ...section(style, 'Learn more', learnMore(style, true)),
  ].join('\n');
}

/** The note under siren --help's plan commands. */
const PLAN_NOTE = 'A launch can be undone: siren plan undo <id> saves a plan that rolls back what launching plan <id> made and changed. siren recipe imports lists what ran, newest first, and siren recipe undo <import id> undoes one. A plan also changes or removes what is there by naming a record by targetId with changes or remove: true, and siren plan --help shows an example.';

/** What `siren sandbox`, `siren logs`, `siren condition-sets` and `siren enrollers` print alone: what they are, and their commands. */
const GROUP_SUMMARIES = {
  // Review round 1, C16: siren sandbox and siren logs were unknown commands alone and with --help.
  sandbox: 'Copy a live setup into a sandbox organization, list your sandboxes, clear their activity, and read the emails a sandbox caught.',
  logs: 'Watch what happens in the organization as it happens: app requests, deliveries, webhooks, events and API calls.',
  'condition-sets': "Condition sets are saved lists of conditions Siren checks each day, such as joined in the last 30 days. See who matches one now, and make one from JSON. Siren's plan must include them.",
  plan: 'A plan is a setup change saved as a recipe. It sets things up, and it changes, removes or undoes what is already there: an entry that names an existing record by targetId takes changes, or remove: true. Merge recipes into it, see what launching it would change and what a transaction would pay, then launch it as one import. Nothing in the organization changes until then.',
  enrollers: 'Enrollers add people to programs, distributors and groups, or take them out, when something happens to them. See what each does and did, and run one now. A Siren without enrollers says so.',
} as const;

/** The heading each group's help lists its commands under. */
const GROUP_TITLES: Readonly<Record<keyof typeof GROUP_SUMMARIES, string>> = { sandbox: 'Sandbox', logs: 'Logs', plan: 'Plans', 'condition-sets': 'Condition sets', enrollers: 'Enrollers' };

/**
 * A plan that removes and changes what is there, as `siren plan --help` shows
 * it. A test agent asked to undo a launch read the plan help, found nothing
 * that said a plan can remove, and deleted records one by one (Source 18116).
 */
export const PLAN_UNDO_EXAMPLE = [
  'This undo.json removes program 142 and switches notification 3 off, as one change to review:',
  '',
  '  {',
  '    "version": 1,',
  '    "name": "Undo the spring launch",',
  '    "description": "Removes the spring program and switches its email off.",',
  '    "programs": {"spring": {"targetId": 142, "remove": true}},',
  '    "notifications": {',
  '      "springWelcome": {"targetId": 3, "changes": {"enabled": false}}',
  '    }',
  '  }',
  '',
  '  $ siren plan create undo.json',
  '  $ siren plan changes <id>',
  '  $ siren plan launch <id>',
] as const;

function groupHelpText(style: Style, group: keyof typeof GROUP_SUMMARIES): string {
  return [
    ...wrap(GROUP_SUMMARIES[group], style.width),
    '',
    ...section(style, 'Usage', [`  siren ${group} <command> [flags]`]),
    ...section(style, GROUP_TITLES[group], commandRows(style, COMMANDS.filter((command) => command.startsWith(`${group} `)))),
    ...(group === 'plan' ? section(style, 'Example', PLAN_UNDO_EXAMPLE.map((line) => (line.startsWith(' ') || line === '' ? line : wrap(line, style.width).map((part) => `  ${part}`).join('\n')))) : []),
    ...section(style, 'Learn more', learnMore(style, true)),
  ].join('\n');
}

function appsHelpText(style: Style): string {
  const apps = COMMANDS.filter((command) => command.startsWith('apps ') && SPECS[command].group !== 'Requests');
  const requests = COMMANDS.filter((command) => SPECS[command].group === 'Requests');
  return [
    'Declare an app, change it, and watch and answer what Siren sends it.',
    '',
    ...section(style, 'Usage', ['  siren apps <command> [flags]']),
    ...section(style, 'Apps', commandRows(style, apps)),
    ...section(style, 'Requests', commandRows(style, requests)),
    // Review round 4, C4-n16: one line, naming the command as it is typed under apps, as command help dropped LEARN MORE.
    `${style.command('siren apps <command> --help')} shows a command's flags and examples.`,
    '',
  ].join('\n');
}

/** The text `siren <command> --help` prints: the same shape, with its own flags and examples. */
function commandHelp(style: Style, spec: CommandSpec): string {
  const own = Object.values(spec.flags);
  return [
    ...wrap(spec.summary, style.width),
    '',
    ...section(style, 'Usage', [`  siren ${spec.usage}`]),
    ...(own.length > 0 ? section(style, 'Flags', columns(own, 22, (text) => text, style.width)) : []),
    // Review round 1, C20: a write lists the fields -d takes, with their values.
    ...(spec.fields !== undefined && spec.fields.length > 0 ? section(style, 'Fields', columns(spec.fields.map(([name, text]) => [`${name}=`, text] as const), 22, (text) => text, style.width)) : []),
    // Review round 3, C3-12: siren --help names the global flags and the guide once, so a command's help leaves them out.
    ...section(style, 'Examples', spec.examples.flatMap((example) => exampleLines(style, example))),
  ].join('\n');
}

/**
 * One example as help prints it. A line too long for the width breaks
 * between shell words, each line but the last ending in a backslash, so it
 * still pastes into a shell and runs as printed (review round 2, C2-14).
 * A quoted word is never split.
 */
export function exampleLines(style: Style, example: string): string[] {
  const lead = `  ${style.dim('$')} `;
  const room = style.width - 4;
  if (example.length <= room) return [`${lead}${example}`];
  const tokens = example.match(/(?:[^\s'"]+|'[^']*'|"[^"]*")+/g) ?? [example];
  // A flag stays on the line with its value.
  const words: string[] = [];
  for (const token of tokens) {
    const before = words.at(-1);
    if (before !== undefined && /^-[a-z]$|^--(?:data|org|base-url)$/.test(before)) words[words.length - 1] = `${before} ${token}`;
    else words.push(token);
  }
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    const limit = (lines.length === 0 ? room : room - 4) - 2;
    if (line !== '' && line.length + 1 + word.length > limit) {
      lines.push(line);
      line = word;
    } else line = line === '' ? word : `${line} ${word}`;
  }
  lines.push(line);
  return lines.map((text, at) => `${at === 0 ? lead : '      '}${text}${at < lines.length - 1 ? ' \\' : ''}`);
}

/** What `siren` alone shows beside the logo: where you stand, and the three commands that come next. */
async function statusCard(io: CliIo, target: Target): Promise<HookCard> {
  const store = new CredentialStore(io.configDir);
  const token = io.env.SIREN_TOKEN !== undefined && io.env.SIREN_TOKEN !== '';
  const kept = token ? null : await store.get(target.baseUrl).catch(() => null);
  // Review round 1, C24: in a folder that already holds siren.app.json, init has nothing to do.
  const hasFile = (await readFile(join(io.cwd, APP_FILE_NAME), 'utf8').catch(() => undefined)) !== undefined;
  // Review round 1, C10: on a live session apply needs --live, so the line names it and runs as printed.
  const apply = commandLine({ ...target, live: target.live || kept?.edition === 'production' }, 'apps apply');
  const loginLine = target.addressFlag === '' && target.baseUrl !== SANDBOX_BASE_URL ? `siren login --base-url ${target.baseUrl}` : commandLine(target, 'login');
  const next: Array<readonly [string, string]> = kept || token
    ? hasFile
      ? [
          ['siren apps diff', `show what ${APP_FILE_NAME} would change on Siren`],
          [apply, 'send the changes'],
          ['siren apps requests --follow', 'watch what Siren sends it'],
        ]
      : [
          ['siren apps init', 'write siren.app.json in this folder'],
          [apply, 'declare the app on Siren and save its key'],
          ['siren apps requests --follow', 'watch what Siren sends it'],
        ]
    : [
        // Review round 2, C2-9: the login line names a Siren other than the sandbox, so it never sends a password elsewhere.
        [loginLine, 'log in, or siren signup to make an organization'],
        ['siren apps init', 'write siren.app.json in this folder'],
        ['siren apps apply', 'declare the app on Siren and save its key'],
      ];
  // CLI pass 3, should-fix 9: the first screen a newcomer sees takes the marks and colors every other screen has.
  const style = styleFor(io, 'stdout', {});
  const host = hostName(target.baseUrl);
  const isDefault = target.baseUrl === SANDBOX_BASE_URL || target.baseUrl === LIVE_BASE_URL;
  const where = token
    ? ['SIREN_TOKEN is set, so commands act with it.', ...(isDefault ? [] : [`Siren: ${host}`])]
    : kept
      ? [style.success(`Logged in as ${style.bold(clean(kept.email))}.`), `Siren: ${host}, ${kept.edition === 'production' ? style.amber('live') : 'a sandbox'}.`]
      : [style.warning(target.signedOut === true ? `Not logged in. You logged out of ${host}. Run ${loginLine} to log in there again.` : `Not logged in. Run ${loginLine} to log in.`), ...(isDefault ? [] : [`Siren: ${host}`])];
  return { version: CLI_VERSION, where, next, footer: 'siren --help lists every command.' };
}


/** The command a line names, from its words, or {@link CliUsageError} with the nearest real one. */
function commandNamed(words: readonly string[]): Command {
  // A first word that is a command alone and starts a two-word one, such as trigger and trigger ask, is the two-word one when its second word matches.
  const pair = `${words[0] ?? ''} ${words[1] ?? ''}`.trim();
  if (words[0] !== 'apps' && (COMMANDS as readonly string[]).includes(pair)) return pair as Command;
  const name = (GROUP_WORDS as readonly string[]).includes(words[0] ?? '') ? `${words[0]} ${words[1] ?? ''}`.trim() : (words[0] ?? '');
  if ((COMMANDS as readonly string[]).includes(name)) return name as Command;
  // A name cut short, such as apps rotate, names every command it starts. Otherwise the nearest by edit distance.
  // CLI pass 3, should-fix 6: "app list" means apps list, so a group word near apps is read as apps with the rest of the line.
  if (words[0] !== 'apps' && words.length > 1 && nearest(words[0] ?? '', ['apps']) === 'apps') {
    const asApps = `apps ${words[1]}`;
    const guess = (COMMANDS as readonly string[]).includes(asApps) ? asApps : nearest(asApps, COMMANDS);
    throw new CommandUnknown('siren', words[0] ?? '', guess === undefined ? [] : [guess]);
  }
  // A record word cut by a typo, such as colaborators, names the resource it was near, with its operation (review round 1, C16).
  const firstWords = [...new Set(COMMANDS.map((command) => command.split(' ')[0]!))];
  const record = words[0] === undefined || nearest(words[0], firstWords) !== undefined ? undefined : nearest(words[0], RESOURCE_COMMANDS.map((resource) => resource.name));
  if (record !== undefined && record !== words[0]) {
    const op = words[1];
    throw new CommandUnknown('siren', words[0] ?? '', [op !== undefined && records.commandFor([record, op]) !== undefined ? `${record} ${op}` : record]);
  }
  const started = name.length >= 3 ? COMMANDS.filter((command) => command.startsWith(name)) : [];
  const guesses = started.length > 0 && started.length <= 4 ? started : [nearest(name, COMMANDS)].filter((guess) => guess !== undefined);
  const group: CommandUnknown['group'] = (words[0] === 'apps' || words[0] === 'recipe' || words[0] === 'plan') && words.length > 1 ? `siren ${words[0]}` : 'siren';
  const word = group === 'siren' ? name : (words[1] ?? '');
  throw new CommandUnknown(group, word, guesses);
}

/**
 * Words a command line may use for a command group, such as `plans` for `plan`, which agents reach for (UAT round 3).
 * `recipes` is how the recipe commands were spelled before they joined the singular nouns, so docs and agents that
 * learned it still run the same command. Help lists only `recipe`.
 */
const GROUP_ALIASES: Readonly<Record<string, string>> = { plans: 'plan', recipes: 'recipe' };

/** The command line with its first word, when it is an alias in {@link GROUP_ALIASES}, as the group's own word. */
function withAliases(argv: readonly string[]): readonly string[] {
  const { tokens } = parseArgs({ args: [...argv], options: ALL_OPTIONS, strict: false, allowPositionals: true, tokens: true });
  const first = tokens.find((token) => token.kind === 'positional');
  if (first === undefined || first.kind !== 'positional' || GROUP_ALIASES[first.value] === undefined) return argv;
  return argv.map((arg, at) => (at === first.index ? GROUP_ALIASES[first.value]! : arg));
}


/**
 * Runs one `siren` command line and answers its exit code: 0 when it did
 * what was asked, 1 when Siren or the tool refused it, 2 for a command line
 * it cannot read, and 130 after Ctrl-C during the hook. Every refusal is one
 * line on standard error, and nothing is sent once a check before sending
 * fails.
 *
 * The line is read twice with `node:util` `parseArgs`: loosely, to find the
 * command, then strictly with that command's options, so an unknown flag is
 * a usage error that names the nearest real one. Every command takes
 * `--sandbox`, `--live`, `--base-url <url>` (see `resolveTarget`), `--quiet`
 * and `--help`. `siren` alone shows the hook and where you stand, `siren
 * apps` lists the apps commands, and `siren help [command]`, `siren
 * version` and `-v` work as their flags do.
 *
 * It never prints a password, a session token, an app's API key beyond its
 * 16-character prefix, or a signing secret, except the one case the
 * architecture note names: a key and secret that Siren showed once and the
 * env file could not hold.
 */
export async function runCli(given: readonly string[], io: CliIo): Promise<number> {
  const argv = withAliases(given);
  let spec: CommandSpec | undefined;
  let name: string | undefined;
  let login = 'siren login';
  // What a refusal names: the arguments typed after the command, and its hint command lines.
  let typedArgs: readonly string[] = [];
  let hintCommand = (words: string) => `siren ${words}`;
  // The Siren a failed command was talking to, for the line --verbose adds.
  let targetUrl: string | undefined;
  let contextInUse: CommandContext | null = null;
  // The organization the command acted in, as `Acme (acme)`, once it signed in, for a refusal that should name it.
  const orgInUse = (): string | undefined => {
    try {
      const session = contextInUse?.current();
      return session === undefined ? undefined : `${clean(session.orgName)} (${session.orgSlug === undefined ? session.orgId : clean(session.orgSlug)})`;
    } catch {
      return undefined;
    }
  };
  // Stills the first-run welcome when the command ends, if no output stilled it first.
  let settle = async () => undefined as void;
  try {
    const loose = parseArgs({ args: [...argv], options: ALL_OPTIONS, strict: false, allowPositionals: true });
    let words = loose.positionals;
    let wantsHelp = loose.values.help === true;
    if (words[0] === 'help') {
      words = words.slice(1);
      wantsHelp = true;
    }

    const glossary = glossaryRefusal(words);
    if (glossary !== undefined) {
      io.stderr(`siren: ${glossary}\n`);
      return 2;
    }

    if (words.length === 0 || (words[0] === 'version' && words.length === 1)) {
      const { values } = read(argv.filter((arg) => arg !== 'help' && arg !== 'version'), { ...GLOBAL, version: ALL_OPTIONS.version!, json: { type: 'boolean' } }, 'siren');
      if (values.version === true || words[0] === 'version') {
        io.stdout(`${CLI_VERSION}\n`);
        return 0;
      }
      if (wantsHelp) {
        io.stdout(helpText(styleFor(io, 'stdout', {})));
        return 0;
      }
      const flags = targetFlags(values);
      const target = resolveTarget(flags, io.env, await remembered(io));
      return await welcome(io, hookFlags(values), await statusCard(io, target));
    }
    if (words[0] === 'apps' && words.length === 1) {
      io.stdout(appsHelpText(styleFor(io, 'stdout', {})));
      return 0;
    }
    if (words[0] === 'recipe' && words.length === 1) {
      io.stdout(recipesHelpText(styleFor(io, 'stdout', {})));
      return 0;
    }
    if ((words[0] === 'condition-sets' || words[0] === 'enrollers' || words[0] === 'sandbox' || words[0] === 'logs' || words[0] === 'plan') && words.length === 1) {
      io.stdout(groupHelpText(styleFor(io, 'stdout', {}), words[0]));
      return 0;
    }

    const record = records.commandFor(words);
    if (record !== undefined) {
      name = record.name;
      spec = record.spec;
    } else {
      const named = commandNamed(words);
      name = named;
      spec = SPECS[named];
    }
    if (wantsHelp) {
      io.stdout(commandHelp(styleFor(io, 'stdout', {}), spec));
      return 0;
    }

    const { values, positionals } = read(argv, { ...GLOBAL, ...spec.options }, `siren ${name}`, spec);
    const args = positionals.slice(name.split(' ').length);
    typedArgs = args;
    if (args.length < spec.positionals[0] || args.length > spec.positionals[1]) {
      const most = spec.positionals[1];
      const range = spec.positionals[0] === most ? String(most) : `${spec.positionals[0]} to ${most}`;
      throw new CliUsageError(`siren ${name} takes ${range} ${most === 1 ? 'argument' : 'arguments'}, and got ${args.length}.`);
    }

    // A login plays the logo itself, beside its code or its prompts. Any other command starts at once,
    // with the first-run welcome beside it, never before it (Alex, 2026-11-27: "the animation should not block").
    const ownsLogo = name === 'login' && (session.usesBrowserSignIn(values) || values.password === true);
    if (!ownsLogo) {
      const welcome = await firstRun(io, hookFlags(values), CLI_VERSION);
      io = welcome.io;
      settle = welcome.settle;
    }
    const flags = targetFlags(values);
    // A dry run of a launch sends nothing, so a live organization serves it without --live, as it serves plan changes.
    // Round 4's agent ran `plan launch 160 --dry-run` and was told it needed --live (Source 18169).
    const readsOnly = spec.readsOnly === true || (name === 'plan launch' && values['dry-run'] === true);
    const lastSiren = spec.offline ? undefined : await remembered(io);
    const context = spec.offline
      ? null
      : new CommandContext(io, resolveTarget(signInFlags(name, flags, io.env, lastSiren), io.env, lastSiren), readsOnly, spec.sessionOnly === true ? name : undefined, retryLine(typedLine(argv, name), values, spec, io.interactive), spec.stagesOnly === true);
    if (context !== null) {
      context.orgFlag = typeof values.org === 'string' ? values.org : undefined;
      context.quiet = values.quiet === true;
    }
    contextInUse = context;
    targetUrl = context?.target.baseUrl;
    // A command that sends nothing names the Siren the next command would reach, the one logged in to included,
    // so init's Next keeps --live after a live login (CLI pass 3, should-fix 11). A target it can't settle keeps the flags as typed.
    const typedTarget = { live: flags.live, addressFlag: flags.baseUrl !== undefined ? ` --base-url ${flags.baseUrl}` : flags.sandbox ? ' --sandbox' : '' };
    const hintTarget =
      context?.target ??
      (await Promise.resolve()
        .then(async () => {
          const kept = await remembered(io);
          const target = resolveTarget(flags, io.env, kept);
          return { ...target, live: target.live || (kept?.live === true && kept.baseUrl === target.baseUrl) };
        })
        .catch(() => typedTarget));
    const command = (words: string) => commandLine(hintTarget, words);
    hintCommand = context === null ? command : (words: string) => context.command(words);
    login = command('login');
    const kept = async () => {
      try {
        const target = context?.target ?? resolveTarget(flags, io.env, await remembered(io));
        return await new CredentialStore(io.configDir).get(target.baseUrl);
      } catch {
        return null;
      }
    };
    return await spec.run({ context, io, values: values as Record<string, string | boolean | undefined>, args, command, kept });
  } catch (caught) {
    let error = caught;
    const style = styleFor(io, 'stderr', { json: argv.includes('--json') });
    if (error instanceof CommandUnknown) {
      // Round 8: someone who types the word for what they want to do is shown the two steps that do it.
      const undoWord = error.group === 'siren' && UNDO_WORDS.test(error.word);
      // Catalog mockup 5: the word in bold, the nearest command, and where help is. No usage block.
      // Siren lists no documentation pages, so `siren docs list` says how to find a slug (UAT round 3).
      const help =
        error.group === 'siren apps'
          ? 'siren apps --help lists the app commands.'
          : error.word === 'docs'
            ? `siren docs get <slug> reads one page. ${docs.SLUG_WORDS} siren --help lists the rest.`
            : undoWord
              ? UNDO_HELP
              : 'siren --help lists them.';
      if (!style.rich) {
        io.stderr(`siren: ${error.message}\n${help}\n`);
        return 2;
      }
      // CLI pass 3, should-fix 15: a command typo and a flag typo share one shape, the three parts of every error.
      const lines = [style.failure(`${error.group} has no command ${style.bold(`"${error.word}"`)}.`)];
      if (error.guesses.length > 0) {
        lines.push(style.wrap('  ', help), style.wrap(`${style.green('›')} `, `Did you mean ${error.guesses.map((one) => style.command(`siren ${one}`)).join(' or ')}?`));
      } else if (undoWord) {
        lines.push(style.wrap('  ', help), style.wrap(`${style.green('›')} `, `Run ${style.command('siren recipe imports')} to find what ran.`));
      } else {
        lines.push(style.wrap('  ', 'The tool knows no command by that name.'), style.wrap(`${style.green('›')} `, `Run ${style.command(help.split(' lists')[0]!)} to list them.`));
      }
      io.stderr(`${lines.join('\n')}\n`);
      return 2;
    }
    if (error instanceof CliUsageError) {
      const usage = spec === undefined ? 'Run siren --help to see the commands.' : `Usage: siren ${spec.usage}`;
      const fix =
        error.guesses.length > 0
          ? `Did you mean ${error.guesses.map((one) => style.command(one.startsWith('-') ? one : `siren ${one}`)).join(' or ')}?`
          : `Run ${style.command(spec === undefined || name === undefined ? 'siren --help' : `siren ${name} --help`)} to see ${spec === undefined ? 'the commands' : 'its options'}.`;
      io.stderr(
        style.rich
          ? `${[style.failure(error.headline), style.wrap('  ', usage), style.wrap(`${style.green('›')} `, fix)].join('\n')}\n`
          : `siren: ${error.message}\n${usage}\n`,
      );
      return 2;
    }
    const verbose = argv.includes('--verbose') || io.env.SIREN_DEBUG === '1';
    // Review round 4, C4-n17: with --json, a file's problems print as a JSON error, in the shape record commands
    // give one, so a script reads one shape whichever command it ran.
    // Round 9: a refusal that carries a code, such as the --live guard's, prints as a JSON error too, with the why and
    // the command that runs it, so an agent reads what to add and why without parsing a sentence.
    if (argv.includes('--json') && error instanceof CliRefusal && ((error.parts.problems?.length ?? 0) > 0 || error.parts.code !== undefined)) {
      const fix = fixSentence(error.parts).replace(/\u00a0/g, ' ');
      const problems = (error.parts.problems ?? []).map((problem) => ({ at: problem.at, message: problem.message }));
      const command = error.parts.fix === undefined ? undefined : error.parts.fix.replace(/\u00a0/g, ' ');
      const context = { ...(problems.length > 0 ? { problems } : {}), ...(command === undefined ? {} : { command }) };
      io.stderr(`${JSON.stringify({ error: { message: error.headline, status: null, code: error.parts.code ?? null, why: error.parts.why, fix, context } }, null, 2)}\n`);
      return 1;
    }
    // Review round 11: a change Siren refused while open app requests wait on it names each request and what clears
    // it, from the refusal's code and fields, on every command that can reach that refusal.
    const waiting = waitingOf(error);
    if (waiting !== undefined && contextInUse !== null && contextInUse !== undefined) {
      const again = contextInUse.retry === '' ? undefined : contextInUse.command(contextInUse.retry);
      error = await waitingRefusal(contextInUse, error as SirenError, waiting, again).catch(() => error);
    }
    io.stderr(style.error(tokenRefusal(error, login) ?? asRefusal(error, targetUrl, { name, args: typedArgs, command: hintCommand, org: orgInUse(), appKey: contextInUse?.appKey }), verbose));
    return 1;
  } finally {
    await settle();
  }
}

/** The old record nouns are refused before command lookup, with the replacement to type. */
function glossaryRefusal(words: readonly string[]): string | undefined {
  const replacement: Readonly<Record<string, string>> = { sale: 'transaction', sales: 'transactions', reward: 'obligation', rewards: 'obligations' };
  const old = words[0] === 'explain' ? words[1] : words[0];
  if (old === undefined || replacement[old] === undefined) return undefined;
  // `trigger sale` is Siren's event slug, not a record noun.
  if (words[0] === 'trigger') return undefined;
  return `${old} is not a Siren record term. Use ${replacement[old]}.`;
}

/**
 * The command line as typed, for a refusal that offers it again, such as
 * `collaborators update 99999 -d nickname=x`: every argument and flag but
 * the ones {@link commandLine} adds back, --sandbox, --live and --base-url,
 * each quoted for a shell. It used to keep the arguments alone, so the
 * --live hint dropped every -d (review round 1, C10).
 */
function typedLine(argv: readonly string[], name: string): string {
  const words = name.split(' ');
  const rest: string[] = [];
  let matched = 0;
  for (let at = 0; at < argv.length; at++) {
    const arg = argv[at]!;
    if (arg === '--sandbox' || arg === '--live' || arg.startsWith('--base-url=')) continue;
    if (arg === '--base-url') {
      at++;
      continue;
    }
    if (matched < words.length && arg === words[matched]) {
      matched++;
      continue;
    }
    rest.push(records.shellWord(arg));
  }
  return [name, ...rest].join(' ');
}

/**
 * Any error as a refusal the style module prints: a `CliRefusal` as it is,
 * an error from Siren with its message as the headline and its status and
 * code as detail, and anything else by its message.
 */
function asRefusal(error: unknown, baseUrl: string | undefined, typed: { name: string | undefined; args: readonly string[]; command: (words: string) => string; org?: string; appKey?: string }): CliRefusal {
  if (error instanceof CliRefusal) return error;
  // Review round 4, C4-n8: Siren's words reach a terminal without its control characters, as record views print them.
  const message = clean((error instanceof Error ? error.message : String(error)).replace(/^Siren: /, ''));
  const host = baseUrl === undefined ? 'Siren' : hostName(baseUrl);
  if (error instanceof ConnectionError) {
    // Review round 3, C3-n20: a timeout is no lost connection, and the why is one sentence, ending in a full stop.
    const waited = /No answer within (\d+ seconds?)/.exec(message);
    if (waited !== null) {
      return new CliRefusal(`${host} didn't answer within ${waited[1]}.`, { why: 'The tool stopped waiting, so Siren may still finish the work.', fixText: 'Try again in a minute. --verbose shows the request.', detail: httpDetail(error, baseUrl) });
    }
    const said = message.replace(/ failed: Request failed: /, ' failed: ').trim();
    return new CliRefusal(`Lost the connection to ${host}.`, { why: /[.!?]$/.test(said) ? said : `${said}.`, fixText: 'Try again. --verbose shows the request.', detail: httpDetail(error, baseUrl) });
  }
  if (!(error instanceof SirenError)) {
    // --verbose adds the stack, which is what support needs from a fault inside the tool.
    const stack = error instanceof Error && typeof error.stack === 'string' ? error.stack.split('\n').slice(1).map((line) => line.trimEnd()) : [];
    return new CliRefusal('Something went wrong inside the tool.', { why: message, fixText: 'Run it again with --verbose, and send the output to Siren support.', detail: stack });
  }
  const detail = httpDetail(error, baseUrl);
  // A validation failure on any hand-written command gets the same rows as a generated one.
  const problems = fieldProblems(error);
  if (problems.length > 0) {
    return new CliRefusal(`${host} refused it.`, {
      why: fieldsLine(problems),
      problems,
      problemsAs: 'rows',
      ...(typed.name === undefined ? { fixText: 'Fix them and run again.' } : { fixLead: `Fix ${problems.length === 1 ? 'it' : 'them'} and run again.`, fix: `siren ${typed.name} --help`, fixWords: 'lists what it takes' }),
      detail,
    });
  }
  // Siren's 404s name no key or id, so the tool names the one typed (CLI pass 3, should-fix 10).
  // Review round 4, C4-n14: in an app's folder the key came from siren.app.json, so the refusal names that one.
  const first = typed.args[0] ?? typed.appKey;
  if (error instanceof NotFoundError && first !== undefined && typed.name?.startsWith('apps ') === true) {
    if (/^apr_/.test(first) || error.code === 'app_request_not_found') {
      return new CliRefusal(`This organization has no request ${first}.`, { why: 'Siren found none with that id.', fix: typed.command('apps requests'), fixWords: 'to list the latest', detail });
    }
    // Review round 3, C3-n23: the organization and the host, which show a session used by mistake.
    const where = typed.org === undefined ? 'This organization' : `${typed.org} on ${host}`;
    // Review round 4, C4-7: the headline says Siren found none, so the why says where else it may be, not that again.
    return new CliRefusal(`${where} has no app ${first}.`, { why: 'Its key may be spelled another way, or the app may be in another organization.', fix: typed.command('apps list'), fixWords: 'to list the apps', detail });
  }
  if (error.statusCode !== undefined && error.statusCode >= 500) {
    // Review round 2, C2-28: the why is a whole sentence, and --verbose promises only what it shows, the status and the host.
    // It never shows the body, which may hold what the request sent.
    const why = /[.!?]$/.test(message.trim()) ? message.trim() : `${message.trim()}.`;
    return new CliRefusal(`${host} had a problem answering.`, { why, fixText: 'Try again in a minute. --verbose shows the status Siren answered with.', detail });
  }
  // Review round 4, C4-n7: a redirect is the address's fault, and a conflict is Siren's state, which the person can't fix by
  // running the same command, so neither says to fix what it names.
  // Review round 5, C5-n6: Siren's message ends in a full stop, so the tool's own words never run on from it, as "no 127.0.0.1 refused it" did.
  const said = /[.!?]$/.test(message.trim()) || message.trim() === '' ? message.trim() : `${message.trim()}.`;
  if (error.statusCode !== undefined && error.statusCode >= 300 && error.statusCode < 400) {
    return new CliRefusal(said, { why: `${host} sent the tool somewhere else, so nothing more was sent.`, fixText: 'Check the address. A Siren answers its routes where they are. --verbose shows the code.', detail });
  }
  if (error.statusCode === 409) {
    // A code this SDK doesn't know, as a newer Siren sends, prints with the fields Siren sent beside it.
    // Review round 11, R11-n6: the code as the SDK reads it, from `code` and then `data.reason`.
    const unknown = unknownCodeWords(appErrorCode(error), error.data);
    if (unknown !== undefined) return new CliRefusal(said, { why: `${host} refused it, so nothing more was sent. ${unknown}`, fixText: 'Fix what it names, then run the command again.', detail });
    return new CliRefusal(said, { why: `${host} refused it, so nothing more was sent.`, fixText: '--verbose shows the code.', detail });
  }
  // Every-command run, B40: a record Siren can't find has nothing in the line to fix, so the refusal says what to check.
  if (error instanceof NotFoundError) {
    return new CliRefusal(said, { why: `${host} found nothing there, so nothing more was sent.`, fixText: 'Check the id and the organization it is in. --verbose shows the status and the host.', detail });
  }
  // Review round 3, C3-n19: an answer that names nothing to fix, such as "Not found.", gets no line that says to fix what it names.
  const names = message.replace(/^siren: /i, '').trim().split(/\s+/).length > 3;
  return new CliRefusal(said, {
    why: `${host} refused it, so nothing more was sent.`,
    fixText: names ? 'Fix what it names, then run the command again. --verbose shows the code.' : 'Check the command and the Siren it went to. --verbose shows the status and the host.',
    detail,
  });
}

/** Words someone types to take back what ran, such as `siren undo` or `siren roll back`. */
const UNDO_WORDS = /^(?:undo|rollback|roll-back|roll|revert|reverse|rewind)$/i;
const UNDO_HELP = 'To undo, roll back or reverse what ran, siren recipe imports lists the imports, newest first, and siren recipe undo <import id> undoes one.';

/** A command name the tool does not know, with the group it was typed in and the nearest real commands. */
class CommandUnknown extends CliUsageError {
  constructor(
    readonly group: 'siren' | 'siren apps' | 'siren recipe' | 'siren plan',
    readonly word: string,
    guesses: readonly string[],
  ) {
    super(`${group} has no command "${word}".`, guesses);
  }
}

/**
 * The command as typed, for the refusal that a live organization needs
 * --live. With no terminal, a command that asks before it changes anything
 * is refused next for want of --yes, so the hint carries --yes too and runs
 * as printed on the first try (review round 4, C4-6).
 */
function retryLine(typed: string, values: Record<string, unknown>, spec: CommandSpec, interactive: boolean): string {
  return !interactive && spec.options.yes !== undefined && values.yes !== true ? `${typed} --yes` : typed;
}

/** The flags that choose a Siren, from a strict read. */
function targetFlags(values: Record<string, unknown>) {
  return { sandbox: values.sandbox === true, live: values.live === true, baseUrl: typeof values['base-url'] === 'string' ? values['base-url'] : undefined };
}

/** The Siren the last sign-in was for, and whether it is live, or undefined. A file the tool would refuse names none here, and the command refuses it later. */
/**
 * `siren login` with nothing naming a Siren signs in to Siren Cloud, the
 * live deployment, not the public sandbox: no address flag, no
 * SIREN_BASE_URL and no Siren the person used before. `--sandbox` still
 * reaches the sandbox, and a remembered Siren still wins. Signing in changes
 * nothing in an organization, so it needs no --live. Changing records there
 * still does, and so does `siren signup`, which makes an organization
 * (Alex, 2026-12-09).
 */
function signInFlags(name: string, flags: TargetFlags, env: Readonly<Record<string, string | undefined>>, kept: { baseUrl: string } | undefined): TargetFlags {
  if (name !== 'login') return flags;
  if (flags.baseUrl !== undefined || flags.sandbox === true || flags.live === true) return flags;
  if (env.SIREN_BASE_URL !== undefined && env.SIREN_BASE_URL !== '') return flags;
  if (kept !== undefined) return flags;
  return { ...flags, live: true };
}

async function remembered(io: CliIo): Promise<{ baseUrl: string; live: boolean; signedOut?: boolean } | undefined> {
  // A personal access token goes only to the Siren the command line or SIREN_BASE_URL names.
  if (io.env.SIREN_TOKEN !== undefined && io.env.SIREN_TOKEN !== '') return undefined;
  const store = new CredentialStore(io.configDir);
  const current = await store.current().catch(() => null);
  if (current !== null) return { baseUrl: current.baseUrl, live: current.session.edition === 'production' };
  // Review round 2, C2-9: after a logout, the Siren the person used, so a bare siren login never sends its password to the sandbox.
  const last = await store.lastUsed().catch(() => null);
  return last === null ? undefined : { baseUrl: last.baseUrl, live: last.edition === 'production', signedOut: true };
}

/** The flags that keep the hook still. */
function hookFlags(values: Record<string, unknown>) {
  return { quiet: values.quiet === true, json: values.json === true };
}

/**
 * Reads the line with these options, strict, or throws {@link CliUsageError}
 * in the tool's words: an unknown option with the nearest real one, an
 * option missing its value, or a switch given one.
 */
function read(argv: readonly string[], options: Options, line: string, spec?: CommandSpec) {
  try {
    return parseArgs({ args: [...argv], options, strict: true, allowPositionals: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const unknown = /^Unknown option '([^']+)'/.exec(message);
    if (unknown) {
      const typed = unknown[1]!;
      // Every-command run, B13: a one-letter option such as -d is typed with one dash, so it is never offered as --d.
      const names = Object.keys(options).filter((option) => (option !== 'version' || spec === undefined) && option.length > 1).map((option) => `--${option}`);
      const guess = typed.startsWith('--') ? nearest(typed, names) : undefined;
      throw new CliUsageError(`There is no option ${typed} for ${line}.`, guess === undefined ? [] : [guess], false);
    }
    const missing = /^Option '(?:-\w, )?(--[\w-]+) <value>' argument missing/.exec(message);
    if (missing) throw new CliUsageError(`${missing[1]} needs a value.`);
    const extra = /^Option '(?:-\w, )?(--[\w-]+)' does not take an argument/.exec(message);
    if (extra) throw new CliUsageError(`${extra[1]} takes no value.`);
    throw new CliUsageError(message);
  }
}
