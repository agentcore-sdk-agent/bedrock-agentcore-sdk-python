/**
 * AgentCore Evaluation.
 */

export { convertStrandsToAdot, fromReadableSpan } from './adot.js'
export type { ReadableSpanLike } from './adot.js'
export { codeEvaluatorHandler } from './code-evaluator/handler.js'
export type { CodeEvaluatorFunction } from './code-evaluator/handler.js'
export { FileDatasetProvider, parseDataset } from './dataset.js'
export { EvaluationError } from './errors.js'
export { evaluationResults, isToolSpan, planEvaluation, toolSpanIds, traceIds } from './planning.js'
export type { PlannedEvaluator } from './planning.js'
export type { ErrorKind, EvaluationErrorOptions } from './errors.js'
export type {
  AgentInvoker,
  AwsCaller,
  AwsService,
  Clock,
  HttpGetter,
  Random,
  SpanCollector,
  SpanCollectorFactory,
} from './dependencies.js'
export type * from './types.js'
export type { EvaluatorInput, EvaluatorOutput, ReferenceInput } from './code-evaluator/types.js'
