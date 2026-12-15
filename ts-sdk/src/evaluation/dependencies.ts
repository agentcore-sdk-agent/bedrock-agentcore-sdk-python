/**
 * Interfaces Evaluation reaches the outside world through, and their production implementations
 * (spec/evaluation/types.md 3, V-66).
 */

import { randomUUID } from 'node:crypto'

import type { CLIENTS } from './constants.js'
import type { SpanDocument, Turn } from './types.js'

/**
 * Wall-clock and monotonic time, and sleeping.
 */
export interface Clock {
  /**
   * The current UTC instant.
   */
  now(): Date

  /**
   * Seconds on a clock that never goes backwards, for measuring elapsed time.
   */
  monotonic(): number

  /**
   * Waits for the given number of seconds.
   */
  sleep(seconds: number): Promise<void>
}

/**
 * A key of `data.json` at `clients.services`.
 */
export type AwsService = keyof typeof CLIENTS.services

/**
 * Calls an AWS operation by its service-model name. Service errors are raised as
 * `EvaluationError` of kind `ServiceError`; the result leaves out response metadata.
 */
export interface AwsCaller {
  /**
   * Calls `operation` on `service` with `params` in the service's member names.
   */
  call(service: AwsService, operation: string, params: Record<string, unknown>): Promise<Record<string, unknown>>
}

/**
 * Reads a URL with an unsigned GET.
 */
export interface HttpGetter {
  /**
   * Returns the response body, raising on a non-2xx status or a transport failure.
   */
  get(url: string): Promise<Uint8Array>
}

/**
 * Invokes the agent under evaluation. Must be safe to call concurrently.
 */
export type AgentInvoker = (input: { payload: Turn['input']; sessionId: string }) => Promise<{ agentOutput: unknown }>

/**
 * Collects a session's spans.
 */
export interface SpanCollector {
  /**
   * Returns the spans of `sessionId` between `startTime` and `endTime`.
   */
  collect(sessionId: string, startTime: Date, endTime: Date): Promise<SpanDocument[]>
}

/**
 * Builds the span collector `EvaluationClient.run` uses.
 */
export interface SpanCollectorFactory {
  /**
   * Returns a collector reading `logGroupName`.
   */
  create(logGroupName: string, maxWaitSeconds: number, pollIntervalSeconds: number): SpanCollector
}

/**
 * Random choices and identifiers.
 */
export interface Random {
  /**
   * Returns one item of a non-empty list.
   */
  choice<T>(list: readonly T[]): T

  /**
   * Returns a random UUID string.
   */
  uuid(): string
}

/**
 * The system clock.
 */
export const systemClock: Clock = {
  now: () => new Date(),
  monotonic: () => globalThis.performance.now() / 1000,
  sleep: (seconds) => new Promise((resolve) => globalThis.setTimeout(resolve, seconds * 1000)),
}

/**
 * The default random generator.
 */
export const defaultRandom: Random = {
  choice: <T>(list: readonly T[]): T => list[Math.floor(Math.random() * list.length)] as T,
  uuid: () => randomUUID(),
}

const HTTP_GET_TIMEOUT_MS = 60_000

/**
 * Plain HTTP GET through `fetch`, without AWS signing. Aborts after 60 seconds, body included.
 */
export const fetchHttpGetter: HttpGetter = {
  async get(url) {
    const response = await globalThis.fetch(url, { signal: AbortSignal.timeout(HTTP_GET_TIMEOUT_MS) })
    if (!response.ok) {
      throw new Error(`HTTP GET failed with status ${response.status}`)
    }
    return new Uint8Array(await response.arrayBuffer())
  },
}
