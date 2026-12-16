/**
 * Evaluation types (spec/evaluation/types.md 1).
 */

import type { CONSTANTS } from './constants.js'

/**
 * Any JSON value. Integers above 2^53 are `bigint`.
 */
export type Json = null | boolean | number | bigint | string | Json[] | { [key: string]: Json }

/**
 * An unsigned 64-bit nanosecond value: a `number` up to `Number.MAX_SAFE_INTEGER`, otherwise a `bigint`.
 */
export type U64 = number | bigint

/**
 * A span as given to the converter. `null` and a missing value mean the same.
 */
export interface Span {
  /**
   * Span name.
   */
  name: string

  /**
   * Trace and span identity.
   */
  context?: { traceId: string; spanId: string; traceFlags: number } | null

  /**
   * The parent span, if any.
   */
  parent?: { spanId: string } | null

  /**
   * Span kind name, such as `INTERNAL`.
   */
  kind: string

  /**
   * Span status.
   */
  status: { code: string; description?: string | null }

  /**
   * Start time in nanoseconds since the epoch.
   */
  startTimeUnixNano?: U64 | null

  /**
   * End time in nanoseconds since the epoch.
   */
  endTimeUnixNano?: U64 | null

  /**
   * Span attributes.
   */
  attributes: Record<string, Json>

  /**
   * Span events.
   */
  events: SpanEvent[]

  /**
   * Instrumentation scope.
   */
  scope?: { name: string; version?: string | null } | null

  /**
   * Resource the span came from.
   */
  resource?: { attributes: Record<string, Json> } | null
}

/**
 * An event on a {@link Span}.
 */
export interface SpanEvent {
  /**
   * Event name.
   */
  name: string

  /**
   * Event attributes.
   */
  attributes: Record<string, Json>

  /**
   * Event time in nanoseconds since the epoch.
   */
  timeUnixNano?: U64 | null
}

/**
 * An ADOT span document or log record, or a span read back from CloudWatch.
 */
export type SpanDocument = { [key: string]: Json }

/**
 * Evaluation level of an evaluator.
 */
export type Level = (typeof CONSTANTS.levels)[number]

/**
 * Reference inputs for an evaluation.
 */
export interface ReferenceInputs {
  /**
   * Assertions the session must satisfy.
   */
  assertions?: string[]

  /**
   * Tool names the agent is expected to call, in order.
   */
  expectedTrajectory?: string[]

  /**
   * Expected response text, or a map from trace id to expected text.
   */
  expectedResponse?: string | Record<string, string>
}

/**
 * One item of the `Evaluate` response's `evaluationResults`, as the service returns it.
 */
export type EvaluationResult = Record<string, unknown>

/**
 * Parameters of one `Evaluate` request.
 */
export interface EvaluateRequest {
  /**
   * Evaluator to run.
   */
  evaluatorId: string

  /**
   * The session's spans.
   */
  evaluationInput: { sessionSpans: SpanDocument[] }

  /**
   * Traces or spans to evaluate.
   */
  evaluationTarget?: { traceIds: string[] } | { spanIds: string[] }

  /**
   * Reference inputs entries.
   */
  evaluationReferenceInputs?: { [key: string]: Json }[]
}

/**
 * How long a waiter waits, in seconds.
 */
export interface WaitConfig {
  /**
   * Longest time to wait.
   */
  maxWait?: number

  /**
   * Time between polls.
   */
  pollInterval?: number
}

/**
 * A dataset of scenarios.
 */
export interface Dataset {
  /**
   * The scenarios, in order.
   */
  scenarios: Scenario[]
}

/**
 * A scenario, told apart by `type`.
 */
export type Scenario = PredefinedScenario | SimulatedScenario

/**
 * A scenario whose turns are given in advance.
 */
export interface PredefinedScenario {
  /**
   * Discriminator.
   */
  type: 'predefined'

  /**
   * Scenario identifier.
   */
  scenarioId: string

  /**
   * Turns sent to the agent, at least one.
   */
  turns: Turn[]

  /**
   * Tool names the agent is expected to call, in order.
   */
  expectedTrajectory?: string[]

  /**
   * Assertions the session must satisfy.
   */
  assertions?: string[]

  /**
   * Caller-defined metadata.
   */
  metadata?: Record<string, Json>
}

/**
 * One turn of a {@link PredefinedScenario}.
 */
export interface Turn {
  /**
   * Payload sent to the agent.
   */
  input: string | Record<string, Json>

  /**
   * Expected response for this turn.
   */
  expectedResponse?: string
}

/**
 * A scenario driven by a simulated actor. Parsed by every SDK; only the Python SDK runs it.
 */
export interface SimulatedScenario {
  /**
   * Discriminator.
   */
  type: 'simulated'

  /**
   * Scenario identifier.
   */
  scenarioId: string

  /**
   * What the scenario is about.
   */
  scenarioDescription: string

  /**
   * Who the simulated actor is.
   */
  actorProfile: ActorProfile

  /**
   * First payload, if given.
   */
  input?: string | Record<string, Json>

  /**
   * Maximum number of payloads sent.
   */
  maxTurns: number

  /**
   * Assertions the session must satisfy.
   */
  assertions?: string[]

  /**
   * Caller-defined metadata.
   */
  metadata?: Record<string, Json>
}

/**
 * Profile of a simulated actor.
 */
export interface ActorProfile {
  /**
   * Actor traits.
   */
  traits: Record<string, Json>

  /**
   * Background for the actor.
   */
  context: string

  /**
   * What the actor wants to achieve.
   */
  goal: string
}

/**
 * Outcome of running one scenario against the agent.
 */
export interface ScenarioRun {
  /**
   * Scenario identifier.
   */
  scenarioId: string

  /**
   * Session the scenario ran in.
   */
  sessionId: string

  /**
   * Whether every invocation succeeded.
   */
  status: 'COMPLETED' | 'FAILED'

  /**
   * Error text when the run failed.
   */
  error?: string

  /**
   * Wall-clock time before the first invocation.
   */
  startTime: Date

  /**
   * Wall-clock time after the last invocation.
   */
  endTime: Date
}

/**
 * Configuration of an on-demand dataset run.
 */
export interface EvaluationRunConfig {
  /**
   * Evaluators to run on each scenario.
   */
  evaluatorIds: readonly string[]

  /**
   * Maximum number of scenarios run at once. Defaults to 5.
   */
  maxConcurrentScenarios?: number

  /**
   * Seconds to wait after the scenarios before evaluating. Defaults to 180.
   */
  evaluationDelaySeconds?: number
}

/**
 * Result of one scenario in an on-demand run.
 */
export interface ScenarioResult {
  /**
   * Scenario identifier.
   */
  scenarioId: string

  /**
   * Session the scenario ran in.
   */
  sessionId: string

  /**
   * Whether the scenario ran.
   */
  status: 'COMPLETED' | 'FAILED'

  /**
   * Error text when the scenario failed.
   */
  error?: string

  /**
   * Results per evaluator.
   */
  evaluatorResults: { evaluatorId: string; results: EvaluationResult[] }[]
}

/**
 * Result of an on-demand run.
 */
export interface RunResult {
  /**
   * Scenario results, in dataset order.
   */
  scenarioResults: ScenarioResult[]
}

/**
 * Configuration of a batch evaluation run.
 */
export interface BatchEvaluationRunConfig {
  /**
   * Name of the batch evaluation.
   */
  batchEvaluationName: string

  /**
   * Evaluators to run.
   */
  evaluatorIds: string[]

  /**
   * Where the batch evaluation reads spans from.
   */
  dataSource: CloudWatchDataSource | OnlineEvaluationDataSource

  /**
   * Maximum number of scenarios run at once.
   */
  maxConcurrentScenarios?: number

  /**
   * Longest time to wait for the batch evaluation, in seconds.
   */
  pollingTimeoutSeconds?: number

  /**
   * Time between polls, in seconds.
   */
  pollingIntervalSeconds?: number

  /**
   * Description of the batch evaluation.
   */
  description?: string

  /**
   * KMS key used to encrypt results.
   */
  kmsKeyArn?: string

  /**
   * Tags for the batch evaluation.
   */
  tags?: Record<string, string>
}

/**
 * Spans read from CloudWatch Logs.
 */
export interface CloudWatchDataSource {
  /**
   * Discriminator.
   */
  type: 'cloudWatch'

  /**
   * Service names to read spans for.
   */
  serviceNames: string[]

  /**
   * Log groups to read from.
   */
  logGroupNames: string[]

  /**
   * Seconds to wait for spans to be ingested.
   */
  ingestionDelaySeconds?: number
}

/**
 * Spans from an online evaluation configuration.
 */
export interface OnlineEvaluationDataSource {
  /**
   * Discriminator.
   */
  type: 'onlineEvaluation'

  /**
   * ARN of the online evaluation configuration.
   */
  onlineEvaluationConfigArn: string

  /**
   * Whether to limit the time range to the scenarios' invocations.
   */
  useInvocationTimeRange?: boolean
}

/**
 * Result of a batch evaluation run.
 */
export interface BatchEvaluationResult {
  /**
   * Batch evaluation identifier.
   */
  batchEvaluationId: string

  /**
   * Batch evaluation ARN.
   */
  batchEvaluationArn: string

  /**
   * Batch evaluation name.
   */
  batchEvaluationName: string

  /**
   * Final status.
   */
  status: string

  /**
   * When the batch evaluation was created.
   */
  createdAt: Date

  /**
   * When the batch evaluation was last updated.
   */
  updatedAt?: Date

  /**
   * Description of the batch evaluation.
   */
  description?: string

  /**
   * Errors the service reported.
   */
  errorDetails?: string[]

  /**
   * KMS key used to encrypt results.
   */
  kmsKeyArn?: string

  /**
   * Evaluation results summary.
   */
  evaluationResults?: Json

  /**
   * Insight results.
   */
  insightResults?: Json[]

  /**
   * Where the evaluation events were written.
   */
  outputDataConfig?: { logGroupName: string; logStreamName: string }

  /**
   * Scenarios whose agent invocation failed.
   */
  agentInvocationFailures: AgentInvocationFailure[]
}

/**
 * A scenario whose agent invocation failed in a batch run.
 */
export interface AgentInvocationFailure {
  /**
   * Scenario identifier.
   */
  scenarioId: string

  /**
   * Error text.
   */
  errorMessage: string
}
