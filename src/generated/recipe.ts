/* This file is generated from schema/recipe.schema.json. Do not edit it directly. */
/**
 * This interface was referenced by `SirenRecipe`'s JSON-Schema
 * via the `definition` "binding".
 */
export type Binding = {
  /**
   * Registered target domain type: program, distributor or collaboratorGroup. Registry-backed; unknown values surface in the preview as requiring a feature the install lacks.
   */
  targetType: string;
  /**
   * Key into the recipe stanza matching targetType. targetType 'program' + targetKey 'gold' resolves to recipe.programs.gold, which apply-time resolves to the Siren ID for the junction insert.
   */
  targetKey?: string;
  /**
   * The ID of a record that already exists in Siren, for a binding to something the recipe does not create. Use it instead of targetKey.
   */
  targetId?: number;
} & Binding1;
export type Binding1 = {
  [k: string]: unknown;
};
/**
 * One product. Matched by `platformId` with `integration` (and `propertyId`) when given, otherwise by `sku` across the listings stores have sent, narrowed by `propertyId` and `integration` when given. A SKU that matches several different products is refused rather than guessed.
 *
 * This interface was referenced by `SirenRecipe`'s JSON-Schema
 * via the `definition` "product".
 */
export type Product = Product1 & {
  /**
   * The SKU a store gave the product.
   */
  sku?: string;
  /**
   * The store's own id for the listing, such as a WooCommerce post ID or a Shopify product ID.
   */
  platformId?: string;
  /**
   * The integration the listing belongs to, such as wc, shopify or stripe.
   */
  integration?: string;
  /**
   * The store (Property) the listing belongs to. 0, the default, means every store, as on a WordPress site.
   */
  propertyId?: number;
  /**
   * The product's name in Siren. A new listing takes it, and an update renames the product.
   */
  name?: string;
  /**
   * The collaborators who own the product and earn from its sales under product owner programs. Needs a plan with product ownership.
   *
   * @maxItems 10
   */
  owners?:
    | []
    | [CollaboratorReference]
    | [CollaboratorReference, CollaboratorReference]
    | [CollaboratorReference, CollaboratorReference, CollaboratorReference]
    | [CollaboratorReference, CollaboratorReference, CollaboratorReference, CollaboratorReference]
    | [
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference
      ]
    | [
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference
      ]
    | [
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference
      ]
    | [
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference
      ]
    | [
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference
      ]
    | [
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference,
        CollaboratorReference
      ];
  /**
   * `replace` (the default) makes `owners` the product's whole list of owners. `add` keeps the owners it has and adds these, up to ten in all.
   */
  ownersMode?: 'replace' | 'add';
  /**
   * What to do when the product is found. `update` (the default) sets its name and owners. `skip` leaves it as it is.
   */
  onExisting?: 'update' | 'skip';
};
export type Product1 = {
  [k: string]: unknown;
};
/**
 * A collaborator, named one way: by the recipe key of a collaborator this recipe adds, by the ID of one that exists, or by their email address or referral code.
 *
 * This interface was referenced by `SirenRecipe`'s JSON-Schema
 * via the `definition` "collaboratorReference".
 */
export type CollaboratorReference = {
  /**
   * Key into recipe.collaborators.
   */
  collaboratorKey?: string;
  collaboratorId?: number;
  email?: string;
  referralCode?: string;
} & CollaboratorReference1;
export type CollaboratorReference1 = {
  [k: string]: unknown;
};

/**
 * Declarative configuration for a Siren installation. Producers such as migration adapters and the Beacon MCP emit recipes. Siren installs consume them via /recipes/apply.
 */
export interface SirenRecipe {
  /**
   * Recipe schema version. Additive growth (new stanzas, new optional fields) stays at version 1. Breaking changes bump the version.
   */
  version: 1;
  name: string;
  description: string;
  /**
   * Beacon recipe ID when this recipe was fetched from Beacon; otherwise null or omitted.
   */
  recipeId?: string | null;
  /**
   * Site-wide attribution settings. Optional; an omitted stanza preserves the target install's existing values (upsert semantic).
   */
  tracking?: {
    /**
     * The URL parameter name used for affiliate referral links (e.g. 'ref' produces ?ref=slug). Migration-critical. Must match the source platform's parameter name so existing links keep resolving.
     */
    urlKey?: string;
    /**
     * Minimum character length for a collaborator's tracking slug. Aliases shorter than this value are rejected.
     */
    minimumIdLength?: number;
  };
  /**
   * Site-wide commerce settings. Optional; an omitted stanza preserves the target install's existing values (upsert semantic).
   */
  commerce?: {
    /**
     * Default currency identifier for records that don't specify one. Resolved at apply time against CurrencyProviderService.
     */
    defaultCurrency?: string;
  };
  /**
   * The org's own trigger events the recipe uses, keyed by recipe-local identifier. Siren Cloud only. A program or distributor names one as an engagement trigger with the type customEvent:<key>. On import Siren reuses the org's active event with the same name, ignoring case, or makes a new one with its own address, and wires the programs and distributors to it. New events count toward the plan's limit.
   */
  customEvents?: {
    [k: string]: CustomEvent;
  };
  /**
   * Records the recipe uses but does not create, keyed by an identifier a distributor's program limit names where it would name a program or program group key. The person importing the recipe chooses each record, and the apply request carries the answers in variableAnswers.
   */
  variables?: {
    [k: string]: Variable;
  };
  /**
   * Programs keyed by recipe-local identifier. Other stanzas reference programs by this key. An entry may instead be a reference, {"targetId": <id>}, to one that already exists (see recordReference).
   */
  programs?: {
    [k: string]: {
      [k: string]: unknown;
    };
  };
  /**
   * Program groups keyed by recipe-local identifier. Groups reference their member programs by program key. An entry may instead be a reference, {"targetId": <id>}, to one that already exists (see recordReference).
   */
  programGroups?: {
    [k: string]: {
      [k: string]: unknown;
    };
  };
  /**
   * Distributors keyed by recipe-local identifier. An entry may instead be a reference, {"targetId": <id>}, to one that already exists (see recordReference).
   */
  distributors?: {
    [k: string]: {
      [k: string]: unknown;
    };
  };
  /**
   * Collaborator groups keyed by recipe-local identifier. Groups reference their member collaborators by collaborator key, and bind to programs and distributors via programKeys and distributorKeys. An entry may instead be a reference, {"targetId": <id>}, to one that already exists (see recordReference).
   */
  collaboratorGroups?: {
    [k: string]: {
      [k: string]: unknown;
    };
  };
  /**
   * Collaborators keyed by recipe-local identifier. Upsert by email at apply time; the recipe-local key exists only for references from mappings and bindings.
   */
  collaborators?: {
    [k: string]: Collaborator;
  };
  /**
   * Products keyed by recipe-local identifier. Each names a product Siren already has by SKU, or a store listing by its store's id, and sets its name and owners. Products come from stores, so an entry only creates one when it names the store's id for it. Applied after collaborators, so owners can name collaborators the same recipe adds.
   */
  products?: {
    [k: string]: Product;
  };
  /**
   * Cross-system identity bridges. Each entry maps a Siren-owned entity (localType + localKey into a recipe stanza) to an external-system entity (externalType + externalId). Registry-backed on both type fields; unknown pairings surface in the preview as requiring an integration the install lacks. Export emits only localTypes that have a recipe stanza (collaborator, program, distributor) so localKey resolves on re-import; runtime-only mappings such as opportunity→collaborator lifetime bindings are per-customer history and are intentionally excluded.
   */
  mappings?: Mapping[];
  /**
   * Custom (internal) currencies keyed by recipe-local identifier. Programs and autofulfillers reference these by currency code.
   */
  currencies?: {
    [k: string]: Currency;
  };
  /**
   * Autofulfiller mappings keyed by recipe-local identifier. Each binds a currency to a fulfillment method.
   */
  autofulfillers?: {
    [k: string]: Autofulfiller;
  };
  /**
   * Condition sets keyed by recipe-local identifier. Each is a named list of up to three conditions about a person, such as "in the Standard program for at least 60 days". An enroller starts from one by naming its key in setKey. A condition setting that names a program, distributor or collaborator group names it by this recipe's key for that record. Made just before the enrollers, through the same checks as a set a manager makes. Only a build and plan with condition sets (Plus and Pro, and Siren Cloud on a Plus plan or higher) make them. Anywhere else the rest of the recipe applies and each set is reported skipped, with every enroller that starts from it. Applying the recipe again keeps the set an earlier apply made when its conditions, with keys turned into ids, come out the same, as they do for a set that names no record. A set that names a record this apply made is about different records, so a second apply makes a second set.
   */
  conditionSets?: {
    [k: string]: ConditionSet;
  };
  /**
   * Enrollers keyed by recipe-local identifier. Each is a rule that adds a person to programs, distributors and collaborator groups, or takes them out, when its starting moment happens to them. Places are named by the keys of the programs, distributors and collaborator groups this recipe makes. Made last, once every record the recipe makes exists, through the same checks and save as an enroller a manager makes. Only a build and plan with enrollers (Plus and Pro, and Siren Cloud on a Plus plan or higher) make them. Anywhere else the rest of the recipe applies and each enroller is reported skipped. A recipe never changes an enroller that exists. Applying the recipe again makes a second set of programs, distributors and collaborator groups, so it makes a second enroller for them and leaves the first as the merchant left it. Only an enroller an earlier apply made for exactly the same places and condition set is kept as it was, and no apply reuses places today.
   */
  enrollers?: {
    [k: string]: Enroller;
  };
  /**
   * Notification rules keyed by recipe-local identifier. Each says: when an event happens, email an audience a subject and body. Siren Cloud only. A WordPress site refuses a recipe that holds any. Applying the recipe again updates the rules it made rather than making more. The approval request (applied to org_admins) and the approved and declined emails to the collaborator are one rule each, so an entry for one of them updates the rule the site already has. An entry may instead be a reference, {"targetId": <id>}, to one that already exists (see recordReference).
   */
  notifications?: {
    [k: string]: {
      [k: string]: unknown;
    };
  };
}
/**
 * One of the org's own trigger events. The org's site sends it to Siren with an API key, and it credits the collaborator the send names.
 *
 * This interface was referenced by `SirenRecipe`'s JSON-Schema
 * via the `definition` "customEvent".
 */
export interface CustomEvent {
  /**
   * The name members see, such as "Posted a comment". Unique among the org's active events, ignoring case.
   */
  name: string;
  /**
   * What the event means, shown on its page and in the trigger pickers.
   */
  description?: string;
  /**
   * The fields a send may carry, as the event types API takes them: {"fields": {"<name>": {"type": "string" | "integer" | "numeric" | "boolean", "required": bool}}}. Optional.
   */
  fieldSchema?: {
    [k: string]: unknown;
  };
}
/**
 * One record the importer chooses.
 *
 * This interface was referenced by `SirenRecipe`'s JSON-Schema
 * via the `definition` "variable".
 */
export interface Variable {
  /**
   * The kind of record, such as program or programGroup.
   */
  type: string;
  /**
   * What the import asks about, such as Dealer program.
   */
  name: string;
  /**
   * One more sentence shown under the name.
   */
  help?: string;
}
/**
 * This interface was referenced by `SirenRecipe`'s JSON-Schema
 * via the `definition` "collaborator".
 */
export interface Collaborator {
  fullName?: string;
  nickname?: string;
  /**
   * Natural key for upsert at apply time. CollaboratorSubmissionService::getOrCreateCollaborator uses this to find-or-create; when a collaborator with this email already exists on the target, the recipe's fields update it and omitted fields preserve existing values.
   */
  email: string;
  /**
   * Collaborator lifecycle status (e.g. active, pending, rejected). Registry-backed via CollaboratorStatusProvider. `invited` is honoured only with `invitation`, and otherwise applies as pending.
   */
  status: string;
  /**
   * Typed identity aliases this collaborator owns. Nested rather than a separate stanza because aliases belong to exactly one collaborator.
   */
  aliases?: Alias[];
  /**
   * Coupon codes that credit this collaborator. Each names a code, and may name the integration and the store it belongs to. A code that names neither counts at every store. Coupon codes in `aliases`, the older shape, are still accepted.
   */
  coupons?: Coupon[];
  /**
   * Intra-Siren relationships this collaborator participates in: programs, distributors and collaborator groups, named by recipe key or by the ID of an existing record. Nested on collaborator rather than a separate stanza because collaborator is always one side of every known binding junction.
   */
  bindings?: Binding[];
  /**
   * The collaborator's referral code, the one their links carry, set exactly as given and made their current code. A code another collaborator holds fails this collaborator rather than giving them a new one. Use it to keep the codes people already shared on another platform. Unlike `aliases`, it replaces the code Siren generates for a new collaborator.
   */
  referralCode?: string;
  /**
   * Custom fields kept on the collaborator, as key and text value. Keys are lower case letters, digits and underscores, starting with a letter. An empty value removes the field.
   */
  meta?: {
    [k: string]: string;
  };
  /**
   * What to do when a collaborator with this email already exists. `merge` (the default) adds what the entry names, such as bindings, aliases and coupons, and leaves their name, status and referral code alone. `update` also sets their name, status, referral code and custom fields from the entry. `skip` leaves them untouched.
   */
  onExisting?: 'merge' | 'update' | 'skip';
  /**
   * Emails the collaborator a link to set up their account, through the same invitation email the Collaborators screen sends. With status `invited` they join as invited and become a collaborator when they accept. With any other status they are added now and the email lets them set up their account. Nobody is emailed twice within a week, nobody who already has an account is emailed, and every email waits until the organization's email address is confirmed. Only platforms that send invitation emails accept it.
   */
  invitation?: {
    /**
     * The organization's own words for the email, as plain text.
     */
    message?: string | null;
    /**
     * The status an invited collaborator gets when they accept. Defaults to active.
     */
    statusOnAccept?: 'active' | 'pending';
  };
}
/**
 * This interface was referenced by `SirenRecipe`'s JSON-Schema
 * via the `definition` "alias".
 */
export interface Alias {
  /**
   * Registered alias type (e.g. tracking, coupon). Registry-backed; unknown types surface in the preview as requiring a feature the install lacks.
   */
  type: string;
  /**
   * The alias value (tracking slug, coupon code, etc). Unique within its type on the target.
   */
  code: string;
  /**
   * ISO 8601 date-time the alias was originally issued. Carried from migration sources so historical attribution stays correct; when omitted, apply uses now.
   */
  issuedDate?: string;
}
/**
 * This interface was referenced by `SirenRecipe`'s JSON-Schema
 * via the `definition` "coupon".
 */
export interface Coupon {
  /**
   * The code shoppers type.
   */
  code: string;
  /**
   * The integration the code belongs to, such as wc, edd or shopify. Omit for every integration.
   */
  integration?: string;
  /**
   * The Siren Cloud Property the code belongs to. Omit for every store, or on a WordPress site.
   */
  propertyId?: number;
}
/**
 * This interface was referenced by `SirenRecipe`'s JSON-Schema
 * via the `definition` "mapping".
 */
export interface Mapping {
  /**
   * Siren domain type on the local side (e.g. collaborator, program, distributor). Registry-backed; resolved at apply time against Siren's mapping type registry.
   */
  localType: string;
  /**
   * Key into this recipe's stanza for localType. localType 'collaborator' + localKey 'alice' resolves to recipe.collaborators.alice, which apply-time resolves to a Siren ID.
   */
  localKey: string;
  /**
   * External system type (e.g. wc_product, edd_download, llms_course, ld_course, nc_product, gf_field, user). Registry-backed; unknown types surface in the preview as requiring an integration the install lacks.
   */
  externalType: string;
  /**
   * Identifier in the external system (SKU, post ID, user ID, etc.) as a string. Apply layer coerces to the integration's native type based on externalType.
   */
  externalId: string;
}
/**
 * This interface was referenced by `SirenRecipe`'s JSON-Schema
 * via the `definition` "currency".
 */
export interface Currency {
  /**
   * Currency code. Defaults to the recipe-local key when omitted.
   */
  code?: string;
  name: string;
  symbol: string;
  symbolPosition?: 'before' | 'after';
  /**
   * Internal currency units per $1.
   */
  exchangeRate?: number;
}
/**
 * This interface was referenced by `SirenRecipe`'s JSON-Schema
 * via the `definition` "autofulfiller".
 */
export interface Autofulfiller {
  /**
   * Currency code this autofulfiller handles.
   */
  currency: string;
  /**
   * Registered fulfillment method key.
   */
  method: string;
}
/**
 * One condition set, with the fields of the condition set record.
 *
 * This interface was referenced by `SirenRecipe`'s JSON-Schema
 * via the `definition` "conditionSet".
 */
export interface ConditionSet {
  /**
   * The set's name, as the merchant sees it.
   */
  name: string;
  /**
   * Up to three conditions, all of which a person must meet.
   *
   * @minItems 1
   * @maxItems 3
   */
  conditions:
    | [
        {
          /**
           * The condition's id, such as in_program_for_days or last_conversion_days. A condition this site doesn't have skips the set.
           */
          id: string;
          /**
           * The condition's settings, as the condition set record takes them. A setting that names programs, distributors or collaborator groups holds this recipe's keys for them, never ids.
           */
          args?: {
            [k: string]: unknown;
          };
        }
      ]
    | [
        {
          /**
           * The condition's id, such as in_program_for_days or last_conversion_days. A condition this site doesn't have skips the set.
           */
          id: string;
          /**
           * The condition's settings, as the condition set record takes them. A setting that names programs, distributors or collaborator groups holds this recipe's keys for them, never ids.
           */
          args?: {
            [k: string]: unknown;
          };
        },
        {
          /**
           * The condition's id, such as in_program_for_days or last_conversion_days. A condition this site doesn't have skips the set.
           */
          id: string;
          /**
           * The condition's settings, as the condition set record takes them. A setting that names programs, distributors or collaborator groups holds this recipe's keys for them, never ids.
           */
          args?: {
            [k: string]: unknown;
          };
        }
      ]
    | [
        {
          /**
           * The condition's id, such as in_program_for_days or last_conversion_days. A condition this site doesn't have skips the set.
           */
          id: string;
          /**
           * The condition's settings, as the condition set record takes them. A setting that names programs, distributors or collaborator groups holds this recipe's keys for them, never ids.
           */
          args?: {
            [k: string]: unknown;
          };
        },
        {
          /**
           * The condition's id, such as in_program_for_days or last_conversion_days. A condition this site doesn't have skips the set.
           */
          id: string;
          /**
           * The condition's settings, as the condition set record takes them. A setting that names programs, distributors or collaborator groups holds this recipe's keys for them, never ids.
           */
          args?: {
            [k: string]: unknown;
          };
        },
        {
          /**
           * The condition's id, such as in_program_for_days or last_conversion_days. A condition this site doesn't have skips the set.
           */
          id: string;
          /**
           * The condition's settings, as the condition set record takes them. A setting that names programs, distributors or collaborator groups holds this recipe's keys for them, never ids.
           */
          args?: {
            [k: string]: unknown;
          };
        }
      ];
}
/**
 * One enroller, with the fields of the enroller record. The save checks what the schema leaves open, such as the starting moment's settings, the longest time limit and a place no list may hold.
 *
 * This interface was referenced by `SirenRecipe`'s JSON-Schema
 * via the `definition` "enroller".
 */
export interface Enroller {
  /**
   * The enroller's name, as the merchant sees it. The enroller save checks its length.
   */
  name: string;
  /**
   * The status it arrives with: draft does nothing yet, active acts each time its trigger happens, inactive is paused. Defaults to active. It acts only on what happens after it is made, so applying the recipe moves no one.
   */
  status?: 'draft' | 'active' | 'inactive';
  /**
   * The switch recipes carried before statuses, read when status is absent. true makes the enroller active, and false makes it a draft, since it has never run on this site.
   */
  enabled?: boolean;
  /**
   * The starting moment, a rule trigger id such as approved. A moment this site doesn't offer skips the enroller.
   */
  triggerId: string;
  /**
   * The starting moment's settings, as the enroller record takes them. Defaults to none. Name the condition set a moment starts from with setKey, not here.
   */
  triggerArgs?: {
    [k: string]: unknown;
  };
  /**
   * The condition set the starting moment watches, by its key in recipe.conditionSets, for a moment such as condition_set_entered that takes one. The import puts the id of the set it made or kept into the moment's condition set setting. When the set isn't made, the enroller isn't either.
   */
  setKey?: string;
  /**
   * Programs to add people to, referenced by key into recipe.programs.
   */
  addProgramKeys?: string[];
  /**
   * Distributors to add people to, referenced by key into recipe.distributors.
   */
  addDistributorKeys?: string[];
  /**
   * Collaborator groups to add people to, referenced by key into recipe.collaboratorGroups.
   */
  addGroupKeys?: string[];
  /**
   * Programs to take people out of, referenced by key into recipe.programs.
   */
  removeProgramKeys?: string[];
  /**
   * Distributors to take people out of, referenced by key into recipe.distributors.
   */
  removeDistributorKeys?: string[];
  /**
   * Collaborator groups to take people out of, referenced by key into recipe.collaboratorGroups.
   */
  removeGroupKeys?: string[];
  /**
   * How many days what the enroller adds stays. Omit it for no limit.
   */
  addForDays?: number;
  /**
   * Whether the enroller acts only while the person matches. When they stop matching, it takes them out of what it added them to and puts them back where it took them from. Defaults to false.
   */
  onlyWhileMatching?: boolean;
}
/**
 * A record that already exists in the org the recipe is applied to, named by its ID, in place of a definition. A program, program group, distributor, collaborator group or notification entry may be one. Apply makes and changes nothing for it, and validation refuses an ID the org doesn't have, another org's among them. No other entry may name its key: a binding names an existing record by its own targetId, and a program limit by a variable. A filtered export (GET /recipes/export with ids) writes these records this way, so applying it back to the same org changes nothing.
 *
 * This interface was referenced by `SirenRecipe`'s JSON-Schema
 * via the `definition` "recordReference".
 */
export interface RecordReference {
  /**
   * The ID of the existing record.
   */
  targetId: number;
}
/**
 * This interface was referenced by `SirenRecipe`'s JSON-Schema
 * via the `definition` "notification".
 */
export interface Notification {
  /**
   * When the email goes: someone applies, an application is approved or declined, a collaborator joins more, a reward is earned, approved, reversed or held for review, a payout is sent, an automatic payout fails, a payout waits on the collaborator's Stripe or PayPal setup, a collaborator needs to set up payouts, or a store connection breaks.
   */
  event:
    | 'applied'
    | 'approved'
    | 'declined'
    | 'joined'
    | 'reward_earned'
    | 'reward_approved'
    | 'reward_reversed'
    | 'payout_sent'
    | 'reward_held'
    | 'payout_failed'
    | 'payout_waiting'
    | 'payout_setup'
    | 'store_connection_broken';
  /**
   * Who the email goes to. property_admins is offered only on the reward events, and reward_held emails only the merchant's side. custom goes to customAddress.
   */
  audience: 'collaborator' | 'org_admins' | 'property_admins' | 'custom';
  /**
   * The subject. It may carry merge tags such as {org.name}.
   */
  subject: string;
  /**
   * The body. Plain text, where each blank line starts a new paragraph, or an editor document with type doc. It may carry merge tags such as {collaborator.nickname}.
   */
  body:
    | string
    | {
        type: 'doc';
        [k: string]: unknown;
      };
  /**
   * Whether the rule sends. Defaults to true.
   */
  enabled?: boolean;
  /**
   * The address a custom audience rule goes to. Required while a custom rule is on.
   */
  customAddress?: string;
  /**
   * Optional. The title the merchant sees for this rule in their own notifications list, in plain text. The list keeps the generated sentence beside it. It never goes in an email. Applying the recipe again leaves a saved rule's name alone when the entry has none, and an empty name clears it.
   */
  name?: string;
  /**
   * Optional. A short note for the merchant's own list, in plain text. It never goes in an email.
   */
  description?: string;
  /**
   * Optional. The short text an inbox shows as the preview line, and a portal notice shows as its summary. Plain text that may carry merge tags such as {org.name}. Applying the recipe again leaves a saved rule's teaser alone when the entry has none, and null counts as none, the same as leaving the field out. An empty teaser clears it.
   */
  teaser?: string | null;
}
/**
 * This interface was referenced by `SirenRecipe`'s JSON-Schema
 * via the `definition` "program".
 */
export interface Program {
  name: string;
  description: string;
  status: 'active' | 'inactive';
  /**
   * Registered incentive type key. Resolved at apply time against IncentiveStorageService.
   */
  incentiveType: string;
  /**
   * Registered incentive resolver key. Resolved at apply time against IncentiveResolverStorageService.
   */
  incentiveResolverType: string;
  /**
   * Type-specific arguments whose shape depends on incentiveType (e.g. transactionPercent for saleTransactionPercentage, payoutPerTransaction for saleFixedPerTransaction, payoutPerProduct for saleFixedPerProduct, payoutPerLead + leadRequalificationDays for leadFixed). Not schema-enforced here because the set of incentive types is registry-backed and extension packages add their own; per-type validation happens at apply time. Leaves room to later publish per-type sub-schemas that the preview layer can look up and enforce.
   */
  incentiveArgs?: {
    [k: string]: unknown;
  };
  /**
   * Currency identifier. Resolved at apply time against CurrencyProviderService.
   */
  units: string;
  /**
   * When true, conversions produced by this program are auto-approved rather than held pending operator review.
   */
  autoApprove?: boolean;
  /**
   * Attribution window in days. Controls how long an engagement from this program remains eligible to convert.
   */
  expirationDays?: number;
  /**
   * Conversion types this program responds to (e.g. sale, renewal, lead). Registry-backed; unknown values surface in the preview as requiring a feature the install lacks.
   */
  activeConversionTypes?: string[];
  /**
   * Engagement triggers this program listens to, with optional score weighting.
   */
  engagementTypes?: EngagementListener[];
  /**
   * Transaction detail compilers applied when evaluating this program.
   */
  transactionCompilers?: string[];
  lineItemFilters?: LineItemFilters;
  /**
   * Post-conversion action strategies bound to this program. Each entry references a registered PostConversionActionStrategy by type ID. Concrete actions own any additional configuration via their own datastores.
   */
  postConversionActions?: ProgramPostConversionAction[];
  /**
   * Engagement (customer) filter ids this program opts into — vetoes applied before an engagement is created (e.g. suppressAttributedOpportunity). Registry-backed; an id with no registered filter is a harmless no-op at apply time.
   */
  engagementFilters?: string[];
  /**
   * Whether the program leaves out a collaborator's own purchases and the leads or events they send themselves, matched by their store account or email. Left out, the program leaves them out. A points or loyalty program that rewards members for what they buy sets it to false.
   */
  excludeOwnPurchases?: boolean;
  /**
   * Whether the program credits nobody on an order another collaborator placed, matched by that collaborator's store account. Left out, the program pays the referrer of a collaborator as it would any customer's.
   */
  excludeOtherCollaboratorsPurchases?: boolean;
}
/**
 * One engagement trigger an entity (program or distributor) listens to, with optional score weighting and calculation strategy.
 *
 * This interface was referenced by `SirenRecipe`'s JSON-Schema
 * via the `definition` "engagementListener".
 */
export interface EngagementListener {
  /**
   * Registered engagement trigger key, or customEvent:<key> for one of the recipe's own events in the customEvents stanza.
   */
  type: string;
  /**
   * Score weight for this engagement. Used by the 'fixed' calculation type. When omitted, the apply-time default is used.
   */
  value?: number;
  /**
   * Registered engagement/metric calculation strategy key (e.g. 'fixed', 'upline', 'downline'). Defaults to 'fixed' when omitted. Registry-backed; unknown values surface in the preview as requiring a feature the install lacks.
   */
  calculationType?: string;
  /**
   * Calculation-type-specific arguments stored as config values. Shape depends on calculationType (e.g. pointsAtLayer1..pointsAtLayer5 for cascade calculations). Not schema-enforced; per-type validation happens at apply time.
   */
  args?: {
    [k: string]: unknown;
  };
}
/**
 * Filters controlling which transaction line items count toward the containing entity's rewards or pool. withSkus and inCategories reference external catalog data (WooCommerce/EDD product SKUs and taxonomy terms); these surface in the preview when the target install lacks them.
 *
 * This interface was referenced by `SirenRecipe`'s JSON-Schema
 * via the `definition` "lineItemFilters".
 */
export interface LineItemFilters {
  withTypes?: string[];
  collaboratorOwned?: boolean;
  withSkus?: string[];
  inCategories?: string[];
}
/**
 * Post-conversion action strategy attached to a program. Identified by registry key only — concrete action strategies persist any per-program configuration in their own datastores.
 *
 * This interface was referenced by `SirenRecipe`'s JSON-Schema
 * via the `definition` "programPostConversionAction".
 */
export interface ProgramPostConversionAction {
  /**
   * Registered PostConversionActionStrategy key.
   */
  type: string;
}
/**
 * This interface was referenced by `SirenRecipe`'s JSON-Schema
 * via the `definition` "programGroup".
 */
export interface ProgramGroup {
  name: string;
  description: string;
  /**
   * Registered sorter strategy key (e.g. newestBindingWins, oldestBindingWins). Real registry lives in GroupSorterStorageService; unknown values surface in preview as 'requires feature X'.
   */
  sorter: string;
  /**
   * Member programs, referenced by program key.
   */
  programs?: string[];
}
/**
 * This interface was referenced by `SirenRecipe`'s JSON-Schema
 * via the `definition` "distributor".
 */
export interface Distributor {
  name: string;
  description: string;
  status: 'active' | 'inactive';
  /**
   * Currency identifier. Resolved at apply time against CurrencyProviderService.
   */
  units: string;
  /**
   * Registered distribution resolver key (e.g. newestBindingWins, evenlySharedPool). Resolved at apply time against DistributionIncentiveResolverStorageService.
   */
  distributionResolver: string;
  /**
   * Type-specific arguments whose shape depends on distributionResolver. Not schema-enforced here because the set is registry-backed; per-resolver validation happens at apply time. Empty or omitted when the resolver takes no args.
   */
  distributionArgs?: {
    [k: string]: unknown;
  };
  /**
   * Pool source key. Two are recognized. revenueSinceLastDistribution pays out of the revenue counted since the last distribution, and needs at least one transaction compiler. scoreTotal pays out of the scores added up at close, and accrues nothing as sales come in. The split ids older recipes put here (evenlySharedPool, performanceSharedPool, topScoreWins) are read as revenueSinceLastDistribution. Any other value is refused, and the recipe is not applied.
   */
  distributionPoolResolver: string;
  /**
   * Type-specific arguments whose shape depends on distributionPoolResolver. Both pool sources carry percentage, an integer 0-100. For revenueSinceLastDistribution it is the share of the counted revenue that goes to the pool. For scoreTotal it is the share of the scores added up that goes to the pool, so 100 with a performance split pays each person their score in minor units. Previously stored globally in the configs table. Storing it per distributor fixes the known parallel-importer clobbering bug.
   */
  poolResolverArgs?: {
    [k: string]: unknown;
  };
  /**
   * When the distributor pays out: an ordered list of date modifier expressions applied to "now" to compute the next trigger date, such as ["first day of next month"]. Each string is passed to PHP's DateTime::modify(). If the computed date is in the past, apply bumps it forward one year. Required, with at least one expression: a distributor with no schedule never opens a period, so it scores nothing and pays nothing, and the recipe is refused. A structured alternative (e.g. monthly-on-the-first) is a future addition.
   */
  schedule?: string[];
  /**
   * Engagement triggers this distributor listens to, with optional score weighting.
   */
  engagementTypes?: DistributorEngagementListener[];
  /**
   * The parts of a sale this distributor counts, as registered transaction compiler keys, such as includeLineItems for products and subscriptions. At least one is required when the pool is revenueSinceLastDistribution, since the pool adds up the parts picked. It is also required on a scoreTotal bonus with a metric that fires on a sale, such as awardedSale, at any calculation, or with a saleValue metric: a sale counts only when a compiler picks one of its lines, and saleValue scores the total of the lines picked. Without one, such a distributor counts no sale and pays nothing, so the recipe is refused. A bonus whose metrics never read a sale, such as one paid only by credits added by hand, may leave it out.
   */
  transactionCompilers?: string[];
  lineItemFilters?: LineItemFilters;
  /**
   * Post-allocation action strategies bound to this distributor. Each entry references a registered PostAllocationActionStrategy by type ID. Concrete actions own any additional configuration via their own datastores.
   */
  postAllocationActions?: DistributorPostAllocationAction[];
  /**
   * Metric (customer) filter ids this distributor opts into — vetoes applied before a metric is created (e.g. suppressAttributedOpportunity). Registry-backed; an id with no registered filter is a harmless no-op at apply time.
   */
  metricFilters?: string[];
  /**
   * Whether the distributor leaves out a collaborator's own purchases, matched by their store account or email. Left out, the distributor leaves them out.
   */
  excludeOwnPurchases?: boolean;
  /**
   * Whether the distributor counts nothing for anyone on an order another collaborator placed, matched by that collaborator's store account. Left out, the distributor counts it as it would any customer's.
   */
  excludeOtherCollaboratorsPurchases?: boolean;
  /**
   * Conditions a person's period result must meet to be paid, such as at least 10 triggers. Each names a registered condition and its args. Checked against the conditions registry when the recipe is validated.
   */
  conditions?: {
    type: string;
    args: {
      [k: string]: unknown;
    };
  }[];
}
/**
 * One metric a distributor scores, as an engagementListener, plus the program limit of a metric that fires on a sale.
 *
 * This interface was referenced by `SirenRecipe`'s JSON-Schema
 * via the `definition` "distributorEngagementListener".
 */
export interface DistributorEngagementListener {
  type: string;
  /**
   * What one trigger scores at the fixed calculation, a whole number. On a scoreTotal pool each score is paid as money, so value is an amount in the distributor's minor units, the unit a program's payoutPerTransaction uses: 30000 pays $300 for each customer in USD. There it must be 1 or more, except on the manual metric, where a credit added by hand may carry its own amount. On a revenueSinceLastDistribution pool it is a weight that sets each person's share of the pool. When omitted, apply stores 1.
   */
  value?: number;
  /**
   * How each trigger is scored. fixed, the default when omitted, scores value each time. saleValue scores a percent of what the sale is worth to the distributor, in minor units, and needs args.rate. It works only on a metric that fires on a sale, such as awardedSale. On a scoreTotal pool its score is paid as money. On a revenueSinceLastDistribution pool it is a weight, and it can't sit beside a fixed metric. Other registered keys take their own args.
   */
  calculationType?: string;
  /**
   * Arguments of the calculation, stored as config values. saleValue takes rate, the percent of each sale's value, above 0 and at most 100, with decimals allowed: 5 pays 5 percent of each sale. fixed reads value instead. Other calculations take their own, such as pointsAtLayer1..pointsAtLayer5 for cascade calculations.
   */
  args?: {
    [k: string]: unknown;
  };
  /**
   * The programs whose awarded sales the metric counts. programScope is any or listed. programs and programGroups name keys of the recipe's programs and programGroups stanzas.
   */
  triggerArgs?: {
    programScope?: 'any' | 'listed';
    programs?: string[];
    programGroups?: string[];
  };
}
/**
 * Post-allocation action strategy attached to a distributor. Identified by registry key only — concrete action strategies persist any per-distributor configuration in their own datastores.
 *
 * This interface was referenced by `SirenRecipe`'s JSON-Schema
 * via the `definition` "distributorPostAllocationAction".
 */
export interface DistributorPostAllocationAction {
  /**
   * Registered PostAllocationActionStrategy key.
   */
  type: string;
}
/**
 * This interface was referenced by `SirenRecipe`'s JSON-Schema
 * via the `definition` "collaboratorGroup".
 */
export interface CollaboratorGroup {
  name: string;
  description: string;
  /**
   * Registered structure resolver key (e.g. flat). Resolved at apply time against CollaboratorGroupStructureResolverProviderService.
   */
  structure: string;
  /**
   * Group members, each referencing a collaborator by recipe key. Members are populated after the collaborators stanza is processed.
   */
  members?: CollaboratorGroupMember[];
  /**
   * Programs governed by this group, referenced by program key. Binds each program to this collaborator group so only group members are eligible.
   */
  programKeys?: string[];
  /**
   * Distributors governed by this group, referenced by distributor key. Binds each distributor to this collaborator group so only group members are eligible.
   */
  distributorKeys?: string[];
}
/**
 * This interface was referenced by `SirenRecipe`'s JSON-Schema
 * via the `definition` "collaboratorGroupMember".
 */
export interface CollaboratorGroupMember {
  /**
   * Key into recipe.collaborators. Resolved at apply time to a collaborator ID.
   */
  collaboratorKey: string;
  /**
   * Structure-specific metadata for this member. Interpretation depends on the group's structure resolver. Flat structures ignore metadata; hierarchical structures may read parent pointers, weights, etc.
   */
  metadata?: {
    [k: string]: unknown;
  };
}

/** Names exported for each recipe stanza. */
export type Recipe = Omit<SirenRecipe, 'programs' | 'programGroups' | 'distributors' | 'collaboratorGroups' | 'notifications'> & {
  programs?: Record<string, Program | RecordReference>;
  programGroups?: Record<string, ProgramGroup | RecordReference>;
  distributors?: Record<string, Distributor | RecordReference>;
  collaboratorGroups?: Record<string, CollaboratorGroup | RecordReference>;
  notifications?: Record<string, Notification | RecordReference>;
};
export type RecipeTracking = NonNullable<Recipe['tracking']>;
export type RecipeCommerce = NonNullable<Recipe['commerce']>;
export type RecipeProgram = Program;
export type RecipeProgramGroup = ProgramGroup;
export type RecipeDistributor = Distributor;
export type RecipeCollaboratorGroup = CollaboratorGroup;
export type RecipeCollaborator = Collaborator;
export type RecipeProduct = Product;
export type RecipeMapping = Mapping;
export type RecipeCurrency = Currency;
export type RecipeAutofulfiller = Autofulfiller;
export type RecipeConditionSet = ConditionSet;
export type RecipeEnroller = Enroller;
