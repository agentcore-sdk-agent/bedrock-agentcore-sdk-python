/**
 * Span collection from CloudWatch Logs Insights (spec/evaluation/workflows.md 2).
 */

import { AwsSdkCaller } from './aws-caller.js'
import { COLLECTOR } from './constants.js'
import { systemClock } from './dependencies.js'
import { parseJson } from './json.js'

import type { AwsSdkCallerOptions } from './aws-caller.js'
import type { AwsCaller, Clock, SpanCollector, SpanCollectorFactory } from './dependencies.js'
import type { EvaluationError } from './errors.js'
import type { SpanDocument } from './types.js'

/**
 * Options for {@link CloudWatchAgentSpanCollector}.
 */
export interface CloudWatchAgentSpanCollectorOptions extends AwsSdkCallerOptions {
  /**
   * The agent's log group, queried after `aws/spans`.
   */
  logGroupName: string

  /**
   * How long {@link CloudWatchAgentSpanCollector.collect} waits for spans to arrive. Defaults to 300.
   */
  maxWaitSeconds?: number

  /**
   * Time between attempts while waiting for spans. Defaults to 30.
   */
  pollIntervalSeconds?: number

  /**
   * Makes the CloudWatch Logs calls. Defaults to the AWS SDK client; when given, `region`, `credentialsProvider`
   * and `clientConfig` are unused.
   */
  awsCaller?: AwsCaller

  /**
   * Clock for timing and sleeping. Defaults to the system clock.
   */
  clock?: Clock
}

type Row = { field?: string; value?: string }[]

const FAILED_QUERY_STATUSES = ['Failed', 'Cancelled', 'Timeout']

/**
 * Collects a session's spans from `aws/spans` and the agent's log group with CloudWatch Logs Insights queries,
 * waiting for them to arrive.
 *
 * @example
 * ```typescript
 * const collector = new CloudWatchAgentSpanCollector({ logGroupName: '/aws/bedrock-agentcore/runtimes/my-agent-DEFAULT' })
 * const spans = await collector.collect('session-1', new Date(Date.now() - 3_600_000), new Date())
 * ```
 */
export class CloudWatchAgentSpanCollector implements SpanCollector {
  private readonly _logGroupName: string
  private readonly _maxWaitSeconds: number
  private readonly _pollIntervalSeconds: number
  private readonly _caller: AwsCaller
  private readonly _clock: Clock

  /**
   * @param options - Log group, wait settings and dependencies
   */
  constructor(options: CloudWatchAgentSpanCollectorOptions) {
    this._logGroupName = options.logGroupName
    this._maxWaitSeconds = options.maxWaitSeconds ?? COLLECTOR.defaults.maxWaitSeconds
    this._pollIntervalSeconds = options.pollIntervalSeconds ?? COLLECTOR.defaults.pollIntervalSeconds
    this._caller = options.awsCaller ?? new AwsSdkCaller(options)
    this._clock = options.clock ?? systemClock
  }

  /**
   * Queries both log groups until spans arrive or the wait runs out.
   *
   * @param sessionId - Session whose spans to collect
   * @param startTime - Start of the query window
   * @param endTime - End of the query window
   * @returns The spans sorted by end time, or none if none arrived in time
   */
  async collect(sessionId: string, startTime: Date, endTime: Date): Promise<SpanDocument[]> {
    const escaped = sessionId.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    const queryString = COLLECTOR.query.replace('{sessionId}', () => escaped)
    const start = this._clock.monotonic()
    for (;;) {
      const spans: SpanDocument[] = []
      for (const logGroupName of [COLLECTOR.spansLogGroup, this._logGroupName]) {
        spans.push(...(await this._query(logGroupName, queryString, startTime, endTime)))
      }
      if (spans.length > 0) {
        return spans.sort((a, b) => compareEndTimes(a.endTimeUnixNano, b.endTimeUnixNano))
      }
      if (this._clock.monotonic() + this._pollIntervalSeconds > start + this._maxWaitSeconds) return []
      await this._clock.sleep(this._pollIntervalSeconds)
    }
  }

  private async _query(
    logGroupName: string,
    queryString: string,
    startTime: Date,
    endTime: Date
  ): Promise<SpanDocument[]> {
    try {
      const { queryId } = await this._caller.call('logs', 'StartQuery', {
        logGroupName,
        startTime: Math.floor(startTime.getTime() / 1000),
        endTime: Math.floor(endTime.getTime() / 1000) + COLLECTOR.endTimeBufferSeconds,
        queryString,
      })
      const { maxAttempts, initialBackoffSeconds, maxBackoffSeconds } = COLLECTOR.queryPolling
      let backoff: number = initialBackoffSeconds
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const response = await this._caller.call('logs', 'GetQueryResults', { queryId })
        if (response.status === 'Complete') return spansOf(logGroupName, response)
        if (FAILED_QUERY_STATUSES.includes(response.status as string)) return []
        await this._clock.sleep(backoff)
        backoff = Math.min(backoff * 2, maxBackoffSeconds)
      }
      console.warn(`log_group=<${logGroupName}>, attempts=<${maxAttempts}> | logs insights query did not finish`)
    } catch (err) {
      if ((err as EvaluationError).kind !== 'ServiceError') throw err
      console.warn(`log_group=<${logGroupName}>, error=<${(err as Error).message}> | logs insights query failed`)
    }
    return []
  }
}

/**
 * The default {@link SpanCollectorFactory}: a {@link CloudWatchAgentSpanCollector} with the given caller and clock.
 *
 * @param awsCaller - Makes the CloudWatch Logs calls
 * @param clock - Clock for timing and sleeping
 * @returns The factory
 */
export function cloudWatchSpanCollectorFactory(awsCaller: AwsCaller, clock: Clock): SpanCollectorFactory {
  return {
    create: (logGroupName, maxWaitSeconds, pollIntervalSeconds) =>
      new CloudWatchAgentSpanCollector({ logGroupName, maxWaitSeconds, pollIntervalSeconds, awsCaller, clock }),
  }
}

function spansOf(logGroupName: string, response: Record<string, unknown>): SpanDocument[] {
  const matched = (response.statistics as { recordsMatched?: number } | undefined)?.recordsMatched
  if (matched !== undefined && matched > COLLECTOR.maxQueryResults) {
    console.warn(
      `log_group=<${logGroupName}>, records_matched=<${matched}>, limit=<${COLLECTOR.maxQueryResults}> | query matched more records than it returns`
    )
  }
  const spans: SpanDocument[] = []
  for (const row of (response.results as Row[] | undefined) ?? []) {
    const message = row.find((field) => field.field === '@message')?.value
    if (message === undefined) continue
    try {
      const span = parseJson(message)
      if (span !== null && typeof span === 'object' && !Array.isArray(span)) spans.push(span)
    } catch {
      continue
    }
  }
  return spans
}

function compareEndTimes(a: unknown, b: unknown): number {
  const x = typeof a === 'number' || typeof a === 'bigint' ? a : 0
  const y = typeof b === 'number' || typeof b === 'bigint' ? b : 0
  return x < y ? -1 : x > y ? 1 : 0
}
