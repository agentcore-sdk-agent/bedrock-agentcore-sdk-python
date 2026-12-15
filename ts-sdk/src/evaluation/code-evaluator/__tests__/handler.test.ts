import { describe, expect, it, vi } from 'vitest'

import { codeEvaluatorHandler } from '../handler.js'

import type { EvaluationError } from '../../errors.js'
import type { EvaluatorInput, EvaluatorOutput } from '../types.js'

const SPANS = [{ traceId: 't1', spanId: 's1' }]

async function kindOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise
  } catch (err) {
    return (err as EvaluationError).kind
  }
  return undefined
}

describe('codeEvaluatorHandler', () => {
  it('passes the parsed event and context to the evaluator (V-19)', async () => {
    const fn = vi.fn((_input: EvaluatorInput) => ({ label: 'Pass' }))
    const context = { awsRequestId: 'r' }

    await codeEvaluatorHandler(fn)(
      {
        evaluationLevel: 'TRACE',
        evaluationInput: { sessionSpans: SPANS },
        evaluationTarget: { traceIds: ['t1', 't2'], spanIds: ['s1', 's2'] },
        evaluatorId: 'ev-1',
        evaluatorName: 'tone',
        schemaVersion: '2.0',
        evaluationReferenceInputs: [
          { context: { spanContext: { sessionId: 's' } }, expected_response: { text: 'snake' }, custom: 7 },
          {
            context: {},
            expectedTrajectory: { toolNames: [] },
            expected_trajectory: 'loses',
            assertions: [{ text: 'a' }],
          },
        ],
      },
      context
    )

    expect(fn).toHaveBeenCalledWith(
      {
        evaluationLevel: 'TRACE',
        sessionSpans: SPANS,
        targetTraceId: 't1',
        targetSpanId: 's1',
        schemaVersion: '2.0',
        evaluatorId: 'ev-1',
        evaluatorName: 'tone',
        referenceInputs: [
          {
            context: { spanContext: { sessionId: 's' } },
            custom: 7,
            expectedResponse: { text: 'snake' },
            assertions: [],
          },
          { context: {}, expectedTrajectory: { toolNames: [] }, assertions: [{ text: 'a' }] },
        ],
      },
      context
    )
  })

  it('keeps a __proto__ key as an ordinary key and drops null values', async () => {
    const fn = vi.fn((_input: EvaluatorInput) => ({ label: 'Pass' }))
    const event = JSON.parse(
      '{"evaluationLevel": "SESSION", "evaluationInput": {"sessionSpans": []}, "evaluationReferenceInputs": ' +
        '[{"__proto__": {"assertions": [1]}, "context": {}, "expectedResponse": null, "expected_response": "snake"}]}'
    )

    await codeEvaluatorHandler(fn)(event, {})

    const [reference] = fn.mock.calls[0]![0].referenceInputs
    expect(Object.keys(reference!)).toStrictEqual(['__proto__', 'context', 'expectedResponse', 'assertions'])
    expect(reference).toMatchObject({ expectedResponse: 'snake', assertions: [] })
  })

  it('applies defaults for a minimal event with null target and references', async () => {
    const fn = vi.fn(async (_input: EvaluatorInput) => ({ label: 'Pass' }))

    await codeEvaluatorHandler(fn)(
      {
        evaluationLevel: 'SESSION',
        evaluationInput: { sessionSpans: [] },
        evaluationTarget: null,
        evaluationReferenceInputs: null,
      },
      {}
    )

    expect(fn.mock.calls[0]![0]).toStrictEqual({
      evaluationLevel: 'SESSION',
      sessionSpans: [],
      schemaVersion: '1.0',
      referenceInputs: [],
    })
  })

  it('rejects a malformed event with InvalidEvent before calling the evaluator', async () => {
    const fn = vi.fn(() => ({ label: 'Pass' }))
    const handler = codeEvaluatorHandler(fn)
    const valid = { evaluationLevel: 'SESSION', evaluationInput: { sessionSpans: [] } }

    for (const event of [
      null,
      [],
      { evaluationInput: { sessionSpans: [] } },
      { evaluationLevel: 'SESSION' },
      { evaluationLevel: 'SESSION', evaluationInput: {} },
      { ...valid, evaluationReferenceInputs: {} },
      { ...valid, evaluationReferenceInputs: ['x'] },
    ]) {
      expect(await kindOf(handler(event, {}))).toBe('InvalidEvent')
    }
    expect(fn).not.toHaveBeenCalled()
  })

  it('returns only the set output fields (V-20, V-21)', async () => {
    const event = { evaluationLevel: 'SESSION', evaluationInput: { sessionSpans: [] } }
    const respond = (output: unknown): Promise<EvaluatorOutput> =>
      codeEvaluatorHandler(() => output as EvaluatorOutput)(event, {})

    expect(await respond({ value: 0, label: 'Pass', explanation: undefined, errorCode: null, extra: 1 })).toStrictEqual(
      { value: 0, label: 'Pass' }
    )
    expect(await respond({ errorCode: 'E', errorMessage: 'no spans' })).toStrictEqual({
      errorCode: 'E',
      errorMessage: 'no spans',
    })
  })

  it('rejects an output that is not a plain object or has no label or errorCode with InvalidOutput', async () => {
    const event = { evaluationLevel: 'SESSION', evaluationInput: { sessionSpans: [] } }
    class Output {
      label = 'Pass'
    }

    for (const output of [null, 'Pass', [{ label: 'Pass' }], new Output(), {}, { label: '' }, { errorCode: '' }]) {
      expect(await kindOf(codeEvaluatorHandler(() => output as EvaluatorOutput)(event, {}))).toBe('InvalidOutput')
    }
    expect(
      await codeEvaluatorHandler(() => Object.assign(Object.create(null), { label: 'ok' }))(event, {})
    ).toStrictEqual({ label: 'ok' })
  })

  it("propagates the evaluator's own errors unchanged", async () => {
    const boom = new Error('boom')
    const handler = codeEvaluatorHandler(() => {
      throw boom
    })

    await expect(handler({ evaluationLevel: 'SESSION', evaluationInput: { sessionSpans: [] } }, {})).rejects.toBe(boom)
  })
})
