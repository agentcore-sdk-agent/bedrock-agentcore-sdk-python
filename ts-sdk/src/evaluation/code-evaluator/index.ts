/**
 * Code-evaluator entry point. Loads no AWS SDK, so a Lambda bundle stays small.
 */

export { EvaluationError } from '../errors.js'
export type { ErrorKind, EvaluationErrorOptions } from '../errors.js'
export type { EvaluatorInput, EvaluatorOutput, ReferenceInput } from './types.js'
