import { describe, expect, it } from 'vitest'

import { evaluationResults, isToolSpan, planEvaluation, toolSpanIds, traceIds } from '../planning.js'

import type { EvaluationError } from '../errors.js'
import type { Level, ReferenceInputs, SpanDocument } from '../types.js'

const TOOL = { 'gen_ai.operation.name': 'execute_tool' }

function doc(traceId: string | undefined, spanId: string, attributes: SpanDocument = {}): SpanDocument {
  return { ...(traceId !== undefined ? { traceId } : {}), spanId, attributes }
}

const SPANS = [
  doc('t2', 's1'),
  doc('t1', 's2', TOOL),
  doc('t2', 's3', { 'openinference.span.kind': 'TOOL' }),
  doc(undefined, 's4'),
  doc('t1', 's2', { 'traceloop.span.kind': 'tool' }),
  doc('t1', '', TOOL),
]

describe('span helpers', () => {
  it('find tool spans by marker pair', () => {
    expect(SPANS.map(isToolSpan)).toStrictEqual([false, true, true, false, true, true])
    expect(isToolSpan({ spanId: 'x', attributes: { 'traceloop.span.kind': 'TOOL' } })).toBe(false)
    expect(isToolSpan({ spanId: 'x' })).toBe(false)
  })

  it('list tool span ids in order, duplicates kept, empty ids dropped, optionally for one trace', () => {
    expect(toolSpanIds(SPANS)).toStrictEqual(['s2', 's3', 's2'])
    expect(toolSpanIds(SPANS, 't1')).toStrictEqual(['s2', 's2'])
  })

  it('list unique trace ids in order of first appearance', () => {
    expect(traceIds(SPANS)).toStrictEqual(['t2', 't1'])
  })
})

describe('planEvaluation', () => {
  const input = { sessionSpans: SPANS }

  it('plans each evaluator in order by level (V-10)', () => {
    const requests = planEvaluation(
      [
        { evaluatorId: 'tool', level: 'TOOL_CALL' },
        { evaluatorId: 'session', level: 'SESSION' },
        { evaluatorId: 'trace', level: 'TRACE' },
        { evaluatorId: 'session', level: 'SESSION' },
      ],
      SPANS,
      's'
    )

    expect(requests).toStrictEqual([
      { evaluatorId: 'tool', evaluationInput: input, evaluationTarget: { spanIds: ['s2', 's3', 's2'] } },
      { evaluatorId: 'session', evaluationInput: input },
      { evaluatorId: 'trace', evaluationInput: input, evaluationTarget: { traceIds: ['t2', 't1'] } },
      { evaluatorId: 'session', evaluationInput: input },
    ])
  })

  it('splits targets into requests of at most 10 ids', () => {
    const spans = Array.from({ length: 12 }, (_, i) => doc(`t${i}`, `s${i}`, TOOL))

    const requests = planEvaluation(
      [
        { evaluatorId: 'trace', level: 'TRACE' },
        { evaluatorId: 'tool', level: 'TOOL_CALL' },
      ],
      spans,
      's'
    )

    expect(requests.map((r) => r.evaluationTarget)).toStrictEqual([
      { traceIds: spans.slice(0, 10).map((s) => s.traceId) },
      { traceIds: ['t10', 't11'] },
      { spanIds: spans.slice(0, 10).map((s) => s.spanId) },
      { spanIds: ['s10', 's11'] },
    ])
  })

  it('restricts TRACE and TOOL_CALL to the given trace (V-26)', () => {
    const evaluators: { evaluatorId: string; level: Level }[] = [
      { evaluatorId: 'trace', level: 'TRACE' },
      { evaluatorId: 'tool', level: 'TOOL_CALL' },
      { evaluatorId: 'session', level: 'SESSION' },
    ]

    expect(planEvaluation(evaluators, SPANS, 's', 't1').map((r) => r.evaluationTarget)).toStrictEqual([
      { traceIds: ['t1'] },
      { spanIds: ['s2', 's2'] },
      undefined,
    ])
    expect(planEvaluation(evaluators, SPANS, 's', 'missing').map((r) => r.evaluationTarget)).toStrictEqual([
      { traceIds: ['missing'] },
      undefined,
    ])
  })

  it('plans nothing for TRACE or TOOL_CALL with nothing to target (V-27)', () => {
    const evaluators: { evaluatorId: string; level: Level }[] = [
      { evaluatorId: 'trace', level: 'TRACE' },
      { evaluatorId: 'tool', level: 'TOOL_CALL' },
    ]

    expect(planEvaluation(evaluators, [doc(undefined, 's1')], 's')).toStrictEqual([])
  })

  it('rejects an unknown level (V-13)', () => {
    let error: EvaluationError | undefined
    try {
      planEvaluation([{ evaluatorId: 'x', level: 'SPAN' as Level }], SPANS, 's')
    } catch (err) {
      error = err as EvaluationError
    }

    expect(error?.kind).toBe('InvalidLevel')
  })

  describe('reference inputs (V-14)', () => {
    const refsOf = (traceId?: string, refs?: ReferenceInputs, turns?: (string | undefined)[]): unknown =>
      planEvaluation([{ evaluatorId: 'e', level: 'SESSION' }], SPANS, 's', traceId, refs, turns)[0]!
        .evaluationReferenceInputs

    it('puts assertions and trajectory in one session entry, dropping empty assertions', () => {
      expect(refsOf(undefined, { assertions: ['polite', ''], expectedTrajectory: ['get_weather'] })).toStrictEqual([
        {
          context: { spanContext: { sessionId: 's' } },
          assertions: [{ text: 'polite' }],
          expectedTrajectory: { toolNames: ['get_weather'] },
        },
      ])
      expect(refsOf(undefined, { assertions: [''], expectedTrajectory: ['t'] })).toStrictEqual([
        { context: { spanContext: { sessionId: 's' } }, expectedTrajectory: { toolNames: ['t'] } },
      ])
    })

    it('leaves the key out when nothing is set', () => {
      expect(refsOf(undefined, { assertions: [], expectedTrajectory: [], expectedResponse: '' })).toBeUndefined()
      expect(refsOf()).toBeUndefined()
    })

    it('targets a string expectedResponse at traceId, else the last trace id', () => {
      const entry = (traceId: string): object => ({
        context: { spanContext: { sessionId: 's', traceId } },
        expectedResponse: { text: 'Sunny' },
      })

      expect(refsOf(undefined, { expectedResponse: 'Sunny' })).toStrictEqual([entry('t1')])
      expect(refsOf('t9', { expectedResponse: 'Sunny' })).toStrictEqual([entry('t9')])
      expect(
        planEvaluation([{ evaluatorId: 'e', level: 'SESSION' }], [doc(undefined, 's')], 's', undefined, {
          expectedResponse: 'Sunny',
        })[0]!.evaluationReferenceInputs
      ).toBeUndefined()
    })

    it('adds a map expectedResponse in map order, then turn responses by trace index', () => {
      const refs = refsOf(undefined, { expectedResponse: { tb: 'B', ta: 'A', tc: '' } }, ['first', undefined, 'extra'])

      expect(refs).toStrictEqual([
        { context: { spanContext: { sessionId: 's', traceId: 'tb' } }, expectedResponse: { text: 'B' } },
        { context: { spanContext: { sessionId: 's', traceId: 'ta' } }, expectedResponse: { text: 'A' } },
        { context: { spanContext: { sessionId: 's', traceId: 't2' } }, expectedResponse: { text: 'first' } },
      ])
    })

    it('orders session, string response and turn entries, and treats null arguments as unset', () => {
      expect(refsOf(undefined, { assertions: ['x'], expectedResponse: 'y' }, ['t'])).toStrictEqual([
        { context: { spanContext: { sessionId: 's' } }, assertions: [{ text: 'x' }] },
        { context: { spanContext: { sessionId: 's', traceId: 't1' } }, expectedResponse: { text: 'y' } },
        { context: { spanContext: { sessionId: 's', traceId: 't2' } }, expectedResponse: { text: 't' } },
      ])
      expect(refsOf(undefined, null as unknown as ReferenceInputs, null as unknown as string[])).toBeUndefined()
    })

    it('puts the same entries on every request', () => {
      const requests = planEvaluation(
        [
          { evaluatorId: 'a', level: 'TRACE' },
          { evaluatorId: 'b', level: 'TOOL_CALL' },
        ],
        SPANS,
        's',
        undefined,
        { assertions: ['x'] }
      )

      expect(new Set(requests.map((r) => JSON.stringify(r.evaluationReferenceInputs))).size).toBe(1)
      expect(requests[0]!.evaluationReferenceInputs).toHaveLength(1)
    })
  })
})

describe('evaluationResults', () => {
  it('returns the response items unchanged, or none (V-28)', () => {
    const items = [{ evaluatorId: 'e', value: 1 }]

    expect(evaluationResults({ evaluationResults: items })).toBe(items)
    expect(evaluationResults({})).toStrictEqual([])
  })
})
