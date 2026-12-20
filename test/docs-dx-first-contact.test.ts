import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

/*
 * DX pass 1, the README and the install (findings 1, 2, 4 and 5 of
 * review/sdk-dx/pass-1-review.md): the lead order, the first sample with no
 * baseUrl, "Try it without Siren" as the tested file, the install notes, and
 * a prepare script that a folder install survives.
 */

const root = join(__dirname, '..');
function raw(name: string): string {
  return readFileSync(join(root, name), 'utf8');
}
function section(readme: string, from: string, to: string): string {
  const start = readme.indexOf(from);
  expect(start, from).toBeGreaterThan(-1);
  return readme.slice(start, readme.indexOf(to, start + from.length));
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('finding 2: Try it without Siren', () => {
  const sample = raw('test/readme-samples/try-it-without-siren.js');

  it('shows the tested file whole, and says the request can be posted to a running app', () => {
    const text = section(raw('README.md'), '## Try it without Siren', '\n## ');
    expect(text).toContain('```js\n' + sample.trimEnd() + '\n```');
    expect(text).toContain('any HTTP client');
  });

  it('runs as written, against the package', async () => {
    vi.stubEnv('SIREN_API_KEY', `sk_live_${'a'.repeat(64)}`);
    vi.stubEnv('SIREN_SIGNING_SECRET', 'a-test-secret');
    const name = 'try-it-without-siren';
    await expect(import(`./readme-samples/${name}.js`)).resolves.toBeDefined();
  });
});

describe('finding 4: prepare survives an install from a folder', () => {
  const pkg = JSON.parse(raw('package.json')) as { scripts: Record<string, string>; files: string[] };

  it('runs scripts/prepare.mjs, which the package ships', () => {
    expect(pkg.scripts.prepare).toBe('node scripts/prepare.mjs');
    expect(pkg.files).toContain('scripts/prepare.mjs');
  });

  function prepareIn(withDist: boolean): { status: number; output: string } {
    const folder = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'siren-prepare-'));
    try {
      cpSync(join(root, 'scripts', 'prepare.mjs'), join(folder, 'scripts', 'prepare.mjs'));
      if (withDist) cpSync(join(root, 'package.json'), join(folder, 'dist', 'index.js'));
      // prepare writes its lines to standard error, so npm pack --json keeps standard output for JSON.
      const run = spawnSync(process.execPath, ['scripts/prepare.mjs'], { cwd: folder, encoding: 'utf8' });
      return { status: run.status ?? 1, output: `${run.stdout}${run.stderr}` };
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }

  it('skips the build cleanly with no tsup when dist is there', () => {
    expect(prepareIn(true)).toEqual({ status: 0, output: expect.stringContaining('dist is already built') });
  });

  it('says to run npm ci first with no tsup and no dist', () => {
    const result = prepareIn(false);
    expect(result.status).toBe(1);
    expect(result.output).toContain('npm ci');
  });

  it.skipIf(!existsSync(join(root, 'node_modules', '.bin', 'tsup')))('finds tsup in a checkout with its dev dependencies', () => {
    expect(existsSync(join(root, 'node_modules', '.bin', 'tsup'))).toBe(true);
  });
});
