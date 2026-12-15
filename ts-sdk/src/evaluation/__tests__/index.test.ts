import { describe, expect, it } from 'vitest'

import { evaluation } from '../../index.js'
import * as codeEvaluator from '../code-evaluator/index.js'
import { EvaluationError } from '../index.js'

describe('evaluation exports', () => {
  it('are the evaluation namespace at the package root', () => {
    expect(evaluation.EvaluationError).toBe(EvaluationError)
  })

  it('include EvaluationError in the code-evaluator entry point', () => {
    expect(codeEvaluator.EvaluationError).toBe(EvaluationError)
  })
})
