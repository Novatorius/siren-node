import { readObject, writeRecord } from '../../resources/record-requests';
import { contextOf } from '../context';
import type { CommandInput } from '../context';
import { orgScope } from '../org';
import { counted, onSandbox, orNotYet } from '../sandboxes';
import { clean, styleFor } from '../style';
import { SirenError } from '../../errors';
import { CliRefusal, CliUsageError } from '../targets';

/** A beginner's recipe on every plan in Beacon's catalog: one collaborator program. */
export const STARTER_RECIPE = 'basic-affiliate-program';

/*
 * `siren seed`: fills a sandbox organization with sample transactions spread back
 * over past months, through `POST /sandbox/seed`, and waits on its job.
 * Contract: contract/devtools-sandbox.md in the run folder.
 */

/** Each count's least, most and default, as Siren's SeedSandbox::LIMITS holds them. */
export const SEED_LIMITS = {
  sales: [1, 200, 50],
  collaborators: [1, 25, 10],
  months: [1, 6, 3],
} as const;

/** How often and how long `seed` waits on its job. */
const POLL_MS = 1000;
const POLLS = 600;

/** What `GET /jobs/{jobId}` answers for a seed job. */
interface SeedJob {
  jobId: string;
  status: string;
  totalItems?: number;
  processedItems?: number;
  errorMessage?: string | null;
  progress?: {
    phase?: string;
    months?: number;
    collaboratorsMade?: number;
    collaboratorsUsed?: number;
    salesSent?: number;
    salesRefused?: number;
    conversions?: number;
    firstAt?: string | null;
    lastAt?: string | null;
    lastRefusal?: string | null;
  };
}

/** A count option, checked against its limits before anything is sent. */
function countOf(input: CommandInput, field: keyof typeof SEED_LIMITS | 'transactions'): number {
  const key = field === 'transactions' ? 'sales' : field;
  const [least, most, fallback] = SEED_LIMITS[key];
  const raw = input.values[field];
  if (raw === undefined) return fallback;
  const value = typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw) : NaN;
  if (!Number.isInteger(value) || value < least || value > most) throw new CliUsageError(`--${field} takes a whole number from ${least} to ${most}.`);
  return value;
}

/** `siren seed [--transactions N --collaborators N --months N --seed N]`. */
export async function seed(input: CommandInput): Promise<number> {
  const json = input.values.json === true;
  const body: Record<string, number> = {
    sales: countOf(input, 'transactions'),
    collaborators: countOf(input, 'collaborators'),
    months: countOf(input, 'months'),
  };
  if (input.values.seed !== undefined) {
    const raw = String(input.values.seed).trim();
    if (!/^\d{1,15}$/.test(raw)) throw new CliUsageError('--seed takes a whole number, such as 7, so the same seed makes the same transactions.');
    body.seed = Number(raw);
  }
  const run = contextOf(input);
  const org = await orgScope(run, input, await onSandbox(run, 'seed', false, 'seed'), 'seed');
  const slug = clean(org.orgSlug);
  const http = org.http;

  let queued: { jobId: string; status: string; sales?: number; transactions?: number; collaborators: number; months: number };
  try {
    queued = await orNotYet(run, 'seed', () => writeRecord<typeof queued>(http, 'POST', '/sandbox/seed', body));
  } catch (error) {
    // An empty sandbox has no program. A starter recipe makes one, so the refusal names it (review round 1, C18).
    if (error instanceof SirenError && error.code === 'sandbox_seed_no_programs') {
      throw new CliRefusal(`${clean(org.orgName)} has no active program, so no transaction could earn anything.`, {
        why: 'Seeding makes people and transactions in the programs a sandbox has. Nothing was made.',
        fixLead: 'Make a starter program with',
        fix: `${run.command(`recipe catalog ${STARTER_RECIPE}`)} | ${run.command(`recipe apply - --yes${org.flag}`)}`,
        fixWords: `and run this again. ${run.command('recipe catalog')} lists other setups`,
      });
    }
    throw error;
  }
  const transactions = queued.transactions ?? queued.sales ?? body.sales ?? 50;
  const style = styleFor(input.io, 'stdout', { json });
  if (input.values['no-wait'] === true) {
    if (json) input.io.stdout(`${JSON.stringify(queued, null, 2)}\n`);
    else
      input.io.stdout(
        style.report({
          // Every-command run, round 2, B34: one transaction in the singular.
          headline: `Queued ${counted(transactions, 'sample transaction', 'sample transactions')} for ${style.bold(slug)}`,
          rows: [['Job', clean(queued.jobId)], ['Months', String(queued.months)]],
          tips: [`Siren answers GET /jobs/${clean(queued.jobId)} with its progress.`],
        }),
      );
    return 0;
  }

  const progress = json ? null : style.spinner(`Seeding ${slug}: 0 of ${transactions} transactions`, (chunk) => input.io.stdout(chunk), (chunk) => input.io.stderr(chunk));
  const read = () => readObject<SeedJob>(http, `/jobs/${encodeURIComponent(queued.jobId)}`);
  const ended = (status: string) => status === 'complete' || status === 'failed';
  // Read once at once: a Siren that runs tasks in the request answers a seed that has already ended.
  let job = await read();
  for (let poll = 0; poll < POLLS && !ended(job.status); poll += 1) {
    const counts = job.progress ?? {};
    progress?.update(
      counts.phase === 'collaborators'
        ? `Seeding ${slug}: finding collaborators`
        : `Seeding ${slug}: ${(counts.salesSent ?? 0) + (counts.salesRefused ?? 0)} of ${transactions} transactions`,
    );
    await input.io.sleep(POLL_MS);
    job = await read();
  }

  const counts = job.progress ?? {};
  if (json) {
    input.io.stdout(`${JSON.stringify({ jobId: job.jobId, status: job.status, progress: counts, errorMessage: job.errorMessage ?? null }, null, 2)}\n`);
    return job.status === 'complete' ? 0 : 1;
  }
  if (job.status !== 'complete') {
    progress?.stop(false, `Seeding ${slug} ${job.status === 'failed' ? 'failed' : 'did not finish in ten minutes'}.`);
    throw new CliRefusal(`The seed job for ${slug} ${job.status === 'failed' ? 'failed' : `is still ${clean(job.status)}`}.`, {
      why: clean(job.errorMessage ?? `${counts.salesSent ?? 0} transactions were sent before it stopped.`),
      note: `Job ${clean(job.jobId)}.`,
      fix: input.command(`seed --org ${slug}`),
      fixWords: 'again once the reason is fixed',
    });
  }

  const months = counts.months ?? queued.months;
  progress?.stop(true, `Seeded ${style.bold(slug)} with ${months} ${months === 1 ? 'month' : 'months'} of transactions`);
  const made = counts.collaboratorsMade ?? 0;
  const used = counts.collaboratorsUsed ?? 0;
  const rows: Array<readonly [string, string]> = [
      ['Transactions', `${counts.salesSent ?? 0} sent, ${counts.salesRefused ?? 0} refused`],
      ['Conversions', String(counts.conversions ?? 0)],
      ['Collaborators', `${used} (${made} made, ${used - made} already here)`],
      ...(counts.firstAt && counts.lastAt ? [['From', `${clean(counts.firstAt).slice(0, 10)} to ${clean(counts.lastAt).slice(0, 10)}`] as const] : []),
      ...(counts.lastRefusal ? [['Last refusal', clean(counts.lastRefusal)] as const] : []),
  ];
  const next = [{ text: style.command(input.command(`sandbox inbox${org.flag}`)) }, { text: style.command(input.command(`sandbox reset${org.flag}`)), aside: 'clears it again' }];
  const tips = ['Seeded transactions are test transactions. Siren never pays them or reports them.'];
  const report = style.report({ headline: '', rows, next, tips });
  // The spinner printed the headline, so the report starts at its block. Through a pipe the Next steps and tip go to standard error (review round 2, C2-17).
  if (style.rich) input.io.stdout(report.split('\n').slice(1).join('\n'));
  else {
    input.io.stdout(style.report({ headline: '', rows }).split('\n').slice(1).join('\n'));
    input.io.stderr(style.report({ headline: '', mark: false, next, tips }).replace(/^\n+/, ''));
  }
  return 0;
}
