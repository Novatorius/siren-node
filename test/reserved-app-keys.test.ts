import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RESERVED_APP_KEYS } from '../src/resources/apps';
import { RESERVED_APP_KEYS as FILE_RESERVED_APP_KEYS, parseAppFile } from '../src/cli/app-file';
import { appKeyArgument } from '../src/cli/commands/apply';

/*
 * Drift test for the app keys Siren keeps for its own routes and screens,
 * `AppService::RESERVED_KEYS` in Siren's lib/Apps/Service/Services/AppService.php.
 * Siren added new and award-waits in Apps screen review round 1, then
 * attention in round 3, and the tool's copy fell behind each time, so
 * `siren apps init attention` wrote a file Siren refused on apply.
 *
 * Three checks run everywhere, CI included: the SDK, the app file check and
 * siren.app.schema.json hold one list, equal to Siren's as of preview/apps
 * at 91c03f5a1f; every fixed `/apps/<word>` route in the copied spec is in
 * it, so a newly copied spec with a new route fails here; and every key on
 * the list is refused by the file check and the command line. A fourth
 * reads AppService.php itself from the Siren checkout named by
 * SIREN_CHECKOUT, as test/api-key-record-scopes.test.ts does, and is
 * skipped when that is unset, since this repository holds no copy of Siren.
 */

/** `AppService::RESERVED_KEYS` on Siren's preview/apps (PR 1188) at 91c03f5a1f. */
const SIREN_RESERVED_KEYS = ['requests', 'events', 'scopes', 'kinds', 'new', 'award-waits', 'attention'];

const root = resolve(__dirname, '..');

/** The paths in the spec copied from Siren, from openapi.json or openapi.yaml, whichever this branch holds. */
function specPaths(): string[] {
  const json = resolve(root, 'openapi.json');
  if (existsSync(json)) return Object.keys((JSON.parse(readFileSync(json, 'utf8')) as { paths: Record<string, unknown> }).paths);
  const yaml = readFileSync(resolve(root, 'openapi.yaml'), 'utf8');
  return [...yaml.matchAll(/^ {2}(\/[^:\s]*):\s*$/gm)].map((match) => match[1]!);
}

const sirenCheckout = process.env.SIREN_CHECKOUT;
const phpFile = sirenCheckout === undefined || sirenCheckout === '' ? undefined : resolve(sirenCheckout, 'lib/Apps/Service/Services/AppService.php');

describe('reserved app keys match Siren', () => {
  it("holds one list in the SDK, the app file check and the schema, equal to Siren's", () => {
    expect([...RESERVED_APP_KEYS]).toEqual(SIREN_RESERVED_KEYS);
    expect([...FILE_RESERVED_APP_KEYS]).toEqual(SIREN_RESERVED_KEYS);
    const schema = JSON.parse(readFileSync(resolve(root, 'siren.app.schema.json'), 'utf8')) as {
      properties: { apps: { propertyNames: { not: { enum: string[] } } } };
    };
    expect(schema.properties.apps.propertyNames.not.enum).toEqual(SIREN_RESERVED_KEYS);
  });

  it('reserves every fixed word the copied spec serves after /apps/', () => {
    const words = new Set(
      specPaths()
        .map((path) => /^\/apps\/([^/{}]+)(?:\/|$)/.exec(path)?.[1])
        .filter((word): word is string => word !== undefined),
    );
    expect(words.size).toBeGreaterThan(0);
    for (const word of words) expect(RESERVED_APP_KEYS, `/apps/${word}`).toContain(word);
  });

  it('refuses each reserved key in the app file and on the command line', () => {
    for (const key of SIREN_RESERVED_KEYS) {
      const parsed = parseAppFile(JSON.stringify({ version: 1, apps: { [key]: { name: 'Reserved' } } }), {});
      expect(parsed.file, key).toBeNull();
      expect(() => appKeyArgument(key), key).toThrow(/never requests, events, scopes, kinds, new, award-waits or attention/);
    }
  });
});

describe.skipIf(phpFile === undefined)('reserved app keys read from AppService.php', () => {
  it('equals RESERVED_KEYS in the Siren checkout, key for key and in order', () => {
    expect(existsSync(phpFile!), `${phpFile} exists`).toBe(true);
    const source = readFileSync(phpFile!, 'utf8');
    const list = /const RESERVED_KEYS = \[([^\]]*)\];/.exec(source)?.[1];
    expect(list, 'RESERVED_KEYS in AppService.php').toBeDefined();
    const php = [...list!.matchAll(/'([^']*)'/g)].map((match) => match[1]!);
    expect([...RESERVED_APP_KEYS]).toEqual(php);
  });
});
