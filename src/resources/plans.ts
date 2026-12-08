import { NeedsInputError, SirenError, UnexpectedResponseError } from '../errors';
import type { PlanQuestion } from '../errors';
import type { HttpTransport } from '../http';
import type { Recipe } from './recipes';
import { deleteRecord, isJsonObject, readList, readObject, recordId, writeRecord, writeRecordResent } from './record-requests';

/** A saved plan as `GET /plans` lists it: who it is and which version it is at. */
export interface PlanSummary {
  id: number;
  name: string;
  description: string | null;
  /** ISO 8601. */
  created: string;
  /** ISO 8601. */
  modified: string;
  /** Goes up by one on each save. A save, merge or launch names the version it read. */
  version: number;
}

/** A saved plan with its recipe document, from every route but the list. */
export interface Plan extends PlanSummary {
  /** The recipe the plan launches, as recipe.schema.json describes. */
  document: Recipe;
  /**
   * What launch would refuse in the plan as saved, each at the path launch names, where a save, update or merge
   * answers. A plan saves while it has problems, since people build it in pieces, and launch refuses until they're fixed.
   */
  problems?: PlanProblem[];
}

/** One thing launch would refuse in a plan: the recipe path, the record's key where there is one, and Siren's words. */
export interface PlanProblem {
  key?: string | null;
  path: string;
  message: string;
}

/** What `create()` sends: a name, and a recipe to start from if there is one. */
export interface CreatePlanParams {
  name: string;
  /** What the plan is for. Sent as empty text when left out, since Siren needs one. */
  description?: string | null;
  /** The recipe the plan starts with. An empty plan holds an empty recipe. */
  document?: Recipe;
}

/** What `update()` sends. `version` is the one the caller read. A document replaces the plan's recipe. */
export interface UpdatePlanParams {
  version: number;
  name?: string;
  description?: string | null;
  document?: Recipe;
}

/** What `merge()` sends beside the recipe. */
export interface MergePlanParams {
  /** The version the caller read. */
  version: number;
  /** Answers to earlier questions, by each question's `key`. */
  answers?: Record<string, unknown>;
  /** Add-on keys to merge with the recipe. */
  addOns?: string[];
}

/** One record a plan's launch touches, in the change report. */
export interface PlanChangeRecord {
  kind: string;
  key: string;
  name: string;
  /**
   * `new`, `changed`, `removed` or `existing`, `missing` for a record the plan names by id that the org lacks, and
   * `trashed` for one the org holds in its trash. An older Siren sends `missing` for both, or neither.
   */
  change: string;
  /** The id the plan named, on a missing or trashed record, which has no url. */
  id?: number;
  liveName?: string;
  url?: string;
  fields?: Array<{ label: string; was: unknown; now: unknown; [detail: string]: unknown }>;
  meta?: string[];
  removes?: string;
  [detail: string]: unknown;
}

/** One note in a change report: a stale record, a problem that stops a launch, or a notice. */
export interface PlanChangeNote {
  key?: string;
  path?: string;
  message: string;
  [detail: string]: unknown;
}

/** What `GET /plans/{id}/changes` answers: what launching the plan does to each record. Writes nothing. */
export interface PlanChanges {
  planId: number;
  name: string;
  description?: string | null;
  url?: string;
  /** How many records are new, changed, removed, already there, and on a date. */
  counts: Record<string, number>;
  records: PlanChangeRecord[];
  /**
   * How records join. `inTrash` marks a person who stays in the trash. `missing` marks a link to or from a record the
   * org lacks, which launch skips or which stops the launch, and its `text` says which. `trashed` marks a link to a
   * record in the org's trash, which launch skips.
   */
  links: Array<{ from: string; to: string; label: string; inTrash?: boolean; missing?: boolean; trashed?: boolean; [detail: string]: unknown }>;
  dated: Array<{ key: string; at: string; text: string; [detail: string]: unknown }>;
  /** Records changed in Siren since the plan was saved. */
  stale: PlanChangeNote[];
  /** What stops a launch. Empty when the plan can launch. */
  problems: PlanChangeNote[];
  warnings: PlanChangeNote[];
  /** Every email launching would send, worked out before it sends. A Siren older than the forecast sends none. */
  emails?: PlanEmailForecast;
  [detail: string]: unknown;
}

/** A person an email goes to, as the plan names them: their recipe key, id when Siren holds them, name and address. */
export interface PlanEmailPerson {
  key: string;
  id: number | null;
  name: string;
  email: string;
}

/**
 * One email to one person: the rule's id (null for one the plan makes, and for an account invitation), its name, where
 * it comes from (`plan`, `built-in`, `organization` or `invitation`), what sets it off, whom it goes to, when, and a
 * condition it waits on, such as a payout method still to set up. `to` is null when only an enroller's run picks the people.
 */
export interface PlanEmailForecastRow {
  ruleId: number | null;
  key: string | null;
  name: string;
  from: string;
  builtIn: boolean;
  trigger: string;
  because: string;
  to: PlanEmailPerson | null;
  recipient: string;
  inbox: boolean;
  if: string | null;
  when: string;
  [detail: string]: unknown;
}

/** The rows grouped by email, with whom each goes to. `also` names people only a run picks. */
export interface PlanEmailForecastGroup {
  ruleId: number | null;
  key: string | null;
  name: string;
  from: string;
  builtIn: boolean;
  count: number;
  to: string[];
  because: string;
  if: string | null;
  when: string;
  also: string | null;
  [detail: string]: unknown;
}

/** Every email a plan's launch would send: how many, to how many people, one sentence, each row and each email once. */
export interface PlanEmailForecast {
  count: number;
  people: number;
  summary: string;
  items: PlanEmailForecastRow[];
  byEmail: PlanEmailForecastGroup[];
  [detail: string]: unknown;
}

/** A scenario to run against a plan's recipe: Beacon's actions, such as a visit, a coupon and a sale. */
export interface PlanScenario {
  actions: Array<Record<string, unknown>>;
  [detail: string]: unknown;
}

/**
 * Options for `plans.simulate()`. `at` judges the plan's schedules at that
 * moment: the word `now`, or an ISO 8601 date-time with a time zone. A new
 * program that isn't switched on at `at` pays nothing. Siren answers 400
 * for any other value. Left out, each program counts as switched on.
 */
export interface PlanSimulateOptions {
  at?: string;
}

/** What `POST /plans/{id}/launch` answers: the recipe import it queued. Siren deleted the plan. */
export interface PlanLaunch {
  jobId: string;
  /** pending, processing, complete or failed. */
  status: string;
  links: { import: string };
}

/**
 * What `POST /plans/{id}/undo` answers: a new draft plan that takes away
 * what launching plan `id` made and changed, with Siren's notices about what
 * it can't undo. Nothing in the organization changes until it launches.
 */
export interface PlanUndo extends Plan {
  notices: unknown[];
}

/**
 * Answers the questions Siren asks before it merges, for
 * {@link PlansResource.mergeWithAnswers}. It gets every open question at
 * once and returns an answer for each it can, keyed by the question's `key`.
 * Returning none of them stops the loop.
 */
export type PlanAnswerer = (questions: PlanQuestion[], round: number) => Promise<Record<string, unknown>> | Record<string, unknown>;

/** How many times `mergeWithAnswers()` asks before it gives up, as `wp siren plan merge` does. */
const MAX_ROUNDS = 12;

function planOf(body: unknown, route: string): Plan {
  if (!isJsonObject(body) || typeof body.id !== 'number' || typeof body.version !== 'number' || !isJsonObject(body.document)) {
    throw new UnexpectedResponseError(`Siren answered ${route} with no plan.`, { data: body });
  }
  return body as unknown as Plan;
}

function versionOf(version: unknown, method: string): number {
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
    throw new SirenError(`${method} needs the version you read, a whole number of 1 or more.`);
  }
  return version;
}

/**
 * Saved plans (`/plans`): stage a setup change as a recipe, merge more
 * recipes into it, see what launching it would do, simulate it, and launch
 * it as one recipe import.
 *
 * Nothing in Siren changes until {@link launch}. Each write names the
 * version the caller read, and Siren refuses a stale one with
 * `PlanChangedError`. A merge that needs answers throws `NeedsInputError`
 * with the questions, and {@link mergeWithAnswers} runs that loop. Siren
 * serves these routes to a signed-in member's session. Reads retry on a
 * network error, 429 or 5xx. Writes are sent once.
 */
export class PlansResource {
  constructor(private readonly http: HttpTransport) {}

  /** Every saved plan in the org, with `GET /plans`. */
  async list(): Promise<PlanSummary[]> {
    return readList<PlanSummary>(this.http, '/plans');
  }

  /** One plan with its recipe, with `GET /plans/{id}`. */
  async get(id: number): Promise<Plan> {
    const planId = recordId(id, 'plans.get()');
    return planOf(await readObject<Record<string, unknown>>(this.http, `/plans/${planId}`), 'GET /plans/{id}');
  }

  /** Saves a new plan, empty or holding a recipe, with `POST /plans`. Nothing in Siren changes. */
  async create(params: CreatePlanParams): Promise<Plan> {
    if (typeof params.name !== 'string' || params.name.trim() === '') throw new SirenError('plans.create() needs a name.');
    // Siren takes a plan's description as text, empty included, and refuses a plan with none.
    const body: Record<string, unknown> = { name: params.name, description: params.description ?? '' };
    if (params.document !== undefined) body.document = params.document;
    return planOf(await writeRecord<Record<string, unknown>>(this.http, 'POST', '/plans', body), 'POST /plans');
  }

  /** Changes a plan's name, description or recipe, with `PUT /plans/{id}`. A document replaces the plan's recipe. */
  async update(id: number, params: UpdatePlanParams): Promise<Plan> {
    const planId = recordId(id, 'plans.update()');
    const body: Record<string, unknown> = { version: versionOf(params.version, 'plans.update()') };
    for (const key of ['name', 'description', 'document'] as const) {
      if (params[key] !== undefined) body[key] = params[key];
    }
    return planOf(await writeRecord<Record<string, unknown>>(this.http, 'PUT', `/plans/${planId}`, body), 'PUT /plans/{id}');
  }

  /** Deletes a saved plan for good, with `DELETE /plans/{id}`. Nothing else in Siren changes. */
  async delete(id: number): Promise<void> {
    const planId = recordId(id, 'plans.delete()');
    await deleteRecord<unknown>(this.http, `/plans/${planId}`);
  }

  /**
   * Merges `recipe` into a plan, with `POST /plans/{id}/merge`. Answers the
   * plan at its new version. Throws `NeedsInputError` with the questions
   * when Siren needs answers first, and saves nothing then.
   */
  async merge(id: number, recipe: Recipe, params: MergePlanParams): Promise<Plan> {
    const planId = recordId(id, 'plans.merge()');
    if (!isJsonObject(recipe)) throw new SirenError('plans.merge() takes a recipe, one JSON object.');
    const body: Record<string, unknown> = { version: versionOf(params.version, 'plans.merge()'), recipe };
    if (params.answers !== undefined && Object.keys(params.answers).length > 0) body.answers = params.answers;
    if (params.addOns !== undefined && params.addOns.length > 0) body.addOns = params.addOns;
    return planOf(await writeRecord<Record<string, unknown>>(this.http, 'POST', `/plans/${planId}/merge`, body), 'POST /plans/{id}/merge');
  }

  /**
   * Merges `recipe`, asking `answerer` each time Siren needs answers, and
   * sends the merge again with every answer so far until it saves. Starts
   * from `params.answers`. Throws `NeedsInputError` when the answerer gives
   * no new answer or Siren still asks after 12 rounds, and lets any other
   * error through, such as `PlanChangedError`.
   */
  async mergeWithAnswers(id: number, recipe: Recipe, params: MergePlanParams, answerer: PlanAnswerer): Promise<Plan> {
    let answers: Record<string, unknown> = { ...(params.answers ?? {}) };
    let last: NeedsInputError | undefined;
    for (let round = 1; round <= MAX_ROUNDS; round++) {
      try {
        return await this.merge(id, recipe, { ...params, answers });
      } catch (error) {
        if (!(error instanceof NeedsInputError) || error.questions.length === 0) throw error;
        last = error;
        const given = await answerer(error.questions, round);
        const fresh = Object.entries(given ?? {}).filter(([key, value]) => value !== undefined && answers[key] !== value);
        if (fresh.length === 0) throw error;
        answers = { ...answers, ...Object.fromEntries(fresh) };
      }
    }
    throw last!;
  }

  /** What launching the plan would do to each record, with `GET /plans/{id}/changes`. Writes nothing. */
  async changes(id: number): Promise<PlanChanges> {
    const planId = recordId(id, 'plans.changes()');
    const body = await readObject<Record<string, unknown>>(this.http, `/plans/${planId}/changes`);
    if (!Array.isArray(body.records)) throw new UnexpectedResponseError('Siren answered GET /plans/{id}/changes with no records.', { data: body });
    return body as unknown as PlanChanges;
  }

  /**
   * Runs `scenario` against the plan's recipe, with `POST /plans/{id}/simulate`,
   * and rolls back every row it writes. Answers what `siren simulate` prints:
   * the transactions, conversions, obligations and why.
   */
  async simulate(id: number, scenario: PlanScenario, options: PlanSimulateOptions = {}): Promise<Record<string, unknown>> {
    const planId = recordId(id, 'plans.simulate()');
    if (!isJsonObject(scenario) || !Array.isArray(scenario.actions)) throw new SirenError('plans.simulate() takes a scenario with a list of actions.');
    if (options.at !== undefined && (typeof options.at !== 'string' || options.at.trim() === '')) throw new SirenError('plans.simulate() takes at as the word now or a date-time with a time zone, such as 2027-03-01T00:00:00Z.');
    return writeRecordResent<Record<string, unknown>>(this.http, 'POST', `/plans/${planId}/simulate`, { scenario, ...(options.at === undefined ? {} : { at: options.at.trim() }) });
  }

  /**
   * Saves a new draft plan that undoes what launching plan `id` made and
   * changed, with `POST /plans/{id}/undo`. It works after the launch deleted
   * the plan. Siren answers 404 when it has no launch of that plan to undo.
   */
  async undo(id: number): Promise<PlanUndo> {
    const planId = recordId(id, 'plans.undo()');
    const body = await writeRecord<Record<string, unknown>>(this.http, 'POST', `/plans/${planId}/undo`, {});
    return { ...planOf(body, 'POST /plans/{id}/undo'), notices: Array.isArray(body.notices) ? body.notices : [] };
  }

  /**
   * Saves a new draft plan that undoes what one recipe import made and
   * changed, with `POST /recipes/imports/{jobId}/undo`. It answers as
   * {@link undo} does, starting from the import in place of its plan, so it
   * works for an import a plan launched and one applied straight from a
   * recipe. Siren answers 404 when it can't undo that import.
   */
  async undoImport(jobId: string): Promise<PlanUndo> {
    if (typeof jobId !== 'string' || !/^[a-zA-Z0-9]+$/.test(jobId)) throw new SirenError('plans.undoImport() takes an import id, letters and digits, as recipes.imports() lists them.');
    const body = await writeRecord<Record<string, unknown>>(this.http, 'POST', `/recipes/imports/${jobId}/undo`, {});
    return { ...planOf(body, 'POST /recipes/imports/{jobId}/undo'), notices: Array.isArray(body.notices) ? body.notices : [] };
  }

  /**
   * Launches the plan at the version the caller read, with
   * `POST /plans/{id}/launch`. Siren queues its recipe as an import and
   * deletes the plan. Follow the import with `recipes.import(jobId)`.
   */
  async launch(id: number, params: { version: number }): Promise<PlanLaunch> {
    const planId = recordId(id, 'plans.launch()');
    const body = await writeRecord<Record<string, unknown>>(this.http, 'POST', `/plans/${planId}/launch`, { version: versionOf(params.version, 'plans.launch()') });
    if (typeof body.jobId !== 'string' || body.jobId === '') throw new UnexpectedResponseError('Siren answered POST /plans/{id}/launch with no import.', { data: body });
    const links = isJsonObject(body.links) && typeof body.links.import === 'string' ? body.links.import : `/recipes/imports/${body.jobId}`;
    return { jobId: body.jobId, status: typeof body.status === 'string' ? body.status : 'pending', links: { import: links } };
  }
}
