/**
 * The Evaluation service clients (spec/evaluation/api.md, workflows.md 1 and 3).
 */

import type * as dp from '@aws-sdk/client-bedrock-agentcore'
import type * as cp from '@aws-sdk/client-bedrock-agentcore-control'
import type { UserAgent } from '@aws-sdk/types'

import { AwsSdkCaller, evaluationUserAgent } from './aws-caller.js'
import { cloudWatchSpanCollectorFactory } from './collector.js'
import { COLLECTOR, CONSTANTS, PASSTHROUGH, WAITERS } from './constants.js'
import { systemClock } from './dependencies.js'
import { EvaluationError } from './errors.js'
import { evaluationResults, planEvaluation } from './planning.js'
import { runWaiter } from './waiter.js'

import type { AwsSdkCallerOptions } from './aws-caller.js'
import type { AwsCaller, AwsService, Clock, SpanCollectorFactory } from './dependencies.js'
import type { EvaluateRequest, EvaluationResult, Level, ReferenceInputs, WaitConfig } from './types.js'

/**
 * Options for {@link EvaluationClient}, {@link DatasetClient} and {@link RecommendationClient}.
 */
export interface ServiceClientOptions extends AwsSdkCallerOptions {
  /**
   * Name of the integration making the calls, added to the user agent.
   */
  integrationSource?: string

  /**
   * Makes the service calls. Defaults to the AWS SDK clients; when given, `region`, `credentialsProvider`,
   * `clientConfig` and `integrationSource` are unused.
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
  evaluatorIds: readonly string[]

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

const SERVICE_OF: Record<string, AwsService> = Object.fromEntries(
  Object.values(PASSTHROUGH).flatMap((services) =>
    Object.entries<readonly string[]>(services).flatMap(([service, operations]) =>
      operations.map((operation) => [operation, service as AwsService])
    )
  )
)

function withUserAgent(
  clientConfig: AwsSdkCallerOptions['clientConfig'] = {},
  integrationSource?: string
): NonNullable<AwsSdkCallerOptions['clientConfig']> {
  const theirs = clientConfig.customUserAgent
  const extra: UserAgent = typeof theirs === 'string' ? [[theirs]] : (theirs ?? [])
  return { ...clientConfig, customUserAgent: [...evaluationUserAgent(integrationSource), ...extra] }
}

abstract class ServiceClient {
  protected readonly _caller: AwsCaller
  protected readonly _clock: Clock

  /**
   * @param options - Region, credentials, user agent and dependencies
   */
  constructor(options: ServiceClientOptions = {}) {
    this._caller =
      options.awsCaller ??
      new AwsSdkCaller({ ...options, clientConfig: withUserAgent(options.clientConfig, options.integrationSource) })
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
  private readonly _levelChanges = new Map<string, number>()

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
   * @throws EvaluationError `InvalidArgument` without `agentId` or `logGroupName` or for a `lookBackTime` that isn't
   * positive, `InvalidLevel`, or the first `ServiceError`
   */
  async run(params: RunParams): Promise<EvaluationResult[]> {
    const { evaluatorIds, sessionId, agentId, logGroupName, traceId, referenceInputs, lookBackTime } = params
    if (lookBackTime !== undefined && !(Number.isFinite(lookBackTime) && lookBackTime > 0)) {
      throw new EvaluationError('InvalidArgument', 'lookBackTime must be a positive number of seconds')
    }
    let logGroup = logGroupName
    if (!logGroup) {
      if (!agentId) throw new EvaluationError('InvalidArgument', 'Give agentId or logGroupName')
      logGroup = CONSTANTS.logGroupTemplate.replace('{agentId}', () => agentId)
    }
    const now = this._clock.now()
    const lookBackSeconds = lookBackTime ?? CONSTANTS.runLookBackSeconds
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

  protected override async _call<T>(operation: string, params: object): Promise<T> {
    const response = await super._call<T>(operation, params)
    if (operation === 'UpdateEvaluator' || operation === 'DeleteEvaluator') {
      const { evaluatorId } = params as { evaluatorId: string }
      this._levels.delete(evaluatorId)
      this._levelChanges.set(evaluatorId, (this._levelChanges.get(evaluatorId) ?? 0) + 1)
    }
    return response
  }

  /**
   * Returns an evaluator's level from `GetEvaluator`, remembered for this client once known, until this
   * client updates or deletes the evaluator.
   *
   * @param evaluatorId - Evaluator to look up
   * @returns Its level
   * @throws EvaluationError `InvalidLevel` for a level outside `SESSION`, `TRACE` and `TOOL_CALL`, or `ServiceError`
   */
  async getEvaluatorLevel(evaluatorId: string): Promise<Level> {
    const known = this._levels.get(evaluatorId)
    if (known !== undefined) return known
    const changes = this._levelChanges.get(evaluatorId)
    const { level } = await this._call<{ level?: unknown }>('GetEvaluator', { evaluatorId })
    if (!CONSTANTS.levels.includes(level as Level)) {
      throw new EvaluationError('InvalidLevel', `Evaluator ${evaluatorId} has unknown level ${String(level)}`)
    }
    // An update or delete that finished during the lookup may have changed the level.
    if (this._levelChanges.get(evaluatorId) === changes) this._levels.set(evaluatorId, level as Level)
    return level as Level
  }

  /**
   * Calls `Evaluate`.
   *
   * @param params - `Evaluate` parameters
   * @returns The `Evaluate` response
   */
  async evaluate(params: EvaluateRequest | dp.EvaluateRequest): Promise<dp.EvaluateResponse> {
    return this._call('Evaluate', params)
  }

  /**
   * Calls `StartBatchEvaluation`.
   *
   * @param params - `StartBatchEvaluation` parameters
   * @returns The `StartBatchEvaluation` response
   */
  async startBatchEvaluation(params: dp.StartBatchEvaluationRequest): Promise<dp.StartBatchEvaluationResponse> {
    return this._call('StartBatchEvaluation', params)
  }

  /**
   * Calls `GetBatchEvaluation`.
   *
   * @param params - `GetBatchEvaluation` parameters
   * @returns The `GetBatchEvaluation` response
   */
  async getBatchEvaluation(params: dp.GetBatchEvaluationRequest): Promise<dp.GetBatchEvaluationResponse> {
    return this._call('GetBatchEvaluation', params)
  }

  /**
   * Calls `ListBatchEvaluations`.
   *
   * @param params - `ListBatchEvaluations` parameters
   * @returns The `ListBatchEvaluations` response
   */
  async listBatchEvaluations(params: dp.ListBatchEvaluationsRequest = {}): Promise<dp.ListBatchEvaluationsResponse> {
    return this._call('ListBatchEvaluations', params)
  }

  /**
   * Calls `StopBatchEvaluation`.
   *
   * @param params - `StopBatchEvaluation` parameters
   * @returns The `StopBatchEvaluation` response
   */
  async stopBatchEvaluation(params: dp.StopBatchEvaluationRequest): Promise<dp.StopBatchEvaluationResponse> {
    return this._call('StopBatchEvaluation', params)
  }

  /**
   * Calls `DeleteBatchEvaluation`.
   *
   * @param params - `DeleteBatchEvaluation` parameters
   * @returns The `DeleteBatchEvaluation` response
   */
  async deleteBatchEvaluation(params: dp.DeleteBatchEvaluationRequest): Promise<dp.DeleteBatchEvaluationResponse> {
    return this._call('DeleteBatchEvaluation', params)
  }

  /**
   * Calls `StartDatasetGeneration`.
   *
   * @param params - `StartDatasetGeneration` parameters
   * @returns The `StartDatasetGeneration` response
   */
  async startDatasetGeneration(params: dp.StartDatasetGenerationRequest): Promise<dp.StartDatasetGenerationResponse> {
    return this._call('StartDatasetGeneration', params)
  }

  /**
   * Calls `GetDatasetGeneration`.
   *
   * @param params - `GetDatasetGeneration` parameters
   * @returns The `GetDatasetGeneration` response
   */
  async getDatasetGeneration(params: dp.GetDatasetGenerationRequest): Promise<dp.GetDatasetGenerationResponse> {
    return this._call('GetDatasetGeneration', params)
  }

  /**
   * Calls `ListDatasetGenerations`.
   *
   * @param params - `ListDatasetGenerations` parameters
   * @returns The `ListDatasetGenerations` response
   */
  async listDatasetGenerations(params: dp.ListDatasetGenerationsRequest): Promise<dp.ListDatasetGenerationsResponse> {
    return this._call('ListDatasetGenerations', params)
  }

  /**
   * Calls `DeleteDatasetGeneration`.
   *
   * @param params - `DeleteDatasetGeneration` parameters
   * @returns The `DeleteDatasetGeneration` response
   */
  async deleteDatasetGeneration(
    params: dp.DeleteDatasetGenerationRequest
  ): Promise<dp.DeleteDatasetGenerationResponse> {
    return this._call('DeleteDatasetGeneration', params)
  }

  /**
   * Calls `CreateEvaluator`.
   *
   * @param params - `CreateEvaluator` parameters
   * @returns The `CreateEvaluator` response
   */
  async createEvaluator(params: cp.CreateEvaluatorRequest): Promise<cp.CreateEvaluatorResponse> {
    return this._call('CreateEvaluator', params)
  }

  /**
   * Calls `GetEvaluator`.
   *
   * @param params - `GetEvaluator` parameters
   * @returns The `GetEvaluator` response
   */
  async getEvaluator(params: cp.GetEvaluatorRequest): Promise<cp.GetEvaluatorResponse> {
    return this._call('GetEvaluator', params)
  }

  /**
   * Calls `ListEvaluators`.
   *
   * @param params - `ListEvaluators` parameters
   * @returns The `ListEvaluators` response
   */
  async listEvaluators(params: cp.ListEvaluatorsRequest = {}): Promise<cp.ListEvaluatorsResponse> {
    return this._call('ListEvaluators', params)
  }

  /**
   * Calls `UpdateEvaluator`.
   *
   * @param params - `UpdateEvaluator` parameters
   * @returns The `UpdateEvaluator` response
   */
  async updateEvaluator(params: cp.UpdateEvaluatorRequest): Promise<cp.UpdateEvaluatorResponse> {
    return this._call('UpdateEvaluator', params)
  }

  /**
   * Calls `DeleteEvaluator`.
   *
   * @param params - `DeleteEvaluator` parameters
   * @returns The `DeleteEvaluator` response
   */
  async deleteEvaluator(params: cp.DeleteEvaluatorRequest): Promise<cp.DeleteEvaluatorResponse> {
    return this._call('DeleteEvaluator', params)
  }

  /**
   * Calls `CreateOnlineEvaluationConfig`.
   *
   * @param params - `CreateOnlineEvaluationConfig` parameters
   * @returns The `CreateOnlineEvaluationConfig` response
   */
  async createOnlineEvaluationConfig(
    params: cp.CreateOnlineEvaluationConfigRequest
  ): Promise<cp.CreateOnlineEvaluationConfigResponse> {
    return this._call('CreateOnlineEvaluationConfig', params)
  }

  /**
   * Calls `GetOnlineEvaluationConfig`.
   *
   * @param params - `GetOnlineEvaluationConfig` parameters
   * @returns The `GetOnlineEvaluationConfig` response
   */
  async getOnlineEvaluationConfig(
    params: cp.GetOnlineEvaluationConfigRequest
  ): Promise<cp.GetOnlineEvaluationConfigResponse> {
    return this._call('GetOnlineEvaluationConfig', params)
  }

  /**
   * Calls `ListOnlineEvaluationConfigs`.
   *
   * @param params - `ListOnlineEvaluationConfigs` parameters
   * @returns The `ListOnlineEvaluationConfigs` response
   */
  async listOnlineEvaluationConfigs(
    params: cp.ListOnlineEvaluationConfigsRequest = {}
  ): Promise<cp.ListOnlineEvaluationConfigsResponse> {
    return this._call('ListOnlineEvaluationConfigs', params)
  }

  /**
   * Calls `UpdateOnlineEvaluationConfig`.
   *
   * @param params - `UpdateOnlineEvaluationConfig` parameters
   * @returns The `UpdateOnlineEvaluationConfig` response
   */
  async updateOnlineEvaluationConfig(
    params: cp.UpdateOnlineEvaluationConfigRequest
  ): Promise<cp.UpdateOnlineEvaluationConfigResponse> {
    return this._call('UpdateOnlineEvaluationConfig', params)
  }

  /**
   * Calls `DeleteOnlineEvaluationConfig`.
   *
   * @param params - `DeleteOnlineEvaluationConfig` parameters
   * @returns The `DeleteOnlineEvaluationConfig` response
   */
  async deleteOnlineEvaluationConfig(
    params: cp.DeleteOnlineEvaluationConfigRequest
  ): Promise<cp.DeleteOnlineEvaluationConfigResponse> {
    return this._call('DeleteOnlineEvaluationConfig', params)
  }

  /**
   * Calls `StartBatchEvaluation`, then polls `GetBatchEvaluation` until it reports `COMPLETED` or `COMPLETED_WITH_ERRORS`.
   *
   * @param params - `StartBatchEvaluation` parameters
   * @param waitConfig - Longest wait and time between polls, in seconds
   * @throws EvaluationError `Failed` at a failure status, `Timeout`, `InvalidConfig` or `ServiceError`
   */
  async startBatchEvaluationAndWait(
    params: dp.StartBatchEvaluationRequest,
    waitConfig?: WaitConfig
  ): Promise<dp.GetBatchEvaluationResponse> {
    return this._wait('startBatchEvaluationAndWait', params, waitConfig)
  }

  /**
   * Calls `CreateEvaluator`, then polls `GetEvaluator` until it reports `ACTIVE`.
   *
   * @param params - `CreateEvaluator` parameters
   * @param waitConfig - Longest wait and time between polls, in seconds
   * @throws EvaluationError `Failed` at a failure status, `Timeout`, `InvalidConfig` or `ServiceError`
   */
  async createEvaluatorAndWait(
    params: cp.CreateEvaluatorRequest,
    waitConfig?: WaitConfig
  ): Promise<cp.GetEvaluatorResponse> {
    return this._wait('createEvaluatorAndWait', params, waitConfig)
  }

  /**
   * Calls `UpdateEvaluator`, then polls `GetEvaluator` until it reports `ACTIVE`.
   *
   * @param params - `UpdateEvaluator` parameters
   * @param waitConfig - Longest wait and time between polls, in seconds
   * @throws EvaluationError `Failed` at a failure status, `Timeout`, `InvalidConfig` or `ServiceError`
   */
  async updateEvaluatorAndWait(
    params: cp.UpdateEvaluatorRequest,
    waitConfig?: WaitConfig
  ): Promise<cp.GetEvaluatorResponse> {
    return this._wait('updateEvaluatorAndWait', params, waitConfig)
  }

  /**
   * Calls `CreateOnlineEvaluationConfig`, then polls `GetOnlineEvaluationConfig` until it reports `ACTIVE`.
   *
   * @param params - `CreateOnlineEvaluationConfig` parameters
   * @param waitConfig - Longest wait and time between polls, in seconds
   * @throws EvaluationError `Failed` at a failure status, `Timeout`, `InvalidConfig` or `ServiceError`
   */
  async createOnlineEvaluationConfigAndWait(
    params: cp.CreateOnlineEvaluationConfigRequest,
    waitConfig?: WaitConfig
  ): Promise<cp.GetOnlineEvaluationConfigResponse> {
    return this._wait('createOnlineEvaluationConfigAndWait', params, waitConfig)
  }

  /**
   * Calls `UpdateOnlineEvaluationConfig`, then polls `GetOnlineEvaluationConfig` until it reports `ACTIVE`.
   *
   * @param params - `UpdateOnlineEvaluationConfig` parameters
   * @param waitConfig - Longest wait and time between polls, in seconds
   * @throws EvaluationError `Failed` at a failure status, `Timeout`, `InvalidConfig` or `ServiceError`
   */
  async updateOnlineEvaluationConfigAndWait(
    params: cp.UpdateOnlineEvaluationConfigRequest,
    waitConfig?: WaitConfig
  ): Promise<cp.GetOnlineEvaluationConfigResponse> {
    return this._wait('updateOnlineEvaluationConfigAndWait', params, waitConfig)
  }

  /**
   * Calls `DeleteEvaluator`, then polls `GetEvaluator` until the resource is gone.
   *
   * @param params - `DeleteEvaluator` parameters
   * @param waitConfig - Longest wait and time between polls, in seconds
   * @throws EvaluationError `Failed` at a failure status, `Timeout`, `InvalidConfig` or `ServiceError`
   */
  async deleteEvaluatorAndWait(params: cp.DeleteEvaluatorRequest, waitConfig?: WaitConfig): Promise<undefined> {
    return this._wait('deleteEvaluatorAndWait', params, waitConfig)
  }

  /**
   * Calls `DeleteOnlineEvaluationConfig`, then polls `GetOnlineEvaluationConfig` until the resource is gone.
   *
   * @param params - `DeleteOnlineEvaluationConfig` parameters
   * @param waitConfig - Longest wait and time between polls, in seconds
   * @throws EvaluationError `Failed` at a failure status, `Timeout`, `InvalidConfig` or `ServiceError`
   */
  async deleteOnlineEvaluationConfigAndWait(
    params: cp.DeleteOnlineEvaluationConfigRequest,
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
   *
   * @param params - `CreateDataset` parameters
   * @returns The `CreateDataset` response
   */
  async createDataset(params: cp.CreateDatasetRequest): Promise<cp.CreateDatasetResponse> {
    return this._call('CreateDataset', params)
  }

  /**
   * Calls `GetDataset`.
   *
   * @param params - `GetDataset` parameters
   * @returns The `GetDataset` response
   */
  async getDataset(params: cp.GetDatasetRequest): Promise<cp.GetDatasetResponse> {
    return this._call('GetDataset', params)
  }

  /**
   * Calls `ListDatasets`.
   *
   * @param params - `ListDatasets` parameters
   * @returns The `ListDatasets` response
   */
  async listDatasets(params: cp.ListDatasetsRequest = {}): Promise<cp.ListDatasetsResponse> {
    return this._call('ListDatasets', params)
  }

  /**
   * Calls `UpdateDataset`.
   *
   * @param params - `UpdateDataset` parameters
   * @returns The `UpdateDataset` response
   */
  async updateDataset(params: cp.UpdateDatasetRequest): Promise<cp.UpdateDatasetResponse> {
    return this._call('UpdateDataset', params)
  }

  /**
   * Calls `DeleteDataset`.
   *
   * @param params - `DeleteDataset` parameters
   * @returns The `DeleteDataset` response
   */
  async deleteDataset(params: cp.DeleteDatasetRequest): Promise<cp.DeleteDatasetResponse> {
    return this._call('DeleteDataset', params)
  }

  /**
   * Calls `CreateDatasetVersion`.
   *
   * @param params - `CreateDatasetVersion` parameters
   * @returns The `CreateDatasetVersion` response
   */
  async createDatasetVersion(params: cp.CreateDatasetVersionRequest): Promise<cp.CreateDatasetVersionResponse> {
    return this._call('CreateDatasetVersion', params)
  }

  /**
   * Calls `ListDatasetVersions`.
   *
   * @param params - `ListDatasetVersions` parameters
   * @returns The `ListDatasetVersions` response
   */
  async listDatasetVersions(params: cp.ListDatasetVersionsRequest): Promise<cp.ListDatasetVersionsResponse> {
    return this._call('ListDatasetVersions', params)
  }

  /**
   * Calls `AddDatasetExamples`.
   *
   * @param params - `AddDatasetExamples` parameters
   * @returns The `AddDatasetExamples` response
   */
  async addDatasetExamples(params: cp.AddDatasetExamplesRequest): Promise<cp.AddDatasetExamplesResponse> {
    return this._call('AddDatasetExamples', params)
  }

  /**
   * Calls `UpdateDatasetExamples`.
   *
   * @param params - `UpdateDatasetExamples` parameters
   * @returns The `UpdateDatasetExamples` response
   */
  async updateDatasetExamples(params: cp.UpdateDatasetExamplesRequest): Promise<cp.UpdateDatasetExamplesResponse> {
    return this._call('UpdateDatasetExamples', params)
  }

  /**
   * Calls `DeleteDatasetExamples`.
   *
   * @param params - `DeleteDatasetExamples` parameters
   * @returns The `DeleteDatasetExamples` response
   */
  async deleteDatasetExamples(params: cp.DeleteDatasetExamplesRequest): Promise<cp.DeleteDatasetExamplesResponse> {
    return this._call('DeleteDatasetExamples', params)
  }

  /**
   * Calls `ListDatasetExamples`.
   *
   * @param params - `ListDatasetExamples` parameters
   * @returns The `ListDatasetExamples` response
   */
  async listDatasetExamples(params: cp.ListDatasetExamplesRequest): Promise<cp.ListDatasetExamplesResponse> {
    return this._call('ListDatasetExamples', params)
  }

  /**
   * Calls `CreateDataset`, then polls `GetDataset` until it reports `ACTIVE`.
   *
   * @param params - `CreateDataset` parameters
   * @param waitConfig - Longest wait and time between polls, in seconds
   * @throws EvaluationError `Failed` at a failure status, `Timeout`, `InvalidConfig` or `ServiceError`
   */
  async createDatasetAndWait(params: cp.CreateDatasetRequest, waitConfig?: WaitConfig): Promise<cp.GetDatasetResponse> {
    return this._wait('createDatasetAndWait', params, waitConfig)
  }

  /**
   * Calls `CreateDatasetVersion`, then polls `GetDataset` until it reports `ACTIVE`, then returns `GetDataset` for the new version.
   *
   * @param params - `CreateDatasetVersion` parameters
   * @param waitConfig - Longest wait and time between polls, in seconds
   * @throws EvaluationError `Failed` at a failure status, `Timeout`, `InvalidConfig` or `ServiceError`
   */
  async createDatasetVersionAndWait(
    params: cp.CreateDatasetVersionRequest,
    waitConfig?: WaitConfig
  ): Promise<cp.GetDatasetResponse> {
    return this._wait('createDatasetVersionAndWait', params, waitConfig)
  }

  /**
   * Calls `AddDatasetExamples`, then polls `GetDataset` until it reports `ACTIVE`.
   *
   * @param params - `AddDatasetExamples` parameters
   * @param waitConfig - Longest wait and time between polls, in seconds
   * @throws EvaluationError `Failed` at a failure status, `Timeout`, `InvalidConfig` or `ServiceError`
   */
  async addExamplesAndWait(
    params: cp.AddDatasetExamplesRequest,
    waitConfig?: WaitConfig
  ): Promise<cp.GetDatasetResponse> {
    return this._wait('addExamplesAndWait', params, waitConfig)
  }

  /**
   * Calls `UpdateDatasetExamples`, then polls `GetDataset` until it reports `ACTIVE`.
   *
   * @param params - `UpdateDatasetExamples` parameters
   * @param waitConfig - Longest wait and time between polls, in seconds
   * @throws EvaluationError `Failed` at a failure status, `Timeout`, `InvalidConfig` or `ServiceError`
   */
  async updateExamplesAndWait(
    params: cp.UpdateDatasetExamplesRequest,
    waitConfig?: WaitConfig
  ): Promise<cp.GetDatasetResponse> {
    return this._wait('updateExamplesAndWait', params, waitConfig)
  }

  /**
   * Calls `DeleteDatasetExamples`, then polls `GetDataset` until it reports `ACTIVE`.
   *
   * @param params - `DeleteDatasetExamples` parameters
   * @param waitConfig - Longest wait and time between polls, in seconds
   * @throws EvaluationError `Failed` at a failure status, `Timeout`, `InvalidConfig` or `ServiceError`
   */
  async deleteExamplesAndWait(
    params: cp.DeleteDatasetExamplesRequest,
    waitConfig?: WaitConfig
  ): Promise<cp.GetDatasetResponse> {
    return this._wait('deleteExamplesAndWait', params, waitConfig)
  }

  /**
   * Calls `DeleteDataset`, then polls `GetDataset` until the resource is gone (or, with `datasetVersion`, until the dataset is `ACTIVE` again).
   *
   * @param params - `DeleteDataset` parameters
   * @param waitConfig - Longest wait and time between polls, in seconds
   * @throws EvaluationError `Failed` at a failure status, `Timeout`, `InvalidConfig` or `ServiceError`
   */
  async deleteDatasetAndWait(
    params: cp.DeleteDatasetRequest,
    waitConfig?: WaitConfig
  ): Promise<cp.GetDatasetResponse | undefined> {
    return this._wait('deleteDatasetAndWait', params, waitConfig)
  }
}

/**
 * Starts and reads recommendations.
 */
export class RecommendationClient extends ServiceClient {
  /**
   * Calls `StartRecommendation`.
   *
   * @param params - `StartRecommendation` parameters
   * @returns The `StartRecommendation` response
   */
  async startRecommendation(params: dp.StartRecommendationRequest): Promise<dp.StartRecommendationResponse> {
    return this._call('StartRecommendation', params)
  }

  /**
   * Calls `GetRecommendation`.
   *
   * @param params - `GetRecommendation` parameters
   * @returns The `GetRecommendation` response
   */
  async getRecommendation(params: dp.GetRecommendationRequest): Promise<dp.GetRecommendationResponse> {
    return this._call('GetRecommendation', params)
  }

  /**
   * Calls `ListRecommendations`.
   *
   * @param params - `ListRecommendations` parameters
   * @returns The `ListRecommendations` response
   */
  async listRecommendations(params: dp.ListRecommendationsRequest = {}): Promise<dp.ListRecommendationsResponse> {
    return this._call('ListRecommendations', params)
  }

  /**
   * Calls `DeleteRecommendation`.
   *
   * @param params - `DeleteRecommendation` parameters
   * @returns The `DeleteRecommendation` response
   */
  async deleteRecommendation(params: dp.DeleteRecommendationRequest): Promise<dp.DeleteRecommendationResponse> {
    return this._call('DeleteRecommendation', params)
  }

  /**
   * Calls `StartRecommendation`, then polls `GetRecommendation` until it reports `COMPLETED`.
   *
   * @param params - `StartRecommendation` parameters
   * @param waitConfig - Longest wait and time between polls, in seconds
   * @throws EvaluationError `Failed` at a failure status, `Timeout`, `InvalidConfig` or `ServiceError`
   */
  async startRecommendationAndWait(
    params: dp.StartRecommendationRequest,
    waitConfig?: WaitConfig
  ): Promise<dp.GetRecommendationResponse> {
    return this._wait('startRecommendationAndWait', params, waitConfig)
  }
}
