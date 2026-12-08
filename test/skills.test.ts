import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/*
 * The coding-agent skills in skills/, which ship in the npm package. Each
 * SKILL.md carries the shared CLI rules verbatim between markers, because a
 * skill folder must stand alone when someone copies it by itself. The
 * canonical text is test/fixtures/skill-shared-rules.md, and this file fails
 * when a copy drifts from it. It also holds the format rules from the design
 * note (Notes: design of Siren's workflow skills for program management,
 * Navigator Source 16948) and checks that every README section and every
 * CLI or SDK message a skill quotes still exists, so a wording change here
 * breaks this test instead of the skill.
 */

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SKILLS = join(ROOT, 'skills');
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');
const names = readdirSync(SKILLS).filter((name) => statSync(join(SKILLS, name)).isDirectory());
const skill = (name: string): string => read(`skills/${name}/SKILL.md`);

const MARKER_OPEN = /<!-- siren-shared-rules (v\d+) -->\n/;
const MARKER_CLOSE = '<!-- /siren-shared-rules -->';
const RULES_VERSION = 'v2';

/** Frontmatter as key and value, and the body after it. */
function parse(text: string): { meta: Record<string, string>; body: string } {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (match === null) throw new Error('SKILL.md starts with no frontmatter.');
  const meta: Record<string, string> = {};
  for (const line of match[1]!.split('\n')) {
    const at = line.indexOf(': ');
    if (at > 0) meta[line.slice(0, at)] = line.slice(at + 2);
  }
  return { meta, body: match[2]! };
}

/** Prose only: fenced blocks, inline code and HTML comments removed. */
function prose(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`\n]*`/g, '')
    .replace(/<!--[\s\S]*?-->/g, '');
}

/** Every file under src, joined, so a quoted message can be found in the code that prints it. */
function sourceText(dir = join(ROOT, 'src')): string {
  let all = '';
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) all += sourceText(path);
    else if (/\.ts$/.test(entry)) all += readFileSync(path, 'utf8');
  }
  return all;
}

/*
 * Messages a skill quotes that Siren's server writes, not this package. They
 * cannot be checked here, so each names the file in Novatorius/siren that
 * holds it. A new quote from the server goes on this list with its file.
 */
const SERVER_MESSAGES: Record<string, string> = {
  'Could not connect to the host.': 'lib/Http/Service/Strategies/GuardedCurlHttpClient.php (cURL 7)',
  'The host name in the URL could not be found.': 'lib/Http/Core/Services/OutboundUrlGuard.php',
  'The request timed out.': 'lib/Http/Service/Strategies/GuardedCurlHttpClient.php (cURL 28)',
};

/** README sections the skills send the agent to, by exact heading. */
const CITED_SECTIONS: Record<string, string[]> = {
  'siren-build-app': [
    'How Siren talks to your app',
    'Answer Siren in a few lines',
    'Feature kinds',
    'Command-line tool',
    'Mount it on your server',
    'Options and functions',
    'Try it without Siren',
    'What the handler replies',
    'Errors and retries',
    'Quickstart: record a transaction',
  ],
  'siren-debug-app': ['What the handler replies', 'Errors and retries'],
};

/** CLI and SDK lines the skills quote outside the debug table, as fragments the source holds. */
const QUOTED_CLI_LINES: Record<string, string[]> = {
  'siren-build-app': ['No program here picks it'],
  'siren-debug-app': ['yet, so Siren never sends it.'],
};

describe('skills', () => {
  it('ships the two CLI skills', () => {
    expect(names.sort()).toEqual(['siren-build-app', 'siren-debug-app']);
    const pkg = JSON.parse(read('package.json')) as { files: string[] };
    expect(pkg.files).toContain('skills');
  });

  // B1: a signed webhook.test delivery can succeed when no handler registers
  // a declared feature. The rule must direct feature proof through a feature
  // request and its record, rather than treating apps test as that proof.
  it('limits apps test to signed reachability and names feature proof', () => {
    const rules = read('test/fixtures/skill-shared-rules.md');
    expect(rules).toContain('`siren apps test <app-key>` checks only that Siren can reach the app\'s address with a signed generic `webhook.test` delivery.');
    expect(rules).toContain('`siren trigger ask <app-key> <feature-key> --json`');
    expect(rules).toContain('`siren trigger transaction --approve --json`');
    expect(rules).toContain('`siren apps requests <id> --json`');
    expect(rules).toContain('`siren simulate`');
    expect(read('test/skill-evals/siren-debug-app/cases.md')).toContain('A resend shows a 200 send and `delivered` on the request record.');
  });

  for (const name of names) {
    describe(name, () => {
      const text = skill(name);
      const { meta, body } = parse(text);

      it('has a name that matches its folder and a description within the limits', () => {
        expect(Object.keys(meta).sort()).toEqual(['description', 'name']);
        expect(meta.name).toBe(name);
        expect(name.length).toBeLessThanOrEqual(64);
        expect(name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
        expect(name).not.toMatch(/claude|anthropic/);
        expect(meta.description!.length).toBeGreaterThan(0);
        expect(meta.description!.length).toBeLessThanOrEqual(1024);
        expect(meta.description).not.toMatch(/<[^>]+>/);
      });

      it('stays short and names no host tools', () => {
        expect(text.split('\n').length).toBeLessThan(500);
        expect(text).not.toMatch(/mcp__/);
      });

      it('has no em dashes or semicolons in its prose', () => {
        const words = prose(text);
        expect(words).not.toContain('—');
        expect(words.split('\n').filter((line) => line.includes(';'))).toEqual([]);
      });

      it('carries the shared rules exactly as the canonical text has them', () => {
        const open = MARKER_OPEN.exec(body);
        expect(open, 'the opening siren-shared-rules marker').not.toBeNull();
        expect(open![1]).toBe(RULES_VERSION);
        const start = open!.index + open![0].length;
        const end = body.indexOf(MARKER_CLOSE, start);
        expect(end, 'the closing siren-shared-rules marker').toBeGreaterThan(start);
        expect(body.slice(start, end)).toBe(read('test/fixtures/skill-shared-rules.md'));
      });

      it('cites README sections that exist', () => {
        const readme = read('README.md');
        for (const section of CITED_SECTIONS[name] ?? []) {
          expect(text, `${name} cites "${section}"`).toContain(`"${section}"`);
          expect(readme, `README heading "${section}"`).toMatch(new RegExp(`^#{2,4} ${section.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
        }
      });

      it('quotes CLI lines the source still prints', () => {
        const source = sourceText();
        for (const line of QUOTED_CLI_LINES[name] ?? []) expect(source, line).toContain(line);
      });

      it('has the same secrets check as every other skill', () => {
        expect(read(`skills/${name}/scripts/secrets-check.mjs`)).toBe(read('skills/siren-build-app/scripts/secrets-check.mjs'));
      });
    });
  }

  it("quotes only messages the SDK or Siren's server still writes in the debug table", () => {
    const body = skill('siren-debug-app');
    const table = body.slice(body.indexOf('## 3. Name the fault'), body.indexOf('### Signature faults'));
    const shown = table
      .split('\n')
      .filter((line) => line.startsWith('| ') && !line.startsWith('| The record shows') && !line.startsWith('| ---'))
      .map((line) => line.split(' | ')[0]!);
    const quotes = shown.flatMap((cell) => [...cell.matchAll(/"([^"]+)"/g)].map((match) => match[1]!));
    expect(quotes.length).toBeGreaterThan(5);
    const source = sourceText();
    for (const quote of quotes) {
      if (quote in SERVER_MESSAGES) continue;
      // A placeholder such as <kind> stands for a value the code fills in, so each fixed part is checked.
      for (const part of quote.split(/<[^>]+>/).map((piece) => piece.trim()).filter((piece) => piece.length >= 8)) {
        expect(source, `"${quote}" in src`).toContain(part);
      }
    }
  });
});
