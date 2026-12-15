/**
 * Running a dataset scenario against the agent (spec/evaluation/workflows.md 5).
 */

import { SCENARIOS } from './constants.js'
import { defaultRandom, systemClock } from './dependencies.js'
import { EvaluationError, errorText } from './errors.js'

import type { AgentInvoker, Clock, Random } from './dependencies.js'
import type { PredefinedScenario, Scenario, ScenarioRun } from './types.js'

/**
 * Options for {@link PredefinedScenarioExecutor}.
 */
export interface PredefinedScenarioExecutorOptions {
  /**
   * Clock for the run's start and end times. Defaults to the system clock.
   */
  clock?: Clock

  /**
   * Source of session ids. Defaults to random UUIDs.
   */
  random?: Random
}

/**
 * Runs a predefined scenario: one agent invocation per turn, in one new session.
 *
 * @example
 * ```typescript
 * const run = await new PredefinedScenarioExecutor(invoker).runScenario(scenario)
 * ```
 */
export class PredefinedScenarioExecutor {
  private readonly _invoker: AgentInvoker
  private readonly _clock: Clock
  private readonly _random: Random

  /**
   * @param invoker - Invokes the agent under evaluation
   * @param options - Clock and random dependencies
   */
  constructor(invoker: AgentInvoker, options: PredefinedScenarioExecutorOptions = {}) {
    this._invoker = invoker
    this._clock = options.clock ?? systemClock
    this._random = options.random ?? defaultRandom
  }

  /**
   * Sends the scenario's turns in order, stopping at the first that fails.
   *
   * @param scenario - The scenario to run
   * @returns The run, `FAILED` with the invoker's error text if a turn failed
   * @throws EvaluationError `Unsupported` for a simulated scenario, before invoking the agent
   */
  async runScenario(scenario: Scenario): Promise<ScenarioRun> {
    const predefined = predefinedOnly([scenario])[0]!
    const sessionId = SCENARIOS.sessionIdTemplate
      .replace('{uuid4}', () => this._random.uuid())
      .replace('{scenarioId}', () => predefined.scenarioId)
    const startTime = this._clock.now()
    let error: string | undefined
    for (const turn of predefined.turns) {
      try {
        await this._invoker({ payload: turn.input, sessionId })
      } catch (err) {
        error = errorText(err)
        break
      }
    }
    const endTime = this._clock.now()
    const outcome = error === undefined ? { status: 'COMPLETED' as const } : { status: 'FAILED' as const, error }
    return { scenarioId: predefined.scenarioId, sessionId, ...outcome, startTime, endTime }
  }
}

/**
 * Returns the scenarios unchanged if none is simulated (V-68).
 *
 * @param scenarios - Scenarios to check
 * @returns The same scenarios, typed as predefined
 * @throws EvaluationError `Unsupported` if any scenario is simulated
 */
export function predefinedOnly(scenarios: readonly Scenario[]): PredefinedScenario[] {
  const simulated = scenarios.find((scenario) => scenario.type === 'simulated')
  if (simulated) {
    throw new EvaluationError(
      'Unsupported',
      `Scenario ${simulated.scenarioId} is simulated; simulated scenarios are supported only in the Python SDK`
    )
  }
  return scenarios as PredefinedScenario[]
}
