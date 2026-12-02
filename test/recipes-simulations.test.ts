import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BadRequestError,
  ConflictError,
  PermissionError,
  ValidationError,
  type Recipe,
} from '../src/index';
import { jsonResponse, makeClient } from './helpers';

const recipe: Recipe = { version: 1, name: 'Starter affiliates', description: 'A simple affiliate program.' };

afterEach(() => vi.unstubAllGlobals());

describe('recipes', () => {
  it('checks a recipe with POST /recipes/preview and keeps the import options beside the recipe', async () => {
    const answer = { success: true, preview: { programs: [] } } as const;
    const ctx = makeClient([jsonResponse(200, answer)]);

    expect(await ctx.client.recipes.check(recipe, { configurationOnly: true, paused: true })).toEqual(answer);
    expect(ctx.lastCall()).toMatchObject({
      method: 'POST',
      url: 'https://api.sirenaffiliates.com/siren/v1/recipes/preview',
      body: { ...recipe, configurationOnly: true, paused: true },
    });
  });

  it('applies once with the route idempotency key and no dryRun option', async () => {
    const answer = { success: true, jobId: 'job42', status: 'queued', totalItems: 1, processedItems: 0, failedItems: 0, perStanzaTotals: {}, perStanzaProcessed: {} };
    const ctx = makeClient([jsonResponse(202, answer)]);

    expect(await ctx.client.recipes.apply(recipe, { importKey: 'starter-2026' })).toEqual(answer);
    expect(ctx.lastCall()).toMatchObject({
      method: 'POST',
      url: 'https://api.sirenaffiliates.com/siren/v1/recipes/apply',
      body: { ...recipe, importKey: 'starter-2026' },
    });
  });

  it('exports the requested sections and ids', async () => {
    const answer = { success: true, recipe, skipped: {} };
    const ctx = makeClient([jsonResponse(200, answer)]);

    expect(await ctx.client.recipes.export({ include: ['programs', 'collaborators'], ids: { programs: [1, 2] }, asCopy: true })).toEqual(answer);
    expect(ctx.lastCall()).toMatchObject({
      method: 'GET',
      url: 'https://api.sirenaffiliates.com/siren/v1/recipes/export?include=programs%2Ccollaborators&asCopy=true&ids%5Bprograms%5D=1%2C2',
    });
  });

  it('reads the live catalog and forwards its supported filters', async () => {
    const answer = { success: true, recipes: [], store: { integrations: ['stripe'], capabilities: ['recipes'] } };
    const ctx = makeClient([jsonResponse(200, answer)]);

    expect(await ctx.client.recipes.catalog({ goal: 'affiliate', tier: 'pro', limit: 20 })).toEqual(answer);
    expect(ctx.lastCall()).toMatchObject({
      method: 'GET',
      url: 'https://api.sirenaffiliates.com/siren/v1/recipes/catalog?goal=affiliate&tier=pro&limit=20',
    });
  });

  it('fetches a catalog recipe with the POST controller contract', async () => {
    const ctx = makeClient([jsonResponse(200, recipe)]);

    expect(await ctx.client.recipes.fetch('signed-catalog-token')).toEqual(recipe);
    expect(ctx.lastCall()).toMatchObject({
      method: 'POST',
      url: 'https://api.sirenaffiliates.com/siren/v1/recipes/fetch',
      body: { token: 'signed-catalog-token' },
    });
  });

  it('reads the schema guide and recipe imports', async () => {
    const schema = { parts: [{ name: 'programs' }] };
    const imports = { success: true, items: [] };
    const detail = { success: true, jobId: 'job42', status: 'complete', totalItems: 1, processedItems: 1, failedItems: 0, perStanzaTotals: {}, perStanzaProcessed: {} };
    const ctx = makeClient([jsonResponse(200, schema), jsonResponse(200, imports), jsonResponse(200, detail)]);

    expect(await ctx.client.recipes.schema('programs')).toEqual(schema);
    expect(await ctx.client.recipes.imports(10)).toEqual(imports);
    expect(await ctx.client.recipes.import('job42')).toEqual(detail);
    expect(ctx.calls().map((call) => [call.method, call.url])).toEqual([
      ['GET', 'https://api.sirenaffiliates.com/siren/v1/recipes/schema?part=programs'],
      ['GET', 'https://api.sirenaffiliates.com/siren/v1/recipes/imports?limit=10'],
      ['GET', 'https://api.sirenaffiliates.com/siren/v1/recipes/imports/job42'],
    ]);
  });

  it('maps an invalid recipe to the shared validation error type', async () => {
    const ctx = makeClient([jsonResponse(422, { error: { message: 'Recipe is invalid.' } })], { maxRetries: 0 });
    await expect(ctx.client.recipes.check(recipe)).rejects.toBeInstanceOf(ValidationError);
  });
});

describe('simulations', () => {
  const scenario = { actions: [{ type: 'sale', payload: { total: 19 } }] };
  const result = {
    simulated: true,
    validation: { valid: true, errors: [] },
    applied: {}, appliedKeys: {}, actions: [], ledgers: {}, records: {}, why: [], skipped: [], distributions: [], engine: {},
  };

  it('runs a scenario with or without a recipe as the document provides', async () => {
    const withRecipe = { recipe, actions: scenario.actions };
    const ctx = makeClient([jsonResponse(200, result), jsonResponse(200, result)]);

    expect(await ctx.client.simulations.run(scenario)).toEqual(result);
    expect(await ctx.client.simulations.run(withRecipe)).toEqual(result);
    expect(ctx.calls()).toEqual(expect.arrayContaining([
      expect.objectContaining({ method: 'POST', url: 'https://api.sirenaffiliates.com/siren/v1/simulations/scenario', body: scenario }),
      expect.objectContaining({ method: 'POST', url: 'https://api.sirenaffiliates.com/siren/v1/simulations/scenario', body: withRecipe }),
    ]));
  });

  it('lists live simulation action schemas', async () => {
    const actions = [{ type: 'sale', schema: { type: 'object' } }];
    const ctx = makeClient([jsonResponse(200, { actions })]);

    expect(await ctx.client.simulations.actions()).toEqual(actions);
    expect(ctx.lastCall()).toMatchObject({ method: 'GET', url: 'https://api.sirenaffiliates.com/siren/v1/simulations/actions' });
  });

  it('maps invalid scenarios, a busy engine and a plan gate through the shared status errors', async () => {
    const invalid = makeClient([jsonResponse(400, { error: { message: 'each action must have a string type.' } })], { maxRetries: 0 });
    await expect(invalid.client.simulations.run(scenario)).rejects.toBeInstanceOf(BadRequestError);

    const busy = makeClient([jsonResponse(409, { error: { code: 'simulation_busy', message: 'Another run holds the simulation engine.' } })], { maxRetries: 0 });
    await expect(busy.client.simulations.run(scenario)).rejects.toBeInstanceOf(ConflictError);

    const gated = makeClient([jsonResponse(403, { error: { code: 'plan_required', message: 'This plan does not include simulations.' } })], { maxRetries: 0 });
    await expect(gated.client.simulations.run(scenario)).rejects.toBeInstanceOf(PermissionError);
  });
});
