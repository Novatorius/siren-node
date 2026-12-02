import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile } from 'json-schema-to-typescript';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const schemaPath = resolve(root, 'schema/recipe.schema.json');
const tsPath = resolve(root, 'src/generated/recipe.ts');
const check = process.argv.includes('--check');
const schema = JSON.parse(await readFile(schemaPath, 'utf8'));

const banner = `/* This file is generated from schema/recipe.schema.json. Do not edit it directly. */\n`;
const stanzaAliases = `\n/** Names exported for each recipe stanza. */\nexport type Recipe = Omit<SirenRecipe, 'programs' | 'programGroups' | 'distributors' | 'collaboratorGroups' | 'notifications'> & {\n  programs?: Record<string, Program | RecordReference>;\n  programGroups?: Record<string, ProgramGroup | RecordReference>;\n  distributors?: Record<string, Distributor | RecordReference>;\n  collaboratorGroups?: Record<string, CollaboratorGroup | RecordReference>;\n  notifications?: Record<string, Notification | RecordReference>;\n};\nexport type RecipeTracking = NonNullable<Recipe['tracking']>;\nexport type RecipeCommerce = NonNullable<Recipe['commerce']>;\nexport type RecipeProgram = Program;\nexport type RecipeProgramGroup = ProgramGroup;\nexport type RecipeDistributor = Distributor;\nexport type RecipeCollaboratorGroup = CollaboratorGroup;\nexport type RecipeCollaborator = Collaborator;\nexport type RecipeProduct = Product;\nexport type RecipeMapping = Mapping;\nexport type RecipeCurrency = Currency;\nexport type RecipeAutofulfiller = Autofulfiller;\nexport type RecipeConditionSet = ConditionSet;\nexport type RecipeEnroller = Enroller;\n`;
const ts = banner + (await compile(schema, 'Recipe', { bannerComment: '', style: { singleQuote: true }, unreachableDefinitions: true })) + stanzaAliases;


async function verify(path, expected) {
  try {
    if ((await readFile(path, 'utf8')) === expected) return;
  } catch {}
  if (check) throw new Error(`${path.replace(`${root}/`, '')} is out of date. Run npm run generate:recipe-types.`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, expected);
}

await verify(tsPath, ts);
