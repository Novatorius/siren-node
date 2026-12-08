/*
 * Change reports PR 1300 (siren-pr-1300-cloud, uat-org) sent for plans 2 and 12
 * on 2026-12-07, from GET /plans/{id}/changes, with each record's fields
 * list left out. Plan 2 runs two enrollers off two condition sets. Plan 12
 * has a group whose members Siren sends no link for yet.
 */

export const PLAN_2_CHANGES = {
  "planId": 2,
  "name": "January Comeback Bonus 2027",
  "counts": {
    "new": 7,
    "changed": 0,
    "removed": 0,
    "existing": 4,
    "dated": 4,
    "changes": 11
  },
  "records": [
    {
      "kind": "program",
      "key": "standard",
      "name": "Standard Affiliate",
      "liveName": "Standard Affiliate",
      "url": "/programs/11",
      "change": "existing",
      "meta": [
        "Pays 12% of each sale",
        "Switched on now"
      ]
    },
    {
      "kind": "program",
      "key": "premium",
      "name": "Premium Partner",
      "liveName": "Premium Partner",
      "url": "/programs/10",
      "change": "existing",
      "meta": [
        "Pays 25% of each sale",
        "Switched on now"
      ]
    },
    {
      "kind": "program",
      "key": "comebackBonus",
      "name": "January Comeback Bonus",
      "change": "new",
      "meta": [
        "Pays 5% of each sale",
        "Stays switched off until its switch-on time",
        "Switches off at its switch-off time",
        "Limited to Harbor & Wick Shop"
      ]
    },
    {
      "kind": "collaborator_group",
      "key": "comebackRoster",
      "name": "Comeback roster",
      "change": "new",
      "meta": [
        "Starts with no members"
      ]
    },
    {
      "kind": "condition_set",
      "key": "standard30",
      "name": "Comeback: Standard Affiliate 30+ days",
      "liveName": "Comeback: Standard Affiliate 30+ days",
      "url": "/condition-sets/47",
      "change": "existing",
      "meta": [
        "Already set up from an earlier apply of this recipe, so it will be kept as it is.",
        "In Standard Affiliate for at least 30 days"
      ]
    },
    {
      "kind": "condition_set",
      "key": "premium30",
      "name": "Comeback: Premium Partner 30+ days",
      "liveName": "Comeback: Premium Partner 30+ days",
      "url": "/condition-sets/48",
      "change": "existing",
      "meta": [
        "Already set up from an earlier apply of this recipe, so it will be kept as it is.",
        "In Premium Partner for at least 30 days"
      ]
    },
    {
      "kind": "enroller",
      "key": "enrollStandard",
      "name": "Comeback launch: Standard Affiliate 30+ days",
      "change": "new",
      "meta": [
        "Starts on “Starts matching a condition set” for “Standard Affiliate for 30+ days”",
        "Adds them to January Comeback Bonus and the group “Comeback roster”",
        "Runs once over everyone who matches, at its run time",
        "Off apart from that run, which switches it on and back off, so people who start matching later aren't added"
      ]
    },
    {
      "kind": "enroller",
      "key": "enrollPremium",
      "name": "Comeback launch: Premium Partner 30+ days",
      "change": "new",
      "meta": [
        "Starts on “Starts matching a condition set” for “Premium Partner for 30+ days”",
        "Adds them to January Comeback Bonus and the group “Comeback roster”",
        "Runs once over everyone who matches, at its run time",
        "Off apart from that run, which switches it on and back off, so people who start matching later aren't added"
      ]
    },
    {
      "kind": "notification",
      "key": "welcome",
      "name": "Comeback bonus: welcome",
      "change": "new",
      "meta": [
        "Subject: You're in: an extra 5% at Harbor & Wick Shop until Feb 1",
        "On",
        "Only for January Comeback Bonus"
      ]
    },
    {
      "kind": "notification",
      "key": "reminder3",
      "name": "Comeback bonus: 3-day reminder",
      "change": "new",
      "meta": [
        "Subject: Your extra 5% at Harbor & Wick Shop is live",
        "On",
        "Sends 3 days later",
        "Only for January Comeback Bonus"
      ]
    },
    {
      "kind": "notification",
      "key": "reminder7",
      "name": "Comeback bonus: 7-day reminder",
      "change": "new",
      "meta": [
        "Subject: Still time to earn your extra 5% before February 1",
        "On",
        "Sends 7 days later",
        "Only for January Comeback Bonus"
      ]
    }
  ],
  "links": [
    {
      "from": "standard30",
      "to": "enrollStandard",
      "label": "used by"
    },
    {
      "from": "enrollStandard",
      "to": "comebackBonus",
      "label": "adds to"
    },
    {
      "from": "enrollStandard",
      "to": "comebackRoster",
      "label": "adds to"
    },
    {
      "from": "premium30",
      "to": "enrollPremium",
      "label": "used by"
    },
    {
      "from": "enrollPremium",
      "to": "comebackBonus",
      "label": "adds to"
    },
    {
      "from": "enrollPremium",
      "to": "comebackRoster",
      "label": "adds to"
    }
  ],
  "dated": [
    {
      "key": "comebackBonus",
      "at": "2027-01-04T00:00:00-05:00",
      "text": "Switches on."
    },
    {
      "key": "comebackBonus",
      "at": "2027-02-02T00:00:00-05:00",
      "text": "Switches off."
    },
    {
      "key": "enrollStandard",
      "at": "2027-01-04T00:00:00-05:00",
      "text": "Runs once over everyone who matches then."
    },
    {
      "key": "enrollPremium",
      "at": "2027-01-04T00:00:00-05:00",
      "text": "Runs once over everyone who matches then."
    }
  ],
  "stale": [],
  "problems": [],
  "warnings": [
    {
      "key": "comebackBonus",
      "path": "programs.comebackBonus.name",
      "message": "Siren already has a program named \"January Comeback Bonus\" (program 61), so this makes a second one. To use that program instead, give this entry \"targetId\": 61."
    },
    {
      "key": "comebackRoster",
      "path": "collaboratorGroups.comebackRoster.name",
      "message": "Siren already has a collaborator group named \"Comeback roster\" (collaborator group 27), so this makes a second one. To use that collaborator group instead, give this entry \"targetId\": 27."
    }
  ]
};

export const PLAN_12_CHANGES = {
  "planId": 12,
  "name": "Spring Stockists launch",
  "counts": {
    "new": 5,
    "changed": 0,
    "removed": 0,
    "existing": 0,
    "dated": 2,
    "changes": 7
  },
  "records": [
    {
      "kind": "program",
      "key": "stockists",
      "name": "Spring Stockists",
      "change": "new",
      "meta": [
        "Pays 12% of each sale",
        "Switches on at launch"
      ]
    },
    {
      "kind": "program",
      "key": "bonus",
      "name": "Spring Bonus",
      "change": "new",
      "meta": [
        "Pays 5% of each sale",
        "Stays switched off until its switch-on time",
        "Switches off at its switch-off time"
      ]
    },
    {
      "kind": "collaborator_group",
      "key": "wholesale",
      "name": "Wholesale Partners",
      "change": "new",
      "meta": [
        "Starts with 2 members"
      ]
    },
    {
      "kind": "collaborator",
      "key": "lena",
      "name": "Lena Ortiz",
      "change": "new",
      "meta": [
        "lena@stockists.example",
        "active"
      ]
    },
    {
      "kind": "collaborator",
      "key": "omar",
      "name": "Omar Price",
      "change": "new",
      "meta": [
        "omar@stockists.example",
        "active"
      ]
    }
  ],
  "links": [
    {
      "from": "wholesale",
      "to": "stockists",
      "label": "members earn from"
    },
    {
      "from": "wholesale",
      "to": "bonus",
      "label": "members earn from"
    }
  ],
  "dated": [
    {
      "key": "bonus",
      "at": "2027-03-01T00:00:00-05:00",
      "text": "Switches on."
    },
    {
      "key": "bonus",
      "at": "2027-04-01T00:00:00-04:00",
      "text": "Switches off."
    }
  ],
  "stale": [],
  "problems": [],
  "warnings": [
    {
      "key": "lena",
      "path": "collaborators.lena.coupons",
      "message": "Your store has not sent the coupon code LENA15 yet. It credits them once the store sends it."
    },
    {
      "key": "wholesale",
      "path": "collaboratorGroups.wholesale.name",
      "message": "Siren already has a collaborator group named \"Wholesale Partners\" (collaborator group 1), so this makes a second one. To use that collaborator group instead, give this entry \"targetId\": 1."
    }
  ]
};

/**
 * Siren's change report at af1791c144 for a plan naming program 154, in the trash, with a description edit. A record
 * in the trash reads `trashed`, counts in `counts.trashed`, and carries the id the plan named.
 */
export const TRASHED_PROGRAM_CHANGES = {
  planId: 144,
  name: 'R17 trashed program check',
  url: '/plans/144',
  counts: { new: 0, changed: 0, removed: 0, existing: 0, missing: 0, trashed: 1, dated: 0, changes: 0 },
  records: [
    {
      kind: 'program',
      key: 'ghost',
      name: 'Live crew bonus two',
      id: 154,
      liveName: 'Live crew bonus two',
      change: 'trashed',
      meta: ['Program 154 is in the trash, so the recipe can\'t change it. Add "restore": true to this reference to bring it back, or take it out of the recipe.'],
    },
  ],
  links: [],
  dated: [],
  stale: [],
  problems: [{ key: 'ghost', path: 'programs.ghost.targetId', message: 'Program 154 is in the trash, so the recipe can\'t change it. Add "restore": true to this reference to bring it back, or take it out of the recipe.' }],
  warnings: [],
  launch: null,
  simulation: null,
};

/**
 * Siren's change report at af1791c144 for a person in the trash bound to program 99999, which the org lacks. The
 * person reads `existing`, since launch skips the binding. The link carries `missing: true`, a "would" label, and
 * text that says launch skips it.
 */
export const MISSING_LINK_CHANGES = {
  planId: 145,
  name: 'R17 unknown program binding',
  url: '/plans/145',
  counts: { new: 0, changed: 0, removed: 0, existing: 1, missing: 1, trashed: 0, dated: 0, changes: 0 },
  records: [
    { kind: 'collaborator', key: 'tess', name: 'R11 Tess Waiting', liveName: 'R11 Tess Waiting', url: '/collaborators/569', change: 'existing', meta: ['In the trash. Launch leaves them as they are.'] },
    { kind: 'program', key: 'program_99999', name: 'Program 99999', id: 99999, liveName: 'Program 99999', change: 'missing', meta: ['Program 99999 does not exist here, so launch skips what the plan does with it.'] },
  ],
  links: [
    {
      label: 'would earn from',
      missing: true,
      from: 'tess',
      to: 'program_99999',
      fromName: 'R11 Tess Waiting',
      toName: 'Program 99999',
      text: '"R11 Tess Waiting" would earn from "Program 99999", but it isn\'t in Siren, so launch skips it',
    },
  ],
  dated: [],
  stale: [],
  problems: [],
  warnings: [{ key: 'program_99999', path: 'collaborators.tess.bindings.0', message: 'Program 99999 does not exist here, so launch skips what the plan does with it.' }],
  launch: null,
  simulation: null,
};

/**
 * Plan 160 on the PR 1300 preview, as a Siren with the email forecast reads it: two people out of the trash into
 * Standard Affiliate with a new welcome. Its launch sent six emails, three to each (round 4, Source 18169).
 */
const VERA = { key: 'vera', id: 571, name: 'R13 Vera Waiting', email: 'r13.vera.waiting@example.com' };
const WREN = { key: 'wren', id: 572, name: 'R14 Wren Waiting', email: 'r14.wren.waiting@example.com' };
const forecastRow = (person: typeof VERA, ruleId: number | null, name: string, from: string, trigger: string, condition: string | null = null) => ({
  ruleId,
  key: ruleId === null ? 'welcome' : null,
  name,
  from,
  builtIn: from === 'built-in',
  trigger,
  because: 'they join "Standard Affiliate"',
  to: person,
  recipient: `${person.name} <${person.email}>`,
  inbox: false,
  if: condition,
  when: 'at launch',
});
const group = (ruleId: number | null, name: string, from: string, condition: string | null = null) => ({
  ruleId,
  key: ruleId === null ? 'welcome' : null,
  name,
  from,
  builtIn: from === 'built-in',
  count: 2,
  to: [`${VERA.name} <${VERA.email}>`, `${WREN.name} <${WREN.email}>`],
  because: 'they join "Standard Affiliate"',
  if: condition,
  when: 'at launch',
  also: null,
});
const PAYOUT = 'if they still need a payout method';
export const REVIVE_WELCOME_CHANGES = {
  planId: 160,
  name: 'Welcome back to Standard Affiliate: Vera and Wren',
  description: 'Restores two people from the trash, adds them to Standard Affiliate and sends them a welcome email.',
  url: '/plans/160',
  counts: { new: 1, changed: 3, removed: 0, existing: 0, missing: 0, trashed: 0, dated: 0, changes: 4 },
  records: [
    { kind: 'collaborator', key: 'vera', name: 'R13 Vera Waiting', liveName: 'R13 Vera Waiting', url: '/collaborators/571', fields: [{ label: 'Status', was: 'in the trash', now: 'active' }], change: 'changed', meta: ['In the trash, and launch brings them back.'] },
    { kind: 'collaborator', key: 'wren', name: 'R14 Wren Waiting', liveName: 'R14 Wren Waiting', url: '/collaborators/572', fields: [{ label: 'Status', was: 'in the trash', now: 'active' }], change: 'changed', meta: ['In the trash, and launch brings them back.'] },
    { kind: 'notification', key: 'welcome', name: 'Standard Affiliate: welcome', change: 'new', meta: ['Subject: Welcome to Standard Affiliate', 'Sends to each of the 2 people this plan puts in "Standard Affiliate"'] },
    { kind: 'program', key: 'program_11', name: 'Standard Affiliate', liveName: 'Standard Affiliate', url: '/programs/11', change: 'changed', meta: ['Adds 2 members: "R13 Vera Waiting" and "R14 Wren Waiting"'] },
  ],
  links: [
    { from: 'vera', to: 'program_11', label: 'earns from', text: '"R13 Vera Waiting" earns from "Standard Affiliate"' },
    { from: 'wren', to: 'program_11', label: 'earns from', text: '"R14 Wren Waiting" earns from "Standard Affiliate"' },
  ],
  emails: {
    count: 6,
    people: 2,
    summary: 'Launching this plan sends 6 emails to 2 people. 2 of them go only if they still need a payout method.',
    items: [VERA, WREN].flatMap((person) => [
      forecastRow(person, null, 'Standard Affiliate: welcome', 'plan', 'joined'),
      forecastRow(person, 5, 'You joined more at UAT Organization', 'built-in', 'joined'),
      forecastRow(person, 9, 'Set up Stripe to get paid by UAT Organization', 'built-in', 'payout_setup', PAYOUT),
    ]),
    byEmail: [
      group(null, 'Standard Affiliate: welcome', 'plan'),
      group(5, 'You joined more at UAT Organization', 'built-in'),
      group(9, 'Set up Stripe to get paid by UAT Organization', 'built-in', PAYOUT),
    ],
  },
  dated: [],
  stale: [],
  problems: [],
  warnings: [],
  launch: null,
  simulation: null,
};
