import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as sdk from '../src/index';
import { TEST_API_KEY } from './helpers';
import { FakeHttpClient, failOnGlobalFetch, reply } from './http-fakes';
import { BASE } from './record-fakes';

/*
 * Slice 4 acceptance tests for packet P11: the README's parity table with
 * the Siren PHP SDK. The slice is done when the table shows no PHP-only row
 * except where a difference is written down.
 *
 * PHP_SURFACE below is every public method of every resource the PHP
 * `Siren` client carries, read from siren-php's src/Resources and
 * src/Siren.php, with the Node name each one has. It is PHP 0.3.0 (siren-php
 * at 59383e6) and the seven calls the PHP SDK's next release adds, read from
 * siren-php's feat/apps. `null` marks a method the Node SDK leaves out on
 * purpose, and its row must say why.
 *
 * `apiKeys` and `webhooks->subscriptions->create()` are gone from both SDKs
 * (pass 4 fold): Siren removed their routes, so neither table side has them.
 *
 * Every Node name in the table must exist: a `siren.` name is read from a
 * real `Siren` client built over a FakeHttpClient and the reserved base URL,
 * with the global fetch stubbed to fail, and any other name is read from the
 * package's exports. Nothing leaves the machine.
 */

beforeEach(failOnGlobalFetch);
afterEach(() => {
  vi.unstubAllGlobals();
});

interface Row {
  php: string;
  node: string;
  difference: string;
}

function readme(): string {
  return readFileSync(new URL('../README.md', import.meta.url), 'utf8');
}

/** The text from a heading to the next heading of the same or higher level. */
function section(markdown: string, heading: string): string {
  const start = markdown.indexOf(`\n${heading}\n`);
  expect(start, heading).toBeGreaterThan(-1);
  const level = heading.split(' ')[0]!;
  const rest = markdown.slice(start + heading.length + 2);
  const next = rest.search(new RegExp(`\\n#{1,${level.length}} `));
  return next < 0 ? rest : rest.slice(0, next);
}

/** The rows of the first table in the section whose header is `| PHP | Node | Difference |`. */
function parityRows(): Row[] {
  const lines = section(readme(), '## Parity with the PHP SDK').split('\n');
  const header = lines.findIndex((line) => /^\|\s*PHP\s*\|\s*Node\s*\|\s*Difference\s*\|\s*$/.test(line));
  expect(header, 'a table headed | PHP | Node | Difference |').toBeGreaterThan(-1);
  const rows: Row[] = [];
  for (const line of lines.slice(header + 2)) {
    if (!line.startsWith('|')) break;
    const cells = line
      .slice(1, line.endsWith('|') ? -1 : undefined)
      .split('|')
      .map((cell) => cell.trim());
    rows.push({ php: cells[0] ?? '', node: cells[1] ?? '', difference: cells[2] ?? '' });
  }
  return rows;
}

/** The name inside one pair of backticks, or the cell as it is. */
function code(cell: string): string {
  const match = /^`([^`]+)`$/.exec(cell);
  return match ? match[1]! : cell;
}

/** Reads a dotted name such as `siren.credits.placeHold` from the client or the exports. */
function resolve(name: string, siren: sdk.Siren): unknown {
  const parts = name.replace(/\(\)$/, '').split('.');
  let value: unknown = parts[0] === 'siren' ? siren : Reflect.get(sdk, parts[0]!);
  for (const part of parts.slice(1)) {
    if (value === null || value === undefined) return undefined;
    value = Reflect.get(value as object, part);
  }
  return value;
}

describe('P11: README parity table', () => {
  it('names only Node methods that exist', () => {
    const http = new FakeHttpClient([reply(200, {})]);
    const siren = new sdk.Siren({ apiKey: TEST_API_KEY, httpClient: http, baseUrl: BASE });

    for (const row of parityRows()) {
      const node = code(row.node);
      if (node === 'none') continue;
      expect(typeof resolve(node, siren), `${node} in the row for ${row.php}`).toBe('function');
    }
    expect(http.requests).toHaveLength(0);
  });
});

/*
 * The second table, "Node methods the PHP SDK does not have yet". Node may
 * lead the PHP SDK, and each method it adds first is written down here, so
 * a later slice can give PHP the same call. The seven calls siren-php's
 * feat/apps added moved to the first table. When this list was checked,
 * siren-php's origin/main was still 59383e6, and neither it nor feat/apps
 * held any of the three left here. The ten `siren.apps` calls are the
 * apps-cli slice's (docs/architecture/apps-cli.md), and the PHP SDK gains
 * them after it.
 *
 * The guard below walks a real `Siren` client: every method on the
 * prototype of every resource it carries, nested resources included. Each
 * one must sit in exactly one of the two tables, so a later public method
 * that is in neither fails here until its row is written.
 */

/**
 * Methods TypeScript marks `private`, which sit on the prototype at run time
 * but are not public surface. `privateStaysPrivate` below fails the type
 * check if either becomes public, so this list cannot hide a public method.
 */
const PRIVATE_METHODS = ['siren.events.send()', 'siren.events.tokensFor()', 'siren.mappings.deleteLinks()'];

// Never called. `npm run typecheck` reads it, and each `@ts-expect-error`
// fails the check once its method stops being private.
export function privateStaysPrivate(siren: sdk.Siren): void {
  // @ts-expect-error EventsResource.send is private.
  void siren.events.send;
  // @ts-expect-error EventsResource.tokensFor is private.
  void siren.events.tokensFor;
  // @ts-expect-error MappingsResource.deleteLinks is private.
  void siren.mappings.deleteLinks;
}

const NODE_ONLY_HEADING = '### Node methods the PHP SDK does not have yet';

interface NodeOnlyRow {
  node: string;
  route: string;
  does: string;
}

/** The rows of the table headed `| Node | Siren route | What it does |` in the second section. */
function nodeOnlyRows(): NodeOnlyRow[] {
  const lines = section(readme(), NODE_ONLY_HEADING).split('\n');
  const header = lines.findIndex((line) => /^\|\s*Node\s*\|\s*Siren route\s*\|\s*What it does\s*\|\s*$/.test(line));
  expect(header, 'a table headed | Node | Siren route | What it does |').toBeGreaterThan(-1);
  const rows: NodeOnlyRow[] = [];
  for (const line of lines.slice(header + 2)) {
    if (!line.startsWith('|')) break;
    const cells = line
      .slice(1, line.endsWith('|') ? -1 : undefined)
      .split('|')
      .map((cell) => cell.trim());
    rows.push({ node: cells[0] ?? '', route: cells[1] ?? '', does: cells[2] ?? '' });
  }
  return rows;
}

/** Every method on the prototype chain of each resource a client carries, as `siren.path.method()`. */
function clientMethods(siren: sdk.Siren): string[] {
  const names = new Set<string>();
  const seen = new Set<object>();

  function walk(value: object, path: string): void {
    if (seen.has(value)) return;
    seen.add(value);
    for (let proto = Object.getPrototypeOf(value) as object | null; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto) as object | null) {
      for (const key of Object.getOwnPropertyNames(proto)) {
        if (key === 'constructor') continue;
        if (typeof Object.getOwnPropertyDescriptor(proto, key)?.value === 'function') names.add(`${path}.${key}()`);
      }
    }
    for (const key of Object.keys(value)) {
      const child: unknown = Reflect.get(value, key);
      // Resources hold the transport too. Only the resources are surface.
      if (typeof child === 'object' && child !== null && /Resource$/.test(child.constructor.name)) {
        walk(child, `${path}.${key}`);
      }
    }
  }

  walk(siren, 'siren');
  return [...names].sort();
}

describe('Parity: Node methods the PHP SDK does not have yet', () => {
  it('names only Node methods that exist', () => {
    const http = new FakeHttpClient([reply(200, {})]);
    const siren = new sdk.Siren({ apiKey: TEST_API_KEY, httpClient: http, baseUrl: BASE });

    for (const row of nodeOnlyRows()) {
      expect(typeof resolve(code(row.node), siren), row.node).toBe('function');
    }
    expect(http.requests).toHaveLength(0);
  });

  it('puts every public method of the Siren client in exactly one of the two tables', () => {
    const http = new FakeHttpClient([reply(200, {})]);
    const siren = new sdk.Siren({ apiKey: TEST_API_KEY, httpClient: http, baseUrl: BASE });
    const inPhpTable = new Set(parityRows().map((row) => code(row.node)));
    const inNodeTable = new Set(nodeOnlyRows().map((row) => code(row.node)));
    const methods = clientMethods(siren);

    expect(methods, 'the walk reaches the nested resources').toContain('siren.collaborators.aliases.create()');
    for (const name of PRIVATE_METHODS) expect(methods, name).toContain(name);
    for (const name of methods.filter((candidate) => !PRIVATE_METHODS.includes(candidate))) {
      expect([inPhpTable.has(name), inNodeTable.has(name)].filter(Boolean), name).toHaveLength(1);
    }
    expect(http.requests).toHaveLength(0);
  });
});
