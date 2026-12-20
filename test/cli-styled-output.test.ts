import { describe, expect, it } from 'vitest';
import { harness } from './cli-fakes';
import { APP_KEY, appMissing, appRecord } from './apps-siren-answers';
import { reply } from './http-fakes';

/*
 * Alex, after `siren apps init` in the demo kit: "the cli response here is
 * just a text dump. no human is gonna read this blob of text." Every
 * command's success output takes this shape: a ✓ headline with the thing
 * in bold, a short aligned block with dim labels, a numbered Next with the
 * commands styled, and one or two dim › tips. Nothing wraps at 80 columns,
 * and a file in the working folder is named, not given as a full path.
 */

const ESC = '\u001b[';
const strip = (text: string) => text.replace(/\u001b\[[\d;?]*[A-Za-z]/g, '');

describe('siren apps apply: the plan and the result (catalog mockup 1)', () => {
  const URL_ENV = { SIREN_APP_URL: 'https://acme.example/siren' };

  it('declining sends nothing and says so in one quiet line, with exit 1', async () => {
    const h = harness([appMissing()], { env: URL_ENV, interactive: true, typed: ['n'] });
    h.signedIn();
    await h.run(['apps', 'init', '--key', APP_KEY]);
    const before = h.err().length;
    expect(await h.run(['apps', 'apply'])).toBe(1);
    expect(h.err().slice(before)).toBe('siren: Nothing was sent.\n');
    expect(h.paths()).toEqual([`GET /apps/${APP_KEY}`]);
  });
});

describe('siren apps list and show: tables (catalog mockup 2)', () => {
  const second = appRecord({ key: 'ledger-sync', name: 'Ledger sync', status: 'inactive', url: null, address: null, features: [], needsAttention: 0 });

  it('is styled in a terminal and fits 80 columns', async () => {
    const h = harness([reply(200, [appRecord({ needsAttention: 2 }), second]), reply(200, appRecord())]);
    h.signedIn();
    const { runCli } = await import('../src/cli/run');
    const io = { ...h.io, stdoutTty: true, env: { ...h.io.env, TERM: 'xterm-256color' } };
    expect(await runCli(['apps', 'list'], io), h.err()).toBe(0);
    expect(await runCli(['apps', 'show', APP_KEY], io), h.err()).toBe(0);
    const text = h.out();
    expect(text).toMatch(/\u001b\[[\d;]+m● on\u001b\[0m/);
    expect(text).toContain(`${ESC}2m○ off${ESC}0m`);
    for (const line of strip(text).split('\n')) expect([...line].length, line).toBeLessThanOrEqual(80);
    await expect(text).toMatchFileSnapshot('./__snapshots__/cli-styled-list-show.txt');
  });
});
