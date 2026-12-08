import { describe, expect, it } from 'vitest';
import { SANDBOX_BASE_URL } from '../src/http';
import { runCli } from '../src/cli/run';
import { hanging } from '../src/cli/style';
import { connectionTrees, mermaidOf } from '../src/cli/commands/plan-preview';
import { datedWhen } from '../src/cli/commands/plans';
import { emailRows, madeRows, progressLine } from '../src/cli/commands/recipes';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';
import { plan } from './plans-fixtures';
import { importDetail } from './recipes-fixtures';

/*
 * What the round 4 test agent hit: `siren notifications create --data`
 * warned that Siren might drop triggerArgs and conditions, which Siren saved,
 * and a recipe with no description was told to run plan create again with
 * --name and --live, which fixes nothing.
 */

const signedIn = (replies: Parameters<typeof harness>[0]) => {
  const h = harness(replies, { env: { TZ: 'UTC' } });
  h.signedIn();
  return h;
};

// CreateNotification and UpdateNotification on Siren's ayria/plans (saas/Notifications/Rest, 7e844faf36) read these.
const RULE = {
  event: 'applied',
  audience: 'custom',
  customAddress: 'team@example.com',
  name: 'Last week',
  description: 'Who applied last week',
  teaser: 'A new application',
  subject: 'New application',
  body: { type: 'doc', content: [] },
  enabled: true,
  triggerArgs: { programs: [3] },
  conditions: [{ id: 'inGroup', args: { groups: [2] } }],
  timing: { type: 'delay', args: { days: 7 } },
  scope: null,
};

describe('siren notifications create and update', () => {
  it("sends every field Siren's notification routes read, and warns of none", async () => {
    const h = signedIn([reply(201, { notification: { id: 9, ...RULE } }), reply(200, { notification: { id: 9, ...RULE } })]);
    h.write('lastweek.json', JSON.stringify(RULE));
    expect(await h.run(['notifications', 'create', '--data', '@lastweek.json']), h.err()).toBe(0);
    expect(JSON.parse(h.http.requests[0]!.body!)).toEqual(RULE);
    const { event: _event, audience: _audience, ...changes } = RULE;
    h.write('changes.json', JSON.stringify(changes));
    expect(await h.run(['notifications', 'update', '9', '--data', '@changes.json']), h.err()).toBe(0);
    expect(h.err()).not.toContain("isn't a field");
  });

  it("warns only from Siren's own spec, which leaves the notification body open, so a setting Siren adds later draws no warning", async () => {
    const h = signedIn([reply(201, { notification: { id: 9, ...RULE } })]);
    h.write('later.json', JSON.stringify({ ...RULE, digest: { every: 'week' } }));
    expect(await h.run(['notifications', 'create', '--data', '@later.json']), h.err()).toBe(0);
    expect(h.err()).not.toContain("isn't a field");
  });

  it('lists those fields in help', async () => {
    for (const op of ['create', 'update']) {
      const h = harness([]);
      expect(await h.run(['notifications', op, '--help'])).toBe(0);
      for (const field of ['triggerArgs', 'conditions', 'timing', 'scope', 'teaser', 'description']) expect(h.out(), `${op} ${field}`).toContain(field);
    }
  });

  it("still warns of a field Siren's own spec leaves out", async () => {
    const h = signedIn([reply(201, { id: 484, email: 'a@example.com', status: 'active' })]);
    expect(await h.run(['collaborators', 'create', '-d', 'name=X', '-d', 'nickname=x', '-d', 'email=a@example.com', '-d', 'status=active']), h.err()).toBe(0);
    expect(h.err()).toContain("siren: name isn't a field collaborators create takes, so Siren may drop it.");
  });
});

describe('a recipe refusal names the field to add', () => {
  // Siren's words, as PR 1300 sent them, which the tool puts as "The recipe needs description."
  const needs = (errors: Array<{ path: string; message: string }>) => reply(422, { error: { message: 'Recipe validation failed.', context: { type: 'RECIPE_VALIDATION_FAILED', errors } } });

  it('says to add description to the recipe, and runs plan create again with no --name or --live it never needed', async () => {
    const h = harness([needs([{ path: '', message: 'The required properties (["description"]) are missing' }])], { env: { TZ: 'UTC' }, edition: 'production' });
    h.signedIn({ [SANDBOX_BASE_URL]: session({ edition: 'production', baseUrl: SANDBOX_BASE_URL }) });
    h.write('nodesc.json', JSON.stringify({ version: 1, name: 'No description' }));
    expect(await h.run(['plan', 'create', 'nodesc.json'])).toBe(1);
    const flat = h.err().replace(/\s+/g, ' ');
    expect(flat).toContain('Add description to the recipe in nodesc.json, then run siren plan create nodesc.json again.');
    expect(flat).not.toContain('--live');
    expect(flat).not.toContain('--name');
  });

  it('names each missing field with where it goes, and says when other problems need fixing too', async () => {
    const h = signedIn([
      needs([
        { path: '', message: 'The required properties (["description"]) are missing' },
        { path: 'programs.p', message: 'The required properties (["status", "units"]) are missing' },
        { path: 'programs.p.engagementTypes.0.type', message: "Invalid engagementType 'madeUp'. Valid values: referredSiteVisit, manual." },
      ]),
      reply(200, plan()),
    ]);
    h.write('two.json', JSON.stringify({ version: 1, name: 'Two', programs: { p: { name: 'P', engagementTypes: [{ type: 'madeUp' }] } } }));
    expect(await h.run(['plan', 'create', 'two.json'])).toBe(1);
    expect(h.err().replace(/\s+/g, ' ')).toContain('Add description to the recipe, and status and units to programs.p and fix the other problem in two.json, then run');
  });
});

// Test agents, round 4: `siren plan list --json` printed a bare array while the record lists print {"items": [...]}.
describe('every list prints its rows under items with --json', () => {
  it.each([
    ['plan list', ['plan', 'list'], () => reply(200, [plan()])],
    ['recipes imports', ['recipes', 'imports'], () => reply(200, { items: [{ jobId: 'job1', status: 'complete', dateCreated: 1795000000 }] })],
    ['condition-sets conditions', ['condition-sets', 'conditions'], () => reply(200, [{ id: 'inGroup', label: 'In a group' }])],
  ])('%s', async (_name, argv, answer) => {
    const h = signedIn([answer()]);
    expect(await h.run([...argv, '--json']), h.err()).toBe(0);
    const printed = JSON.parse(h.out()) as { items: unknown[] };
    expect(Array.isArray(printed.items), h.out()).toBe(true);
    expect(printed.items).toHaveLength(1);
  });
});

// GET /recipes/schema on PR 1300 carries valueDescriptions, path to value to words, beside allowed.
describe('siren recipes schema <part> with valueDescriptions', () => {
  const guide = {
    parts: [
      {
        name: 'distributors',
        required: false,
        type: 'object',
        description: 'Distributors keyed by recipe-local identifier.',
        entryFields: ['distributionPoolResolver', 'engagementTypes', 'units'],
        entryRequired: ['distributionPoolResolver'],
        fields: [
          { name: 'distributionPoolResolver', required: true, type: 'string', description: 'Pool source key.' },
          { name: 'engagementTypes', required: false, type: 'array', description: 'Metrics.', fields: [{ name: 'type', required: true, type: 'string', description: '' }] },
          { name: 'units', required: true, type: 'string', description: 'Currency identifier.' },
        ],
      },
    ],
    allowed: {
      'distributors.*.distributionPoolResolver': ['revenueSinceLastDistribution', 'scoreTotal'],
      'distributors.*.engagementTypes[].type': ['awardedSale', 'manual'],
      'distributors.*.units': ['USD', 'EUR'],
      'programs.*.incentiveType': ['leadFixed'],
    },
    valueDescriptions: {
      'distributors.*.distributionPoolResolver': { revenueSinceLastDistribution: 'Pays a share of the revenue counted since the last payout.', scoreTotal: 'Pays a share of the total score.' },
      'distributors.*.engagementTypes[].type': { awardedSale: 'Triggers when a program awards a sale.', manual: 'Triggers when credited by hand.' },
      'programs.*.incentiveType': { leadFixed: 'Pays a fixed amount per lead.' },
    },
    planLimits: [],
  };

  it("lists each value a field takes with what it does, under the fields, and points the field's row at it", async () => {
    const h = signedIn([reply(200, guide)]);
    expect(await h.run(['recipes', 'schema', 'distributors']), h.err()).toBe(0);
    const out = h.out();
    expect(out).toContain('distributionPoolResolver\tstring\tyes\tPool source key. The values it takes on this Siren are below, each with what it does.\n');
    expect(out).toContain('distributionPoolResolver takes\nVALUE\tWHAT IT DOES\nrevenueSinceLastDistribution\tPays a share of the revenue counted since the last payout.\nscoreTotal\tPays a share of the total score.\n');
    expect(out).toContain('engagementTypes.type takes\nVALUE\tWHAT IT DOES\nawardedSale\tTriggers when a program awards a sale.\nmanual\tTriggers when credited by hand.\n');
    // A field Siren lists values for but doesn't describe keeps them in its row, and another part's values stay out.
    expect(out).toContain('units\tstring\tyes\tCurrency identifier. On this Siren it takes USD or EUR.\n');
    expect(out).not.toContain('leadFixed');
  });
});

// Source 18116: a test agent asked to undo a launch read the plan help, found nothing that said a plan removes, and deleted by hand.
describe('a plan says it removes and undoes, not only sets up', () => {
  it('in siren --help, under the plan commands', async () => {
    const h = harness([]);
    expect(await h.run(['--help'])).toBe(0);
    expect(h.out().replace(/\s+/g, ' ')).toContain('A plan also changes or removes what is there by naming a record by targetId with changes or remove: true, and siren plan --help shows an example.');
  });

  it('in siren plan --help, with an example that removes a record by targetId', async () => {
    const h = harness([]);
    expect(await h.run(['plan', '--help'])).toBe(0);
    const out = h.out();
    expect(out.replace(/\s+/g, ' ')).toContain('It sets things up, and it changes, removes or undoes what is already there');
    expect(out).toContain('"programs": {"spring": {"targetId": 142, "remove": true}}');
    expect(out).toContain('$ siren plan create undo.json');
    const recipe = JSON.parse(out.slice(out.indexOf('  {\n'), out.indexOf('\n  }\n') + 4)) as Record<string, unknown>;
    expect(recipe).toMatchObject({ version: 1, programs: { spring: { targetId: 142, remove: true } } });
  });

  it('in siren recipes schema, naming the parts an entry by targetId may be in', async () => {
    const guide = {
      parts: [
        { name: 'version', required: true, type: 'integer', description: 'The version.' },
        { name: 'programs', required: false, type: 'object', description: 'Programs.', entryFields: ['name'], referenceFields: ['targetId', 'changes', 'remove'] },
        { name: 'collaborators', required: false, type: 'object', description: 'People.', entryFields: ['email'] },
        { name: 'notifications', required: false, type: 'object', description: 'Rules.', entryFields: ['event'], referenceFields: ['targetId', 'changes', 'remove'] },
      ],
      allowed: {},
      planLimits: [],
    };
    const h = signedIn([reply(200, guide)]);
    expect(await h.run(['recipes', 'schema']), h.err()).toBe(0);
    expect(h.out()).toContain('It then takes changes to change that record, or remove: true to remove it, so a plan can undo what an import made. The parts that allow it are programs and notifications.');
  });

  it('in siren recipes status, once an import is done', async () => {
    const h = signedIn([reply(200, importDetail())]);
    expect(await h.run(['recipes', 'status', 'job7f3a']), h.err()).toBe(0);
    expect(h.out()).toContain('Applied');
    const running = signedIn([reply(200, importDetail({ status: 'running', processedItems: 1 }))]);
    expect(await running.run(['recipes', 'status', 'job7f3a']), running.err()).toBe(0);
    expect(running.out() + running.err()).not.toContain('To undo it');
    expect(h.err().replace(/\s+/g, ' ')).toContain('To undo it, run siren plan undo <plan id> when a plan launched it. Otherwise save a plan whose entries name what it made by targetId, with remove: true or changes back to what was there, and launch it. siren plan --help shows an example.');
  });
});

// POST /plans/{id}/undo on ayria/plans 4fff89f06b, live on PR 1300: plan 42 made group 64, and undo answered plan 43.
describe('siren plan undo', () => {
  const UNDO = {
    id: 43,
    name: 'Undo Undo check group',
    description: 'Takes away what launching "Undo check group" made and changed.',
    created: '2026-12-08T00:27:04+00:00',
    modified: '2026-12-08T00:27:04+00:00',
    version: 1,
    document: { version: 1, name: 'Undo Undo check group', description: 'Takes away what launching "Undo check group" made and changed.', collaboratorGroups: { undoCheck: { targetId: 64, remove: true } } },
    notices: ['Collaborator group 64 had members added after the launch. Removing it removes them too.'],
  };
  // GET /plans/43/changes on PR 1300, as Siren answered it.
  const CHANGES_43 = {
    planId: 43,
    name: 'Undo Undo check group',
    description: 'Takes away what launching "Undo check group" made and changed.',
    url: '/plans/43',
    counts: { new: 0, changed: 0, removed: 1, existing: 0, dated: 0, changes: 1 },
    records: [{ kind: 'collaborator_group', key: 'undoCheck', name: 'Undo check group', liveName: 'Undo check group', url: '/collaborator-groups/64', change: 'removed', removes: 'Siren deletes this collaborator group.' }],
    links: [],
    dated: [],
    stale: [],
    problems: [],
    warnings: [],
    launch: null,
    simulation: null,
  };

  it('points an undo with nothing to do at plan delete, not at a launch', async () => {
    // Live check of 55f791ad52 (Source 18161): plan 150 said "Nothing to change." and closed with the launch line.
    const empty = { ...UNDO, id: 150, name: 'Undo "R18 no-change rename"', document: { version: 1, name: 'Undo', description: 'Takes away.' }, notices: [] };
    const changes = { ...CHANGES_43, planId: 150, name: empty.name, counts: { new: 0, changed: 0, removed: 0, existing: 0, dated: 0, changes: 0 }, records: [] };
    const h = harness([reply(201, empty), reply(200, changes)], { env: { TZ: 'UTC' }, edition: 'production' });
    h.signedIn({ [SANDBOX_BASE_URL]: session({ edition: 'production', baseUrl: SANDBOX_BASE_URL }) });
    expect(await h.run(['plan', 'undo', '149']), h.err()).toBe(0);
    const all = h.out() + h.err();
    expect(all).toContain('Nothing to change.');
    expect(all).toContain('Nothing to launch, since launching it changes nothing. siren plan delete 150 --live removes the plan.');
    expect(all).not.toContain('plan launch');
    expect(all).not.toContain('plan merge');
  });

  it('saves the undo plan, prints its notices and what launching it would change, and the launch line', async () => {
    const h = harness([reply(201, UNDO), reply(200, CHANGES_43)], { env: { TZ: 'UTC' }, edition: 'production' });
    h.signedIn({ [SANDBOX_BASE_URL]: session({ edition: 'production', baseUrl: SANDBOX_BASE_URL }) });
    expect(await h.run(['plan', 'undo', '42']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['POST /plans/42/undo', 'GET /plans/43/changes']);
    const out = h.out();
    expect(out).toContain('Saved plan 43, Undo Undo check group, at version 1. It undoes what launching plan 42 made and changed');
    expect(out).toContain('Notices (1)\n  Collaborator group 64 had members added after the launch.');
    expect(out).toContain('Plan 43: Undo Undo check group\nRecords: 1 removed.');
    expect(out).toContain('Siren deletes this collaborator group.');
    // Undo writes a draft, so a live organization needs no --live for it. The launch it names does.
    expect(h.err()).toContain('siren plan launch 43 --version 1 --live');
  });

  it("prints Siren's answer with --json", async () => {
    const h = signedIn([reply(201, UNDO)]);
    expect(await h.run(['plan', 'undo', '42', '--json']), h.err()).toBe(0);
    expect(JSON.parse(h.out())).toMatchObject({ id: 43, version: 1, notices: UNDO.notices, document: { collaboratorGroups: { undoCheck: { targetId: 64, remove: true } } } });
  });

  it("passes on Siren's word when it has no launch of the plan, and points at the launches", async () => {
    const h = signedIn([reply(404, { error: { message: 'Siren has no launch of plan 9999 to undo. Only a plan launched since undo arrived can be undone this way.' } })]);
    expect(await h.run(['plan', 'undo', '9999'])).toBe(1);
    expect(h.err()).toContain('Siren has no launch of plan 9999 to undo.');
    expect(h.err()).toContain('siren recipes imports');
  });
});

describe('a launch summary lists what the import removed', () => {
  it('as Removed rows, from a list or a map of section to records', async () => {
    const listed = signedIn([reply(200, importDetail({ created: {}, removed: [{ kind: 'collaboratorGroup', id: 64, name: 'Undo check group' }, { kind: 'program', id: 142, name: 'Spring 2027' }] }))]);
    expect(await listed.run(['recipes', 'status', 'job7f3a']), listed.err()).toBe(0);
    expect(listed.out()).toMatch(/Removed +group 64 · Undo check group\n +program 142 · Spring 2027/);
    const mapped = signedIn([reply(200, importDetail({ removed: { collaboratorGroups: [{ id: 64, name: 'Undo check group' }] } }))]);
    expect(await mapped.run(['recipes', 'status', 'job7f3a']), mapped.err()).toBe(0);
    expect(mapped.out()).toMatch(/Removed +group 64 · Undo check group/);
  });
});

// GET /plans/49/changes on PR 1300, for a plan with one email: Siren draws a sample of it into the record's email.
const EMAIL_CHANGES = {
  "planId": 49,
  "name": "Email sample check",
  "description": "One email, to read its sample.",
  "url": "/plans/49",
  "counts": {
    "new": 1,
    "changed": 0,
    "removed": 0,
    "existing": 0,
    "dated": 0,
    "changes": 1
  },
  "records": [
    {
      "kind": "notification",
      "key": "welcomeNote",
      "name": "When a collaborator joins more programs, notify the collaborator",
      "change": "new",
      "meta": [
        "Subject: Welcome to {org.name}, {collaborator.nickname}",
        "Sends when a collaborator joins a program, distributor or group",
        "Goes to the collaborator it is about",
        "Sends for every program, distributor and group"
      ],
      "email": {
        "subject": "Welcome to UAT Organization, Sam",
        "previewLine": "You joined UAT Organization.",
        "text": "Hi Sam,\n\nThanks for joining UAT Organization. Your link is ready.\n\nSee you soon.\n\n--\nSiren sent this email about your UAT Organization programs to you@example.com.\nChange which emails you get: https://siren-pr-1300-cloud.tunnel.novatori.us/u/sample",
        "sampleTags": [
          "collaborator.nickname"
        ]
      }
    }
  ],
  "links": [],
  "dated": [],
  "stale": [],
  "problems": [],
  "warnings": [],
  "launch": null,
  "simulation": null
};

describe("a plan's emails, as each person would read them", () => {
  const sampleLines = [
    '    The email, as it would arrive:',
    '      Subject: Welcome to UAT Organization, Sam',
    '      Preview: You joined UAT Organization.',
    '',
    '      Hi Sam,',
    '',
    '      Thanks for joining UAT Organization. Your link is ready.',
    '',
    '      See you soon.',
  ].join('\n');
  const tagsLine = "    Sample values fill {collaborator.nickname}, since nobody is named yet. Every other merge tag shows this organization's own value.";

  it('plan changes prints the sample under its record, and names the sample values', async () => {
    const h = signedIn([reply(200, EMAIL_CHANGES)]);
    expect(await h.run(['plan', 'changes', '49']), h.err()).toBe(0);
    const out = h.out();
    expect(out).toContain(`    Sends for every program, distributor and group\n${sampleLines}`);
    expect(out).toContain('      Change which emails you get: https://siren-pr-1300-cloud.tunnel.novatori.us/u/sample\n\n' + tagsLine);
  });

  it('plan preview prints each email under Emails', async () => {
    const h = signedIn([reply(200, EMAIL_CHANGES), reply(200, plan({ id: 49, version: 1 }))]);
    expect(await h.run(['plan', 'preview', '49']), h.err()).toBe(0);
    expect(h.out()).toContain(`How each email reads (1)\n  When a collaborator joins more programs, notify the collaborator\n${sampleLines}`);
    expect(h.out()).toContain(tagsLine);
  });

  it('plan preview wraps each email line flush under itself at a terminal (round 9)', async () => {
    const h = signedIn([reply(200, EMAIL_CHANGES), reply(200, plan({ id: 49, version: 1 }))]);
    expect(await runCli(['plan', 'preview', '49'], { ...h.io, stdoutTty: true, env: { ...h.io.env, TERM: 'xterm-256color' } })).toBe(0);
    const out = h.out().replace(/\u001b\[[\d;]*m/g, '');
    for (const line of out.split('\n')) expect(line.length).toBeLessThanOrEqual(80);
    const emails = out.slice(out.indexOf('How each email reads (1)')).split('\n');
    const tags = emails.findIndex((line) => line.startsWith('    Sample values fill'));
    expect(emails[tags + 1]).toMatch(/^ {4}\S/);
    expect(emails.slice(tags).join(' ').replace(/\s+/g, ' ')).toContain("Every other merge tag shows this organization's own value.");
  });

  it("prints Siren's sampleNote when it sends one, and the tool's own sentence only when it doesn't (round 11)", async () => {
    const note = 'Sample values fill {collaborator.referral_link} and {links.portal}, since Jun Park has none until the plan launches. Every other merge tag shows this organization\'s own value.';
    const record = EMAIL_CHANGES.records[0]!;
    const withNote = { ...EMAIL_CHANGES, records: [{ ...record, email: { ...record.email, sampleNote: note } }] };
    const h = signedIn([reply(200, withNote)]);
    expect(await h.run(['plan', 'changes', '49']), h.err()).toBe(0);
    expect(h.out()).toContain(`\n    ${note}`);
    expect(h.out()).not.toContain('since nobody is named yet');
    const preview = signedIn([reply(200, withNote), reply(200, plan({ id: 49, version: 1 }))]);
    expect(await preview.run(['plan', 'preview', '49']), preview.err()).toBe(0);
    expect(preview.out()).toContain(note);
    // An older Siren sends sampleTags alone, and the tool words them.
    const older = signedIn([reply(200, EMAIL_CHANGES)]);
    expect(await older.run(['plan', 'changes', '49']), older.err()).toBe(0);
    expect(older.out()).toContain(tagsLine);
  });

  it('prints nothing more for a record with no sample', async () => {
    const { email: _email, ...bare } = EMAIL_CHANGES.records[0]!;
    const h = signedIn([reply(200, { ...EMAIL_CHANGES, records: [bare] })]);
    expect(await h.run(['plan', 'changes', '49']), h.err()).toBe(0);
    expect(h.out()).not.toContain('as it would arrive');
  });
});

// GET /plans/{id}/changes on ayria/plans-edit 2357a87fd5: each link carries its ends' names and the whole link in words.
describe('a plan prints its links by name, never by key', () => {
  const LINKED = {
    planId: 51,
    name: 'January Comeback',
    url: '/plans/51',
    counts: { new: 2, changed: 0, removed: 0, existing: 0, dated: 0, changes: 2 },
    records: [
      { kind: 'collaborator_group', key: 'roster', name: 'January roster', change: 'new', meta: [] },
      { kind: 'notification', key: 'welcomeNote', name: 'When a collaborator joins January roster, notify the collaborator', change: 'new', meta: [] },
    ],
    links: [
      { from: 'roster', to: 'comeback', label: 'members earn from', fromName: 'January roster', toName: 'January Comeback bonus', text: '"January roster" members earn from "January Comeback bonus"' },
      { from: 'roster', to: 'welcomeNote', label: 'joining sends', fromName: 'January roster', toName: 'When a collaborator joins January roster, notify the collaborator' },
      { from: 'leftNote', to: 'roster', label: 'leaving sends', fromName: 'Goodbye note' },
    ],
    dated: [],
    stale: [],
    problems: [],
    warnings: [],
  };

  it('in plan changes: the text Siren words, or the names with the label', async () => {
    const h = signedIn([reply(200, LINKED)]);
    expect(await h.run(['plan', 'changes', '51']), h.err()).toBe(0);
    const out = h.out();
    expect(out).toContain('How the records connect:\n  "January roster" members earn from "January Comeback bonus"\n  "January roster" joining sends "When a collaborator joins January roster, notify the collaborator"\n  "Goodbye note" leaving sends "January roster"\n');
    expect(out).not.toMatch(/\bcomeback\b|leftNote|welcomeNote/);
  });

  it('in the preview trees and the Mermaid chart: a record outside the plan by the name Siren gives it', () => {
    const { trees } = connectionTrees(LINKED as never);
    expect(trees.flat().join('\n')).toContain('members earn from → January Comeback bonus (not in this plan)');
    expect(trees.flat().join('\n')).toContain('Goodbye note (not in this plan)');
    const chart = mermaidOf(LINKED as never);
    expect(chart).toContain('January Comeback bonus<br/>not in this plan');
    expect(chart).toContain('-->|"joining sends"|');
    expect(chart).not.toMatch(/\["(?:comeback|leftNote)</);
  });

  it('wraps a preview tree at the terminal width: hangs a long line under its own text, and draws the line down to its children through it', () => {
    const wrap = (lead: string, text: string, indent: string) => hanging(lead, text, indent, 40);
    const { trees } = connectionTrees(LINKED as never, undefined, wrap);
    const lines = trees.flat();
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(40);
    // Unwrapped, the same trees read word for word once each wrapped line rejoins its first.
    const whole = connectionTrees(LINKED as never).trees.flat();
    const strip = (line: string) => line.replace(/^[│├└─ ]+/, '');
    expect(lines.map(strip).join(' ').replace(/\s+/g, ' ')).toBe(whole.map(strip).join(' ').replace(/\s+/g, ' '));
    expect(lines.length).toBeGreaterThan(whole.length);
    // Every line after a root's first starts with a tree mark or the bar down to the root's children.
    for (const tree of trees) for (const line of tree.slice(1)) expect(line).toMatch(/^[│├└ ]/);
  });

  it('plan preview keeps every Connections line to 80 columns at a terminal', async () => {
    const h = signedIn([reply(200, LINKED), reply(200, plan({ id: 51, version: 1 }))]);
    expect(await runCli(['plan', 'preview', '51'], { ...h.io, stdoutTty: true, env: { ...h.io.env, TERM: 'xterm-256color' } })).toBe(0);
    const out = h.out().replace(/\u001b\[[\d;]*m/g, '');
    for (const line of out.split('\n')) expect(line.length).toBeLessThanOrEqual(80);
  });
});

describe('a launch summary reads removed as Siren sends it, by section and key', () => {
  it('prints a Removed row for each, with its id and name', async () => {
    const removed = { collaboratorGroups: { undoCheck: { key: 'undoCheck', id: 64, name: 'Undo check group' } }, programs: { spring: { key: 'spring', id: 142, name: 'Spring 2027' } } };
    const h = signedIn([reply(200, importDetail({ created: {}, removed }))]);
    expect(await h.run(['recipes', 'status', 'job7f3a']), h.err()).toBe(0);
    expect(h.out()).toMatch(/Removed +group 64 · Undo check group\n +program 142 · Spring 2027/);
  });
});

// GET /recipes/imports/e6893498ad6dcc1757f5a9d189ed964f on PR 1300: launching plan 51 made a program, a person, an email and a form.
describe('a launch summary names every section and lists everything the import made', () => {
  const PLAN_51 = {
    perStanzaTotals: { programs: 1, collaborators: 1, notifications: 1, applicationForms: 1 },
    perStanzaProcessed: { programs: 1, collaborators: 1, notifications: 1, applicationForms: 1 },
    processedItems: 4,
    totalItems: 4,
    created: {
      programs: [{ key: 'flash', id: 149, name: 'Holiday Flash Bonus' }],
      programGroups: [],
      distributors: [],
      collaboratorGroups: [],
      collaborators: [{ key: 'dana', id: 534, name: 'Dana Reyes' }],
      currencies: [],
      autofulfillers: [],
      notifications: [{ key: 'flashWelcome', id: 122, name: 'Holiday Flash: welcome' }],
      applicationForms: [{ key: 'flashForm', id: 5, name: 'Join the Holiday Flash' }],
    },
    removed: [],
  };

  it('prints forms and emails in words, and a Made row for each', async () => {
    const h = signedIn([reply(200, importDetail(PLAN_51))]);
    expect(await h.run(['recipes', 'status', 'job7f3a']), h.err()).toBe(0);
    const out = h.out();
    expect(out).toContain('Programs 1/1 · People 1/1 · Notifications 1/1 · Forms 1/1');
    expect(out).toMatch(/Made +program 149 · Holiday Flash Bonus\n +person 534 · Dana Reyes\n +notification 122 · Holiday Flash: welcome\n +form 5 · Join the Holiday Flash\n/);
  });

  it('names every section RecipeStanzaCounter counts, and one it has no word for in words too', () => {
    const sections = ['customEvents', 'currencies', 'autofulfillers', 'programs', 'programGroups', 'distributors', 'collaborators', 'collaboratorGroups', 'collaboratorGroupMembers', 'mappings', 'notifications', 'products', 'conditionSets', 'enrollers', 'applicationForms', 'recordChanges', 'tracking', 'commerce', 'payoutRules'];
    const totals = Object.fromEntries(sections.map((section) => [section, 1]));
    const line = progressLine({ perStanzaTotals: totals, perStanzaProcessed: totals, processedItems: 19, totalItems: 19 });
    expect(line).toBe('Custom events 1/1 · Currencies 1/1 · Autofulfillers 1/1 · Programs 1/1 · Program groups 1/1 · Distributors 1/1 · People 1/1 · Groups 1/1 · Group members 1/1 · Mappings 1/1 · Notifications 1/1 · Products 1/1 · Condition sets 1/1 · Enrollers 1/1 · Forms 1/1 · Existing records 1/1 · Tracking 1/1 · Commerce 1/1 · Payout rules 1/1');
  });

  it('lists a currency by code, an autofulfiller by currency and method, and a section it has no word for', () => {
    const rows = madeRows({ created: { currencies: [{ key: 'pts', code: 'PTS', name: 'Points' }], autofulfillers: [{ key: 'auto', currency: 'PTS', method: 'manual' }], conditionSets: [{ key: 'vip', id: 9, name: 'VIP' }], payoutRules: [{ key: 'weekly', id: 3, name: 'Weekly' }] } });
    expect(rows.map((row) => row[1])).toEqual(['condition set 9 · VIP', 'currency PTS · Points', 'autofulfiller PTS, manual', 'payout rule 3 · Weekly']);
  });
});

// Launching undo plan 52 on PR 1300 (import 9abaf325d8031ca15d6778a33209110a) removed group 75 and notifications 123 and 124.
describe('an import that only removes records', () => {
  const UNDO_52 = {
    perStanzaTotals: [],
    perStanzaProcessed: [],
    processedItems: 0,
    totalItems: 0,
    created: {},
    removed: {
      notifications: [
        { key: 'joinNote', id: 123, name: 'Welcome, {collaborator.nickname}' },
        { key: 'leaveNote', id: 124, name: 'Goodbye, {collaborator.nickname}' },
      ],
      collaboratorGroups: [{ key: 'linkRoster', id: 75, name: 'Link check roster' }],
    },
  };

  it('prints a Removed row for each record and no 0/0 progress', async () => {
    const h = signedIn([reply(200, importDetail(UNDO_52 as never))]);
    expect(await h.run(['recipes', 'status', 'job7f3a']), h.err()).toBe(0);
    const out = h.out();
    expect(out).toMatch(/Removed +notification 123 · Welcome, \{collaborator.nickname\}\n +notification 124 · Goodbye, \{collaborator.nickname\}\n +group 75 · Link check roster/);
    expect(out).not.toContain('0/0');
  });

  it('keeps one pair of quotes round a name Siren already quotes part of', async () => {
    const report = {
      planId: 52,
      name: 'Undo "Link text check"',
      counts: { new: 0, changed: 0, removed: 1, existing: 0, dated: 0, changes: 1 },
      records: [{ kind: 'notification', key: 'joinNote', name: 'The "Welcome, {collaborator.nickname}" email', url: '/notifications/123', change: 'removed', removes: 'Siren deletes this notification rule, and it can\'t be restored.' }],
      links: [],
      dated: [],
      stale: [],
      problems: [],
      warnings: [],
    };
    const h = signedIn([reply(200, report)]);
    expect(await h.run(['plan', 'changes', '52']), h.err()).toBe(0);
    expect(h.out()).toContain('Removes notification The "Welcome, {collaborator.nickname}" email (/notifications/123)');
  });
});

// Test agents, round 7: a reader who started at recipes imports and recipes status found no way to roll an import back.
describe('an import a plan launched names the plan and the command that undoes it', () => {
  const LAUNCHED = { planId: 50, source: null };

  it('recipes status shows the plan and the undo command, and --json carries them under undo', async () => {
    const h = signedIn([reply(200, importDetail(LAUNCHED))]);
    expect(await h.run(['recipes', 'status', 'job7f3a']), h.err()).toBe(0);
    expect(h.out()).toMatch(/Plan +50, which launched this import\n +Undo +siren plan undo 50 saves a plan that rolls it back/);
    expect(h.err()).not.toContain('plan undo <plan id>');
    const json = signedIn([reply(200, importDetail(LAUNCHED))]);
    expect(await json.run(['recipes', 'status', 'job7f3a', '--json']), json.err()).toBe(0);
    expect(JSON.parse(json.out()).undo).toEqual({ planId: 50, command: 'siren plan undo 50' });
  });

  it("keeps Siren's undo fields, and says why when Siren can't undo the launch", async () => {
    const refused = { undo: { planId: 50, available: false, reason: 'A later launch changed what plan 50 made.' }, source: null };
    const h = signedIn([reply(200, importDetail(refused))]);
    expect(await h.run(['recipes', 'status', 'job7f3a']), h.err()).toBe(0);
    expect(h.out()).toMatch(/Undo +A later launch changed what plan 50 made\./);
    const json = signedIn([reply(200, importDetail(refused))]);
    expect(await json.run(['recipes', 'status', 'job7f3a', '--json']), json.err()).toBe(0);
    expect(JSON.parse(json.out()).undo).toEqual(refused.undo);
  });

  it('recipes imports names the plan in FROM, points at plan undo, and carries undo in --json', async () => {
    const items = [importDetail(LAUNCHED), importDetail({ jobId: 'job2' })];
    const h = signedIn([reply(200, { items })]);
    expect(await h.run(['recipes', 'imports']), h.err()).toBe(0);
    expect(h.out().split('\n')[1]).toMatch(/\tplan 50$/);
    expect(h.err()).toContain('siren plan undo 50 undoes, rolls back or reverses the launch of plan 50.');
    const json = signedIn([reply(200, { items })]);
    expect(await json.run(['recipes', 'imports', '--json']), json.err()).toBe(0);
    const listed = JSON.parse(json.out()).items;
    expect(listed[0].undo).toEqual({ planId: 50, command: 'siren plan undo 50' });
    expect(listed[1].undo).toBeUndefined();
    const plain = signedIn([reply(200, { items: [importDetail()] })]);
    expect(await plain.run(['recipes', 'imports']), plain.err()).toBe(0);
    expect(plain.err()).toContain('siren recipes undo job7f3a undoes, rolls back or reverses the newest finished one.');
  });

  it('help finds plan undo by undo, roll back and reverse, and the root help lists the plans second', async () => {
    const h = harness([]);
    expect(await h.run(['plan', 'undo', '--help'])).toBe(0);
    const undoHelp = h.out().replace(/\s+/g, ' ');
    for (const words of ['Undo', 'roll back', 'reverse', 'launch', 'import']) expect(undoHelp).toContain(words);
    const root = harness([]);
    expect(await root.run(['--help'])).toBe(0);
    const text = root.out();
    expect(text.indexOf('PLANS')).toBeGreaterThan(text.indexOf('GETTING STARTED'));
    expect(text.indexOf('PLANS')).toBeLessThan(text.indexOf('RECIPES'));
    expect(text.indexOf('PLANS')).toBeLessThan(text.indexOf('APPS'));
    expect(text).toContain("plan undo           Undo, roll back or reverse a plan's launch");
    expect(text.replace(/\s+/g, ' ')).toContain('A launch can be undone: siren plan undo <id> saves a plan that rolls back what launching plan <id> made and changed.');
  });
});

// Plan 53 on PR 1300 printed "Happens on a date" as 2027-07-25T09:00:00-04:00. Lane 3 adds `when`, worded in the org's zone.
describe('a dated entry prints its time in words', () => {
  it("prints Siren's when where it sends one, and otherwise words at with its offset or UTC", () => {
    expect(datedWhen({ at: '2027-07-25T09:00:00-04:00', when: 'July 25, 2027, 9:00 a.m. EDT' })).toBe('July 25, 2027, 9:00 a.m. EDT');
    expect(datedWhen({ at: '2027-07-25T09:00:00-04:00' })).toBe('July 25, 2027, 9:00 a.m. UTC-4');
    expect(datedWhen({ at: '2027-08-02T00:00:00-04:00' })).toBe('August 2, 2027, 12:00 a.m. UTC-4');
    expect(datedWhen({ at: '2027-06-01T16:30:00+00:00' })).toBe('June 1, 2027, 4:30 p.m. UTC');
    expect(datedWhen({ at: '2027-06-01T12:05:00Z' })).toBe('June 1, 2027, 12:05 p.m. UTC');
    expect(datedWhen({ at: '2027-06-01T09:00:00+05:30' })).toBe('June 1, 2027, 9:00 a.m. UTC+5:30');
    expect(datedWhen({ at: 'next Tuesday' })).toBe('next Tuesday');
  });

  it('in plan changes, in time order, as plan 53 sends its dates', async () => {
    const report = {
      planId: 53,
      name: 'Live check r8: Summer 2027 copy',
      counts: { new: 1, changed: 0, removed: 0, existing: 0, dated: 2, changes: 1 },
      records: [{ kind: 'enroller', key: 'lastWeek', name: 'R8 Summer Ambassadors: last-week email, July 25', change: 'new', meta: [] }],
      links: [],
      dated: [
        { key: 'lastWeek', at: '2027-07-26T09:00:00-04:00', when: 'July 26, 2027, 9:00 a.m. EDT', text: 'Runs again.' },
        { key: 'lastWeek', at: '2027-07-25T09:00:00-04:00', text: 'Runs once over everyone who matches then.' },
      ],
      stale: [],
      problems: [],
      warnings: [],
    };
    const h = signedIn([reply(200, report)]);
    expect(await h.run(['plan', 'changes', '53']), h.err()).toBe(0);
    expect(h.out()).toContain('Happens on a date:\n  July 25, 2027, 9:00 a.m. UTC-4, "R8 Summer Ambassadors: last-week email, July 25": Runs once over everyone who matches then.\n  July 26, 2027, 9:00 a.m. EDT, ');
    expect(h.out()).not.toContain('2027-07-25T');
  });
});

// ayria/plans-reverse 914ee4629a: the import read names its plan and how to undo it, and POST /recipes/imports/{jobId}/undo
// saves the same draft undo plan as POST /plans/{id}/undo.
describe('siren recipes undo, and what recipes status says about undoing', () => {
  const DOES = "Saves a draft plan that takes back what this import made and changed, and names what it can't. Read its changes and simulate it, then launch it to undo the import.";
  const LANE_2 = {
    plan: { id: 51, name: 'Holiday Flash' },
    undo: { method: 'POST', path: '/recipes/imports/job7f3a/undo', planPath: '/plans/51/undo', does: DOES },
    source: null,
    created: { programs: [{ key: 'flash', id: 149, name: 'Holiday Flash Bonus' }], collaborators: [{ key: 'dana', id: 534, name: 'Dana Reyes' }] },
    collaboratorResults: [{ key: 'dana', email: 'dana.reyes.flash@example.com', outcome: 'added' }],
    linkResults: [
      { stanza: 'collaboratorGroups', key: 'circle', id: 2, field: 'programKeys', outcome: 'added', reason: null, added: ['flash'] },
      { stanza: 'collaboratorGroups', key: 'creatorCircle', id: 63, field: 'bindings', outcome: 'added', reason: null, added: ['dana'] },
    ],
  };
  const UNDO_PLAN = { id: 60, name: 'Undo import job7f3a', description: '', created: '2026-12-08T02:00:00+00:00', modified: '2026-12-08T02:00:00+00:00', version: 1, document: { version: 1, name: 'Undo import job7f3a' }, notices: [] };
  const UNDO_CHANGES = { planId: 60, name: 'Undo import job7f3a', counts: { new: 0, changed: 0, removed: 1, existing: 0, dated: 0, changes: 1 }, records: [{ kind: 'program', key: 'flash', name: 'Holiday Flash Bonus', change: 'removed', removes: 'Siren trashes this program.' }], links: [], dated: [], stale: [], problems: [], warnings: [] };

  it('recipes status names the plan, the recipes undo command and what it does, and who joined a record the org had', async () => {
    const h = signedIn([reply(200, importDetail(LANE_2)), reply(200, { id: 63, name: 'Creator Circle' })]);
    expect(await h.run(['recipes', 'status', 'job7f3a']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['GET /recipes/imports/job7f3a', 'GET /collaborator-groups/63']);
    const out = h.out();
    expect(out).toMatch(/Plan +51 · Holiday Flash, which launched this import\n +Undo +siren recipes undo job7f3a\n +Saves a draft plan that takes back/);
    expect(out).toMatch(/Joined +Dana Reyes joined Creator Circle\n/);
    const json = signedIn([reply(200, importDetail(LANE_2))]);
    expect(await json.run(['recipes', 'status', 'job7f3a', '--json']), json.err()).toBe(0);
    expect(JSON.parse(json.out()).undo).toEqual({ ...LANE_2.undo, planId: 51, command: 'siren recipes undo job7f3a' });
  });

  it("names the record by kind and id when Siren won't read it", async () => {
    const h = signedIn([reply(200, importDetail(LANE_2)), reply(404, { error: { message: 'Not found' } })]);
    expect(await h.run(['recipes', 'status', 'job7f3a']), h.err()).toBe(0);
    expect(h.out()).toContain('Dana Reyes joined group 63');
  });

  it('recipes undo saves the undo plan from the import and prints it as plan undo does', async () => {
    const h = signedIn([reply(201, UNDO_PLAN), reply(200, UNDO_CHANGES)]);
    expect(await h.run(['recipes', 'undo', 'job7f3a']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['POST /recipes/imports/job7f3a/undo', 'GET /plans/60/changes']);
    expect(h.out()).toContain('Saved plan 60, Undo import job7f3a, at version 1. It undoes what import job7f3a made and changed');
    expect(h.out()).toContain('Removes program "Holiday Flash Bonus"');
    expect(h.err()).toContain('siren plan launch 60 --version 1');
    const json = signedIn([reply(201, UNDO_PLAN)]);
    expect(await json.run(['recipes', 'undo', 'job7f3a', '--json']), json.err()).toBe(0);
    expect(JSON.parse(json.out())).toMatchObject({ id: 60, version: 1 });
  });

  it("passes on Siren's word when it can't undo the import, and refuses an id that isn't one", async () => {
    const h = signedIn([reply(404, { error: { message: 'Siren has no finished import job9 to undo.' } })]);
    expect(await h.run(['recipes', 'undo', 'job9'])).toBe(1);
    expect(h.err()).toContain('Siren has no finished import job9 to undo.');
    expect(h.err()).toContain('siren recipes imports');
    const bad = signedIn([]);
    expect(await bad.run(['recipes', 'undo', 'job/9'])).toBe(2);
    expect(bad.paths()).toEqual([]);
  });

  it('help finds recipes undo by undo, roll back and reverse', async () => {
    const h = harness([]);
    expect(await h.run(['recipes', 'undo', '--help'])).toBe(0);
    const text = h.out().replace(/\s+/g, ' ');
    for (const words of ['Undo', 'roll back', 'reverse', 'import']) expect(text).toContain(words);
    const root = harness([]);
    expect(await root.run(['--help'])).toBe(0);
    expect(root.out()).toContain('recipes undo        Undo, roll back or reverse an import');
  });
});

// Round 8 follow-ups: what a stranger types to take back what ran, and help that says what the tool is for.
describe('a stranger who wants to roll back what just happened', () => {
  it.each([['undo'], ['rollback'], ['revert'], ['roll', 'back']])('siren %s points at recipes imports and recipes undo', async (...words) => {
    const h = harness([]);
    expect(await h.run(words)).toBe(2);
    expect(h.err().replace(/\s+/g, ' ')).toContain('To undo, roll back or reverse what ran, siren recipes imports lists the imports, newest first, and siren recipes undo <import id> undoes one.');
  });

  it('reads in the root help what the tool is for, and both steps under the plans', async () => {
    const h = harness([]);
    expect(await h.run(['--help'])).toBe(0);
    const text = h.out();
    expect(text.split('\n')[0]).toBe("Set up and change Siren's affiliate programs, plans and people, and its apps.");
    expect(text.replace(/\s+/g, ' ')).toContain('siren recipes imports lists what ran, newest first, and siren recipes undo <import id> undoes one.');
    const recipesHelp = harness([]);
    expect(await recipesHelp.run(['recipes', '--help'])).toBe(0);
    expect(recipesHelp.out().replace(/\s+/g, ' ')).toContain('follow its import, undo it, and export');
  });

  it('recipes imports shows - in DONE for an import that counted nothing, not 0/0', async () => {
    const h = signedIn([reply(200, { items: [importDetail({ jobId: 'job9', totalItems: 0, processedItems: 0, perStanzaTotals: [], perStanzaProcessed: [] }), importDetail()] })]);
    expect(await h.run(['recipes', 'imports']), h.err()).toBe(0);
    const lines = h.out().split('\n');
    expect(lines[1]!.split('\t')[3]).toBe('-');
    expect(lines[2]!.split('\t')[3]).toBe('2/2');
    expect(h.err()).toContain('siren recipes undo job9 undoes, rolls back or reverses the newest finished one.');
  });
});

describe('siren plan simulate on a plan that pays no one', () => {
  // Undo plan 59 on PR 1300: it trashes one person and names no program.
  const UNDO_PLAN = plan({ id: 59, name: 'Undo "Join check person"', document: { version: 1, name: 'Undo "Join check person"', collaborators: { jordan: { targetId: 536, remove: true } }, programs: { gone: { targetId: 150, remove: true } } } });

  it('says there is nothing to simulate and exits 0, in words and as JSON', async () => {
    const h = signedIn([reply(200, UNDO_PLAN)]);
    expect(await h.run(['plan', 'simulate', '59']), h.err()).toBe(0);
    expect(h.out()).toContain("Plan 59 pays no one: its recipe makes or keeps no program, so there's nothing to simulate.");
    expect(h.paths()).toEqual(['GET /plans/59']);
    const json = signedIn([reply(200, UNDO_PLAN)]);
    expect(await json.run(['plan', 'simulate', '59', '--json']), json.err()).toBe(0);
    expect(JSON.parse(json.out())).toMatchObject({ planId: 59, simulated: false });
  });

  it('still asks for a scenario when the plan has a program', async () => {
    const paying = plan({ id: 7, document: { version: 1, name: 'Pays', programs: { bonus: { name: 'Bonus' } } } });
    const h = signedIn([reply(200, paying)]);
    expect(await h.run(['plan', 'simulate', '7'])).toBe(2);
    expect(h.err()).toContain('Give a scenario file');
  });
});

// ayria/plans f70535af3c: the import read gives a tally of the records it made, changed and removed.
describe("a launch summary prints Siren's tally of the records", () => {
  it('as a Records row before the Made rows, and leaves it out when Siren gives none', async () => {
    const h = signedIn([reply(200, importDetail({ tally: { made: 5, changed: 6, removed: 0 } }))]);
    expect(await h.run(['recipes', 'status', 'job7f3a']), h.err()).toBe(0);
    expect(h.out()).toMatch(/Records +Made 5 · Changed 6 · Removed 0\n +Made +program 41/);
    const old = signedIn([reply(200, importDetail())]);
    expect(await old.run(['recipes', 'status', 'job7f3a']), old.err()).toBe(0);
    expect(old.out()).not.toContain('Records ');
  });
});

// ayria/plans after 9f70b58730: each email row says what sent it, how many go now and later, and what the later ones wait for.
describe('a launch summary lists the emails by what sent them', () => {
  const EMAILS = {
    emails: [
      { email: 'Welcome', audience: 'the collaborator', by: "this plan's launch", count: 2, now: 2, later: 0, waits: null },
      { email: 'Week one', audience: 'the collaborator', by: "this plan's launch", count: 2, now: 0, later: 2, waits: '3 days' },
      { email: 'Comeback bonus: welcome', audience: 'the collaborator', by: 'the enroller "Comeback launch", when its run at launch moves them', count: 3, now: 1, later: 2, waits: 'the send policy' },
      { email: 'Payout set up', audience: 'admins', by: null, count: 1 },
    ],
    emailNotes: ['Nobody who joins gets an account invite email, even when they start earning.'],
    emailRuns: [{ jobId: 'run42', by: 'the enroller "Comeback launch", when its run at launch moves them' }],
  };

  it('groups the rows by what sent them, then the notes, then the runs the launch started', async () => {
    const h = signedIn([reply(200, importDetail(EMAILS))]);
    expect(await h.run(['recipes', 'status', 'job7f3a']), h.err()).toBe(0);
    const out = h.out();
    expect(out).toContain(`Emails     "Welcome" 2 now · "Week one" 2 in 3 days, all by this plan's launch`);
    expect(out).toContain('"Comeback bonus: welcome" 1 now and 2 later, the send policy, by the enroller "Comeback launch", when its run at launch moves them');
    expect(out).toContain('"Payout set up" 1, by this import');
    expect(out).toContain('Nobody who joins gets an account invite email, even when they start earning.');
    expect(out).toMatch(/Runs +the enroller "Comeback launch", when its run at launch moves them, job run42/);
  });

  it('names the audience of an email that goes to two in one group, and prints nothing for an import with no email', () => {
    const rows = emailRows({ emails: [{ email: 'Hi', audience: 'the collaborator', by: 'this import', now: 1, later: 0 }, { email: 'Hi', audience: 'admins', by: 'this import', now: 1, later: 0 }] });
    expect(rows).toEqual([['Emails', '"Hi" (the collaborator) 1 now · "Hi" (admins) 1 now, all by this import']]);
    expect(emailRows({ emails: [], emailNotes: [], emailRuns: [] })).toEqual([]);
  });

  // ayria/plans e8f0e79f16: each row also says how many sends the mail engine refused, still trying or given up.
  it('says how many are retrying or failed, with the reason, and warns in the headline when any failed', async () => {
    const reason = 'The mail engine rejected the message (HTTP 403)';
    expect(emailRows({ emails: [{ email: 'Welcome', by: 'this import', count: 4, now: 2, later: 0, retrying: 2, failed: 0, failedReason: `${reason}.` }] })).toEqual([
      ['Emails', '"Welcome" 2 now, 2 retrying, by this import'],
      ['', `2 emails retrying: ${reason}`],
    ]);
    // One reason for every refused send prints once below the counts. Two reasons stay on their rows.
    const two = { email: 'Week one', by: 'this import', now: 1, later: 0, retrying: 0, failed: 1, failedReason: 'The address bounced.' };
    expect(emailRows({ emails: [{ email: 'Welcome', by: 'this import', now: 1, later: 0, retrying: 1, failed: 0, failedReason: reason }, { ...two, failedReason: reason }] })).toEqual([
      ['Emails', '"Welcome" 1 now, 1 retrying · "Week one" 1 now, 1 failed, all by this import'],
      ['', `1 email retrying: ${reason}`],
      ['', `1 email failed: ${reason}`],
    ]);
    expect(emailRows({ emails: [{ email: 'Welcome', by: 'this import', now: 1, later: 0, retrying: 1, failed: 0, failedReason: reason }, two] })).toEqual([
      ['Emails', `"Welcome" 1 now, 1 retrying: ${reason} · "Week one" 1 now, 1 failed: The address bounced, all by this import`],
    ]);
    const h = signedIn([reply(200, importDetail({ emails: [{ email: 'Welcome', by: "this plan's launch", count: 2, now: 0, later: 0, failed: 2, retrying: 0, failedReason: reason }] }))]);
    expect(await h.run(['recipes', 'status', 'job7f3a']), h.err()).toBe(0);
    expect(h.out()).toContain(`"Welcome" 2, 2 failed, by this plan's launch`);
    expect(h.out()).toContain(`2 emails failed: ${reason}`);
    expect(h.out()).toMatch(/, but 2 emails failed to send\./);
    expect(h.out()).not.toContain('✓');
    const fine = signedIn([reply(200, importDetail({ emails: [{ email: 'Welcome', by: 'this import', now: 1, later: 0, failed: 0, retrying: 0, failedReason: null }] }))]);
    expect(await fine.run(['recipes', 'status', 'job7f3a']), fine.err()).toBe(0);
    expect(fine.out()).toContain('"Welcome" 1 now, by this import');
    expect(fine.out()).not.toContain('failed to send');
  });
});

// ayria/plans 9249182a80 and 8fd20cc8d3: a save answers with what launch would refuse, and the change report has two
// long plain lines that must read whole.
describe('a saved plan says what launch would refuse, and long report lines read whole', () => {
  const PROBLEMS = [
    { key: 'lastWeek', path: 'enrollers.lastWeek.conditionSetKey', message: 'The enroller names a condition set the plan neither makes nor names by targetId, so launch has nothing for it to watch.' },
    { key: null, path: 'collaboratorGroups.circle.programKeys', message: 'No program in the plan has the key "summer".' },
  ];

  it('plan create, update and merge list each problem in full, after the saved line', async () => {
    const created = signedIn([reply(201, plan({ id: 90, version: 1, problems: PROBLEMS }))]);
    created.write('draft.json', JSON.stringify({ version: 1, name: 'Draft' }));
    expect(await created.run(['plan', 'create', 'draft.json']), created.err()).toBe(0);
    const out = created.out();
    expect(out).toContain('Launch would refuse it until the 2 problems below are fixed.');
    expect(out).toMatch(/Can't launch +enrollers\.lastWeek\.conditionSetKey: The enroller names a condition set the plan neither makes nor names by targetId, so launch has nothing for it to watch\.\n +collaboratorGroups\.circle\.programKeys: No program in the plan has the key "summer"\./);
    const updated = signedIn([reply(200, plan({ id: 90, version: 2, problems: PROBLEMS.slice(1) }))]);
    expect(await updated.run(['plan', 'update', '90', '--name', 'Draft two', '--version', '1']), updated.err()).toBe(0);
    expect(updated.out()).toContain('Launch would refuse it until the problem below is fixed.');
    expect(updated.out()).toContain('collaboratorGroups.circle.programKeys: No program in the plan has the key "summer".');
    const catalog = { recipes: [{ id: 2117, title: 'Basic Affiliate Program', slug: 'basic-affiliate-program', description: 'Pays a partner.', fits: true, payload: JSON.stringify({ version: 1, name: 'Basic' }) }] };
    const merged = signedIn([reply(200, catalog), reply(200, plan({ id: 90, version: 3, problems: PROBLEMS.slice(0, 1) }))]);
    expect(await merged.run(['plan', 'merge', '90', '--catalog', 'basic-affiliate-program', '--version', '2']), merged.err()).toBe(0);
    expect(merged.out()).toContain('enrollers.lastWeek.conditionSetKey: The enroller names a condition set');
    const clean = signedIn([reply(201, plan({ id: 91, version: 1, problems: [] }))]);
    clean.write('draft.json', JSON.stringify({ version: 1, name: 'Draft' }));
    expect(await clean.run(['plan', 'create', 'draft.json']), clean.err()).toBe(0);
    expect(clean.out()).not.toContain("Can't launch");
  });

  it('plan changes wraps a long line to the terminal under its indent, and cuts nothing', async () => {
    const nobody = 'Nobody this plan moves gets this email: they join "R8 Summer Ambassadors", and it only sends for joining "R8 Summer 2027 Ambassador" directly.';
    const report = {
      planId: 53,
      name: 'Live check r8',
      counts: { new: 1, changed: 0, removed: 0, existing: 0, dated: 0, changes: 1 },
      records: [{ kind: 'notification', key: 'welcome', name: 'Summer welcome', change: 'new', meta: [nobody] }],
      links: [],
      dated: [],
      stale: [],
      problems: [],
      warnings: [],
    };
    const h = signedIn([reply(200, report)]);
    const io = { ...h.io, stdoutTty: true, stderrTty: true, env: { ...h.io.env, TERM: 'xterm-256color' } };
    expect(await runCli(['plan', 'changes', '53'], io as never), h.err()).toBe(0);
    const plain = h.out().replace(/\u001b\[[0-9;]*m/g, '');
    const lines = plain.split('\n').filter((line) => line.trim() !== '');
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(80);
    expect(plain.replace(/\s+/g, ' ')).toContain(nobody);
    expect(lines.some((line) => line.startsWith('    Nobody this plan moves'))).toBe(true);
    expect(lines.some((line) => /^ {6}\S/.test(line))).toBe(true);

    // plan launch prints the same report before it asks, wrapped the same way (round 9).
    const launch = signedIn([reply(200, report), reply(200, plan({ id: 53, version: 3 }))]);
    expect(await runCli(['plan', 'launch', '53', '--dry-run'], { ...launch.io, stdoutTty: true, stderrTty: true, env: { ...launch.io.env, TERM: 'xterm-256color' } } as never), launch.err()).toBe(0);
    const shown = launch.out().replace(/\u001b\[[0-9;]*m/g, '');
    for (const line of shown.split('\n')) expect(line.length).toBeLessThanOrEqual(80);
    expect(shown.replace(/\s+/g, ' ')).toContain(nobody);
  });
});

// ayria/plans dcba95436e and the commits before it: the double-email warning, a changed email with a scope change and
// a drawn sample, and a simulation's run-at-launch steps. Fixtures follow PlanChangeReportTest and PlanSimulateFlowTest.
describe('three new server outputs read in full and wrapped (round 9)', () => {
  const TWICE =
    'Pia and Teo get this email twice: when this plan puts them in "Live bonus crew", and again when the enroller "Live crew to the bonus" adds them to "Live crew bonus". It sends on each join. ' +
    'To send it once, have "Live bonus crew" open "Live crew bonus" instead of adding them with the enroller "Live crew to the bonus". ' +
    'Or put them straight into "Live crew bonus" and drop "Live bonus crew", if it only feeds "Live crew members". ' +
    'Or give this email a scope that leaves out "Live crew bonus". That changes it for every program, so preview it first.';
  const REPORT = {
    planId: 42,
    name: 'Live crew',
    counts: { new: 1, changed: 1, removed: 0, existing: 1, dated: 0, changes: 2 },
    records: [
      { kind: 'program', key: 'bonus', name: 'Live crew bonus', change: 'new', meta: ['Pays 12% of each sale'] },
      { kind: 'notification', key: 'notification_901', name: 'You joined more', change: 'existing', url: '/notifications/901', meta: ['An email the organization already has, which this plan sets off', TWICE] },
      {
        kind: 'notification',
        key: 'checkIn',
        name: 'How is it going?',
        change: 'changed',
        url: '/notifications/77',
        fields: [
          { label: 'Scope', was: 'Every program, distributor and group', now: 'Programs: Live crew bonus' },
          { label: 'Subject', was: 'How is it going?', now: 'How is it going, {collaborator.nickname}?' },
        ],
        email: { subject: 'How is it going, Sam?', previewLine: 'Checking in.', text: 'Checking in.\n\n--\nSiren sent this email about your UAT Organization programs to you@example.com.', sampleTags: ['collaborator.nickname'] },
      },
    ],
    links: [],
    dated: [],
    stale: [],
    problems: [],
    warnings: [],
  };
  const tty = (h: ReturnType<typeof signedIn>) => ({ ...h.io, stdoutTty: true, stderrTty: true, env: { ...h.io.env, TERM: 'xterm-256color' } }) as never;
  const plainOf = (h: ReturnType<typeof signedIn>) => h.out().replace(/\u001b\[[0-9;]*m/g, '');
  const fits = (text: string) => {
    for (const line of text.split('\n')) expect(line.length).toBeLessThanOrEqual(80);
  };

  it('plan changes prints the warning, then each way to send it once on its own line, all wrapped', async () => {
    const h = signedIn([reply(200, REPORT)]);
    expect(await runCli(['plan', 'changes', '42'], tty(h)), h.err()).toBe(0);
    const out = plainOf(h);
    fits(out);
    const lines = out.split('\n');
    expect(lines.find((line) => line.startsWith('    Pia and Teo get this email twice:'))).toBeDefined();
    expect(lines.filter((line) => /^ {6}- (To send it once, |Or )/.test(line))).toHaveLength(3);
    expect(out.replace(/\s+- /g, ' ').replace(/\s+/g, ' ')).toContain(TWICE);
    // The changed email's fields, then the email as it will read.
    expect(out.replace(/\s+/g, ' ')).toContain('Scope Every program, distributor and group → Programs: Live crew bonus');
    expect(out.replace(/\s+/g, ' ')).toContain('Subject How is it going? → How is it going, {collaborator.nickname}?');
    expect(out).toContain('      Subject: How is it going, Sam?');
  });

  it('plan preview shows the changed fields and the warning in DETAILS, whole, and the changed email under Emails', async () => {
    const h = signedIn([reply(200, REPORT), reply(200, plan({ id: 42, version: 2 }))]);
    expect(await runCli(['plan', 'preview', '42'], tty(h)), h.err()).toBe(0);
    const out = plainOf(h);
    fits(out);
    expect(out).not.toContain('…');
    // DETAILS read down its column, line by line, holds every word of each record's details.
    const tables = out.split('\n');
    const details = tables
      .map((line, at) => ({ line, at }))
      .filter(({ line }) => line.startsWith('CHANGE'))
      .flatMap(({ line, at }) => {
        const start = line.indexOf('DETAILS');
        const body: string[] = [];
        for (let next = at + 1; next < tables.length && tables[next] !== ''; next++) body.push(tables[next]!.slice(start));
        return body;
      })
      .join(' ')
      .replace(/\s+/g, ' ');
    expect(details).toContain('Scope: Every program, distributor and group → Programs: Live crew bonus; Subject: How is it going? → How is it going, {collaborator.nickname}?');
    expect(details).toContain(TWICE);
    expect(out).toMatch(/How each email reads \(1\)\n {2}How is it going\?\n/);
    // Piped, DETAILS holds every word in one cell.
    const piped = signedIn([reply(200, REPORT), reply(200, plan({ id: 42, version: 2 }))]);
    expect(await piped.run(['plan', 'preview', '42']), piped.err()).toBe(0);
    expect(piped.out()).toContain(`Scope: Every program, distributor and group → Programs: Live crew bonus; Subject: How is it going? → How is it going, {collaborator.nickname}?`);
    expect(piped.out()).toContain(TWICE);
  });

  it('plan simulate prints each run-at-launch step, wrapped', async () => {
    const answer = {
      result: { applied: { enrollerRuns: [{ key: 'crewToStandard', name: 'January crew to Standard', moved: [545, 546], unchanged: 0, skipped: 0, failed: 0, problem: null }] }, ledgers: { obligations: [] } },
      simulation: {
        summary: 'The $100.00 sale would pay $12.00.',
        at: null,
        steps: [
          { key: 'crewToStandard', text: 'At launch, the enroller "January crew to Standard" puts Pia Lund in Standard partner.' },
          { key: 'crewToStandard', text: 'At launch, the enroller "January crew to Standard" puts Teo Marsh in Standard partner.' },
          { key: 'sale', text: 'Pia Lund refers a $100.00 sale, and Standard partner pays her 12% of it, $12.00, which waits for an admin to approve it.' },
        ],
        notes: [],
      },
    };
    const doc = { version: 1, name: 'January comeback', programs: { standard: { targetId: 2 } }, collaborators: { pia: { email: 'pia.simulated@example.test' } } };
    const h = signedIn([reply(200, plan({ id: 88, version: 1, document: doc })), reply(200, answer)]);
    h.write('scenario.json', JSON.stringify({ actions: [{ type: 'site_visited', as: 'visit', payload: { collaborator: 'pia' } }] }));
    expect(await runCli(['plan', 'simulate', '88', 'scenario.json'], tty(h)), h.err()).toBe(0);
    const out = plainOf(h);
    fits(out);
    const words = out.replace(/\s+/g, ' ');
    expect(words).toContain(' At launch, the enroller "January crew to Standard" puts Pia Lund in Standard partner. At launch, the enroller "January crew to Standard" puts Teo Marsh in Standard partner. ');
    expect(words).toContain('which waits for an admin to approve it.');
    expect(out.split('\n').filter((line) => line.startsWith('  At launch,'))).toHaveLength(2);
  });
});

// Round 10: an agent looked for `siren collaborator-groups members`, which the API serves and the tool didn't.
describe('siren collaborator-groups members', () => {
  const members = [
    { id: 352, groupId: 73, collaboratorId: 531 },
    { id: 353, groupId: 73, collaboratorId: 532 },
  ];
  const people = [
    { id: 531, fullName: 'Priya Nair', email: 'priya@example.com', status: 'active' },
    { id: 532, fullName: 'Tom Okafor', email: 'tom@example.com', status: 'active' },
  ];

  it('lists each member by collaborator id, name and email, and --ids prints the collaborator ids', async () => {
    const h = signedIn([reply(200, members), reply(200, people)]);
    expect(await h.run(['collaborator-groups', 'members', '73']), h.err()).toBe(0);
    expect(h.out().split('\n')).toEqual(['ID\tNAME\tEMAIL\tSTATUS', '531\tPriya Nair\tpriya@example.com\tactive', '532\tTom Okafor\ttom@example.com\tactive', '']);
    expect(h.paths()).toEqual(['GET /collaborator-groups/73/members', 'GET /collaborators']);
    const ids = signedIn([reply(200, members)]);
    expect(await ids.run(['collaborator-groups', 'members', '73', '--ids']), ids.err()).toBe(0);
    expect(ids.out()).toBe('531\n532\n');
  });

  it('tells an empty group from one Siren does not have', async () => {
    const empty = signedIn([reply(200, []), reply(200, { id: 74, name: 'Empty' })]);
    expect(await empty.run(['collaborator-groups', 'members', '74']), empty.err()).toBe(0);
    expect(empty.out()).toBe('Nobody is in collaborator group 74.\n');
    const missing = signedIn([reply(200, []), reply(404, { code: 'not_found', message: 'Not found.' })]);
    expect(await missing.run(['collaborator-groups', 'members', '99999', '--json'])).toBe(1);
    expect(JSON.parse(missing.err())).toMatchObject({ error: { code: 'not_found', message: 'Siren has no collaborator group 99999.', context: { command: 'siren collaborator-groups list' } } });
  });

  it('is listed in the resource help, and a near miss offers it', async () => {
    const h = signedIn([]);
    expect(await h.run(['collaborator-groups'])).toBe(0);
    expect(h.out()).toContain('siren collaborator-groups members <id>   GET /collaborator-groups/{id}/members');
    const typo = signedIn([]);
    expect(await typo.run(['collaborator-groups', 'member', '73'])).toBe(2);
    expect(typo.err()).toContain('Did you mean siren collaborator-groups members?');
  });
});

// Round 10: plan 94 held a program and two people, and plan create still offered the catalog merge first.
describe('what a saved plan offers next', () => {
  it('offers a ready-made recipe only to an empty plan, and leads a plan with records with its changes and a sale', async () => {
    const empty = signedIn([reply(201, plan({ id: 95, version: 1, document: { version: 1, name: 'Empty' } }))]);
    expect(await empty.run(['plan', 'create', '--name', 'Empty']), empty.err()).toBe(0);
    expect(empty.out() + empty.err()).toMatch(/siren plan merge 95 --catalog basic-affiliate-program[\s\S]*siren plan changes 95/);

    const document = { version: 1, name: 'Crew', programs: { bonus: { name: 'Crew bonus' } }, collaborators: { pia: { email: 'pia@example.test' } } };
    const full = signedIn([reply(201, plan({ id: 96, version: 1, document }))]);
    full.write('crew.json', JSON.stringify(document));
    expect(await full.run(['plan', 'create', 'crew.json']), full.err()).toBe(0);
    expect(full.out() + full.err()).not.toContain('--catalog');
    expect(full.out() + full.err()).toMatch(/siren plan changes 96[\s\S]*siren plan simulate 96 --referred-by pia --line "sku=TEE qty=1 price=8000"/);

    // A plan whose records pay no one, such as an undo plan, leads with its changes alone.
    const undo = { version: 1, name: 'Undo', collaborators: { pia: { targetId: 5, remove: true } } };
    const update = signedIn([reply(200, plan({ id: 97, version: 2, document: undo }))]);
    update.write('undo.json', JSON.stringify(undo));
    expect(await update.run(['plan', 'update', '97', 'undo.json']), update.err()).toBe(0);
    expect(update.out() + update.err()).toContain('siren plan changes 97');
    expect(update.out() + update.err()).not.toMatch(/--catalog|plan simulate/);
  });
});

// ayria/plans 04fd2b7b91 (bb1c7c877e, 1f893345fb): people results carry id and name, Made lists only added people, a
// join into a record the import made has `made: true` and a key, and a removal may carry notes.
describe('an import read names updated people and joins into what it made (round 11)', () => {
  it('prints Updated with the trash it took someone out of, and Joined for a group it made, by name', async () => {
    const job = importDetail({
      created: { collaboratorGroups: [{ key: 'vip', id: 97, name: 'VIP Circle' }], collaborators: [{ key: 'mira', id: 555, name: 'Mira Lane' }] },
      collaboratorResults: [
        { key: 'mira', email: 'mira@example.com', outcome: 'added', reason: null, notes: [], emailed: null, id: 555, name: 'Mira Lane' },
        { key: 'tobi', email: 'tobi@example.com', outcome: 'updated', reason: null, notes: [], emailed: null, gained: { groupIds: [97], statusBefore: 'deleted' }, id: 556, name: 'Tobi Reyes' },
        { key: 'ana', email: 'ana@example.com', outcome: 'updated', reason: null, notes: [], emailed: null, gained: { statusBefore: 'pending' }, id: 557, name: 'Ana Ortiz' },
        // A person the launch wrote nothing to reads apart from the updated (e597b8e175).
        { key: 'ivy', email: 'ivy@example.com', outcome: 'updated', changed: false, reason: null, notes: [], emailed: null, gained: { before: [] }, id: 559, name: 'Ivy Same' },
      ],
      collaboratorSummary: { added: 1, updated: 3, skipped: 0, failed: 0, emailed: 0 },
      linkResults: [
        { stanza: 'collaboratorGroups', key: 'vip', name: 'VIP Circle', made: true, field: 'bindings', outcome: 'added', added: ['mira', 'tobi'] },
        { stanza: 'collaboratorGroups', key: 'crew', made: true, field: 'bindings', outcome: 'added', added: ['ana', 'zed'], addedRecords: [{ key: 'zed', id: 558, name: 'Zed Park' }] },
      ],
      tally: { made: 2, changed: 2, removed: 0 },
    });
    const h = signedIn([reply(200, job)]);
    expect(await h.run(['recipes', 'status', 'job7f3a']), h.err()).toBe(0);
    const out = h.out();
    expect(out).toMatch(/Made +group 97 · VIP Circle\n +person 555 · Mira Lane\n/);
    expect(out).toMatch(/Updated +person 556 · Tobi Reyes, out of the trash\n +person 557 · Ana Ortiz, was pending\n +Unchanged +person 559 · Ivy Same, already as the import has them\n/);
    expect(out).toMatch(/People +1 added, 2 updated, 1 unchanged, 0 skipped, 0 failed/);
    expect(out).toMatch(/Joined +Mira Lane joined VIP Circle\n +Tobi Reyes joined VIP Circle\n +Ana Ortiz joined group crew\n +Zed Park joined group crew\n/);
    expect(out).toContain('Records     Made 2 · Changed 2 · Removed 0');
    // The joins name records the import made, so the tool reads nothing more from Siren.
    expect(h.paths()).toEqual(['GET /recipes/imports/job7f3a']);
  });

  it('prints a removed person with the notes Siren gives, under Removed', async () => {
    const job = importDetail({
      created: {},
      removed: [{ kind: 'collaborator', id: 556, name: 'Tobi Reyes' }],
      collaboratorResults: [{ key: 'tobi', email: 'tobi@example.com', outcome: 'removed', reason: null, notes: ['Took them out of VIP Circle before the trash.'], emailed: null, id: 556, name: 'Tobi Reyes' }],
      collaboratorSummary: { added: 0, updated: 0, skipped: 0, failed: 0, emailed: 0 },
      tally: { made: 0, changed: 0, removed: 1 },
    });
    const h = signedIn([reply(200, job)]);
    expect(await h.run(['recipes', 'status', 'job7f3a']), h.err()).toBe(0);
    expect(h.out()).toMatch(/Removed +person 556 · Tobi Reyes\n +Tobi Reyes: Took them out of VIP Circle before the trash\.\n/);
  });
  it('prints Left for each place someone left, by the name Siren gives or reads, without the note saying it again', async () => {
    const job = importDetail({
      created: {},
      removed: [{ kind: 'collaborator', id: 556, name: 'Rhea Vance' }],
      collaboratorResults: [
        { key: 'rhea', email: 'rhea@example.com', outcome: 'removed', reason: null, notes: ['Left the program "Standard Affiliate".', 'Went back to the trash.'], emailed: null, id: 556, name: 'Rhea Vance' },
        { key: 'ana', email: 'ana@example.com', outcome: 'updated', reason: null, notes: ['Left the collaborator group "Crew".'], emailed: null, gained: {}, id: 557, name: 'Ana Ortiz' },
      ],
      collaboratorSummary: { added: 0, updated: 1, skipped: 0, failed: 0, emailed: 0 },
      linkResults: [
        { stanza: 'programs', key: 'standard', id: 4, targetId: 4, name: 'Standard Affiliate', field: 'removeBindings', outcome: 'removed', added: ['rhea'], addedRecords: [{ key: 'rhea', id: 556, name: 'Rhea Vance' }] },
        { stanza: 'collaboratorGroups', key: 'collaboratorGroup_9', targetId: 9, field: 'removeBindings', outcome: 'removed', added: ['ana'] },
      ],
      tally: { made: 0, changed: 3, removed: 1 },
    });
    const h = signedIn([reply(200, job), reply(200, { id: 9, name: 'Crew' })]);
    expect(await h.run(['recipes', 'status', 'job7f3a']), h.err()).toBe(0);
    const out = h.out();
    expect(out).toMatch(/Left +Rhea Vance left Standard Affiliate\n +Ana Ortiz left Crew\n/);
    expect(out).not.toContain('Joined');
    expect(out).toMatch(/Removed +person 556 · Rhea Vance\n +Rhea Vance: Went back to the trash\.\n/);
    expect(out).not.toContain('Left the program');
    // Only the group Siren named by id alone needs a read.
    expect(h.paths()).toEqual(['GET /recipes/imports/job7f3a', 'GET /collaborator-groups/9']);
  });

  it('says when an update leaves someone in the trash, or changes their status, from the status Siren gives after (round 14)', async () => {
    // Plan 128 merged person 570, in the trash, into Standard Affiliate, and its import read only "Updated person 570 · R11 Uma Waiting".
    const job = importDetail({
      created: {},
      collaboratorResults: [
        { key: 'uma', email: 'uma@example.com', outcome: 'updated', reason: null, notes: ["Still in the trash, so the places and coupons this gave them won't earn until someone restores them."], emailed: null, gained: { programIds: [11] }, id: 570, name: 'R11 Uma Waiting', status: 'deleted' },
        { key: 'vic', email: 'vic@example.com', outcome: 'updated', reason: null, notes: [], emailed: null, gained: {}, id: 571, name: 'Vic Lane', status: 'deleted' },
        { key: 'tess', email: 'tess@example.com', outcome: 'updated', reason: null, notes: [], emailed: null, gained: { statusBefore: 'deleted' }, id: 569, name: 'R14 Tess Renamed', status: 'active' },
        { key: 'ana', email: 'ana@example.com', outcome: 'updated', reason: null, notes: [], emailed: null, gained: { statusBefore: 'active' }, id: 557, name: 'Ana Ortiz', status: 'pending' },
        { key: 'zed', email: 'zed@example.com', outcome: 'updated', reason: null, notes: [], emailed: null, gained: { statusBefore: 'pending' }, id: 558, name: 'Zed Park', status: 'pending' },
      ],
      collaboratorSummary: { added: 0, updated: 5, skipped: 0, failed: 0, emailed: 0 },
      tally: { made: 0, changed: 5, removed: 0 },
    });
    const h = signedIn([reply(200, job)]);
    expect(await h.run(['recipes', 'status', 'job7f3a']), h.err()).toBe(0);
    expect(h.out()).toMatch(
      /Updated +person 570 · R11 Uma Waiting, stays in the trash, so what this gave them won't earn\n +person 571 · Vic Lane, stays in the trash\n +person 569 · R14 Tess Renamed, out of the trash\n +person 557 · Ana Ortiz, was active, now pending\n +person 558 · Zed Park, was pending\n/,
    );
  });

  it('prints joins before leaves when an import does both', async () => {
    const job = importDetail({
      created: { programs: [{ key: 'gold', id: 12, name: 'Gold' }] },
      collaboratorResults: [{ key: 'ana', email: 'ana@example.com', outcome: 'updated', reason: null, notes: [], emailed: null, gained: {}, id: 557, name: 'Ana Ortiz' }],
      collaboratorSummary: { added: 0, updated: 1, skipped: 0, failed: 0, emailed: 0 },
      linkResults: [
        { stanza: 'programs', key: 'standard', targetId: 4, name: 'Standard Affiliate', field: 'removeBindings', outcome: 'removed', added: ['ana'] },
        { stanza: 'programs', key: 'gold', made: true, field: 'bindings', outcome: 'added', added: ['ana'] },
      ],
      tally: { made: 1, changed: 2, removed: 0 },
    });
    const h = signedIn([reply(200, job)]);
    expect(await h.run(['recipes', 'status', 'job7f3a']), h.err()).toBe(0);
    expect(h.out()).toMatch(/Joined +Ana Ortiz joined Gold\n +Left +Ana Ortiz left Standard Affiliate\n/);
  });
});
