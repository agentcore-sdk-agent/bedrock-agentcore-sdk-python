/**
 * Request planning for `Evaluate` (spec/evaluation/core.md 2).
 */

import { CONSTANTS } from './constants.js'
import { EvaluationError } from './errors.js'

import type { EvaluateRequest, EvaluationResult, Json, ReferenceInputs, SpanDocument } from './types.js'

/**
 * An evaluator to plan requests for.
 */
export interface PlannedEvaluator {
  /**
   * Evaluator identifier.
   */
  evaluatorId: string

  /**
   * The evaluator's level; one outside `SESSION`, `TRACE` and `TOOL_CALL` is `InvalidLevel`.
   */
  level: string
}

/**
 * Builds the `Evaluate` requests for one session, evaluator by evaluator.
 *
 * @param evaluators - Evaluators with their levels, in order
 * @param spans - All of the session's spans
 * @param sessionId - Session identifier
 * @param traceId - Restricts `TRACE` and `TOOL_CALL` evaluators to this trace
 * @param referenceInputs - Ground truth for the session
 * @param turnExpectedResponses - Each turn's expected response, matched to trace ids in order
 * @returns The requests, in evaluator order
 */
export function planEvaluation(
  evaluators: PlannedEvaluator[],
  spans: SpanDocument[],
  sessionId: string,
  traceId?: string,
  referenceInputs?: ReferenceInputs,
  turnExpectedResponses?: (string | undefined)[]
): EvaluateRequest[] {
  const entries = referenceEntries(spans, sessionId, traceId, referenceInputs, turnExpectedResponses)
  const base = (evaluatorId: string): EvaluateRequest => ({ evaluatorId, evaluationInput: { sessionSpans: spans } })
  const withEntries = (request: EvaluateRequest): EvaluateRequest =>
    entries.length > 0 ? { ...request, evaluationReferenceInputs: entries } : request

  const requests: EvaluateRequest[] = []
  for (const { evaluatorId, level } of evaluators) {
    if (level === 'SESSION') {
      requests.push(withEntries(base(evaluatorId)))
    } else if (level === 'TRACE') {
      for (const ids of chunks(traceId ? [traceId] : traceIds(spans))) {
        requests.push(withEntries({ ...base(evaluatorId), evaluationTarget: { traceIds: ids } }))
      }
    } else if (level === 'TOOL_CALL') {
      for (const ids of chunks(toolSpanIds(spans, traceId))) {
        requests.push(withEntries({ ...base(evaluatorId), evaluationTarget: { spanIds: ids } }))
      }
    } else {
      throw new EvaluationError('InvalidLevel', `Evaluator ${evaluatorId} has unknown level ${String(level)}`)
    }
  }
  return requests
}

/**
 * Reads the results of an `Evaluate` response (V-28).
 *
 * @param response - The `Evaluate` response
 * @returns Its `evaluationResults` items, or none
 */
export function evaluationResults(response: Record<string, unknown>): EvaluationResult[] {
  return (response.evaluationResults as EvaluationResult[] | undefined) ?? []
}

/**
 * Whether a span is a tool span: its attributes hold one of the tool-span marker pairs.
 *
 * @param span - A span document
 * @returns True for a tool span
 */
export function isToolSpan(span: SpanDocument): boolean {
  const attributes = span.attributes
  if (!attributes || typeof attributes !== 'object' || Array.isArray(attributes)) return false
  return CONSTANTS.toolSpanMarkers.some(([key, value]) => attributes[key] === value)
}

/**
 * The ids of the tool spans, in span order with duplicates kept and empty ids left out.
 *
 * @param spans - Span documents
 * @param traceId - Only spans of this trace
 * @returns The tool span ids
 */
export function toolSpanIds(spans: SpanDocument[], traceId?: string): string[] {
  return spans
    .filter((span) => isToolSpan(span) && (!traceId || span.traceId === traceId))
    .map((span) => span.spanId)
    .filter(isNonEmpty)
}

/**
 * The session's trace ids, unique, in order of first appearance.
 *
 * @param spans - Span documents
 * @returns The trace ids
 */
export function traceIds(spans: SpanDocument[]): string[] {
  return [...new Set(spans.map((span) => span.traceId).filter(isNonEmpty))]
}

function referenceEntries(
  spans: SpanDocument[],
  sessionId: string,
  traceId: string | undefined,
  referenceInputs: ReferenceInputs = {},
  turnExpectedResponses: (string | undefined)[] = []
): { [key: string]: Json }[] {
  const entries: { [key: string]: Json }[] = []
  const context = (forTrace?: string): Json => ({
    spanContext: forTrace === undefined ? { sessionId } : { sessionId, traceId: forTrace },
  })
  const responseEntry = (forTrace: string, text: string | undefined): void => {
    if (text) entries.push({ context: context(forTrace), expectedResponse: { text } })
  }

  const assertions = (referenceInputs.assertions ?? []).filter(isNonEmpty)
  const toolNames = referenceInputs.expectedTrajectory ?? []
  if (assertions.length > 0 || toolNames.length > 0) {
    entries.push({
      context: context(),
      ...(assertions.length > 0 ? { assertions: assertions.map((text) => ({ text })) } : {}),
      ...(toolNames.length > 0 ? { expectedTrajectory: { toolNames } } : {}),
    })
  }

  const ids = traceIds(spans)
  const expected = referenceInputs.expectedResponse
  if (typeof expected === 'string') {
    const target = traceId || ids[ids.length - 1]
    if (target) responseEntry(target, expected)
  } else if (expected) {
    for (const [id, text] of Object.entries(expected)) responseEntry(id, text)
  }

  turnExpectedResponses.forEach((text, i) => {
    const id = ids[i]
    if (id !== undefined) responseEntry(id, text)
  })
  return entries
}

function chunks(ids: string[]): string[][] {
  const size = CONSTANTS.maxTargetIdsPerRequest
  const out: string[][] = []
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size))
  return out
}

function isNonEmpty(value: Json | undefined): value is string {
  return typeof value === 'string' && value.length > 0
}
