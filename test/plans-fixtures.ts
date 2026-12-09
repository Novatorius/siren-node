/*
 * Plan answers as Siren's ayria/plans branch sends them:
 * lib/Plans/Database/Service/Rest (PlanRoute::present, MergePlan,
 * LaunchPlan), PlanMergeQuestion::toArray, the change report of
 * GET /plans/{id}/changes, and PlanSimulator::simulate.
 */

export const PLAN_RECIPE = {
  version: '1.0.0',
  programs: { partners: { name: 'Partners', status: 'active', incentiveType: 'percentage', incentiveTypeArgs: { transactionPercent: 10 } } },
  collaborators: { maya: { email: 'maya@example.com', fullName: 'Maya Lin', programs: ['partners'] } },
};

export function plan(overrides: Record<string, unknown> = {}) {
  return {
    id: 7,
    name: 'Spring partners',
    description: null,
    created: '2026-12-07T10:00:00+00:00',
    modified: '2026-12-07T10:05:00+00:00',
    version: 2,
    document: PLAN_RECIPE,
    ...overrides,
  };
}

export function summary(overrides: Record<string, unknown> = {}) {
  const { document: _document, ...rest } = plan(overrides);
  return rest;
}

export const CLASH_QUESTION = {
  key: 'clash.programs.partners',
  kind: 'clash',
  label: 'The recipe and the plan both make a program named Partners.',
  path: 'programs.partners',
  help: 'Choose which one the plan keeps.',
  options: [
    { value: 'keep', label: "Keep the plan's" },
    { value: 'replace', label: "Use the recipe's" },
    { value: 'both', label: 'Keep both' },
  ],
  multiple: false,
};

export const RECORD_QUESTION = {
  key: 'variables.store',
  kind: 'record',
  label: 'Which store does the program count sales from?',
  path: 'variables.store',
  recordType: 'property',
};

export function needsInput(questions: unknown[]) {
  return { error: { message: 'More information is needed before this recipe can merge.', code: 'needs_input', context: { questions } } };
}

export const PLAN_CHANGED = { error: { message: 'This plan changed since you read it. Read it again, then try once more.', code: 'plan_changed', context: {} } };

export const CHANGES = {
  planId: 7,
  name: 'Spring partners',
  description: null,
  url: 'https://app.example/plans/7',
  counts: { new: 2, changed: 1, removed: 0, existing: 0, dated: 1 },
  records: [
    { kind: 'program', key: 'partners', name: 'Partners', change: 'new', fields: [], meta: ['Pays 10% of each referred sale.'] },
    { kind: 'collaborator', key: 'maya', name: 'Maya Lin', change: 'new', fields: [], meta: [] },
    {
      kind: 'program_group',
      key: 'program_group_4',
      name: 'All programs',
      change: 'changed',
      liveName: 'Every program',
      url: 'https://app.example/program-groups/4',
      fields: [{ label: 'Programs', was: '1', now: '2' }],
      meta: [],
    },
  ],
  links: [{ from: 'maya', label: 'joins', to: 'partners' }],
  dated: [{ at: '2027-01-01 00:00 UTC', key: 'partners', text: 'Switches on.' }],
  stale: [],
  problems: [],
  warnings: [{ key: 'partners', message: 'Nobody else is in this program yet.' }],
  launch: { ready: true },
};

export const SIMULATION = {
  simulation: {
    summary: 'The $80.00 sale would pay $8.00.',
    sale: { amount: 8000, currency: 'USD', display: '$80.00' },
    steps: [
      { key: 'sale', text: 'Maya Lin referred a $80.00 sale.' },
      { key: 'partners', text: 'Partners pays Maya Lin $8.00, 10% of $80.00.' },
    ],
    total: { amount: 800, currency: 'USD', display: '$8.00' },
    notes: ['The simulation creates obligations but sends no money.'],
  },
  result: { transactions: [], conversions: [], obligations: [], validation: { valid: true } },
};

export const LAUNCHED = { jobId: 'job7f3a', status: 'pending', links: { import: '/recipes/imports/job7f3a' } };
