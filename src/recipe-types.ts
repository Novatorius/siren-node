/** A Siren recipe. It is generated from `schema/recipe.schema.json`. */
export type { Recipe, RecipeTracking, RecipeCommerce, RecipeProgram, RecipeProgramGroup, RecipeDistributor, RecipeCollaborator, RecipeProduct, RecipeMapping, RecipeCurrency, RecipeAutofulfiller, RecipeConditionSet, RecipeEnroller } from './generated/recipe';
import type { Recipe } from './generated/recipe';

export interface RecipeApplyOptions {
  configurationOnly?: boolean;
  paused?: boolean;
  /** The route uses this key to apply a recipe once per organization. */
  importKey?: string;
  source?: Record<string, unknown>;
  variableAnswers?: Record<string, unknown>;
}

export interface RecipeCheckResponse { success: true; preview: Record<string, unknown>; }
export interface RecipeImport {
  success: true;
  jobId: string;
  status: string;
  totalItems: number;
  processedItems: number;
  failedItems: number;
  perStanzaTotals: Record<string, number>;
  perStanzaProcessed: Record<string, number>;
  created?: Record<string, unknown>;
  errorMessage?: string | null;
  [key: string]: unknown;
}
export interface RecipeImportListResponse { success: true; items: RecipeImport[]; }
export interface RecipeExportOptions { include?: readonly string[]; sizes?: boolean; ids?: Record<string, readonly (string | number)[]>; asCopy?: boolean; }
export interface RecipeExportResponse { success: true; recipe?: Recipe; sizes?: Record<string, number>; skipped?: Record<string, unknown>; }
export interface RecipeCatalogParams { type?: string; goal?: string; requiredFeatures?: string; integrations?: string; tier?: string; q?: string; limit?: number; }
export interface RecipeCatalogResponse { success: true; recipes: Array<Record<string, unknown>>; store: { integrations: string[]; capabilities: string[] }; }
export interface RecipeSchemaGuide { parts: Array<Record<string, unknown>>; [key: string]: unknown; }

/** One action accepted by `POST /simulations/scenario`, from ScenarioRequestFactory. */
export interface ScenarioAction { type: string; payload: Record<string, unknown>; as?: string; }
/** A simulation document. Omit recipe to run against the organization's current setup. */
export interface ScenarioDocument { recipe?: Recipe; actions: ScenarioAction[]; }
export interface ScenarioActionOutcome { type: string; label: string | null; event: string | null; created: Record<string, number>; error: string | null; }
export interface ScenarioResult {
  simulated: true;
  validation: { valid: boolean; errors: unknown[] };
  applied: Record<string, Record<string, number>>;
  appliedKeys: Record<string, Record<string, number>>;
  actions: ScenarioActionOutcome[];
  ledgers: Record<string, unknown[]>;
  records: Record<string, unknown[]>;
  why: Record<string, unknown>[];
  skipped: Record<string, unknown>[];
  distributions: Record<string, unknown>[];
  engine: { supportedFeatures?: string[]; extensions?: string[] };
}
export interface SimulationAction { type: string; schema: Record<string, unknown>; }
