import { describe, expect, it } from 'vitest';
import { ConflictError, NeedsInputError, NotFoundError, PlanChangedError, SirenError, UnexpectedResponseError, ValidationError } from '../src/errors';
import { PlansResource } from '../src/resources/plans';
import { reply } from './http-fakes';
import { CHANGES, CLASH_QUESTION, LAUNCHED, PLAN_CHANGED, PLAN_RECIPE, RECORD_QUESTION, SIMULATION, needsInput, plan, summary } from './plans-fixtures';
import { bodyOf, pathOf, transportOver } from './record-fakes';

/*
 * `siren.plans`, on the /plans routes of Siren's ayria/plans branch
 * (lib/Plans/Database/Service/Rest). The PHP SDK has no plan calls yet, so
 * there is no PHP error mapping to match: the 409 and 422 codes map to
 * PlanChangedError and NeedsInputError here first.
 */

const recipe = { version: '1.0.0', programs: { vip: { name: 'VIP partners', status: 'active' } } };

describe('siren.plans reads', () => {
  it('lists plans with GET /plans, and reads one with GET /plans/{id}', async () => {
    const { http, transport } = transportOver([reply(200, [summary()]), reply(200, plan())]);
    const plans = new PlansResource(transport);
    expect(await plans.list()).toEqual([summary()]);
    expect(await plans.get(7)).toEqual(plan());
    expect(http.requests.map((request) => `${request.method} ${pathOf(request)}`)).toEqual(['GET /plans', 'GET /plans/7']);
  });

  it("throws NotFoundError for a plan that doesn't exist, and UnexpectedResponseError for a body with no plan", async () => {
    const missing = transportOver([reply(404, { error: "This plan doesn't exist." })]);
    await expect(new PlansResource(missing.transport).get(9)).rejects.toBeInstanceOf(NotFoundError);
    const broken = transportOver([reply(200, { id: 7 })]);
    await expect(new PlansResource(broken.transport).get(7)).rejects.toBeInstanceOf(UnexpectedResponseError);
  });

  it('reads the change report with GET /plans/{id}/changes', async () => {
    const { http, transport } = transportOver([reply(200, CHANGES)]);
    expect(await new PlansResource(transport).changes(7)).toEqual(CHANGES);
    expect(pathOf(http.requests[0])).toBe('/plans/7/changes');
  });

  it('refuses an id that is not a positive whole number before sending', async () => {
    const { http, transport } = transportOver([]);
    const plans = new PlansResource(transport);
    for (const id of [0, -1, 1.5, Number.NaN]) await expect(plans.get(id)).rejects.toBeInstanceOf(SirenError);
    expect(http.requests).toHaveLength(0);
  });
});

describe('siren.plans writes', () => {
  it('creates a plan with POST /plans, sending only what was given', async () => {
    const { http, transport } = transportOver([reply(201, plan({ version: 1 }))]);
    const made = await new PlansResource(transport).create({ name: 'Spring partners', document: PLAN_RECIPE });
    expect(made.version).toBe(1);
    expect(http.requests[0]!.method).toBe('POST');
    expect(bodyOf(http.requests[0])).toEqual({ name: 'Spring partners', description: '', document: PLAN_RECIPE });
  });

  it('updates a plan with PUT /plans/{id} at the version read, and refuses a missing version before sending', async () => {
    const { http, transport } = transportOver([reply(200, plan({ version: 3, name: 'Renamed' }))]);
    const plans = new PlansResource(transport);
    await expect(plans.update(7, { version: 0, name: 'x' })).rejects.toThrow(/version/);
    expect(http.requests).toHaveLength(0);
    expect((await plans.update(7, { version: 2, name: 'Renamed' })).version).toBe(3);
    expect(http.requests[0]!.method).toBe('PUT');
    expect(bodyOf(http.requests[0])).toEqual({ version: 2, name: 'Renamed' });
  });

  it('maps a 409 plan_changed to PlanChangedError, a ConflictError, and sends the write once', async () => {
    const { http, transport } = transportOver([reply(409, PLAN_CHANGED)]);
    const error = await new PlansResource(transport).update(7, { version: 1, name: 'x' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PlanChangedError);
    expect(error).toBeInstanceOf(ConflictError);
    expect(http.requests).toHaveLength(1);
  });

  it('deletes a plan with DELETE /plans/{id}, which Siren answers 204', async () => {
    const { http, transport } = transportOver([reply(204)]);
    await new PlansResource(transport).delete(7);
    expect(http.requests[0]!.method).toBe('DELETE');
    expect(pathOf(http.requests[0])).toBe('/plans/7');
  });

  it('launches with POST /plans/{id}/launch at the version, and answers the import', async () => {
    const { http, transport } = transportOver([reply(202, LAUNCHED)]);
    expect(await new PlansResource(transport).launch(7, { version: 2 })).toEqual(LAUNCHED);
    expect(bodyOf(http.requests[0])).toEqual({ version: 2 });
  });

  it('simulates with POST /plans/{id}/simulate, the scenario under scenario', async () => {
    const scenario = { actions: [{ type: 'site_visited', as: 'visit', payload: { collaborator: 'maya' } }] };
    const { http, transport } = transportOver([reply(200, SIMULATION)]);
    expect(await new PlansResource(transport).simulate(7, scenario)).toEqual(SIMULATION);
    expect(bodyOf(http.requests[0])).toEqual({ scenario });
  });
});

describe('siren.plans.merge', () => {
  it('sends the version, recipe and answers to POST /plans/{id}/merge', async () => {
    const { http, transport } = transportOver([reply(200, plan({ version: 3 }))]);
    const merged = await new PlansResource(transport).merge(7, recipe, { version: 2, answers: { 'clash.programs.partners': 'keep' } });
    expect(merged.version).toBe(3);
    expect(pathOf(http.requests[0])).toBe('/plans/7/merge');
    expect(bodyOf(http.requests[0])).toEqual({ version: 2, recipe, answers: { 'clash.programs.partners': 'keep' } });
  });

  it('throws NeedsInputError, a ValidationError, carrying the questions Siren asks', async () => {
    const { transport } = transportOver([reply(422, needsInput([CLASH_QUESTION, RECORD_QUESTION]))]);
    const error = await new PlansResource(transport).merge(7, recipe, { version: 2 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NeedsInputError);
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as NeedsInputError).questions.map((question) => question.key)).toEqual(['clash.programs.partners', 'variables.store']);
    expect((error as NeedsInputError).code).toBe('needs_input');
  });

  it('keeps a 422 with any other code a plain ValidationError', async () => {
    const { transport } = transportOver([reply(422, { error: { message: 'The plan has problems.', code: 'plan_invalid', context: { problems: [{ path: 'programs.x', message: 'No name.' }] } } })]);
    const error = await new PlansResource(transport).merge(7, recipe, { version: 2 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect(error).not.toBeInstanceOf(NeedsInputError);
  });
});

describe('siren.plans.mergeWithAnswers', () => {
  it('asks the answerer each round and sends every answer so far until the merge saves', async () => {
    const { http, transport } = transportOver([reply(422, needsInput([CLASH_QUESTION])), reply(422, needsInput([RECORD_QUESTION])), reply(200, plan({ version: 3 }))]);
    const rounds: string[][] = [];
    const merged = await new PlansResource(transport).mergeWithAnswers(7, recipe, { version: 2 }, (questions, round) => {
      rounds.push(questions.map((question) => `${round}:${question.key}`));
      return Object.fromEntries(questions.map((question) => [question.key, question.kind === 'record' ? 12 : 'keep']));
    });
    expect(merged.version).toBe(3);
    expect(rounds).toEqual([['1:clash.programs.partners'], ['2:variables.store']]);
    expect(http.requests.map((request) => (bodyOf(request) as { answers?: unknown }).answers)).toEqual([
      undefined,
      { 'clash.programs.partners': 'keep' },
      { 'clash.programs.partners': 'keep', 'variables.store': 12 },
    ]);
  });

  it('throws the NeedsInputError when the answerer gives nothing new', async () => {
    const { http, transport } = transportOver([reply(422, needsInput([CLASH_QUESTION]))]);
    const error = await new PlansResource(transport).mergeWithAnswers(7, recipe, { version: 2 }, () => ({})).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NeedsInputError);
    expect(http.requests).toHaveLength(1);
  });

  it('lets a PlanChangedError through without asking', async () => {
    const { transport } = transportOver([reply(409, PLAN_CHANGED)]);
    let asked = false;
    const error = await new PlansResource(transport)
      .mergeWithAnswers(7, recipe, { version: 1 }, () => {
        asked = true;
        return {};
      })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PlanChangedError);
    expect(asked).toBe(false);
  });
});
