/**
 * Lambda handler wrapper for code evaluators (spec/evaluation/core.md 4).
 */

import { CODE_EVALUATOR } from '../constants.js'
import { EvaluationError } from '../errors.js'

import type { Json, Level } from '../types.js'
import type { EvaluatorInput, EvaluatorOutput, ReferenceInput } from './types.js'

/**
 * A code evaluator: the caller's function, sync or async.
 */
export type CodeEvaluator = (input: EvaluatorInput, context: unknown) => EvaluatorOutput | Promise<EvaluatorOutput>

type JsonObject = { [key: string]: Json }

/**
 * Wraps a code evaluator into a Lambda handler. A malformed event throws `InvalidEvent` and a malformed output
 * `InvalidOutput`; errors thrown by `fn` propagate unchanged.
 *
 * @param fn - The code evaluator
 * @returns The Lambda handler
 *
 * @example
 * ```typescript
 * export const handler = codeEvaluatorHandler((input) => ({
 *   label: input.sessionSpans.length > 0 ? 'Pass' : 'Fail',
 * }))
 * ```
 */
export function codeEvaluatorHandler(
  fn: CodeEvaluator
): (event: unknown, context: unknown) => Promise<EvaluatorOutput> {
  return async (event, context) => toResponse(await fn(parseEvent(event), context))
}

function parseEvent(event: unknown): EvaluatorInput {
  if (!isObject(event)) throw new EvaluationError('InvalidEvent', 'The event is not an object')
  const level = event.evaluationLevel
  const sessionSpans = isObject(event.evaluationInput) ? event.evaluationInput.sessionSpans : undefined
  if (level == null) throw new EvaluationError('InvalidEvent', 'The event has no evaluationLevel')
  if (!Array.isArray(sessionSpans)) {
    throw new EvaluationError('InvalidEvent', 'The event has no evaluationInput.sessionSpans list')
  }

  const target = isObject(event.evaluationTarget) ? event.evaluationTarget : {}
  const targetTraceId = Array.isArray(target.traceIds) ? target.traceIds[0] : undefined
  const targetSpanId = Array.isArray(target.spanIds) ? target.spanIds[0] : undefined
  const references = event.evaluationReferenceInputs ?? []
  if (!Array.isArray(references)) throw new EvaluationError('InvalidEvent', 'evaluationReferenceInputs is not a list')

  return {
    evaluationLevel: level as Level,
    sessionSpans,
    ...(targetTraceId != null ? { targetTraceId: targetTraceId as string } : {}),
    ...(targetSpanId != null ? { targetSpanId: targetSpanId as string } : {}),
    schemaVersion: (event.schemaVersion as string | null | undefined) ?? CODE_EVALUATOR.defaultSchemaVersion,
    ...(event.evaluatorId != null ? { evaluatorId: event.evaluatorId as string } : {}),
    ...(event.evaluatorName != null ? { evaluatorName: event.evaluatorName as string } : {}),
    referenceInputs: references.map(parseReferenceInput),
  }
}

function parseReferenceInput(entry: Json): ReferenceInput {
  if (!isObject(entry)) throw new EvaluationError('InvalidEvent', 'A reference input is not an object')
  const aliases: Record<string, string> = CODE_EVALUATOR.referenceAliases
  const snakeKeys = new Set(Object.values(aliases))
  // fromEntries defines own keys, so a `__proto__` key stays an ordinary key.
  const out: JsonObject = Object.fromEntries(
    Object.entries(entry).filter(([key, value]) => value != null && !snakeKeys.has(key))
  )
  for (const [camel, snake] of Object.entries(aliases)) {
    if (out[camel] == null && entry[snake] != null) out[camel] = entry[snake]
  }
  out.assertions ??= []
  return out as ReferenceInput
}

function toResponse(output: unknown): EvaluatorOutput {
  if (!isObject(output)) throw new EvaluationError('InvalidOutput', 'The code evaluator did not return a plain object')
  if (!isNonEmpty(output.label) && !isNonEmpty(output.errorCode)) {
    throw new EvaluationError('InvalidOutput', 'The output needs a label or an errorCode')
  }
  const response: JsonObject = {}
  for (const field of CODE_EVALUATOR.outputFields) {
    if (output[field] != null) response[field] = output[field]
  }
  return response as EvaluatorOutput
}

function isObject(value: unknown): value is JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isNonEmpty(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0
}
