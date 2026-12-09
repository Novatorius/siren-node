import { describe, expect, it } from 'vitest';
import { MISSING_LINK_CHANGES, REVIVE_WELCOME_CHANGES, TRASHED_PROGRAM_CHANGES } from './plan-preview-fixtures';
import { SANDBOX_BASE_URL } from '../src/http';
import { changeLines, typedAnswer } from '../src/cli/commands/plans';
import { harness, session } from './cli-fakes';
import { reply } from './http-fakes';
import { CHANGES, CLASH_QUESTION, LAUNCHED, PLAN_CHANGED, PLAN_RECIPE, RECORD_QUESTION, SIMULATION, needsInput, plan, summary } from './plans-fixtures';
import { importDetail } from './recipes-fixtures';

/*
 * `siren plan`, on the /plans routes of Siren's ayria/plans branch. The
 * commands and their words mirror `wp siren plan` in the WordPress plugin
 * (lib/Cli/Service/Commands on ayria/plans-wp): merge exits 2 when it needs
 * answers it can't ask for, and changes prints PlanChangeText's lines.
 */

const UTC = { env: { TZ: 'UTC' } };
const signedIn = (replies: Parameters<typeof harness>[0], options: Parameters<typeof harness>[1] = {}) => {
  const h = harness(replies, { ...UTC, ...options });
  h.signedIn();
  return h;
};
const bodyAt = (h: ReturnType<typeof harness>, at: number) => JSON.parse(String(h.http.requests[at]!.body)) as Record<string, unknown>;
const recipe = { version: '1.0.0', programs: { vip: { name: 'VIP partners', status: 'active' } } };

describe('siren plan list, get and create', () => {
  it('lists each plan with its id, name and version', async () => {
    const h = signedIn([reply(200, [summary(), summary({ id: 8, name: 'Holiday', version: 1 })])]);
    expect(await h.run(['plan', 'list']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['GET /plans']);
    expect(h.out().split('\n').slice(0, 3)).toEqual(['ID\tNAME\tVERSION\tSAVED', '7\tSpring partners\t2\t2026-12-07T10:05:00+00:00', '8\tHoliday\t1\t2026-12-07T10:05:00+00:00']);
    expect(h.err()).toContain('siren plan changes 7');
  });

  it('says when there are no plans, and how to save one', async () => {
    const h = signedIn([reply(200, [])]);
    expect(await h.run(['plan', 'list']), h.err()).toBe(0);
    expect(h.err()).toContain('No plans in');
    expect(h.err()).toContain('siren plan create --name');
  });

  it('shows one plan with what its recipe holds, and the whole plan with --json', async () => {
    const h = signedIn([reply(200, plan())]);
    expect(await h.run(['plan', 'get', '7']), h.err()).toBe(0);
    expect(h.out()).toContain('Plan 7: Spring partners');
    expect(h.out()).toMatch(/Version\s+2/);
    expect(h.out()).toMatch(/programs\s+1/);
    const json = signedIn([reply(200, plan())]);
    expect(await json.run(['plan', 'get', '7', '--json']), json.err()).toBe(0);
    expect(JSON.parse(json.out())).toEqual(plan());
  });

  it("names the fix for a plan that doesn't exist", async () => {
    const h = signedIn([reply(404, { error: "This plan doesn't exist." })]);
    expect(await h.run(['plan', 'get', '9'])).toBe(1);
    expect(h.err()).toContain('There is no plan 9.');
    expect(h.err()).toContain('siren plan list');
  });

  it('saves a plan from a recipe file, and needs --name', async () => {
    const h = signedIn([reply(201, plan({ version: 1 }))]);
    h.write('vip.json', JSON.stringify(recipe));
    expect(await h.run(['plan', 'create', 'vip.json', '--name', 'Spring partners']), h.err()).toBe(0);
    expect(bodyAt(h, 0)).toEqual({ name: 'Spring partners', description: '', document: recipe });
    expect(h.out()).toContain('Saved plan 7');
    expect(h.out()).toContain('Nothing else changes until you launch it.');
    const nameless = signedIn([]);
    expect(await nameless.run(['plan', 'create'])).toBe(2);
    expect(nameless.err()).toContain('--name');
  });

  // Sample plan build, 2026-12-07: `siren plan create merge-base.json` refused for want of --name though the recipe had one.
  it("names the plan from the recipe's own name and description when --name and --description are left out", async () => {
    const named = { ...recipe, name: 'Merge base', description: 'The base the samples merge into.' };
    const h = signedIn([reply(201, plan({ version: 1 })), reply(201, plan({ version: 1 }))]);
    h.write('merge-base.json', JSON.stringify(named));
    expect(await h.run(['plan', 'create', 'merge-base.json']), h.err()).toBe(0);
    expect(bodyAt(h, 0)).toMatchObject({ name: 'Merge base', description: 'The base the samples merge into.', document: named });
    expect(await h.run(['plan', 'create', 'merge-base.json', '--name', 'Spring partners', '--description', 'Ours']), h.err()).toBe(0);
    expect(bodyAt(h, 1)).toMatchObject({ name: 'Spring partners', description: 'Ours' });

    const bare = signedIn([]);
    bare.write('vip.json', JSON.stringify(recipe));
    expect(await bare.run(['plan', 'create', 'vip.json'])).toBe(2);
    expect(bare.err()).toContain('since the recipe has no "name" of its own');
    expect(bare.paths()).toEqual([]);
  });

  it("names each problem Siren finds in a plan, which it sends as a map of field to message", async () => {
    const h = signedIn([reply(422, { error: { message: 'Plan validation failed.', code: 'plan_invalid', context: { problems: { description: 'Send a plan description of no more than 4000 characters.' } } } })]);
    expect(await h.run(['plan', 'create', '--name', 'x'])).toBe(1);
    expect(h.err()).toContain('The plan has a problem.');
    expect(h.err()).toContain('description: Send a plan description of no more than 4000 characters.');
  });

  it('prints every problem Siren finds in a recipe, two at one path among them, and counts the lines it prints', async () => {
    // The errors PR 1300 sent for plan-tiny.json in UAT round 1, verbatim.
    const errors = [
      { path: 'programs.launchcheck', message: 'The required properties (["description","incentiveResolverType"]) are missing' },
      { path: 'programs.launchcheck.engagementTypes.0', message: 'The required properties (["type"]) are missing' },
      { path: 'programs.launchcheck.engagementTypes.0', message: 'Additional object properties are not allowed: ["engagementType"]' },
    ];
    const h = signedIn([reply(422, { error: { message: 'Recipe validation failed.', context: { type: 'RECIPE_VALIDATION_FAILED', errors } } })]);
    h.write('tiny.json', JSON.stringify({ version: 1, name: 'x', description: 'y', programs: { launchcheck: { name: 'x', engagementTypes: [{ engagementType: 'referredSiteVisit' }] } } }));
    expect(await h.run(['plan', 'create', 'tiny.json', '--name', 'x'])).toBe(1);
    const lines = h.err().trim().split('\n');
    expect(lines[0]).toContain('tiny.json has 3 problems.');
    expect(lines.slice(1)).toEqual(['programs.launchcheck: launchcheck needs description and incentiveResolverType.', 'programs.launchcheck.engagementTypes.0: 0 needs type.', 'programs.launchcheck.engagementTypes.0: 0 takes no engagementType.']);
  });

  // UAT round 3: a plan only stages changes, so create, update and merge need no --live. Launch and delete still do.
  it('saves, updates and merges a plan on a live organization without --live, and still asks for it to launch or delete one', async () => {
    const live = (replies: Parameters<typeof harness>[0]) => {
      const h = harness(replies, { ...UTC, edition: 'production' });
      h.signedIn({ [SANDBOX_BASE_URL]: session({ edition: 'production', baseUrl: SANDBOX_BASE_URL }) });
      return h;
    };
    const create = live([reply(201, plan({ version: 1 }))]);
    expect(await create.run(['plan', 'create', '--name', 'x']), create.err()).toBe(0);
    expect(create.paths()).toEqual(['POST /plans']);
    const update = live([reply(200, plan()), reply(200, plan({ version: 3, name: 'y' }))]);
    expect(await update.run(['plan', 'update', '7', '--name', 'y']), update.err()).toBe(0);
    expect(update.paths()).toContain('PUT /plans/7');
    // A dry run sends nothing, so it needs no --live (round 4, Source 18169).
    const dry = live([reply(200, REVIVE_WELCOME_CHANGES), reply(200, plan({ id: 160, version: 1 }))]);
    expect(await dry.run(['plan', 'launch', '160', '--dry-run']), dry.err()).toBe(0);
    expect(dry.paths()).toEqual(['GET /plans/160/changes', 'GET /plans/160']);
    expect(dry.out()).toContain('Emails: 6, to 2 people.');
    for (const argv of [['plan', 'launch', '7', '--yes'], ['plan', 'delete', '7', '--yes']]) {
      const h = live([]);
      expect(await h.run(argv)).toBe(1);
      expect(h.err()).toContain('--live');
      expect(h.paths()).toEqual([]);
    }
  });
});

// Test agents, 2026-12-07: every delete reads the same, so plan delete takes --confirm <id> as the record deletes do.
describe('siren plan delete --confirm', () => {
  it('deletes with the id again, and sends nothing with a wrong one', async () => {
    const h = signedIn([reply(200, plan()), reply(204)]);
    expect(await h.run(['plan', 'delete', '7', '--confirm', '7']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['GET /plans/7', 'DELETE /plans/7']);
    const wrong = signedIn([reply(200, plan())]);
    expect(await wrong.run(['plan', 'delete', '7', '--confirm', '8'])).toBe(1);
    expect(wrong.err()).toContain('Nothing was deleted.');
    expect(wrong.paths()).toEqual(['GET /plans/7']);
  });
});

describe('siren plan update', () => {
  it("sends the plan's version now when --version is left out", async () => {
    const h = signedIn([reply(200, plan()), reply(200, plan({ version: 3, name: 'Renamed' }))]);
    expect(await h.run(['plan', 'update', '7', '--name', 'Renamed']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['GET /plans/7', 'PUT /plans/7']);
    expect(bodyAt(h, 1)).toEqual({ version: 2, name: 'Renamed' });
    expect(h.out()).toContain('It is now at version 3.');
  });

  it('says the plan changed when --version is stale, and names its version now in the line that sends it again', async () => {
    // UAT round 1 on PR 1300: the refusal offered the same stale --version 1 back.
    const h = signedIn([reply(409, PLAN_CHANGED), reply(200, plan({ version: 5 }))]);
    expect(await h.run(['plan', 'update', '7', '--name', 'x', '--version', '1'])).toBe(1);
    expect(h.paths()).toEqual(['PUT /plans/7', 'GET /plans/7']);
    expect(h.err()).toContain('Plan 7 changed since you read it. It is at version 5 now.');
    expect(h.err()).toContain('siren plan update 7 --name x --version 5');
    expect(h.err()).not.toContain('--version 1');
  });

  it('puts <version> in the line when Siren cannot say the version now', async () => {
    const h = signedIn([reply(409, PLAN_CHANGED), reply(500, { error: 'down' })]);
    expect(await h.run(['plan', 'update', '7', '--name', 'x', '--version', '1'])).toBe(1);
    expect(h.err()).toContain('siren plan get 7');
    expect(h.err()).toContain('--version <version>');
    expect(h.err()).not.toContain('--version 1');
  });
});

describe('siren plan merge', () => {
  it('merges a catalog recipe by its slug', async () => {
    const catalog = { recipes: [{ id: 2117, title: 'Basic Affiliate Program', slug: 'basic-affiliate-program', description: 'Pays a partner.', fits: true, payload: JSON.stringify(recipe) }] };
    const h = signedIn([reply(200, catalog), reply(200, plan({ version: 3 }))]);
    expect(await h.run(['plan', 'merge', '7', '--catalog', 'basic-affiliate-program', '--version', '2']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['GET /recipes/catalog', 'POST /plans/7/merge']);
    expect(bodyAt(h, 1)).toEqual({ version: 2, recipe });
    expect(h.out()).toContain('Merged Basic Affiliate Program into plan 7. It is now at version 3.');
  });

  it('prints the questions and the --answer flags, and exits 2, with no terminal', async () => {
    const h = signedIn([reply(422, needsInput([CLASH_QUESTION, RECORD_QUESTION]))]);
    h.write('vip.json', JSON.stringify(recipe));
    expect(await h.run(['plan', 'merge', '7', 'vip.json', '--version', '2'])).toBe(2);
    const out = h.out();
    expect(out).toContain('Siren needs 2 answers before it can merge this recipe. Nothing was merged.');
    expect(out).toContain('Question 1 of 2: The recipe and the plan both make a program named Partners.');
    expect(out).toContain("    keep     Keep the plan's");
    expect(out).toContain('--answer clash.programs.partners=keep');
    expect(out).toContain('Question 2 of 2: Which store does the program count sales from?');
    expect(out).toContain('Answer with the id of a property, a whole number.');
    expect(out).toContain("--answer 'variables.store=<value>'");
  });

  it('prints needsInput, the questions and the flags as JSON with --json, and exits 2', async () => {
    const h = signedIn([reply(422, needsInput([CLASH_QUESTION]))]);
    h.write('vip.json', JSON.stringify(recipe));
    expect(await h.run(['plan', 'merge', '7', 'vip.json', '--version', '2', '--json'])).toBe(2);
    const answer = JSON.parse(h.out());
    expect(answer.needsInput).toBe(true);
    expect(answer.questions).toEqual([CLASH_QUESTION]);
    expect(answer.answerFlags['clash.programs.partners']).toEqual(['--answer clash.programs.partners=keep', '--answer clash.programs.partners=replace', '--answer clash.programs.partners=both']);
  });

  it('sends --answer as its text looks first, then typed by what the question takes', async () => {
    const text = { key: 'names.program', kind: 'text', label: "The program's name", path: 'programs.vip.name' };
    const h = signedIn([reply(422, needsInput([text])), reply(200, plan({ version: 3 }))]);
    h.write('vip.json', JSON.stringify(recipe));
    expect(await h.run(['plan', 'merge', '7', 'vip.json', '--version', '2', '--answer', 'names.program=2027', '--answer', 'variables.store=12']), h.err()).toBe(0);
    expect(bodyAt(h, 0).answers).toEqual({ 'names.program': 2027, 'variables.store': 12 });
    // Siren asked for text, so the second send carries the name as text.
    expect(bodyAt(h, 1).answers).toEqual({ 'names.program': '2027', 'variables.store': 12 });
    expect(h.out()).toContain('It is now at version 3.');
  });

  it('asks each question in turn at a terminal, then sends the merge again with the answers', async () => {
    const h = signedIn([reply(422, needsInput([CLASH_QUESTION, RECORD_QUESTION])), reply(200, plan({ version: 3 }))], { interactive: true, typed: ['replace', '12'] });
    h.write('vip.json', JSON.stringify(recipe));
    expect(await h.run(['plan', 'merge', '7', 'vip.json', '--version', '2']), h.err()).toBe(0);
    expect(h.prompts).toEqual(['Your answer: ', 'Your answer: ']);
    expect(h.err()).toContain('Question 1 of 2');
    expect(bodyAt(h, 1).answers).toEqual({ 'clash.programs.partners': 'replace', 'variables.store': 12 });
  });

  it('names the version now when a merge was sent at a stale one, keeping the answers', async () => {
    const h = signedIn([reply(409, PLAN_CHANGED), reply(200, plan({ version: 4 }))]);
    h.write('vip.json', JSON.stringify(recipe));
    expect(await h.run(['plan', 'merge', '9', 'vip.json', '--version', '1', '--answer', 'clash.programs.partners=rename'])).toBe(1);
    expect(h.err()).toContain('Plan 9 changed since you read it. It is at version 4 now.');
    expect(h.err()).toContain('siren plan merge 9 vip.json --version 4 --answer clash.programs.partners=rename');
  });

  it('says when the merged plan holds two records of one name, as a clash answered rename leaves it', async () => {
    const twins = { ...PLAN_RECIPE, programs: { affiliate: { name: 'Collaborator Referral Program' }, 'affiliate-2': { name: 'Collaborator Referral Program' } } };
    const h = signedIn([reply(200, plan({ version: 3, document: twins }))]);
    h.write('vip.json', JSON.stringify(recipe));
    expect(await h.run(['plan', 'merge', '9', 'vip.json', '--version', '2', '--answer', 'clash.programs.affiliate=rename']), h.err()).toBe(0);
    expect(h.out()).toContain('programs affiliate and affiliate-2 are both named "Collaborator Referral Program".');
  });

  it('needs a recipe, and only one of a file and --catalog', async () => {
    const h = signedIn([]);
    expect(await h.run(['plan', 'merge', '7'])).toBe(2);
    expect(h.err()).toContain('--catalog <slug>');
    h.write('vip.json', JSON.stringify(recipe));
    expect(await h.run(['plan', 'merge', '7', 'vip.json', '--catalog', 'x'])).toBe(2);
    expect(h.paths()).toEqual([]);
  });

  it('keeps --version as the plan version, and siren --version as the tool version', async () => {
    const h = harness([]);
    expect(await h.run(['--version'])).toBe(0);
    expect(h.out()).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe('siren plan changes', () => {
  // Round 4 (Source 18169): the report showed one email and the launch sent six. The forecast names every one first.
  it('lists every email launching sends, each once with whom it goes to, right after the counts', async () => {
    const h = signedIn([reply(200, REVIVE_WELCOME_CHANGES)]);
    expect(await h.run(['plan', 'changes', '160']), h.err()).toBe(0);
    expect(h.out()).toContain(
      [
        'Records: 1 new, 3 changed.',
        'Emails: 6, to 2 people. 2 of them go only if they still need a payout method.',
        '  "Standard Affiliate: welcome" (this plan), when they join "Standard Affiliate":',
        '    R13 Vera Waiting <r13.vera.waiting@example.com>',
        '    R14 Wren Waiting <r14.wren.waiting@example.com>',
        '  "You joined more at UAT Organization" (built in, rule 5), when they join "Standard Affiliate":',
        '    R13 Vera Waiting <r13.vera.waiting@example.com>',
        '    R14 Wren Waiting <r14.wren.waiting@example.com>',
        '  "Set up Stripe to get paid by UAT Organization" (built in, rule 9), when they join "Standard Affiliate", if they still need a payout method:',
      ].join('\n'),
    );
  });

  it('says no email goes when the forecast is empty, and says nothing of emails for a Siren without one', async () => {
    const none = signedIn([reply(200, { ...REVIVE_WELCOME_CHANGES, emails: { count: 0, people: 0, summary: 'None. Launching this plan emails nobody.', items: [], byEmail: [] } })]);
    expect(await none.run(['plan', 'changes', '160']), none.err()).toBe(0);
    expect(none.out()).toContain('Records: 1 new, 3 changed.\nEmails: none. Launching this plan emails nobody.\n');
    const older = signedIn([reply(200, { ...REVIVE_WELCOME_CHANGES, emails: undefined })]);
    expect(await older.run(['plan', 'changes', '160']), older.err()).toBe(0);
    expect(older.out()).not.toContain('Emails:');
  });

  it('names a record in the trash apart from a missing one, with its id, and prints a skipped link as Siren words it', async () => {
    const trashed = signedIn([reply(200, TRASHED_PROGRAM_CHANGES)]);
    expect(await trashed.run(['plan', 'changes', '144']), trashed.err()).toBe(0);
    expect(trashed.out()).toContain('Records: 1 in the trash.\nNames the program "Live crew bonus two" in the trash, id 154\n');
    expect(trashed.out()).not.toContain('missing');
    const missing = signedIn([reply(200, MISSING_LINK_CHANGES)]);
    expect(await missing.run(['plan', 'changes', '145']), missing.err()).toBe(0);
    expect(missing.out()).toContain('Records: 1 already there, 1 not in Siren.');
    // The id is in the name already, so it isn't said twice.
    expect(missing.out()).toContain('Names a missing program "Program 99999"\n');
    expect(missing.out()).toContain('How the records connect:\n  "R11 Tess Waiting" would earn from "Program 99999", but it isn\'t in Siren, so launch skips it\n');
    expect(missing.out() + missing.err()).toContain('Nothing to launch, since launching it changes nothing.');
  });

  it('says there is nothing to launch for a plan that changes nothing, and points at delete', async () => {
    // Live check of 55f791ad52 (Source 18161): an empty plan closed with "siren plan launch ... makes these changes".
    const kept = { ...CHANGES, counts: { existing: 1 }, records: [{ kind: 'program', key: 'standard', name: 'Standard Affiliate', liveName: 'Standard Affiliate', change: 'existing', meta: [] }], links: [], dated: [], warnings: [] };
    const h = signedIn([reply(200, kept)]);
    expect(await h.run(['plan', 'changes', '7']), h.err()).toBe(0);
    expect(h.out() + h.err()).toContain('Nothing to launch, since launching it changes nothing. siren plan delete 7 removes the plan.');
    expect(h.out() + h.err()).not.toContain('plan launch');
    // A plan that names no records yet is a draft to build up, so it offers a recipe too.
    const fresh = signedIn([reply(200, { ...CHANGES, counts: {}, records: [], links: [], dated: [], warnings: [] })]);
    expect(await fresh.run(['plan', 'changes', '7']), fresh.err()).toBe(0);
    expect(fresh.out() + fresh.err()).toContain('Nothing to launch yet. siren plan merge 7 --catalog basic-affiliate-program adds a ready-made recipe to it, or siren plan delete 7 removes it.');
    expect(fresh.out() + fresh.err()).not.toContain('plan launch');
  });

  it('prints each record and what launching does to it, in words', async () => {
    const h = signedIn([reply(200, CHANGES)]);
    expect(await h.run(['plan', 'changes', '7']), h.err()).toBe(0);
    expect(h.out()).toBe(
      [
        'Plan 7: Spring partners',
        'Records: 2 new, 1 changed, 1 on a date.',
        'Makes program "Partners"',
        '    Pays 10% of each referred sale.',
        'Makes collaborator "Maya Lin"',
        'Changes program group "Every program", called "All programs" in the plan (https://app.example/program-groups/4)',
        '    Programs   1 → 2',
        'Happens on a date:',
        '  2027-01-01 00:00 UTC, "Partners": Switches on.',
        'How the records connect:',
        '  "Maya Lin" joins "Partners"',
        'Notices:',
        '  partners: Nobody else is in this program yet.',
        '',
      ].join('\n'),
    );
    expect(h.err()).toContain('siren plan launch 7');
  });

  it('names a record the organization lacks as missing, never as already there, with what stops the launch', async () => {
    // Plan 12 named a notification rule on a site without notifications and printed "Records: 1 already there" (2026-12-08).
    const why = "This site has no notifications, so the recipe can't name one.";
    const report = {
      ...CHANGES,
      counts: { new: 0, changed: 0, removed: 0, existing: 0, missing: 1, dated: 0, changes: 0 },
      records: [{ kind: 'notification', key: 'welcome', name: 'Notification rule 7', liveName: 'Notification rule 7', change: 'missing', meta: [why] }],
      links: [],
      dated: [],
      warnings: [],
      problems: [{ key: 'welcome', path: 'notifications.welcome.targetId', message: why }],
    };
    const h = signedIn([reply(200, report)]);
    await h.run(['plan', 'changes', '7']);
    const out = h.out();
    expect(out).toContain('Records: 1 not in Siren.');
    expect(out).not.toContain('already there');
    expect(out).toContain('Names a missing notification "Notification rule 7"');
    expect(`${out}${h.err()}`).toContain(why);
  });

  it('names a person by the name Siren holds, with each field launch sets lined up under them (round 14)', async () => {
    // Plan 124 on PR 1300 renamed person 569 and read "Changes collaborator "R14 Tess Renamed", now named "R11 Tess Waiting"".
    // Siren now lists the fields an update sets, and a removal the fields it sets before the trash (d0d009e53b).
    const report = {
      ...CHANGES,
      counts: { new: 0, changed: 1, removed: 1, existing: 0, dated: 0 },
      records: [
        {
          kind: 'collaborator',
          key: 'tess',
          name: 'R14 Tess Renamed',
          liveName: 'R11 Tess Waiting',
          url: '/collaborators/569',
          change: 'changed',
          fields: [
            { label: 'Full name', was: 'R11 Tess Waiting', now: 'R14 Tess Renamed' },
            { label: 'Nickname', was: 'not set', now: 'r14tess' },
            { label: 'Status', was: 'in the trash', now: 'active' },
          ],
          meta: ['In the trash, and launch brings them back.'],
        },
        {
          kind: 'collaborator',
          key: 'uma',
          name: 'R11 Uma Waiting',
          liveName: 'R14 Uma Renamed',
          url: '/collaborators/570',
          change: 'removed',
          fields: [
            { label: 'Full name', was: 'R14 Uma Renamed', now: 'R11 Uma Waiting' },
            { label: 'Nickname', was: 'r14uma', now: 'not set' },
          ],
          removes: 'Siren moves this person to the trash, where they can be restored.',
        },
      ],
      links: [],
      dated: [],
      warnings: [],
    };
    const h = signedIn([reply(200, report)]);
    expect(await h.run(['plan', 'changes', '7']), h.err()).toBe(0);
    expect(h.out()).toContain(
      [
        'Changes collaborator "R11 Tess Waiting" (/collaborators/569)',
        '    Full name   R11 Tess Waiting → R14 Tess Renamed',
        '    Nickname    not set → r14tess',
        '    Status      in the trash → active',
        '    In the trash, and launch brings them back.',
        'Removes collaborator "R14 Uma Renamed" (/collaborators/570)',
        '    Full name   R14 Uma Renamed → R11 Uma Waiting',
        '    Nickname    r14uma → not set',
        '    Siren moves this person to the trash, where they can be restored.',
      ].join('\n'),
    );
    expect(h.out()).not.toMatch(/now named|Renames them|in the plan/);
  });

  it('plan preview names a person by the name Siren holds, with the fields launch sets in DETAILS', async () => {
    const report = {
      ...CHANGES,
      counts: { new: 0, changed: 1, removed: 0, existing: 0, dated: 0 },
      records: [
        {
          kind: 'collaborator',
          key: 'tess',
          name: 'R14 Tess Renamed',
          liveName: 'R11 Tess Waiting',
          url: '/collaborators/569',
          change: 'changed',
          fields: [
            { label: 'Full name', was: 'R11 Tess Waiting', now: 'R14 Tess Renamed' },
            { label: 'Status', was: 'in the trash', now: 'active' },
          ],
          meta: [],
        },
      ],
      links: [],
      dated: [],
      warnings: [],
    };
    const h = signedIn([reply(200, report)]);
    expect(await h.run(['plan', 'preview', '7']), h.err()).toBe(0);
    const out = h.out().replace(/\s+/g, ' ');
    expect(out).toContain('R11 Tess Waiting');
    expect(out).toContain('Full name: R11 Tess Waiting → R14 Tess Renamed; Status: in the trash → active');
  });

  it('names the key of each record that shares its name with another, and says so in a notice', async () => {
    // UAT round 1 on PR 1300: plan 9 listed two programs named "Collaborator Referral Program" with nothing to tell them apart.
    const twins = {
      ...CHANGES,
      counts: { new: 3 },
      records: [
        { kind: 'program', key: 'affiliate', name: 'Collaborator Referral Program', change: 'new', fields: [], meta: [] },
        { kind: 'program', key: 'affiliate-2', name: 'Collaborator Referral Program', change: 'new', fields: [], meta: [] },
        { kind: 'collaborator', key: 'maya', name: 'Maya Lin', change: 'new', fields: [], meta: [] },
      ],
      links: [{ from: 'maya', label: 'joins', to: 'affiliate-2' }],
      dated: [],
      warnings: [],
    };
    const lines = changeLines(twins as never);
    expect(lines).toContain('Makes program "Collaborator Referral Program", key affiliate');
    expect(lines).toContain('Makes program "Collaborator Referral Program", key affiliate-2');
    expect(lines).toContain('Makes collaborator "Maya Lin"');
    expect(lines).toContain('  "Maya Lin" joins "Collaborator Referral Program" (affiliate-2)');
    expect(lines.slice(lines.indexOf('Notices:'))).toEqual(['Notices:', '  2 programs are named "Collaborator Referral Program": affiliate and affiliate-2. Rename one in the plan\'s recipe so people can tell them apart.']);
  });

  it('says a plan with nothing to change changes nothing', () => {
    expect(changeLines({ ...CHANGES, counts: { new: 0 }, records: [], links: [], dated: [], warnings: [] } as never)).toEqual(['Plan 7: Spring partners', 'Nothing to change.', 'The plan changes no records.']);
  });
});

describe('siren plan simulate', () => {
  it("takes a person by their key in the plan's recipe and says what the sale would pay", async () => {
    const h = signedIn([reply(200, plan()), reply(200, SIMULATION)]);
    expect(await h.run(['plan', 'simulate', '7', '--referred-by', 'maya', '--line', 'sku=TEE qty=1 price=8000 currency=USD']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['GET /plans/7', 'POST /plans/7/simulate']);
    const scenario = bodyAt(h, 1).scenario as { actions: Array<{ type: string; payload: Record<string, unknown> }> };
    expect(scenario.actions.map((action) => action.type)).toEqual(['site_visited', 'sale_triggered']);
    expect(scenario.actions[0]!.payload).toEqual({ collaborator: 'maya' });
    expect(h.out()).toContain('The $80.00 sale would pay $8.00.');
    expect(h.out()).toContain('Partners pays Maya Lin $8.00, 10% of $80.00.');
  });

  it('runs a scenario file as it is', async () => {
    const h = signedIn([reply(200, plan()), reply(200, SIMULATION)]);
    const scenario = { actions: [{ type: 'site_visited', as: 'visit', payload: { collaborator: 'maya' } }] };
    h.write('sale.json', JSON.stringify(scenario));
    expect(await h.run(['plan', 'simulate', '7', 'sale.json', '--json']), h.err()).toBe(0);
    expect(bodyAt(h, 1)).toEqual({ scenario });
    expect(JSON.parse(h.out())).toEqual(SIMULATION);
  });

  // UAT round 3: Siren's steps say each schedule's date in the org's time zone, so the text prints no UTC moment of its own. --json keeps it.
  it('sends --at as Siren reads it, leaves the UTC moment Siren echoes to --json, and prints the steps that date the schedules', async () => {
    const step = { text: 'Spring Bonus Check is switched off on 2027-02-28, so it pays nothing. It switches on 2027-03-01.' };
    const answer = { ...SIMULATION, simulation: { ...SIMULATION.simulation, at: '2027-03-01T05:00:00Z', steps: [step] } };
    const h = signedIn([reply(200, plan()), reply(200, answer)]);
    expect(await h.run(['plan', 'simulate', '7', '--referred-by', 'maya', '--line', 'sku=TEE qty=1 price=8000 currency=USD', '--at', '2027-03-01T00:00:00-05:00']), h.err()).toBe(0);
    expect(bodyAt(h, 1).at).toBe('2027-03-01T00:00:00-05:00');
    expect(h.out()).toContain(step.text);
    expect(h.out()).not.toContain('2027-03-01T05:00:00Z');
    expect(h.out()).not.toContain('judged');
    const json = signedIn([reply(200, plan()), reply(200, answer)]);
    expect(await json.run(['plan', 'simulate', '7', '--referred-by', 'maya', '--line', 'sku=TEE qty=1 price=8000 currency=USD', '--at', '2027-03-01T00:00:00-05:00', '--json']), json.err()).toBe(0);
    expect(JSON.parse(json.out()).simulation.at).toBe('2027-03-01T05:00:00Z');
    const now = signedIn([reply(200, plan()), reply(200, SIMULATION)]);
    expect(await now.run(['plan', 'simulate', '7', '--referred-by', 'maya', '--line', 'sku=TEE qty=1 price=8000 currency=USD']), now.err()).toBe(0);
    expect(bodyAt(now, 1)).not.toHaveProperty('at');
  });

  it("passes on Siren's refusal of an --at it can't read, and says when a Siren judged no schedules", async () => {
    const h = signedIn([reply(200, plan()), reply(400, { error: { message: 'at must be the word now or an ISO 8601 date-time with a time zone, such as 2027-03-01T00:00:00Z.' } })]);
    expect(await h.run(['plan', 'simulate', '7', '--referred-by', 'maya', '--line', 'sku=TEE qty=1 price=8000 currency=USD', '--at', 'March'])).toBe(1);
    expect(h.err()).toContain("Siren can't read --at March.");
    expect(h.err()).toContain('at must be the word now');
    const old = signedIn([reply(200, plan()), reply(200, SIMULATION)]);
    expect(await old.run(['plan', 'simulate', '7', '--referred-by', 'maya', '--line', 'sku=TEE qty=1 price=8000 currency=USD', '--at', 'now']), old.err()).toBe(0);
    expect(old.out()).toContain('This Siren judged no schedules');
  });

  it('needs a scenario, and names a key from the recipe in its example', async () => {
    const h = signedIn([reply(200, plan())]);
    expect(await h.run(['plan', 'simulate', '7'])).toBe(2);
    expect(h.err()).toContain('--referred-by maya');
  });
});

describe('siren plan launch', () => {
  it("shows the changes and sends nothing without --yes when there's no terminal", async () => {
    const h = signedIn([reply(200, CHANGES), reply(200, plan())]);
    expect(await h.run(['plan', 'launch', '7'])).toBe(1);
    expect(h.paths()).toEqual(['GET /plans/7/changes', 'GET /plans/7']);
    expect(h.out()).toContain('Makes program "Partners"');
    expect(h.err()).toContain('siren plan launch 7 --version 2 --yes');
  });

  it('refuses a plan that changes nothing without asking, even at a terminal', async () => {
    // UAT round 1 on PR 1300: plan 10 said "Nothing to change." and still asked to launch.
    const empty = { ...CHANGES, counts: {}, records: [], links: [], dated: [], warnings: [] };
    const h = signedIn([reply(200, empty)], { interactive: true, typed: ['y'] });
    expect(await h.run(['plan', 'launch', '7'])).toBe(1);
    expect(h.prompts).toEqual([]);
    expect(h.paths()).toEqual(['GET /plans/7/changes']);
    expect(h.err()).toContain('Plan 7 changes nothing, so there is nothing to launch.');
    expect(h.err()).toContain('siren plan merge 7 --catalog basic-affiliate-program');
    const yes = signedIn([reply(200, empty)]);
    expect(await yes.run(['plan', 'launch', '7', '--version', '2', '--yes'])).toBe(1);
    expect(yes.paths()).toEqual(['GET /plans/7/changes']);
  });

  it('exits 1 when the person answers no at the terminal', async () => {
    const h = signedIn([reply(200, CHANGES), reply(200, plan())], { interactive: true, typed: ['n'] });
    expect(await h.run(['plan', 'launch', '7'])).toBe(1);
    expect(h.err()).toContain('Nothing was sent.');
  });

  it('needs --version with --yes, and names the version to check', async () => {
    const h = signedIn([reply(200, plan())]);
    expect(await h.run(['plan', 'launch', '7', '--yes'])).toBe(1);
    expect(h.paths()).toEqual(['GET /plans/7']);
    expect(h.err()).toContain('siren plan launch 7 --version 2 --yes');
  });

  it('launches at the version with --yes and follows the import to what it made', async () => {
    const h = signedIn([reply(200, CHANGES), reply(202, LAUNCHED), reply(200, importDetail())]);
    expect(await h.run(['plan', 'launch', '7', '--version', '2', '--yes']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['GET /plans/7/changes', 'POST /plans/7/launch', 'GET /recipes/imports/job7f3a']);
    expect(bodyAt(h, 1)).toEqual({ version: 2 });
    expect(h.out()).toContain('Launched plan 7 and deleted it. The import is job job7f3a.');
  });

  it('refuses a plan with problems before sending the launch', async () => {
    const h = signedIn([reply(200, { ...CHANGES, problems: [{ path: 'programs.partners', message: 'A program needs a name.' }] })]);
    expect(await h.run(['plan', 'launch', '7', '--version', '2', '--yes'])).toBe(1);
    expect(h.paths()).toEqual(['GET /plans/7/changes']);
    expect(h.err()).toContain("Plan 7 can't launch yet.");
    expect(h.err()).toContain('A program needs a name.');
  });

  it('launches nothing with --dry-run', async () => {
    const h = signedIn([reply(200, CHANGES)]);
    expect(await h.run(['plan', 'launch', '7', '--version', '2', '--dry-run']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['GET /plans/7/changes']);
  });
});

describe('siren plan delete', () => {
  it("asks first, and sends nothing without --yes when there's no terminal", async () => {
    const h = signedIn([reply(200, plan())]);
    expect(await h.run(['plan', 'delete', '7'])).toBe(1);
    expect(h.paths()).toEqual(['GET /plans/7']);
    expect(h.err()).toContain('siren plan delete 7 --yes');
  });

  it('exits 1 when the person answers no at the terminal', async () => {
    const h = signedIn([reply(200, plan())], { interactive: true, typed: ['n'] });
    expect(await h.run(['plan', 'delete', '7'])).toBe(1);
    expect(h.paths()).toEqual(['GET /plans/7']);
  });

  it('deletes with --yes', async () => {
    const h = signedIn([reply(200, plan()), reply(204)]);
    expect(await h.run(['plan', 'delete', '7', '--yes']), h.err()).toBe(0);
    expect(h.paths()).toEqual(['GET /plans/7', 'DELETE /plans/7']);
    expect(h.out()).toContain('Deleted plan 7, Spring partners.');
  });
});

describe('typedAnswer', () => {
  it('types an answer by the question: a record id and a number as numbers, a choice as its value, several split by commas', () => {
    expect(typedAnswer(RECORD_QUESTION as never, '12')).toBe(12);
    expect(typedAnswer({ key: 'n', kind: 'number', label: '', path: '' }, '2.5')).toBe(2.5);
    expect(typedAnswer({ key: 't', kind: 'text', label: '', path: '' }, '42')).toBe('42');
    expect(typedAnswer({ key: 'c', kind: 'choice', label: '', path: '', options: [{ value: 3 }, { value: 4 }] }, '3')).toBe(3);
    expect(typedAnswer({ key: 'c', kind: 'choice', label: '', path: '', multiple: true, options: [{ value: 'a' }, { value: 'b' }] }, 'a, b')).toEqual(['a', 'b']);
    expect(typedAnswer(undefined, '7')).toBe(7);
  });
});
