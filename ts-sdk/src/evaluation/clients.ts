/**
 * The Evaluation service clients (spec/evaluation/api.md, workflows.md 1 and 3).
 */

import type * as dp from '@aws-sdk/client-bedrock-agentcore'
import type * as cp from '@aws-sdk/client-bedrock-agentcore-control'

import { AwsSdkCaller, evaluationUserAgent } from './aws-caller.js'
import { cloudWatchSpanCollectorFactory } from './collector.js'
import { COLLECTOR, CONSTANTS, PASSTHROUGH, WAITERS } from './constants.js'
import { systemClock } from './dependencies.js'
import { EvaluationError } from './errors.js'
import { evaluationResults, planEvaluation } from './planning.js'
import { runWaiter } from './waiter.js'

import type { AwsSdkCallerOptions } from './aws-caller.js'
import type { AwsCaller, AwsService, Clock, SpanCollectorFactory } from './dependencies.js'
import type { EvaluationResult, Level, ReferenceInputs, WaitConfig } from './types.js'

/**
 * Options for {@link EvaluationClient}, {@link DatasetClient} and {@link RecommendationClient}.
 */
export interface ServiceClientOptions extends AwsSdkCallerOptions {
  /**
   * Name of the integration making the calls, added to the user agent.
   */
  integrationSource?: string

  /**
   * Makes the service calls. Defaults to an {@link AwsSdkCaller} built from the other options.
   */
  awsCaller?: AwsCaller

  /**
   * Clock for waiters. Defaults to the system clock.
   */
  clock?: Clock
}

/**
 * Options for {@link EvaluationClient}.
 */
export interface EvaluationClientOptions extends ServiceClientOptions {
  /**
   * Builds the span collector {@link EvaluationClient.run} reads spans with. Defaults to a
   * `CloudWatchAgentSpanCollector` with this client's caller and clock.
   */
  spanCollectorFactory?: SpanCollectorFactory
}

/**
 * Parameters of {@link EvaluationClient.run}.
 */
export interface RunParams {
  /**
   * Evaluators to run, in order.
   */
  evaluatorIds: string[]

  /**
   * Session to evaluate.
   */
  sessionId: string

  /**
   * Agent whose runtime log group holds the spans, when `logGroupName` isn't given.
   */
  agentId?: string

  /**
   * Log group holding the agent's spans.
   */
  logGroupName?: string

  /**
   * Restricts `TRACE` and `TOOL_CALL` evaluators to this trace.
   */
  traceId?: string

  /**
   * Ground truth for the session.
   */
  referenceInputs?: ReferenceInputs

  /**
   * How far back from now to look for spans, in seconds. Defaults to 7 days.
   */
  lookBackTime?: number
}

type Output<T> = Omit<T, '$metadata'>

const SERVICE_OF: Record<string, AwsService> = Object.fromEntries(
  Object.values(PASSTHROUGH).flatMap((services) =>
    Object.entries<readonly string[]>(services).flatMap(([service, operations]) =>
      operations.map((operation) => [operation, service as AwsService])
    )
  )
)

abstract class ServiceClient {
  protected readonly _caller: AwsCaller
  protected readonly _clock: Clock

  /**
   * @param options - Region, credentials, user agent and dependencies
   */
  constructor(options: ServiceClientOptions = {}) {
    this._caller =
      options.awsCaller ??
      new AwsSdkCaller({
        ...options,
        clientConfig: { customUserAgent: evaluationUserAgent(options.integrationSource), ...options.clientConfig },
      })
    this._clock = options.clock ?? systemClock
  }

  protected _call<T>(operation: string, params: object): Promise<T> {
    return this._caller.call(SERVICE_OF[operation]!, operation, params as Record<string, unknown>) as Promise<T>
  }

  protected _wait<T>(name: (typeof WAITERS)[number]['name'], params: object, waitConfig: WaitConfig = {}): Promise<T> {
    const waiter = WAITERS.find((entry) => entry.name === name)!
    return runWaiter(
      waiter,
      params as Record<string, unknown>,
      waitConfig,
      (operation, input) => this._call(operation, input),
      this._clock
    ) as Promise<T>
  }
}

/**
 * Evaluates agent sessions, and manages evaluators, online evaluation configs, batch evaluations and dataset
 * generations.
 *
 * @example
 * ```typescript
 * const client = new EvaluationClient({ region: 'us-west-2' })
 * const results = await client.run({ evaluatorIds: ['Builtin.Helpfulness'], sessionId, agentId: 'my-agent' })
 * ```
 */
export class EvaluationClient extends ServiceClient {
  private readonly _spanCollectorFactory: SpanCollectorFactory
  private readonly _levels = new Map<string, Level>()

  /**
   * @param options - Region, credentials, user agent and dependencies
   */
  constructor(options: EvaluationClientOptions = {}) {
    super(options)
    this._spanCollectorFactory =
      options.spanCollectorFactory ?? cloudWatchSpanCollectorFactory(this._caller, this._clock)
  }

  /**
   * Collects a session's spans and evaluates them with each evaluator, at the evaluator's level.
   *
   * @param params - Evaluators, session, where its spans are, and reference inputs
   * @returns Every `Evaluate` result, in request order; none when the session has no spans
   * @throws EvaluationError `InvalidArgument` without `agentId` or `logGroupName`, `InvalidLevel`, or the first
   * `ServiceError`
   */
  async run(params: RunParams): Promise<EvaluationResult[]> {
    const { evaluatorIds, sessionId, agentId, logGroupName, traceId, referenceInputs } = params
    let logGroup = logGroupName
    if (logGroup === undefined) {
      if (agentId === undefined) throw new EvaluationError('InvalidArgument', 'Give agentId or logGroupName')
      logGroup = CONSTANTS.logGroupTemplate.replace('{agentId}', agentId)
    }
    const now = this._clock.now()
    const lookBackSeconds = params.lookBackTime ?? CONSTANTS.runLookBackSeconds
    const { maxWaitSeconds, pollIntervalSeconds } = COLLECTOR.runDefaults
    const spans = await this._spanCollectorFactory
      .create(logGroup, maxWaitSeconds, pollIntervalSeconds)
      .collect(sessionId, new Date(now.getTime() - lookBackSeconds * 1000), now)
    if (spans.length === 0) return []

    const results: EvaluationResult[] = []
    for (const evaluatorId of evaluatorIds) {
      const level = await this.getEvaluatorLevel(evaluatorId)
      for (const request of planEvaluation([{ evaluatorId, level }], spans, sessionId, traceId, referenceInputs)) {
        results.push(...evaluationResults(await this._call('Evaluate', request)))
      }
    }
    return results
  }

  /**
   * Returns an evaluator's level from `GetEvaluator`, remembered for this client once known.
   *
   * @param evaluatorId - Evaluator to look up
   * @returns Its level
   * @throws EvaluationError `InvalidLevel` for a level outside `SESSION`, `TRACE` and `TOOL_CALL`, or `ServiceError`
   */
  async getEvaluatorLevel(evaluatorId: string): Promise<Level> {
    const known = this._levels.get(evaluatorId)
    if (known !== undefined) return known
    const { level } = await this._call<{ level?: unknown }>('GetEvaluator', { evaluatorId })
    if (!CONSTANTS.levels.includes(level as Level)) {
      throw new EvaluationError('InvalidLevel', `Evaluator ${evaluatorId} has unknown level ${String(level)}`)
    }
    this._levels.set(evaluatorId, level as Level)
    return level as Level
  }

  /**
   * Calls `Evaluate`.
   */
  evaluate(params: dp.EvaluateCommandInput): Promise<Output<dp.EvaluateCommandOutput>> {
    return this._call('Evaluate', params)
  }

  /**
   * Calls `StartBatchEvaluation`.
   */
  startBatchEvaluation(
    params: dp.StartBatchEvaluationCommandInput
  ): Promise<Output<dp.StartBatchEvaluationCommandOutput>> {
    return this._call('StartBatchEvaluation', params)
  }

  /**
   * Calls `GetBatchEvaluation`.
   */
  getBatchEvaluation(params: dp.GetBatchEvaluationCommandInput): Promise<Output<dp.GetBatchEvaluationCommandOutput>> {
    return this._call('GetBatchEvaluation', params)
  }

  /**
   * Calls `ListBatchEvaluations`.
   */
  listBatchEvaluations(
    params: dp.ListBatchEvaluationsCommandInput
  ): Promise<Output<dp.ListBatchEvaluationsCommandOutput>> {
    return this._call('ListBatchEvaluations', params)
  }

  /**
   * Calls `StopBatchEvaluation`.
   */
  stopBatchEvaluation(
    params: dp.StopBatchEvaluationCommandInput
  ): Promise<Output<dp.StopBatchEvaluationCommandOutput>> {
    return this._call('StopBatchEvaluation', params)
  }

  /**
   * Calls `DeleteBatchEvaluation`.
   */
  deleteBatchEvaluation(
    params: dp.DeleteBatchEvaluationCommandInput
  ): Promise<Output<dp.DeleteBatchEvaluationCommandOutput>> {
    return this._call('DeleteBatchEvaluation', params)
  }

  /**
   * Calls `StartDatasetGeneration`.
   */
  startDatasetGeneration(
    params: dp.StartDatasetGenerationCommandInput
  ): Promise<Output<dp.StartDatasetGenerationCommandOutput>> {
    return this._call('StartDatasetGeneration', params)
  }

  /**
   * Calls `GetDatasetGeneration`.
   */
  getDatasetGeneration(
    params: dp.GetDatasetGenerationCommandInput
  ): Promise<Output<dp.GetDatasetGenerationCommandOutput>> {
    return this._call('GetDatasetGeneration', params)
  }

  /**
   * Calls `ListDatasetGenerations`.
   */
  listDatasetGenerations(
    params: dp.ListDatasetGenerationsCommandInput
  ): Promise<Output<dp.ListDatasetGenerationsCommandOutput>> {
    return this._call('ListDatasetGenerations', params)
  }

  /**
   * Calls `DeleteDatasetGeneration`.
   */
  deleteDatasetGeneration(
    params: dp.DeleteDatasetGenerationCommandInput
  ): Promise<Output<dp.DeleteDatasetGenerationCommandOutput>> {
    return this._call('DeleteDatasetGeneration', params)
  }

  /**
   * Calls `CreateEvaluator`.
   */
  createEvaluator(params: cp.CreateEvaluatorCommandInput): Promise<Output<cp.CreateEvaluatorCommandOutput>> {
    return this._call('CreateEvaluator', params)
  }

  /**
   * Calls `GetEvaluator`.
   */
  getEvaluator(params: cp.GetEvaluatorCommandInput): Promise<Output<cp.GetEvaluatorCommandOutput>> {
    return this._call('GetEvaluator', params)
  }

  /**
   * Calls `ListEvaluators`.
   */
  listEvaluators(params: cp.ListEvaluatorsCommandInput): Promise<Output<cp.ListEvaluatorsCommandOutput>> {
    return this._call('ListEvaluators', params)
  }

  /**
   * Calls `UpdateEvaluator`.
   */
  updateEvaluator(params: cp.UpdateEvaluatorCommandInput): Promise<Output<cp.UpdateEvaluatorCommandOutput>> {
    return this._call('UpdateEvaluator', params)
  }

  /**
   * Calls `DeleteEvaluator`.
   */
  deleteEvaluator(params: cp.DeleteEvaluatorCommandInput): Promise<Output<cp.DeleteEvaluatorCommandOutput>> {
    return this._call('DeleteEvaluator', params)
  }

  /**
   * Calls `CreateOnlineEvaluationConfig`.
   */
  createOnlineEvaluationConfig(
    params: cp.CreateOnlineEvaluationConfigCommandInput
  ): Promise<Output<cp.CreateOnlineEvaluationConfigCommandOutput>> {
    return this._call('CreateOnlineEvaluationConfig', params)
  }

  /**
   * Calls `GetOnlineEvaluationConfig`.
   */
  getOnlineEvaluationConfig(
    params: cp.GetOnlineEvaluationConfigCommandInput
  ): Promise<Output<cp.GetOnlineEvaluationConfigCommandOutput>> {
    return this._call('GetOnlineEvaluationConfig', params)
  }

  /**
   * Calls `ListOnlineEvaluationConfigs`.
   */
  listOnlineEvaluationConfigs(
    params: cp.ListOnlineEvaluationConfigsCommandInput
  ): Promise<Output<cp.ListOnlineEvaluationConfigsCommandOutput>> {
    return this._call('ListOnlineEvaluationConfigs', params)
  }

  /**
   * Calls `UpdateOnlineEvaluationConfig`.
   */
  updateOnlineEvaluationConfig(
    params: cp.UpdateOnlineEvaluationConfigCommandInput
  ): Promise<Output<cp.UpdateOnlineEvaluationConfigCommandOutput>> {
    return this._call('UpdateOnlineEvaluationConfig', params)
  }

  /**
   * Calls `DeleteOnlineEvaluationConfig`.
   */
  deleteOnlineEvaluationConfig(
    params: cp.DeleteOnlineEvaluationConfigCommandInput
  ): Promise<Output<cp.DeleteOnlineEvaluationConfigCommandOutput>> {
    return this._call('DeleteOnlineEvaluationConfig', params)
  }

  /**
   * Calls `StartBatchEvaluation`, then polls `GetBatchEvaluation` until it reports `COMPLETED` or `COMPLETED_WITH_ERRORS`.
   *
   * @param params - `StartBatchEvaluation` parameters
   * @param waitConfig - Longest wait and time between polls, in seconds
   */
  startBatchEvaluationAndWait(
    params: dp.StartBatchEvaluationCommandInput,
    waitConfig?: WaitConfig
  ): Promise<Output<dp.GetBatchEvaluationCommandOutput>> {
    return this._wait('startBatchEvaluationAndWait', params, waitConfig)
  }

  /**
   * Calls `CreateEvaluator`, then polls `GetEvaluator` until it reports `ACTIVE`.
   *
   * @param params - `CreateEvaluator` parameters
   * @param waitConfig - Longest wait and time between polls, in seconds
   */
  createEvaluatorAndWait(
    params: cp.CreateEvaluatorCommandInput,
    waitConfig?: WaitConfig
  ): Promise<Output<cp.GetEvaluatorCommandOutput>> {
    return this._wait('createEvaluatorAndWait', params, waitConfig)
  }

  /**
   * Calls `UpdateEvaluator`, then polls `GetEvaluator` until it reports `ACTIVE`.
   *
   * @param params - `UpdateEvaluator` parameters
   * @param waitConfig - Longest wait and time between polls, in seconds
   */
  updateEvaluatorAndWait(
    params: cp.UpdateEvaluatorCommandInput,
    waitConfig?: WaitConfig
  ): Promise<Output<cp.GetEvaluatorCommandOutput>> {
    return this._wait('updateEvaluatorAndWait', params, waitConfig)
  }

  /**
   * Calls `CreateOnlineEvaluationConfig`, then polls `GetOnlineEvaluationConfig` until it reports `ACTIVE`.
   *
   * @param params - `CreateOnlineEvaluationConfig` parameters
   * @param waitConfig - Longest wait and time between polls, in seconds
   */
  createOnlineEvaluationConfigAndWait(
    params: cp.CreateOnlineEvaluationConfigCommandInput,
    waitConfig?: WaitConfig
  ): Promise<Output<cp.GetOnlineEvaluationConfigCommandOutput>> {
    return this._wait('createOnlineEvaluationConfigAndWait', params, waitConfig)
  }

  /**
   * Calls `UpdateOnlineEvaluationConfig`, then polls `GetOnlineEvaluationConfig` until it reports `ACTIVE`.
   *
   * @param params - `UpdateOnlineEvaluationConfig` parameters
   * @param waitConfig - Longest wait and time between polls, in seconds
   */
  updateOnlineEvaluationConfigAndWait(
    params: cp.UpdateOnlineEvaluationConfigCommandInput,
    waitConfig?: WaitConfig
  ): Promise<Output<cp.GetOnlineEvaluationConfigCommandOutput>> {
    return this._wait('updateOnlineEvaluationConfigAndWait', params, waitConfig)
  }

  /**
   * Calls `DeleteEvaluator`, then polls `GetEvaluator` until the resource is gone.
   *
   * @param params - `DeleteEvaluator` parameters
   * @param waitConfig - Longest wait and time between polls, in seconds
   */
  deleteEvaluatorAndWait(params: cp.DeleteEvaluatorCommandInput, waitConfig?: WaitConfig): Promise<undefined> {
    return this._wait('deleteEvaluatorAndWait', params, waitConfig)
  }

  /**
   * Calls `DeleteOnlineEvaluationConfig`, then polls `GetOnlineEvaluationConfig` until the resource is gone.
   *
   * @param params - `DeleteOnlineEvaluationConfig` parameters
   * @param waitConfig - Longest wait and time between polls, in seconds
   */
  deleteOnlineEvaluationConfigAndWait(
    params: cp.DeleteOnlineEvaluationConfigCommandInput,
    waitConfig?: WaitConfig
  ): Promise<undefined> {
    return this._wait('deleteOnlineEvaluationConfigAndWait', params, waitConfig)
  }
}

/**
 * Manages datasets, their versions and examples.
 */
export class DatasetClient extends ServiceClient {
  /**
   * Calls `CreateDataset`.
   */
  createDataset(params: cp.CreateDatasetCommandInput): Promise<Output<cp.CreateDatasetCommandOutput>> {
    return this._call('CreateDataset', params)
  }

  /**
   * Calls `GetDataset`.
   */
  getDataset(params: cp.GetDatasetCommandInput): Promise<Output<cp.GetDatasetCommandOutput>> {
    return this._call('GetDataset', params)
  }

  /**
   * Calls `ListDatasets`.
   */
  listDatasets(params: cp.ListDatasetsCommandInput): Promise<Output<cp.ListDatasetsCommandOutput>> {
    return this._call('ListDatasets', params)
  }

  /**
   * Calls `UpdateDataset`.
   */
  updateDataset(params: cp.UpdateDatasetCommandInput): Promise<Output<cp.UpdateDatasetCommandOutput>> {
    return this._call('UpdateDataset', params)
  }

  /**
   * Calls `DeleteDataset`.
   */
  deleteDataset(params: cp.DeleteDatasetCommandInput): Promise<Output<cp.DeleteDatasetCommandOutput>> {
    return this._call('DeleteDataset', params)
  }

  /**
   * Calls `CreateDatasetVersion`.
   */
  createDatasetVersion(
    params: cp.CreateDatasetVersionCommandInput
  ): Promise<Output<cp.CreateDatasetVersionCommandOutput>> {
    return this._call('CreateDatasetVersion', params)
  }

  /**
   * Calls `ListDatasetVersions`.
   */
  listDatasetVersions(
    params: cp.ListDatasetVersionsCommandInput
  ): Promise<Output<cp.ListDatasetVersionsCommandOutput>> {
    return this._call('ListDatasetVersions', params)
  }

  /**
   * Calls `AddDatasetExamples`.
   */
  addDatasetExamples(params: cp.AddDatasetExamplesCommandInput): Promise<Output<cp.AddDatasetExamplesCommandOutput>> {
    return this._call('AddDatasetExamples', params)
  }

  /**
   * Calls `UpdateDatasetExamples`.
   */
  updateDatasetExamples(
    params: cp.UpdateDatasetExamplesCommandInput
  ): Promise<Output<cp.UpdateDatasetExamplesCommandOutput>> {
    return this._call('UpdateDatasetExamples', params)
  }

  /**
   * Calls `DeleteDatasetExamples`.
   */
  deleteDatasetExamples(
    params: cp.DeleteDatasetExamplesCommandInput
  ): Promise<Output<cp.DeleteDatasetExamplesCommandOutput>> {
    return this._call('DeleteDatasetExamples', params)
  }

  /**
   * Calls `ListDatasetExamples`.
   */
  listDatasetExamples(
    params: cp.ListDatasetExamplesCommandInput
  ): Promise<Output<cp.ListDatasetExamplesCommandOutput>> {
    return this._call('ListDatasetExamples', params)
  }

  /**
   * Calls `CreateDataset`, then polls `GetDataset` until it reports `ACTIVE`.
   *
   * @param params - `CreateDataset` parameters
   * @param waitConfig - Longest wait and time between polls, in seconds
   */
  createDatasetAndWait(
    params: cp.CreateDatasetCommandInput,
    waitConfig?: WaitConfig
  ): Promise<Output<cp.GetDatasetCommandOutput>> {
    return this._wait('createDatasetAndWait', params, waitConfig)
  }

  /**
   * Calls `CreateDatasetVersion`, then polls `GetDataset` until it reports `ACTIVE`, then returns `GetDataset` for the new version.
   *
   * @param params - `CreateDatasetVersion` parameters
   * @param waitConfig - Longest wait and time between polls, in seconds
   */
  createDatasetVersionAndWait(
    params: cp.CreateDatasetVersionCommandInput,
    waitConfig?: WaitConfig
  ): Promise<Output<cp.GetDatasetCommandOutput>> {
    return this._wait('createDatasetVersionAndWait', params, waitConfig)
  }

  /**
   * Calls `AddDatasetExamples`, then polls `GetDataset` until it reports `ACTIVE`.
   *
   * @param params - `AddDatasetExamples` parameters
   * @param waitConfig - Longest wait and time between polls, in seconds
   */
  addExamplesAndWait(
    params: cp.AddDatasetExamplesCommandInput,
    waitConfig?: WaitConfig
  ): Promise<Output<cp.GetDatasetCommandOutput>> {
    return this._wait('addExamplesAndWait', params, waitConfig)
  }

  /**
   * Calls `UpdateDatasetExamples`, then polls `GetDataset` until it reports `ACTIVE`.
   *
   * @param params - `UpdateDatasetExamples` parameters
   * @param waitConfig - Longest wait and time between polls, in seconds
   */
  updateExamplesAndWait(
    params: cp.UpdateDatasetExamplesCommandInput,
    waitConfig?: WaitConfig
  ): Promise<Output<cp.GetDatasetCommandOutput>> {
    return this._wait('updateExamplesAndWait', params, waitConfig)
  }

  /**
   * Calls `DeleteDatasetExamples`, then polls `GetDataset` until it reports `ACTIVE`.
   *
   * @param params - `DeleteDatasetExamples` parameters
   * @param waitConfig - Longest wait and time between polls, in seconds
   */
  deleteExamplesAndWait(
    params: cp.DeleteDatasetExamplesCommandInput,
    waitConfig?: WaitConfig
  ): Promise<Output<cp.GetDatasetCommandOutput>> {
    return this._wait('deleteExamplesAndWait', params, waitConfig)
  }

  /**
   * Calls `DeleteDataset`, then polls `GetDataset` until the resource is gone (or, with `datasetVersion`, until the dataset is `ACTIVE` again).
   *
   * @param params - `DeleteDataset` parameters
   * @param waitConfig - Longest wait and time between polls, in seconds
   */
  deleteDatasetAndWait(
    params: cp.DeleteDatasetCommandInput,
    waitConfig?: WaitConfig
  ): Promise<Output<cp.GetDatasetCommandOutput> | undefined> {
    return this._wait('deleteDatasetAndWait', params, waitConfig)
  }
}

/**
 * Starts and reads recommendations.
 */
export class RecommendationClient extends ServiceClient {
  /**
   * Calls `StartRecommendation`.
   */
  startRecommendation(
    params: dp.StartRecommendationCommandInput
  ): Promise<Output<dp.StartRecommendationCommandOutput>> {
    return this._call('StartRecommendation', params)
  }

  /**
   * Calls `GetRecommendation`.
   */
  getRecommendation(params: dp.GetRecommendationCommandInput): Promise<Output<dp.GetRecommendationCommandOutput>> {
    return this._call('GetRecommendation', params)
  }

  /**
   * Calls `ListRecommendations`.
   */
  listRecommendations(
    params: dp.ListRecommendationsCommandInput
  ): Promise<Output<dp.ListRecommendationsCommandOutput>> {
    return this._call('ListRecommendations', params)
  }

  /**
   * Calls `DeleteRecommendation`.
   */
  deleteRecommendation(
    params: dp.DeleteRecommendationCommandInput
  ): Promise<Output<dp.DeleteRecommendationCommandOutput>> {
    return this._call('DeleteRecommendation', params)
  }

  /**
   * Calls `StartRecommendation`, then polls `GetRecommendation` until it reports `COMPLETED`.
   *
   * @param params - `StartRecommendation` parameters
   * @param waitConfig - Longest wait and time between polls, in seconds
   */
  startRecommendationAndWait(
    params: dp.StartRecommendationCommandInput,
    waitConfig?: WaitConfig
  ): Promise<Output<dp.GetRecommendationCommandOutput>> {
    return this._wait('startRecommendationAndWait', params, waitConfig)
  }
}
