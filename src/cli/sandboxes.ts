import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CallbackAccessTokenSource } from '../auth/callback-access-token-source';
import { createHttpTransport } from '../client';
import { SirenError } from '../errors';
import { SANDBOX_BASE_URL } from '../http';
import type { HttpTransport } from '../http';
import { shortAddress } from './context';
import type { CommandContext } from './context';
import type { StoredSession } from './credentials';
import { CliRefusal, commandLine } from './targets';

/*
 * What `siren sandbox` and `siren seed` share: the check that keeps them on
 * a sandbox Siren, a transport for Siren's sandbox routes, and the record of
 * which live organization each sandbox organization was copied from.
 * Contract: contract/devtools-sandbox.md in the run folder.
 */

/** One organization, as the copy record names it. */
export interface OrgRef {
  baseUrl: string;
  orgId: number;
  orgSlug: string;
  orgName: string;
}

/** One copy `siren sandbox create` made. Holds names and ids only, never a token or key. */
export interface SandboxCopy extends OrgRef {
  from: OrgRef;
  /** When the copy was made, as an ISO 8601 time. */
  copiedAt: string;
}

interface SandboxesFile {
  version: 1;
  copies: SandboxCopy[];
}

/**
 * `sandboxes.json` in the config folder, beside `credentials.json`, written
 * mode 0600 through a temporary file and a rename as that file is. A missing
 * file reads as no copies.
 */
export class SandboxRecords {
  constructor(private readonly configDir: string) {}

  get path(): string {
    return join(this.configDir, 'sandboxes.json');
  }

  /** Every copy kept, oldest first. */
  async all(): Promise<SandboxCopy[]> {
    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    const copies = (parsed as Partial<SandboxesFile> | undefined)?.copies;
    if (!Array.isArray(copies)) {
      throw new CliRefusal(`${this.path} is not a Siren sandbox record.`, { why: 'The tool keeps which live organization each sandbox came from there.', fixText: 'Move it out of the way, then try again.' });
    }
    return copies.filter((copy): copy is SandboxCopy => typeof copy === 'object' && copy !== null && typeof copy.baseUrl === 'string' && typeof copy.orgId === 'number');
  }

  /** The copy of this sandbox organization, or null. */
  async find(baseUrl: string, orgId: number): Promise<SandboxCopy | null> {
    return (await this.all()).find((copy) => copy.baseUrl === baseUrl && copy.orgId === orgId) ?? null;
  }

  /** Keeps a copy, replacing an older record of the same sandbox organization. */
  async add(copy: SandboxCopy): Promise<void> {
    const copies = (await this.all()).filter((kept) => !(kept.baseUrl === copy.baseUrl && kept.orgId === copy.orgId));
    copies.push(copy);
    const made = await mkdir(this.configDir, { recursive: true, mode: 0o700 });
    if (made !== undefined && process.platform !== 'win32') await chmod(this.configDir, 0o700);
    const temporary = join(this.configDir, `.sandboxes.${randomBytes(6).toString('hex')}.tmp`);
    try {
      await writeFile(temporary, `${JSON.stringify({ version: 1, copies } satisfies SandboxesFile, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      await rename(temporary, this.path);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }
}

/**
 * The session for a command that runs only on a sandbox Siren. `--live` and
 * a target that reports itself live are refused before anything but the
 * edition read is sent. `words` is the command, such as `sandbox reset`,
 * for the fix line. `reads` is true for a command that only reads, such as
 * `sandbox list`, whose refusal never says it changes data (review round 1,
 * C19). The refusal names the host, as every other refusal does. `org` is
 * false for a command that acts on no one organization, such as `sandbox
 * list`, which lists them all (every-command run, B31).
 */
export async function onSandbox(run: CommandContext, words: string, reads = false, tool: DevTool = 'sandbox', org = true): Promise<StoredSession> {
  if (run.target.live) {
    throw new CliRefusal(`siren ${words} runs only on a sandbox Siren, and --live names a live one.`, {
      why: 'Nothing was sent.',
      fix: `siren ${words}`,
      fixWords: 'without --live',
    });
  }
  if ((await run.targetEdition()) !== 'sandbox') {
    // Every-command run, round 2, B32: a sandbox Siren the person has a session on is the fix, since --sandbox
    // reaches only the public one, where they may have none.
    const kept = Object.entries(await run.store.all().catch(() => ({}) as Record<string, StoredSession>)).find(([base, session]) => base !== run.target.baseUrl && session.edition === 'sandbox');
    if (kept !== undefined) {
      throw new CliRefusal(`siren ${words} runs only on a sandbox Siren, and ${hostOf(run.target.baseUrl)} is live.`, {
        why: reads ? 'Sandbox organizations live on a sandbox Siren, so there is nothing of them here. Nothing was sent.' : 'It changes test data, so it never touches a live organization. Nothing was sent.',
        fix: `siren ${words} --base-url ${shortAddress(kept[0])}`,
        fixWords: `to use the sandbox you're logged in to`,
      });
    }
    // Review round 2, C2-2: the fix names the sandbox only when it serves the command.
    throw await liveRefusal(run, tool, {
      headline: `siren ${words} runs only on a sandbox Siren, and ${hostOf(run.target.baseUrl)} is live.`,
      why: reads ? 'Sandbox organizations live on a sandbox Siren, so there is nothing of them here. Nothing was sent.' : 'It changes test data, so it never touches a live organization. Nothing was sent.',
      fix: `siren ${words} --sandbox`,
      fixWords: 'or pass --base-url with a sandbox Siren',
    });
  }
  return run.signedIn({ org, sandboxOnly: true });
}

/**
 * A transport for routes the SDK has no resource for, such as the sandbox
 * routes and the recipe routes, carrying the command's session. It
 * refreshes the token as `CommandContext.siren()` does.
 */
export function transportOf(run: CommandContext): HttpTransport {
  return createHttpTransport({
    accessToken: new CallbackAccessTokenSource(
      () => run.accessToken(),
      () => run.refresh(),
    ),
    httpClient: run.io.httpClient,
    baseUrl: run.target.baseUrl,
  });
}

/** The host of an address, for a short line: `sandbox.sirenaffiliates.com`, or `127.0.0.1:34171`. */
export function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

/** A count and its noun: `1 program`, `3 programs`. */
export function counted(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * True for Siren's answer to a route it doesn't have: 404 with no code and
 * the bare message "Not found.". A record a route can't find answers 404
 * with its own words, so this never mistakes a missing record for a
 * missing route.
 */
export function isMissingRoute(error: unknown): boolean {
  return error instanceof SirenError && error.statusCode === 404 && error.code === undefined && /^(?:siren: )?not found\.?$/i.test(error.message.trim());
}

/**
 * What makes Siren's developer tools available, in one place, so every
 * refusal and the help say the same thing (review round 2, C2-2, Source
 * 16956). As of 2026-11-28 no deployed Siren serves them on a sandbox:
 * sandbox.sirenaffiliates.com runs a Siren from before them, and Siren
 * itself refuses listen and test activity on a live build. They reach the
 * public sandbox when they ship in a Siren release and the sandbox is
 * redeployed (Source 16964). Change these words when that happens.
 */
export const DEV_TOOLS_WORDS = {
  /** What the tools are called. */
  name: "Siren's developer tools",
  /** What makes them available, as a sentence. */
  ships: 'They come in a later Siren release.',
  /** The note under DEVELOPER TOOLS in siren --help. */
  // Review round 4, C4-n12: simulate needs them too, as its refusal says.
  helpTools: "listen, trigger, fixtures, logs tail and simulate need Siren's developer tools, which come in a later Siren release.",
  /** The note under SANDBOX in siren --help. */
  helpSandbox: 'sandbox create, sandbox reset and seed need them too.',
} as const;

/**
 * The developer tools a Siren may not have yet: how a refusal names each
 * one, and a GET that answers 404 only on a Siren that lacks it. A Siren
 * with the route answers anything else to an unauthenticated GET, such as
 * 401 or 405 for a POST-only route (Source 16964).
 */
export const DEV_TOOLS = {
  listen: { command: 'siren listen', probe: '/listen-sessions' },
  trigger: { command: 'siren trigger', probe: '/test-activity/sales/1' },
  ask: { command: 'siren trigger ask', probe: '/apps' },
  seed: { command: 'siren seed', probe: '/sandbox/seed' },
  sandbox: { command: 'siren sandbox', probe: '/sandbox/orgs' },
  sandboxCreate: { command: 'siren sandbox create', probe: '/sandbox/orgs' },
  sandboxReset: { command: 'siren sandbox reset', probe: '/sandbox/reset' },
  sandboxInbox: { command: 'siren sandbox inbox', probe: '/sandbox/inbox' },
  sandboxList: { command: 'siren sandbox list', probe: '/sandbox/inbox' },
  logs: { command: 'siren logs tail', probe: '/logs' },
} as const;

export type DevTool = keyof typeof DEV_TOOLS;

/**
 * The refusal for a Siren that lacks the route behind a developer tool
 * (review round 1, C2, and round 2, C2-2): which tool it lacks, in one
 * line, and what makes it available, never a bare "Not found.".
 */
export function notYetRefusal(run: Pick<CommandContext, 'target'>, tool: DevTool): CliRefusal {
  const headline = `${hostOf(run.target.baseUrl)} doesn't have ${DEV_TOOLS_WORDS.name} yet, which ${DEV_TOOLS[tool].command} needs.`;
  // No Siren has the tools today, so the fix never sends a person to another Siren. It names what works here instead, where something does.
  const instead = MEANWHILE[tool];
  if (instead === undefined) {
    const fixText =
      tool === 'trigger'
        ? `Until then, a transaction on your store makes a conversion, which ${commandLine(run.target, 'conversions list', false)} shows.`
        : `Until then, the record commands work here, such as ${commandLine(run.target, 'programs list', false)}.`;
    return new CliRefusal(headline, { why: DEV_TOOLS_WORDS.ships, fixText });
  }
  return new CliRefusal(headline, { why: DEV_TOOLS_WORDS.ships, fixLead: instead.lead, fix: commandLine(run.target, instead.words, false), fixWords: instead.after });
}

/**
 * What works on every Siren in place of a developer tool, for the refusal
 * when a Siren lacks the tools: a read of the requests Siren sends the app,
 * which needs an address it can reach, and one signed test delivery.
 */
const MEANWHILE: Partial<Record<DevTool, { lead: string; words: string; after: string }>> = {
  listen: { lead: 'Until then, set SIREN_APP_URL to an https address your app answers at, apply, and run', words: 'apps requests --follow', after: 'to watch what Siren sends it' },
  logs: { lead: 'Until then, run', words: 'apps requests --follow', after: 'to watch what Siren sends your app' },
  ask: { lead: 'Until then, run', words: 'apps test', after: "in the app's folder to send it one signed test delivery" },
};

/**
 * Whether Siren's sandbox serves `tool`'s route, from one GET that carries
 * no credential: true when it answers anything but 404, false for 404, and
 * undefined when it can't be reached in three seconds. A refusal names the
 * sandbox only when this is true, so no fix line sends a person to a Siren
 * where the command fails too (review round 2, C2-2).
 */
export async function sandboxServes(run: Pick<CommandContext, 'target' | 'io'>, tool: DevTool): Promise<boolean | undefined> {
  try {
    const answer = await run.io.httpClient.send({ method: 'GET', url: `${SANDBOX_BASE_URL}${DEV_TOOLS[tool].probe}`, headers: { accept: 'application/json' }, timeout: 3000 });
    return answer.status !== 404;
  } catch {
    return undefined;
  }
}

/**
 * The refusal for a live target, by what the sandbox serves (review round 2,
 * C2-2). `why` says why the command stays off a live Siren. When the sandbox
 * serves the tool, the fix names it. When it doesn't, the refusal says no
 * sandbox has the tool yet and what makes it available, and `otherwise`
 * names what works today, if anything. When the sandbox can't be reached,
 * it names none.
 */
export async function liveRefusal(
  run: Pick<CommandContext, 'target' | 'io'>,
  tool: DevTool,
  words: { headline: string; why: string; fix: string; fixWords: string; otherwise?: string },
): Promise<CliRefusal> {
  const serves = await sandboxServes(run, tool);
  if (serves === true) return new CliRefusal(words.headline, { why: words.why, fix: words.fix, fixWords: words.fixWords });
  const sandbox = hostOf(SANDBOX_BASE_URL);
  const none = serves === false ? `No sandbox serves it yet: ${sandbox} doesn't have ${DEV_TOOLS_WORDS.name}. ${DEV_TOOLS_WORDS.ships}` : 'It needs a sandbox Siren.';
  return new CliRefusal(words.headline, { why: words.why, fixText: words.otherwise === undefined ? none : `${none} ${words.otherwise}` });
}

/** Runs `call`, and answers a missing route with {@link notYetRefusal} in place of Siren's bare 404. */
export async function orNotYet<T>(run: Pick<CommandContext, 'target'>, tool: keyof typeof DEV_TOOLS, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (isMissingRoute(error)) throw notYetRefusal(run, tool);
    throw error;
  }
}
