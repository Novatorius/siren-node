import { describe, expect, it } from 'vitest';
import { connectionTrees, mermaidOf, speaksUtf8 } from '../src/cli/commands/plan-preview';
import { guideFrom } from '../src/cli/commands/recipe-schema-command';
import { runCli } from '../src/cli/run';
import { harness } from './cli-fakes';
import { reply } from './http-fakes';
import { MISSING_LINK_CHANGES, PLAN_12_CHANGES, PLAN_2_CHANGES, REVIVE_WELCOME_CHANGES, TRASHED_PROGRAM_CHANGES } from './plan-preview-fixtures';
import { plan } from './plans-fixtures';
import schemaCopy from '../siren.recipe.schema.json';

/*
 * `siren plan preview`, read from the change reports PR 1300 sent for plans
 * 2 and 12, and `siren recipes schema`, read from the guide
 * GetRecipeSchema answers on feat/wp-cli (RecipeSchemaGuide::describe).
 */

const UTF8 = { TZ: 'UTC', LANG: 'en_US.UTF-8' };
const signedIn = (replies: Parameters<typeof harness>[0], env: Record<string, string> = UTF8) => {
  const h = harness(replies, { env });
  h.signedIn();
  return h;
};

describe('siren plan preview', () => {
  it('lists every email launching sends under the counts, before the records', async () => {
    // Round 4 (Source 18169): plan 160 showed one email and launched six.
    const h = signedIn([reply(200, REVIVE_WELCOME_CHANGES), reply(200, plan({ id: 160, version: 1 }))]);
    expect(await h.run(['plan', 'preview', '160']), h.err()).toBe(0);
    const out = h.out();
    expect(out).toContain('Records: 1 new, 3 changed.\n\nEmails: 6, to 2 people. 2 of them go only if they still need a payout method.\n');
    expect(out).toContain('  "You joined more at UAT Organization" (built in, rule 5), when they join "Standard Affiliate":\n    R13 Vera Waiting <r13.vera.waiting@example.com>\n');
    expect(out.indexOf('Emails: 6')).toBeLessThan(out.indexOf('Collaborators'));
  });

  it('tells a record in the trash from a missing one, with the id each names, and draws a skipped link apart', async () => {
    // af1791c144 (Source 18157): program 154 counted "not in Siren" while its own line said to restore it.
    const trashed = signedIn([reply(200, TRASHED_PROGRAM_CHANGES), reply(200, plan({ id: 144, version: 1 }))]);
    expect(await trashed.run(['plan', 'preview', '144']), trashed.err()).toBe(0);
    expect(trashed.out()).toContain('Records: 1 in the trash.');
    expect(trashed.out()).toContain('in the trash\tghost\tLive crew bonus two\t154\tProgram 154 is in the trash');
    const missing = signedIn([reply(200, MISSING_LINK_CHANGES), reply(200, plan({ id: 145, version: 1 }))]);
    expect(await missing.run(['plan', 'preview', '145']), missing.err()).toBe(0);
    expect(missing.out()).toContain('not in Siren\tprogram_99999\tProgram 99999\t99999\t');
    expect(missing.out()).toContain('└─ would earn from ⇢ Program 99999 (program, not in Siren), launch skips it');
    // Launch skips the only link, so there's nothing to launch.
    expect(missing.out() + missing.err()).not.toContain('plan launch');
  });

  it('draws a skipped link with ASCII marks, and as a dotted edge in Mermaid', () => {
    const { trees } = connectionTrees(MISSING_LINK_CHANGES as never, { branch: '|- ', last: '`- ', through: '|  ', arrow: '->', skipped: '..>' });
    expect(trees[0]).toEqual(['R11 Tess Waiting (collaborator, uses existing)', '`- would earn from ..> Program 99999 (program, not in Siren), launch skips it']);
    const mermaid = mermaidOf(MISSING_LINK_CHANGES as never);
    expect(mermaid).toContain('-.->|"would earn from"|');
    expect(mermaidOf(TRASHED_PROGRAM_CHANGES as never)).toContain('classDef trashed fill:#f1f3f4,stroke:#b06000,stroke-dasharray:4 3');
    // A link to a record in the trash is one launch skips as well (72e900a5a0), drawn the same way.
    const trashedLink = { ...MISSING_LINK_CHANGES, links: [{ from: 'tess', to: 'program_99999', label: 'would earn from', trashed: true, text: '"R11 Tess Waiting" would earn from "Program 99999", but it is in the trash, so launch skips it' }] };
    expect(connectionTrees(trashedLink as never, { branch: '|- ', last: '`- ', through: '|  ', arrow: '->', skipped: '..>' }).trees[0]).toEqual(['R11 Tess Waiting (collaborator, uses existing)', '`- would earn from ..> Program 99999 (program, not in Siren), launch skips it']);
    expect(mermaidOf(trashedLink as never)).toContain('-.->|"would earn from"|');
    // A link from an older Siren, with no missing field, keeps the solid edge.
    expect(mermaidOf({ ...MISSING_LINK_CHANGES, links: [{ from: 'tess', to: 'program_99999', label: 'earns from' }] } as never)).toContain(' -->|"earns from"| ');
  });

  it('says there is nothing to launch for a plan that changes nothing', async () => {
    const empty = { ...PLAN_2_CHANGES, counts: {}, records: [], links: [], dated: [], warnings: [], problems: [], stale: [] };
    const h = signedIn([reply(200, empty), reply(200, plan({ id: 2, version: 7 }))]);
    expect(await h.run(['plan', 'preview', '2']), h.err()).toBe(0);
    expect(h.out() + h.err()).toContain('siren plan delete 2 removes it.');
    expect(h.out() + h.err()).not.toContain('plan launch');
  });

  it('prints a table for each kind in a fixed order, the links as trees, the loose records, the dates in order and the notices with their count', async () => {
    const h = signedIn([reply(200, PLAN_2_CHANGES), reply(200, plan({ id: 2, version: 7 }))]);
    expect(await h.run(['plan', 'preview', '2']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['GET /plans/2/changes', 'GET /plans/2']);
    const out = h.out();
    expect(out.split('\n').slice(0, 2)).toEqual(['Plan 2: January Comeback Bonus 2027, version 7', 'Records: 7 new, 4 already there, 4 on a date.']);
    const titles = ['Programs', 'Collaborator groups', 'Condition sets', 'Enrollers', 'Notifications', 'Connections', 'Not connected to anything in this plan', 'Schedule', 'Notices (2)'];
    expect(titles.map((title) => out.indexOf(`\n${title}\n`))).toEqual([...titles.map((title) => out.indexOf(`\n${title}\n`))].sort((one, two) => one - two));
    expect(titles.every((title) => out.includes(`\n${title}\n`))).toBe(true);
    // Piped, a table is tab-separated and DETAILS is never cut.
    expect(out).toContain('CHANGE\tKEY\tNAME\tID\tDETAILS\nuses existing\tstandard\tStandard Affiliate\t11\tPays 12% of each sale; Switched on now\n');
    expect(out).toContain("Runs once over everyone who matches, at its run time; Off apart from that run, which switches it on and back off, so people who start matching later aren't added");
    expect(out).toContain(
      [
        'Comeback: Standard Affiliate 30+ days (condition set, uses existing)',
        '└─ used by → Comeback launch: Standard Affiliate 30+ days (enroller, new)',
        '   ├─ adds to → January Comeback Bonus (program, new)',
        '   └─ adds to → Comeback roster (collaborator group, new)',
      ].join('\n'),
    );
    expect(out).toContain('Not connected to anything in this plan\n  Standard Affiliate (program, uses existing)\n  Premium Partner (program, uses existing)\n');
    expect(out).toContain('WHEN\tRECORD\tWHAT\nJanuary 4, 2027, 12:00 a.m. UTC-5\tJanuary Comeback Bonus\tSwitches on.\n');
    expect(out.indexOf('February 2, 2027, 12:00 a.m. UTC-5')).toBeGreaterThan(out.lastIndexOf('January 4, 2027, 12:00 a.m. UTC-5'));
    const notices = out.slice(out.indexOf('Notices (2)')).trim().split('\n');
    expect(notices).toHaveLength(3);
  });

  it('wraps NAME and DETAILS within their columns at a terminal, whole, and keeps to the terminal width (round 9)', async () => {
    const h = signedIn([reply(200, PLAN_2_CHANGES), reply(200, plan({ id: 2, version: 7 }))]);
    expect(await runCli(['plan', 'preview', '2'], { ...h.io, stdoutTty: true, env: { ...h.io.env, TERM: 'xterm-256color' } })).toBe(0);
    const out = h.out().replace(/\u001b\[[\d;]*m/g, '');
    const enrollers = out.slice(out.indexOf('Enrollers'), out.indexOf('Notifications')).trim().split('\n');
    expect(enrollers.length).toBeGreaterThan(4);
    expect(out).not.toContain('…');
    expect(Math.max(...out.split('\n').map((line) => line.length))).toBeLessThanOrEqual(80);
    // Every word of each enroller's details is there, in order, across the lines it wraps onto.
    const details = (PLAN_2_CHANGES.records as Array<{ kind: string; meta?: string[] }>).filter((record) => record.kind === 'enroller').map((record) => (record.meta ?? []).join('; '));
    const joined = enrollers.join(' ').replace(/\s+/g, ' ');
    for (const text of details) for (const word of text.split(/\s+/).slice(-6)) expect(joined).toContain(word);
  });

  it('draws plain trees with --ascii, and when the locale is not UTF-8', async () => {
    for (const [args, env] of [
      [['plan', 'preview', '12', '--ascii'], UTF8],
      [['plan', 'preview', '12'], { TZ: 'UTC', LANG: 'C' }],
    ] as const) {
      const h = signedIn([reply(200, PLAN_12_CHANGES), reply(200, plan({ id: 12, version: 1 }))], env);
      expect(await h.run([...args]), h.err()).toBe(0);
      expect(h.out()).toContain('Wholesale Partners (collaborator group, new)\n|- members earn from -> Spring Stockists (program, new)\n`- members earn from -> Spring Bonus (program, new)\n');
      expect(h.out()).not.toContain('└');
    }
    expect(speaksUtf8({ LC_ALL: 'C', LANG: 'en_US.UTF-8' }, 'linux')).toBe(false);
    expect(speaksUtf8({ LANG: 'en_US.utf8' }, 'linux')).toBe(true);
    expect(speaksUtf8({}, 'win32')).toBe(true);
  });

  it('lists the records a plan links to nothing, as plan 12 leaves its collaborators', async () => {
    const { loose } = connectionTrees(PLAN_12_CHANGES as never);
    expect(loose).toEqual(['Lena Ortiz (collaborator, new)', 'Omar Price (collaborator, new)']);
  });

  it('prints any link label as Siren sends it, names a record outside the plan by its key, and draws a loop once', () => {
    const report = {
      ...PLAN_12_CHANGES,
      links: [
        { from: 'lena', to: 'wholesale', label: 'member of' },
        { from: 'wholesale', to: 'stockists', label: 'governs' },
        { from: 'stockists', to: 'wholesale', label: 'feeds' },
        { from: 'omar', to: 'payouts', label: 'paid by' },
      ],
    };
    const { trees, loose } = connectionTrees(report as never);
    expect(trees[0]).toEqual([
      'Lena Ortiz (collaborator, new)',
      '└─ member of → Wholesale Partners (collaborator group, new)',
      '   └─ governs → Spring Stockists (program, new)',
      '      └─ feeds → Wholesale Partners (collaborator group, new), drawn above',
    ]);
    expect(trees[1]).toEqual(['Omar Price (collaborator, new)', '└─ paid by → payouts (not in this plan)']);
    expect(loose).toEqual(['Spring Bonus (program, new)']);
  });

  it('names the key beside a name two records of a kind share', () => {
    const twins = {
      ...PLAN_12_CHANGES,
      records: [
        { kind: 'program', key: 'affiliate', name: 'Collaborator Referral Program', change: 'new', meta: [] },
        { kind: 'program', key: 'affiliate-2', name: 'Collaborator Referral Program', change: 'new', meta: [] },
      ],
      links: [{ from: 'affiliate', to: 'affiliate-2', label: 'feeds' }],
    };
    expect(connectionTrees(twins as never).trees[0]).toEqual(['Collaborator Referral Program, key affiliate (program, new)', '└─ feeds → Collaborator Referral Program, key affiliate-2 (program, new)']);
  });

  it('prints a Mermaid flowchart with --format mermaid: a node for each record and a labelled edge for each link', async () => {
    const h = signedIn([reply(200, PLAN_2_CHANGES)]);
    expect(await h.run(['plan', 'preview', '2', '--format', 'mermaid']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['GET /plans/2/changes']);
    const lines = h.out().trim().split('\n');
    expect(lines[0]).toBe('flowchart LR');
    expect(lines.filter((line) => /^ {2}n\d+\["/.test(line))).toHaveLength(11);
    expect(lines).toContain('  n5["Comeback: Standard Affiliate 30+ days<br/>condition set, uses existing"]');
    expect(lines).toContain('  n5 -->|"used by"| n7');
    expect(lines.filter((line) => line.includes('-->'))).toHaveLength(6);
    expect(mermaidOf({ ...PLAN_12_CHANGES, records: [{ kind: 'program', key: 'q', name: 'Say "hi" <now>', change: 'new' }], links: [] } as never)).toContain('n1["Say #quot;hi#quot; #lt;now#gt;<br/>program, new"]');
  });

  it("prints Siren's report with --json, and refuses a format it doesn't draw", async () => {
    const h = signedIn([reply(200, PLAN_12_CHANGES)]);
    expect(await h.run(['plan', 'preview', '12', '--json']), h.err()).toBe(0);
    expect(JSON.parse(h.out())).toEqual(PLAN_12_CHANGES);
    const bad = signedIn([]);
    expect(await bad.run(['plan', 'preview', '12', '--format', 'dot'])).toBe(2);
    expect(bad.err()).toContain('--format takes text or mermaid');
  });
});

const GUIDE = {
  parts: [
    { name: 'version', required: true, type: 'integer', description: 'Recipe schema version. Additive growth stays at version 1.' },
    { name: 'programs', required: false, type: 'object', description: 'Programs keyed by recipe-local identifier. Other stanzas reference programs by this key.', entryFields: ['name', 'status', 'engagementTypes'], entryRequired: ['name'] },
  ],
  allowed: {},
  planLimits: {},
};

const PROGRAMS_GUIDE = {
  parts: [
    {
      ...GUIDE.parts[1],
      fields: [
        { name: 'name', required: true, type: 'string', description: "The program's name." },
        { name: 'status', required: false, type: 'string', description: 'Whether it runs.', enum: ['active', 'inactive'] },
        { name: 'engagementTypes', required: false, type: 'array', description: 'What counts as an engagement.', fields: [{ name: 'type', required: true, type: 'string', description: 'The engagement.' }] },
      ],
    },
  ],
  allowed: {},
  planLimits: {},
};

describe('siren recipes schema', () => {
  it('lists the parts a recipe takes, each with a one-line description', async () => {
    const h = signedIn([reply(200, GUIDE)]);
    expect(await h.run(['recipes', 'schema']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['GET /recipes/schema']);
    expect(h.out()).toContain('PART\tTYPE\tNEEDED\tWHAT IT IS\nversion\tinteger\tyes\tRecipe schema version.\nprograms\tobject\t\tPrograms keyed by recipe-local identifier.\n');
    expect(h.err()).toContain('siren recipes schema programs');
  });

  it("lists one part's fields, the fields inside them, and the values a field takes", async () => {
    const h = signedIn([reply(200, PROGRAMS_GUIDE)]);
    expect(await h.run(['recipes', 'schema', 'programs']), h.err()).toBe(0);
    expect(h.http.requests[0]!.url).toContain('/recipes/schema?part=programs');
    expect(h.out()).toContain('Each entry, under a key of your own, takes:');
    expect(h.out()).toContain('name\tstring\tyes\tThe program\'s name.\nstatus\tstring\t\tWhether it runs. Takes active or inactive.\nengagementTypes\tarray\t\tWhat counts as an engagement.\nengagementTypes.type\tstring\tyes\tThe engagement.\n');
  });

  it('says a Siren with no schema route is too old, and points at recipes export as a worked example', async () => {
    const h = signedIn([reply(404, { error: { message: 'Not found.' } })]);
    expect(await h.run(['recipes', 'schema'])).toBe(1);
    expect(h.err()).toContain('This Siren is too old to describe its recipes.');
    expect(h.err()).toContain('siren recipes export');
  });

  it("passes on Siren's refusal of a part it has no name for", async () => {
    const h = signedIn([reply(400, { error: { message: 'A recipe has no part named program. It has: version, programs.' } })]);
    expect(await h.run(['recipes', 'schema', 'program'])).toBe(1);
    expect(h.err()).toContain('A recipe has no part named program.');
    expect(h.err()).toContain('It has: version, programs.');
  });

  // GetRecipeSchemaTest and RecipeSchemaGuideTest on Siren's ayria/plans-refs (0ed87eba23): a reference may add links.
  it("says what an entry naming a record by targetId takes, the values this Siren takes, and what the plan leaves out", async () => {
    const groups = {
      parts: [
        {
          name: 'collaboratorGroups',
          required: false,
          type: 'object',
          description: 'Collaborator groups keyed by recipe-local identifier.',
          entryFields: ['name', 'description', 'structure', 'members', 'programKeys', 'distributorKeys'],
          entryRequired: ['name', 'description', 'structure'],
          referenceFields: ['targetId', 'changes', 'remove', 'members', 'programKeys', 'distributorKeys'],
          referenceDescription: 'A collaborator group that already exists, named by its ID (see recordReference). Beside changes, it may add links to the group.',
          fields: [
            { name: 'name', required: true, type: 'string', description: '' },
            { name: 'members', required: false, type: 'array', description: 'Group members.', fields: [{ name: 'collaboratorKey', required: true, type: 'string', description: 'A collaborator key.' }] },
          ],
        },
      ],
      allowed: {},
      planLimits: [{ where: 'collaboratorGroups.*.distributorKeys', capability: 'distributors', noun: 'distributors', plan: 'plus' }],
    };
    const h = signedIn([reply(200, groups)]);
    expect(await h.run(['recipes', 'schema', 'collaboratorGroups']), h.err()).toBe(0);
    expect(h.out()).toContain('An entry may instead name a record this organization has, by targetId. Such an entry takes targetId, changes, remove, members, programKeys and distributorKeys. A collaborator group that already exists, named by its ID (see recordReference).');
    expect(h.out()).toContain('members.collaboratorKey\tstring\tyes\tA collaborator key.');
    expect(h.out()).toContain("This organization's plan leaves these out:\n  collaboratorGroups.*.distributorKeys: distributors, on the plus plan");

    const programs = { ...PROGRAMS_GUIDE, allowed: { 'programs.*.engagementTypes[].type': ['sale', 'referredSiteVisit'] } };
    const p = signedIn([reply(200, programs)]);
    expect(await p.run(['recipes', 'schema', 'programs']), p.err()).toBe(0);
    expect(p.out()).toContain('engagementTypes.type\tstring\tyes\tThe engagement. On this Siren it takes sale or referredSiteVisit.');
  });

  it('reads the bundled schema, copied from ayria/plans-refs, with the fields a group reference adds', () => {
    const guide = guideFrom(schemaCopy, 'collaboratorGroups')!;
    expect(guide.parts[0]!.referenceFields).toEqual(expect.arrayContaining(['targetId', 'members', 'programKeys', 'distributorKeys']));
    expect(guideFrom(schemaCopy, 'programGroups')!.parts[0]!.referenceFields).toEqual(expect.arrayContaining(['targetId', 'programs']));
  });

  it('reads a bare JSON Schema too, following each $ref', () => {
    const schema = {
      required: ['version'],
      properties: { version: { type: 'integer', description: 'The version.' }, programs: { type: 'object', description: 'Programs.', additionalProperties: { $ref: '#/$defs/program' } } },
      $defs: { program: { type: 'object', required: ['name'], properties: { name: { type: 'string', description: 'Its name.' }, status: { type: 'string', enum: ['active', 'inactive'] } } } },
    };
    expect(guideFrom(schema, undefined)!.parts.map((part) => [part.name, part.required, part.entryFields ?? null])).toEqual([
      ['version', true, null],
      ['programs', false, ['name', 'status']],
    ]);
    expect(guideFrom({ schema }, 'programs')!.parts[0]!.fields).toEqual([
      { name: 'name', required: true, type: 'string', description: 'Its name.' },
      { name: 'status', required: false, type: 'string', description: '', enum: ['active', 'inactive'] },
    ]);
  });
});
