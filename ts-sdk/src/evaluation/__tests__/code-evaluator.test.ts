import { describe, expect, it, vi } from 'vitest'

const HEAVY_MODULES = [
  '@aws-sdk/client-bedrock-agentcore',
  '@aws-sdk/client-bedrock-agentcore-control',
  '@aws-sdk/client-cloudwatch-logs',
  'lossless-json',
  'node:crypto',
]

describe('code-evaluator entry point', () => {
  it('loads no AWS SDK or other dependency (V-71)', async () => {
    vi.resetModules()
    for (const name of HEAVY_MODULES) {
      vi.doMock(name, () => {
        throw new Error(`${name} was loaded`)
      })
    }

    const codeEvaluator = await import('../code-evaluator/index.js')

    expect(new codeEvaluator.EvaluationError('InvalidEvent', 'bad event').kind).toBe('InvalidEvent')
    const handler = codeEvaluator.codeEvaluatorHandler(() => ({ label: 'Pass' }))
    expect(await handler({ evaluationLevel: 'SESSION', evaluationInput: { sessionSpans: [] } }, {})).toStrictEqual({
      label: 'Pass',
    })
  })
})
