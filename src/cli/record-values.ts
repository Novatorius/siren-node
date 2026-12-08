import {
  CollaboratorStatus,
  DistributorStatus,
  FulfillmentStatus,
  ObligationStatus,
  OpportunityStatus,
  PayoutStatus,
  ProgramStatus,
  TransactionStatus,
} from '../taxonomy';

/*
 * The status words the record commands check before sending, where Siren's
 * openapi.json lists none (CLI review round 1, finding C11). openapi.json
 * gives most list routes a plain-text `status` filter, so a wrong word went
 * out and came back as a green, empty list. These are the words Siren
 * stores, from the SDK's own taxonomy, so the filter refuses any other.
 *
 * Conversions are the one resource whose read and write words differ:
 * Siren takes `approved` on a write and stores an approved conversion as
 * `complete` (ConversionApproveService::APPROVED). Its filter takes either
 * and sends `complete`, and help says so.
 */

/** The words one resource's status filter takes, the ones it reads as another, and a sentence for help. */
export interface StatusWords {
  readonly values: readonly string[];
  /** A word the filter takes in place of the stored one, such as `approved` for a conversion's `complete`. */
  readonly aliases?: Readonly<Record<string, string>>;
  /** Said in help beside the values when the read and write words differ. */
  readonly note?: string;
}

const words = (taxonomy: Readonly<Record<string, string>>): string[] => Object.values(taxonomy);

/** What each resource's `--status` filter takes, by resource name. */
export const READ_STATUSES: Readonly<Record<string, StatusWords>> = {
  conversions: {
    values: ['pending', 'complete', 'rejected', 'expired', 'deleted'],
    aliases: { approved: 'complete' },
    note: 'Siren stores an approved conversion as complete, so --status approved reads complete. A write takes approved.',
  },
  obligations: { values: words(ObligationStatus) },
  transactions: { values: words(TransactionStatus) },
  payouts: { values: words(PayoutStatus) },
  // UpdateProgram takes draft, and an invited collaborator reads as invited, though the taxonomy names neither.
  programs: { values: [...words(ProgramStatus), 'draft'], note: 'The list leaves deleted programs out unless --status deleted asks for them.' },
  collaborators: { values: [...words(CollaboratorStatus), 'invited'] },
  distributors: { values: words(DistributorStatus) },
  fulfillments: { values: words(FulfillmentStatus) },
  opportunities: { values: words(OpportunityStatus) },
};

/**
 * The values a body field takes where openapi.json marks the field
 * unreadable and lists none, by resource name and method, then field. They
 * follow Siren's validators: CreateNewCollaborator and UpdateCollaborator
 * through CollaboratorStatusProvider, CreateNewProgram and UpdateProgram.
 */
export const WRITE_VALUES: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  'collaborators POST': { status: ['active', 'inactive', 'pending'] },
  'collaborators PUT': { status: ['active', 'inactive', 'pending', 'rejected', 'invited'] },
  // ProgramStatusProvider::getCreateStatuses.
  'programs POST': { status: ['active', 'inactive', 'draft'] },
  'programs PUT': { status: ['active', 'inactive', 'draft', 'deleted'] },
};

/** Said beside a body field in help, when its read words differ from its write words. */
export const WRITE_NOTES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  conversions: { status: 'Siren reads an approved conversion back as complete.' },
};

/**
 * What a write's body field takes, where openapi.json can't say: the fields
 * it marks unreadable, such as a program's units, and the lists and objects
 * whose items it leaves untyped (review round 2, C2-4, C2-5 and C2-14).
 * Each follows Siren's validator for the field, named beside it. `words` is
 * what help prints, and `sample` a real value an example sends.
 *
 * Every hint names a command that runs as printed, such as siren get
 * /incentives/types, which lists the incentive types.
 */
export interface FieldGuide {
  readonly words: string;
  readonly sample?: unknown;
}

/** Money: a whole number in the currency's smallest unit (Alex, 2026-11-27, Journal 34604). */
export const MONEY_WORDS = "a whole number in the currency's smallest unit: 5000 is $50.00";

const ID_LIST = (what: string, list: string): FieldGuide => ({ words: `A JSON list of ${what} ids, such as [12,14]. siren ${list} list shows them`, sample: [12] });
const CURRENCY: FieldGuide = { words: 'A currency code, such as USD. siren get /registries/currencies lists them', sample: 'USD' };

export const FIELD_GUIDES: Readonly<Record<string, Readonly<Record<string, FieldGuide>>>> = {
  // ValidatesProgramFields and CreateNewProgram.
  programs: {
    // ProgramStatusProvider::getCreateStatuses. Only a draft skips ProgramReadinessService, so the example makes a draft.
    status: { words: 'One of active, inactive or draft. A draft needs only a name. Active and inactive need units, engagementTypes, incentiveResolverType, incentiveType and its incentiveTypeArgs', sample: 'draft' },
    units: { words: 'The currency the program pays in, such as USD. siren get /programs/currency-types lists them', sample: 'USD' },
    // Review round 4, C4-1: an app's incentive structure asks the app only for the conversion types the program names.
    incentiveType: {
      words: "How the program pays, such as saleTransactionPercentage. siren get /incentives/types lists them. An app's, such as app:61, needs incentiveTypeArgs[activeConversionTypes], which the tool fills from the app's feature",
      sample: 'saleTransactionPercentage',
    },
    incentiveResolverType: { words: 'Which engagement wins a transaction, such as newestBindingWins. siren get /programs/incentive-types lists them', sample: 'newestBindingWins' },
    // IsMap keyed by engagement type, each value checked by CalculationChecks::calculation. A read answers a list, a write takes this object.
    engagementTypes: {
      words: 'A JSON object of the engagements the program counts, keyed by type, each with how it scores, such as {"referredSiteVisit": {"calculationType": "fixed", "calculationArgs": {"value": 100}}}. siren get /engagements/types lists the types',
      sample: { referredSiteVisit: { calculationType: 'fixed', calculationArgs: { value: 100 } } },
    },
    removedEngagementTypes: { words: 'A JSON list of engagement types to drop, such as ["manual"]', sample: ['manual'] },
    incentiveTypeArgs: { words: 'A JSON object of the incentive\'s settings, such as {"transactionPercent":18}. Set one with -d incentiveTypeArgs[transactionPercent]=18' },
    'incentiveTypeArgs.payoutPerTransaction': { words: `The fixed payout for each transaction, ${MONEY_WORDS}, in the program's units`, sample: 500 },
    'incentiveTypeArgs.payoutPerProduct': { words: `The fixed payout for each product sold, ${MONEY_WORDS}, in the program's units`, sample: 500 },
    'incentiveTypeArgs.payoutPerLead': { words: `The fixed payout for each lead, ${MONEY_WORDS}, in the program's units`, sample: 500 },
    'incentiveTypeArgs.activeConversionTypes': { words: 'A JSON list of the conversion types the program pays for, such as ["sale","renewal"]. siren get /conversions/types lists them', sample: ['sale', 'renewal'] },
    collaboratorIds: ID_LIST('collaborator', 'collaborators'),
    transactionCompilers: { words: 'A JSON list of transaction compilers, such as ["includeLineItems"]', sample: ['includeLineItems'] },
    lineItemFilters: { words: 'A JSON object of line item filters, such as {"withTypes":["product"]}', sample: { withTypes: ['product'] } },
    // ChosenPostConversionActions: a list of {type} objects or bare strings. The whole list is replaced on each save.
    postConversionActions: {
      words: `A JSON list of the post-conversion actions the program runs, each {"type":"<id>"}, such as [{"type":"app:6"}]. A save replaces the whole list, so name every action to keep. siren get /programs/post-conversion-action-types lists them`,
      sample: [{ type: 'bindCollaboratorToOpportunity' }],
    },
    engagementFilters: { words: 'A JSON list of engagement filters', sample: [] },
    setupProgress: { words: 'A JSON list of the setup steps done', sample: [] },
  },
  // ValidatesDistributorFields.
  distributors: {
    distributionResolver: { words: 'How the pool is shared, such as performanceSharedPool or evenlySharedPool', sample: 'evenlySharedPool' },
    distributionPoolResolver: { words: 'Where the pool comes from, such as scoreTotal or revenueSinceLastDistribution', sample: 'scoreTotal' },
    units: { words: 'The currency the distributor pays in, such as USD. siren get /registries/currencies lists them', sample: 'USD' },
    schedule: { words: 'A JSON list of date phrases for when it pays, such as ["first day of next month"]', sample: ['first day of next month'] },
    // IsListOf, each entry checked by CalculationChecks::typedCalculation.
    engagementTypes: {
      words: 'A JSON list of the metrics it counts, each with its type and how it scores, such as [{"type": "referredSiteVisit", "calculationType": "fixed", "calculationArgs": {"value": 100}}]. siren get /distributors/metric-types lists them',
      sample: [{ type: 'referredSiteVisit', calculationType: 'fixed', calculationArgs: { value: 100 } }],
    },
    removedEngagementTypes: { words: 'A JSON list of metric types to drop, such as ["manual"]', sample: ['manual'] },
    collaboratorIds: ID_LIST('collaborator', 'collaborators'),
    transactionCompilers: { words: 'A JSON list of transaction compilers, such as ["includeLineItems"]', sample: ['includeLineItems'] },
    lineItemFilters: { words: 'A JSON object of line item filters, such as {"withTypes":["product"]}', sample: { withTypes: ['product'] } },
    postAllocationActions: { words: 'A JSON list of the post-allocation actions it runs, each {"type":"<id>"}. A save replaces the whole list. siren get /distributors/post-allocation-action-types lists them', sample: [] },
    metricFilters: { words: 'A JSON list of metric filters', sample: [] },
  },
  obligations: {
    collaboratorId: { words: 'The id of the collaborator it is owed to, a whole number. siren collaborators list shows them', sample: 12 },
    awardType: { words: 'The currency of the obligation, such as USD. siren get /registries/currencies lists them', sample: 'USD' },
  },
  collaborators: {
    email: { words: 'An email address', sample: 'ana@example.com' },
    programs: ID_LIST('program', 'programs'),
    distributors: ID_LIST('distributor', 'distributors'),
    groups: ID_LIST('collaborator group', 'collaborator-groups'),
    trackingId: { words: 'Text, the code their links carry. Siren makes one when left out' },
    fields: { words: 'A JSON object of custom field values, by field key' },
  },
  conversions: {
    engagementId: { words: 'The id of the engagement it converts, a whole number. siren engagements list shows them', sample: 41287 },
  },
  // Every-command run, B19: Siren keeps credit only in an organization's internal currencies, so USD is refused.
  'credit-holds': { currency: { words: "The code of one of the organization's internal currencies, such as PTS. Credit is kept only in those. siren get /registries/currencies lists them", sample: 'PTS' } },
  autofulfillers: {
    currency: CURRENCY,
    method: { words: 'The fulfillment method, such as paypal or credit', sample: 'paypal' },
  },
  'program-groups': {
    sorter: { words: 'Which program wins inside the group, such as newestBindingWins or oldestBindingWins', sample: 'newestBindingWins' },
    programs: ID_LIST('program', 'programs'),
  },
  'collaborator-groups': {
    structure: { words: 'Text, the group\'s structure, such as flat', sample: 'flat' },
    members: { words: 'A JSON list of members, each {"collaboratorId":<id>}, such as [{"collaboratorId":12}]', sample: [{ collaboratorId: 12 }] },
  },
  'application-forms': {
    programIds: ID_LIST('program', 'programs'),
    distributorIds: ID_LIST('distributor', 'distributors'),
    groupIds: ID_LIST('collaborator group', 'collaborator-groups'),
  },
  'collaborator-signups': {
    programIds: ID_LIST('program', 'programs'),
    distributorIds: ID_LIST('distributor', 'distributors'),
    groupIds: ID_LIST('collaborator group', 'collaborator-groups'),
  },
  webhooks: {
    events: { words: 'A JSON list of event names, such as ["program.created"]. siren apps events lists them', sample: ['program.created'] },
  },
  // TransactionDetailChecks: each line has name, type and value, value in the smallest unit.
  transactions: {
    details: {
      words: `A JSON list of the transaction's lines, each with name, type, value (${MONEY_WORDS}), quantity and units, such as [{"name":"Tee","value":2500,"units":"USD"}]`,
      sample: [{ value: 2500, units: 'USD' }],
    },
  },
};

/**
 * The body fields of the routes whose openapi.json body is open, so their
 * help still lists what Siren reads (review round 2, C2-14): coupons, from
 * CreateCoupon. Each field is in FIELD_GUIDES's form.
 */
/**
 * The settings CreateNotification and UpdateNotification pass on whenever a
 * request names them, null included (siren saas/Notifications/Rest, ayria/plans
 * 7e844faf36). A test agent's `--data` carried triggerArgs and conditions,
 * Siren saved both, and the tool had warned that Siren might drop them.
 */
const NOTIFICATION_SETTINGS: ReadonlyArray<readonly [string, FieldGuide]> = [
  ['triggerArgs', { words: "The event's own settings as JSON, such as the programs it fires for. null clears them" }],
  ['timing', { words: 'When it sends, as {"type": ..., "args": {...}}, such as a wait of up to 90 days' }],
  ['scope', { words: 'Who it reaches, as {"dimension": ..., "recordIds": [...]}, or null for everyone' }],
  ['conditions', { words: 'Up to 3 conditions it checks first, as [{"id": ..., "args": {...}}]' }],
];

export const OPEN_BODY_FIELDS: Readonly<Record<string, ReadonlyArray<readonly [string, FieldGuide & { required?: boolean }]>>> = {
  // AddCoupon: a code the store hasn't sent yet, at one of the organization's stores.
  'coupons POST': [
    ['code', { words: 'Text, the coupon code, up to 50 characters', sample: 'SPRING20', required: true }],
    ['integration', { words: 'The store integration the code belongs to, such as woocommerce', sample: 'woocommerce', required: true }],
    ['propertyId', { words: 'The id of the store, a whole number. siren properties list shows them', sample: 1, required: true }],
    ['holderId', { words: 'The id of the collaborator the code credits, a whole number, or leave it out' }],
  ],
  // Every-command run, B17: SendMoveEmails, AddProduct, CreateProperty and NotificationRules::create, whose bodies openapi leaves open.
  'move-emails POST': [
    ['collaboratorIds', { words: 'A JSON list of the ids of the collaborators to email, at most 100, such as [12,14]. siren collaborators list shows them', sample: [12], required: true }],
    ['again', { words: 'true to email someone who has had it already' }],
  ],
  'products POST': [
    ['propertyId', { words: 'The id of the store, a whole number. siren properties list shows them', sample: 1, required: true }],
    ['integration', { words: 'The store integration the product belongs to, such as stripe', sample: 'stripe', required: true }],
    ['platformId', { words: "Text, the store's own id for the product", sample: 'prod_123', required: true }],
    ['name', { words: 'Text, the product name', sample: 'Linen throw', required: true }],
  ],
  'properties POST': [
    ['name', { words: 'Text, the website or storefront name', sample: 'Main shop', required: true }],
    ['kind', { words: 'site or storefront (site)' }],
    ['siteUrl', { words: 'The address, starting with http:// or https://', sample: 'https://shop.example.com' }],
  ],
  'notifications POST': [
    ['event', { words: 'The event that sends it, such as applied. siren get /notifications --json lists the events', sample: 'applied', required: true }],
    ['audience', { words: 'Who it emails, such as custom with customAddress', sample: 'custom' }],
    ['customAddress', { words: 'The email address a custom audience gets', sample: 'team@example.com' }],
    ['name', { words: 'Text, up to 80 characters, the name the dashboard shows' }],
    ['description', { words: 'Text, up to 280 characters, what the rule is for, in your own list' }],
    ['teaser', { words: 'Text, up to 140 characters, the preview line an inbox shows' }],
    ['subject', { words: 'Text, the email subject', sample: 'New application', required: true }],
    [
      'body',
      {
        words: 'An editor document as JSON, such as {"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Hello"}]}]}. --data @file.json is easier',
        sample: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hello' }] }] },
        required: true,
      },
    ],
    ['enabled', { words: 'true or false' }],
    ...NOTIFICATION_SETTINGS,
  ],
  // UpdateNotification: the same fields as CreateNotification, apart from event and audience, which a rule keeps.
  'notifications PUT': [
    ['name', { words: 'Text, up to 80 characters, the name the dashboard shows' }],
    ['description', { words: 'Text, up to 280 characters, what the rule is for, in your own list' }],
    ['teaser', { words: 'Text, up to 140 characters, the preview line an inbox shows' }],
    ['subject', { words: 'Text, the email subject' }],
    ['body', { words: 'An editor document as JSON. --data @file.json is easier' }],
    ['customAddress', { words: 'The email address a custom audience gets' }],
    ['enabled', { words: 'true or false' }],
    ...NOTIFICATION_SETTINGS,
  ],
  // UpdateCoupon: who the coupon credits, or the code the merchant knows it by.
  'coupons PATCH': [
    ['holderId', { words: 'The id of the collaborator the code credits, a whole number, or null to unlink it', sample: 12 }],
    ['code', { words: 'Text, the code the merchant knows it by' }],
  ],
};
