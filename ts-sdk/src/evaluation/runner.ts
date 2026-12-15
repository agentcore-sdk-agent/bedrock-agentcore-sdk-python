/**
 * The on-demand dataset runner (spec/evaluation/workflows.md 6).
 */

import { EvaluationClient } from './clients.js'
import { CONSTANTS, ON_DEMAND_RUNNER } from './constants.js'
import { defaultRandom, systemClock } from './dependencies.js'
import { EvaluationError, errorText } from './errors.js'
import { evaluationResults, planEvaluation } from './planning.js'
import { PredefinedScenarioExecutor, predefinedOnly } from './scenario.js'

import type { AwsSdkCallerOptions } from './aws-caller.js'
import type { AgentInvoker, AwsCaller, Clock, Random, SpanCollector } from './dependencies.js'
import type {
  Dataset,
  EvaluationResult,
  EvaluationRunConfig,
  PredefinedScenario,
  RunResult,
  ScenarioResult,
  ScenarioRun,
} from './types.js'

/**
 * Options for {@link OnDemandEvaluationDatasetRunner}.
 */
export interface OnDemandEvaluationDatasetRunnerOptions extends AwsSdkCallerOptions {
  /**
   * Makes the service calls. Defaults to the AWS SDK clients; when given, `region`, `credentialsProvider` and
   * `clientConfig` are unused.
   */
  awsCaller?: AwsCaller

  /**
   * Clock for scenario times and the evaluation delay. Defaults to the system clock.
   */
  clock?: Clock

  /**
   * Source of session ids. Defaults to random UUIDs.
   */
  random?: Random
}

/**
 * Runs every scenario of a dataset against the agent, then evaluates each session with `Evaluate`.
 *
 * @example
 * ```typescript
 * const runner = new OnDemandEvaluationDatasetRunner({ region: 'us-west-2' })
 * const { scenarioResults } = await runner.run({ evaluatorIds: ['Builtin.Helpfulness'] }, dataset, invoker, collector)
 * ```
 */
export class OnDemandEvaluationDatasetRunner {
  private readonly _client: EvaluationClient
  private readonly _clock: Clock
  private readonly _random: Random

  /**
   * @param options - Region, credentials and dependencies
   */
  constructor(options: OnDemandEvaluationDatasetRunnerOptions = {}) {
    this._client = new EvaluationClient(options)
    this._clock = options.clock ?? systemClock
    this._random = options.random ?? defaultRandom
  }

  /**
   * Invokes the agent for every scenario, waits `evaluationDelaySeconds` for spans, then collects and evaluates each
   * completed scenario. Agent and collector errors, and service errors from level lookups and `Evaluate`, are reported
   * per scenario; any other error from a lookup or `Evaluate` rejects the run.
   *
   * @param config - Evaluators, concurrency (default 5) and evaluation delay (default 180 seconds)
   * @param dataset - Scenarios to run
   * @param invoker - Invokes the agent under evaluation
   * @param spanCollector - Collects each scenario's spans
   * @returns One result per scenario, in dataset order
   * @throws EvaluationError `InvalidConfig` or `Unsupported` (a simulated scenario), before any call
   */
  async run(
    config: EvaluationRunConfig,
    dataset: Dataset,
    invoker: AgentInvoker,
    spanCollector: SpanCollector
  ): Promise<RunResult> {
    const {
      evaluatorIds,
      maxConcurrentScenarios = ON_DEMAND_RUNNER.defaults.maxConcurrentScenarios,
      evaluationDelaySeconds = ON_DEMAND_RUNNER.defaults.evaluationDelaySeconds,
    } = config
    if (!Array.isArray(evaluatorIds) || evaluatorIds.length === 0) {
      throw new EvaluationError('InvalidConfig', 'evaluatorIds must name at least one evaluator')
    }
    if (!Number.isInteger(maxConcurrentScenarios) || maxConcurrentScenarios < 1) {
      throw new EvaluationError('InvalidConfig', 'maxConcurrentScenarios must be an integer of at least 1')
    }
    if (!Number.isFinite(evaluationDelaySeconds) || evaluationDelaySeconds < 0) {
      throw new EvaluationError('InvalidConfig', 'evaluationDelaySeconds must be a finite number of at least 0')
    }
    const scenarios = predefinedOnly(dataset.scenarios)

    const executor = new PredefinedScenarioExecutor(invoker, { clock: this._clock, random: this._random })
    const runs = await mapConcurrently(scenarios, maxConcurrentScenarios, (scenario) => executor.runScenario(scenario))
    if (evaluationDelaySeconds > 0 && runs.some((run) => run.status === 'COMPLETED')) {
      await this._clock.sleep(evaluationDelaySeconds)
    }
    const scenarioResults = await mapConcurrently(runs, maxConcurrentScenarios, (run, i) =>
      this._evaluate(run, scenarios[i]!, evaluatorIds, spanCollector)
    )
    return { scenarioResults }
  }

  private async _evaluate(
    run: ScenarioRun,
    scenario: PredefinedScenario,
    evaluatorIds: readonly string[],
    spanCollector: SpanCollector
  ): Promise<ScenarioResult> {
    const { scenarioId, sessionId } = run
    const failed = (error: string): ScenarioResult => ({
      scenarioId,
      sessionId,
      status: 'FAILED',
      error,
      evaluatorResults: [],
    })
    if (run.status === 'FAILED') return failed(run.error ?? '')

    let spans
    try {
      spans = await spanCollector.collect(sessionId, run.startTime, run.endTime)
    } catch (err) {
      return failed(errorText(err))
    }
    const grouped = new Map<string, EvaluationResult[]>()
    if (spans.length > 0) {
      const referenceInputs = {
        ...(scenario.assertions ? { assertions: scenario.assertions } : {}),
        ...(scenario.expectedTrajectory ? { expectedTrajectory: scenario.expectedTrajectory } : {}),
      }
      const turnExpectedResponses = scenario.turns.map((turn) => turn.expectedResponse)
      for (const evaluatorId of evaluatorIds) {
        let level
        try {
          level = await this._client.getEvaluatorLevel(evaluatorId)
        } catch (err) {
          if (!isKind(err, 'ServiceError', 'InvalidLevel')) throw err
          return failed(errorText(err))
        }
        const requests = planEvaluation(
          [{ evaluatorId, level }],
          spans,
          sessionId,
          undefined,
          referenceInputs,
          turnExpectedResponses
        )
        for (const request of requests) {
          let results: EvaluationResult[]
          try {
            results = evaluationResults(await this._client.evaluate(request))
          } catch (err) {
            if (!isKind(err, 'ServiceError')) throw err
            results = [{ errorCode: CONSTANTS.runnerSdkErrorCode, errorMessage: errorText(err) }]
          }
          grouped.set(evaluatorId, [...(grouped.get(evaluatorId) ?? []), ...results])
        }
      }
    }
    const evaluatorResults = [...grouped].map(([evaluatorId, results]) => ({ evaluatorId, results }))
    return { scenarioId, sessionId, status: 'COMPLETED', evaluatorResults }
  }
}

/**
 * Maps `items` with at most `limit` calls of `fn` in flight. After a call rejects, no new call starts, and the first
 * error is raised once the calls in flight settle.
 *
 * @param items - Items to map
 * @param limit - Maximum calls in flight, at least 1
 * @param fn - Maps one item, given its index
 * @returns The results, in input order
 */
export async function mapConcurrently<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  let failure: { error: unknown } | undefined
  const worker = async (): Promise<void> => {
    while (next < items.length && !failure) {
      const i = next++
      try {
        results[i] = await fn(items[i]!, i)
      } catch (error) {
        failure ??= { error }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  if (failure) throw failure.error
  return results
}

function isKind(err: unknown, ...kinds: EvaluationError['kind'][]): boolean {
  return err instanceof EvaluationError && kinds.includes(err.kind)
}
