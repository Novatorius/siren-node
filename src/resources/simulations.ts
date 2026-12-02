import type { HttpTransport } from '../http';
import type { ScenarioDocument, ScenarioResult, SimulationAction } from '../recipe-types';

/** Simulations (`/simulations`) run an isolated scenario and keep no writes. */
export class SimulationsResource {
  constructor(private readonly http: HttpTransport) {}

  /** POST /simulations/scenario. The scenario is sent once because each run holds live row locks until it is undone. */
  run(scenario: ScenarioDocument): Promise<ScenarioResult> {
    return this.http.requestData<ScenarioResult>({ method: 'POST', path: '/simulations/scenario', body: scenario, retriable: false });
  }

  /** GET /simulations/actions returns the action payload schemas this Siren can simulate. */
  async actions(): Promise<SimulationAction[]> {
    const body = await this.http.requestData<{ actions: SimulationAction[] }>({ method: 'GET', path: '/simulations/actions', retriable: true });
    return body.actions;
  }
}
