/**
 * Code-evaluator types (spec/evaluation/types.md 1).
 */

import type { Json, Level } from '../types.js'

/**
 * What a code evaluator receives.
 */
export interface EvaluatorInput {
  /**
   * Level the evaluator runs at.
   */
  evaluationLevel: Level

  /**
   * The session's spans.
   */
  sessionSpans: Json[]

  /**
   * Trace to evaluate, at trace level.
   */
  targetTraceId?: string

  /**
   * Span to evaluate, at tool-call level.
   */
  targetSpanId?: string

  /**
   * Version of the event schema.
   */
  schemaVersion: string

  /**
   * Evaluator identifier.
   */
  evaluatorId?: string

  /**
   * Evaluator name.
   */
  evaluatorName?: string

  /**
   * Reference inputs from the event.
   */
  referenceInputs: ReferenceInput[]
}

/**
 * One reference input of an {@link EvaluatorInput}. Keys the event had besides these are kept.
 */
export interface ReferenceInput {
  /**
   * Span context the reference input applies to.
   */
  context: Json

  /**
   * Expected response.
   */
  expectedResponse?: Json

  /**
   * Assertions.
   */
  assertions: Json[]

  /**
   * Expected tool trajectory.
   */
  expectedTrajectory?: Json

  /**
   * Other keys from the event.
   */
  [key: string]: Json | undefined
}

/**
 * What a code evaluator returns.
 */
export interface EvaluatorOutput {
  /**
   * Numeric score.
   */
  value?: number

  /**
   * Label for the result.
   */
  label?: string

  /**
   * Why the evaluator gave this result.
   */
  explanation?: string

  /**
   * Error code when evaluation failed.
   */
  errorCode?: string

  /**
   * Error message when evaluation failed.
   */
  errorMessage?: string
}
