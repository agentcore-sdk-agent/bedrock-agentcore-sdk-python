/**
 * Code-evaluator entry point. Loads no AWS SDK, so a Lambda bundle stays small.
 */

export { EvaluationError } from '../errors.js'
export { codeEvaluatorHandler } from './handler.js'
export type { CodeEvaluatorFunction } from './handler.js'
export type { ErrorKind, EvaluationErrorOptions } from '../errors.js'
export type { EvaluatorInput, EvaluatorOutput, ReferenceInput } from './types.js'
