import { describe, expect, it } from 'vitest';
import { bracketed } from '../src/cli/commands/resources';
import { runCli } from '../src/cli/run';
import { harness, session } from './cli-fakes';
import { appRecord } from './apps-siren-answers';
import { reply } from './http-fakes';

/*
 * Review round 6 (Source 17094), the nits that sit on pkt/cli-lean: -d
 * takes the dotted field name Siren's refusal gives (C6-n4), and the
 * warning for a program with no conversion types follows the ✓ with its
 * command on a line of its own, while a restoring update shows the types
 * it set (C6-n5).
 */

const flat = (text: string) => text.replace(/\s+/g, ' ');
const strip = (text: string) => text.replace(/\u001b\[[\d;?]*[A-Za-z]/g, '');
const UAT = 'https://uat.example.com/siren/v1';
const live = (replies: Parameters<typeof harness>[0]) => {
  const h = harness(replies, { edition: 'production', env: { SIREN_BASE_URL: UAT, TZ: 'UTC' } });
  h.signedIn({ [UAT]: session({ baseUrl: UAT, edition: 'production', orgSlug: 'uat-org' }) });
  return h;
};
const tty = (h: ReturnType<typeof harness>) => ({ ...h.io, stdoutTty: true, stderrTty: true, env: { ...h.io.env, TERM: 'xterm-256color' } });

/** The review's app, cli-review-r6: app:74 pays transactions and is program 48's incentive structure. */
const reviewApp = () => {
  const [notify] = appRecord().features as Array<Record<string, unknown>>;
  return appRecord({ status: 'active', features: [{ ...notify, id: 74, ref: 'app:74', key: 'pays', name: 'CLI review r6 pays', kind: 'incentiveType', conversionTypes: ['sale'] }] });
};
const updated = { id: 48, name: 'CLI review r6', status: 'active', incentiveType: { id: 'app:74', name: 'Your apps' } };

describe('review round 6, C6-n4: -d takes the field name the refusal gives', () => {
  it('bracketed turns a dotted key into the bracket form when its first part is an object field', () => {
    const types = { incentiveTypeArgs: 'object|null', name: 'string' };
    expect(bracketed('incentiveTypeArgs.transactionPercent', types)).toBe('incentiveTypeArgs[transactionPercent]');
    expect(bracketed('incentiveTypeArgs[transactionPercent]', types)).toBe('incentiveTypeArgs[transactionPercent]');
    expect(bracketed('name.first', types)).toBe('name.first');
    expect(bracketed('meta.key', types)).toBe('meta.key');
  });

  it('programs update sends incentiveTypeArgs.transactionPercent=10 nested, as the review typed it, with no warning', async () => {
    const h = live([]);
    expect(await h.run(['programs', 'update', '48', '-d', 'incentiveType=saleTransactionPercentage', '-d', 'incentiveTypeArgs.transactionPercent=10', '--dry-run', '--live']), h.err()).toBe(0);
    expect(h.out()).toContain('{"incentiveType":"saleTransactionPercentage","incentiveTypeArgs":{"transactionPercent":10}}');
    expect(h.err()).not.toContain("isn't a field");
  });
});

describe('review round 6, C6-n5: the empty conversion types warning and the restoring update', () => {
  it('in a terminal the warning comes after the ✓, and its command sits alone on a › line', async () => {
    const h = live([reply(200, updated), reply(200, [reviewApp()])]);
    expect(await runCli(['programs', 'update', '48', '-d', 'incentiveTypeArgs[activeConversionTypes]=[]', '--live'], tty(h)), h.err()).toBe(0);
    const out = strip(h.out());
    expect(out.indexOf('✓')).toBeLessThan(out.indexOf('pays no conversion type yet'));
    expect(out).toContain(`\n› siren programs update 48 -d 'incentiveTypeArgs[activeConversionTypes]=["sale"]' --live\n`);
    // A command never wraps, so a copy of its line runs it (review round 5, C5-4). Every other line fits 80 columns.
    for (const line of out.split('\n').filter((one) => !one.startsWith('›'))) expect(line.length, line).toBeLessThanOrEqual(80);
  });

  it('through a pipe the warning stays on standard error', async () => {
    const h = live([reply(200, updated), reply(200, [reviewApp()])]);
    expect(await h.run(['programs', 'update', '48', '-d', 'incentiveTypeArgs[activeConversionTypes]=[]', '--live']), h.err()).toBe(0);
    expect(flat(h.err())).toContain('siren: Program 48 pays no conversion type yet');
    expect(h.out()).not.toContain('pays no conversion type yet');
  });

  it('the update that restores the types shows them, though PUT answers without incentiveTypeArgs', async () => {
    const h = live([reply(200, updated), reply(200, [reviewApp()])]);
    expect(await h.run(['programs', 'update', '48', '-d', 'incentiveTypeArgs[activeConversionTypes]=["sale"]', '--live']), h.err()).toBe(0);
    expect(h.out()).toMatch(/conversion types +sale\n/);
  });
});
