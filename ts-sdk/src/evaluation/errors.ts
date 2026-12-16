/**
 * The Evaluation error type (spec/evaluation/types.md 2, V-64).
 */

import type { ERRORS } from './constants.js'
import type { Json } from './types.js'

/**
 * The kind of an Evaluation failure: a key of `data.json` at `errors`, with `ServiceError` taking no code suffix.
 */
export type ErrorKind = {
  [K in keyof typeof ERRORS]: K extends `${infer Name}:${string}` ? Name : K
}[keyof typeof ERRORS]

/**
 * Fields an {@link EvaluationError} can carry besides its kind and message.
 */
export interface EvaluationErrorOptions {
  /**
   * The service's error code, for `ServiceError`.
   */
  code?: string

  /**
   * The status a waiter reached, for `Failed`.
   */
  status?: string

  /**
   * The value of the waiter's error field, for `Failed`.
   */
  reason?: Json

  /**
   * The original error.
   */
  cause?: unknown
}

/**
 * Error raised by every Evaluation operation. Check `kind`, not `instanceof`.
 *
 * @example
 * ```typescript
 * try {
 *   await client.getEvaluator({ evaluatorId: 'missing' })
 * } catch (err) {
 *   if ((err as EvaluationError).kind === 'ServiceError') console.log((err as EvaluationError).code)
 * }
 * ```
 */
export class EvaluationError extends Error {
  readonly kind: ErrorKind
  declare readonly code?: string
  declare readonly status?: string
  declare readonly reason?: Json

  /**
   * @param kind - The kind of failure
   * @param message - What went wrong
   * @param options - Fields for the kind, and the original error as `cause`
   */
  constructor(kind: ErrorKind, message: string, options: EvaluationErrorOptions = {}) {
    super(message, 'cause' in options ? { cause: options.cause } : undefined)
    this.name = 'EvaluationError'
    this.kind = kind
    if (options.code !== undefined) this.code = options.code
    if (options.status !== undefined) this.status = options.status
    if (options.reason !== undefined) this.reason = options.reason
  }
}

/**
 * The text kept for an error from the caller's own code: its message, or its string form (V-64).
 *
 * @param err - The thrown value
 * @returns Its text
 */
export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
