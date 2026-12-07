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
