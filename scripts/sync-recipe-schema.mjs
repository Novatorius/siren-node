import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const checkout = process.argv[2];

if (!checkout) {
  throw new Error('Usage: node scripts/sync-recipe-schema.mjs <path-to-siren-checkout>');
}

const source = resolve(checkout, 'lib/Recipes/Core/recipe.schema.json');
const destination = resolve(root, 'schema/recipe.schema.json');
const revision = execFileSync('git', ['-C', resolve(checkout), 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

await mkdir(dirname(destination), { recursive: true });
await copyFile(source, destination);
await writeFile(resolve(root, 'schema/recipe.schema.commit'), `${revision}\n`);
