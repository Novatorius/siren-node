import type { HttpTransport } from '../http';
import type {
  Recipe,
  RecipeApplyOptions,
  RecipeCatalogParams,
  RecipeCatalogResponse,
  RecipeCheckResponse,
  RecipeExportOptions,
  RecipeExportResponse,
  RecipeImport,
  RecipeImportListResponse,
  RecipeSchemaGuide,
} from '../recipe-types';

/**
 * Recipes (`/recipes`) import and export Siren configuration as plain JSON.
 * `check()` validates a recipe without writing, so it is the dry run for an
 * import. `apply()` queues an import and is sent once. Pass `importKey` to
 * make an apply idempotent for this organization.
 */
export class RecipesResource {
  constructor(private readonly http: HttpTransport) {}

  /** POST /recipes/preview. This checks a recipe and never writes it. */
  check(recipe: Recipe, options: RecipeApplyOptions = {}): Promise<RecipeCheckResponse> {
    return this.http.requestData<RecipeCheckResponse>({
      method: 'POST', path: '/recipes/preview', body: { ...recipe, ...options }, retriable: false,
    });
  }

  /** POST /recipes/apply. `importKey` is the route's once-per-organization idempotency key. */
  apply(recipe: Recipe, options: RecipeApplyOptions = {}): Promise<RecipeImport> {
    return this.http.requestData<RecipeImport>({
      method: 'POST', path: '/recipes/apply', body: { ...recipe, ...options }, retriable: false,
    });
  }

  /** GET /recipes/export. `sizes` returns stanza row counts instead of a recipe. */
  export(options: RecipeExportOptions = {}): Promise<RecipeExportResponse> {
    return this.http.requestData<RecipeExportResponse>({ method: 'GET', path: '/recipes/export', query: exportQuery(options), retriable: true });
  }

  /** GET /recipes/catalog. Filters go through to the live Beacon catalog. */
  catalog(params: RecipeCatalogParams = {}): Promise<RecipeCatalogResponse> {
    return this.http.requestData<RecipeCatalogResponse>({ method: 'GET', path: '/recipes/catalog', query: { ...params }, retriable: true });
  }

  /** POST /recipes/fetch. The controller takes a Beacon recipe token in its JSON body. */
  fetch(token: string): Promise<Recipe> {
    return this.http.requestData<Recipe>({ method: 'POST', path: '/recipes/fetch', body: { token }, retriable: false });
  }

  /** GET /recipes/schema, optionally expanding one named recipe part. */
  schema(part?: string): Promise<RecipeSchemaGuide> {
    return this.http.requestData<RecipeSchemaGuide>({ method: 'GET', path: '/recipes/schema', query: { part }, retriable: true });
  }

  /** GET /recipes/imports. Siren accepts a limit from 1 through 100. */
  imports(limit?: number): Promise<RecipeImportListResponse> {
    return this.http.requestData<RecipeImportListResponse>({ method: 'GET', path: '/recipes/imports', query: { limit }, retriable: true });
  }

  /** GET /recipes/imports/{jobId}. */
  import(jobId: string): Promise<RecipeImport> {
    return this.http.requestData<RecipeImport>({ method: 'GET', path: `/recipes/imports/${encodeURIComponent(jobId)}`, retriable: true });
  }
}

function exportQuery(options: RecipeExportOptions): Record<string, string | number | boolean | undefined> {
  return {
    include: options.include?.join(','),
    sizes: options.sizes,
    asCopy: options.asCopy,
    ...Object.fromEntries(Object.entries(options.ids ?? {}).map(([stanza, ids]) => [`ids[${stanza}]`, ids.join(',')])),
  };
}
