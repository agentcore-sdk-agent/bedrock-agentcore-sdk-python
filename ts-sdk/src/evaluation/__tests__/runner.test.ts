import { describe, expect, it } from 'vitest'

import { OnDemandEvaluationDatasetRunner, mapConcurrently } from '../runner.js'
import { FakeCaller, FakeClock, serviceError } from './fakes.js'

import type { AgentInvoker, Random, SpanCollector } from '../dependencies.js'
import type { Dataset, EvaluationRunConfig, Scenario, SpanDocument } from '../types.js'

const SPANS: SpanDocument[] = [
  { traceId: 't1', spanId: 's1', attributes: {} },
  { traceId: 't2', spanId: 's2', attributes: {} },
]

let uuids = 0
const random: Random = { choice: (list) => list[0]!, uuid: () => `u${uuids++}` }

const scenario = (scenarioId: string, ...inputs: string[]): Scenario => ({
  type: 'predefined',
  scenarioId,
  turns: inputs.map((input) => ({ input })),
})

const invoker: AgentInvoker = async ({ payload }) => {
  if (payload === 'FAIL') throw new Error('agent failed')
  return { agentOutput: 'ok' }
}

function setup(
  replies: ConstructorParameters<typeof FakeCaller>[0],
  spans: SpanCollector['collect'] = async () => SPANS
) {
  const caller = new FakeCaller({
    GetEvaluator: [{ level: 'SESSION' }],
    Evaluate: [{ evaluationResults: [{ value: 1 }] }],
    ...replies,
  })
  const clock = new FakeClock()
  const runner = new OnDemandEvaluationDatasetRunner({ awsCaller: caller, clock, random })
  const collected: string[] = []
  const spanCollector: SpanCollector = {
    collect: async (sessionId, startTime, endTime) => {
      collected.push(sessionId)
      return spans(sessionId, startTime, endTime)
    },
  }
  const run = (config: Partial<EvaluationRunConfig>, ...scenarios: Scenario[]) =>
    runner.run(
      { evaluatorIds: ['e'], ...config } as EvaluationRunConfig,
      { scenarios } as Dataset,
      invoker,
      spanCollector
    )
  return { caller, clock, collected, run }
}

describe('OnDemandEvaluationDatasetRunner', () => {
  it('runs, waits once, then evaluates every scenario with its reference inputs, in dataset order', async () => {
    const { caller, clock, run } = setup({})
    const withRefs: Scenario = {
      type: 'predefined',
      scenarioId: 'b',
      turns: [{ input: 'q1', expectedResponse: 'r1' }, { input: 'q2' }],
      assertions: ['polite'],
      expectedTrajectory: ['tool'],
    }

    const { scenarioResults } = await run({ maxConcurrentScenarios: 1 }, scenario('a', 'hi'), withRefs)

    expect(clock.sleeps).toStrictEqual([180])
    expect(scenarioResults).toStrictEqual([
      {
        scenarioId: 'a',
        sessionId: 'a-u0',
        status: 'COMPLETED',
        evaluatorResults: [{ evaluatorId: 'e', results: [{ value: 1 }] }],
      },
      {
        scenarioId: 'b',
        sessionId: 'b-u1',
        status: 'COMPLETED',
        evaluatorResults: [{ evaluatorId: 'e', results: [{ value: 1 }] }],
      },
    ])
    const evaluateB = caller.calls.filter((call) => call.operation === 'Evaluate')[1]!.params
    expect(evaluateB.evaluationReferenceInputs).toStrictEqual([
      {
        context: { spanContext: { sessionId: 'b-u1' } },
        assertions: [{ text: 'polite' }],
        expectedTrajectory: { toolNames: ['tool'] },
      },
      { context: { spanContext: { sessionId: 'b-u1', traceId: 't1' } }, expectedResponse: { text: 'r1' } },
    ])
    expect(caller.operations().filter((op) => op === 'GetEvaluator')).toHaveLength(1)
  })

  it.each([
    [{ evaluatorIds: [] }],
    [{ maxConcurrentScenarios: 0 }],
    [{ maxConcurrentScenarios: 1.5 }],
    [{ evaluationDelaySeconds: -1 }],
    [{ evaluationDelaySeconds: Number.NaN }],
  ])('raises InvalidConfig for %o before any call (V-69)', async (config) => {
    const { caller, collected, run } = setup({})

    await expect(run(config, scenario('a', 'hi'))).rejects.toMatchObject({ kind: 'InvalidConfig' })
    expect(caller.calls).toStrictEqual([])
    expect(collected).toStrictEqual([])
  })

  it('rejects a dataset with a simulated scenario after checking the config (V-68)', async () => {
    const { caller, run } = setup({})
    const simulated: Scenario = {
      type: 'simulated',
      scenarioId: 's',
      scenarioDescription: '',
      actorProfile: { traits: {}, context: 'c', goal: 'g' },
      maxTurns: 1,
    }

    await expect(run({}, scenario('a', 'hi'), simulated)).rejects.toMatchObject({ kind: 'Unsupported' })
    await expect(run({ maxConcurrentScenarios: 0 }, simulated)).rejects.toMatchObject({ kind: 'InvalidConfig' })
    expect(caller.calls).toStrictEqual([])
  })

  it('keeps agent failures without collecting them, and skips the delay when every scenario failed (V-30, V-63)', async () => {
    const { caller, clock, collected, run } = setup({})

    const { scenarioResults } = await run({}, scenario('bad', 'FAIL'))

    expect(scenarioResults).toStrictEqual([
      {
        scenarioId: 'bad',
        sessionId: expect.any(String),
        status: 'FAILED',
        error: 'agent failed',
        evaluatorResults: [],
      },
    ])
    expect(clock.sleeps).toStrictEqual([])
    expect(collected).toStrictEqual([])
    expect(caller.calls).toStrictEqual([])
  })

  it('skips a zero delay', async () => {
    const { clock, run } = setup({})

    await run({ evaluationDelaySeconds: 0 }, scenario('a', 'hi'))

    expect(clock.sleeps).toStrictEqual([])
  })

  it.each([
    ['a failed lookup', { GetEvaluator: [serviceError('ThrottlingException')] }, 'fake ThrottlingException'],
    ['an unknown level', { GetEvaluator: [{ level: 'AGENT' }] }, expect.stringContaining('AGENT')],
  ])('marks the scenario FAILED for %s, discarding earlier results (V-11, V-13)', async (_, replies, error) => {
    const { run } = setup({ ...replies })

    const { scenarioResults } = await run({ evaluatorIds: ['e'] }, scenario('a', 'hi'))

    expect(scenarioResults[0]).toMatchObject({ status: 'FAILED', error, evaluatorResults: [] })
  })

  it('discards results of earlier evaluators when a later lookup fails', async () => {
    const { caller, run } = setup({ GetEvaluator: [{ level: 'SESSION' }, serviceError('AccessDeniedException')] })

    const { scenarioResults } = await run({ evaluatorIds: ['e1', 'e2'] }, scenario('a', 'hi'))

    expect(scenarioResults[0]).toMatchObject({ status: 'FAILED', evaluatorResults: [] })
    expect(caller.operations()).toStrictEqual(['GetEvaluator', 'Evaluate', 'GetEvaluator'])
  })

  it('records a failed Evaluate as an SDKError result and carries on (V-15)', async () => {
    const { run } = setup({ Evaluate: [serviceError('ValidationException'), { evaluationResults: [{ value: 2 }] }] })

    const { scenarioResults } = await run({ evaluatorIds: ['e', 'f'] }, scenario('a', 'hi'))

    expect(scenarioResults[0]!.evaluatorResults).toStrictEqual([
      { evaluatorId: 'e', results: [{ errorCode: 'SDKError', errorMessage: 'fake ValidationException' }] },
      { evaluatorId: 'f', results: [{ value: 2 }] },
    ])
  })

  it('propagates an Evaluate error that is not a ServiceError', async () => {
    const { run } = setup({ Evaluate: [new TypeError('bug')] })

    await expect(run({}, scenario('a', 'hi'))).rejects.toThrow('bug')
  })

  it('propagates a lookup error that is not a ServiceError', async () => {
    const { run } = setup({ GetEvaluator: [new TypeError('bug')] })

    await expect(run({}, scenario('a', 'hi'))).rejects.toThrow('bug')
  })

  it('marks the scenario FAILED with the text of a collector error', async () => {
    const { caller, run } = setup({}, async () => {
      throw 'no spans today'
    })

    const { scenarioResults } = await run({}, scenario('a', 'hi'))

    expect(scenarioResults[0]).toMatchObject({ status: 'FAILED', error: 'no spans today', evaluatorResults: [] })
    expect(caller.calls).toStrictEqual([])
  })

  it('completes a scenario without spans with no lookups or Evaluate calls (V-25)', async () => {
    const { caller, run } = setup({}, async () => [])

    const { scenarioResults } = await run({}, scenario('a', 'hi'))

    expect(scenarioResults[0]).toMatchObject({ status: 'COMPLETED', evaluatorResults: [] })
    expect(caller.calls).toStrictEqual([])
  })

  it('groups an evaluator listed twice and leaves out evaluators without requests (V-70, V-27)', async () => {
    const { run } = setup({ GetEvaluator: [{ level: 'SESSION' }, { level: 'TOOL_CALL' }] })

    const { scenarioResults } = await run({ evaluatorIds: ['e', 'tool', 'e'] }, scenario('a', 'hi'))

    expect(scenarioResults[0]!.evaluatorResults).toStrictEqual([
      { evaluatorId: 'e', results: [{ value: 1 }, { value: 1 }] },
    ])
  })

  it('runs at most maxConcurrentScenarios scenarios at once', async () => {
    let inFlight = 0
    let peak = 0
    const slowInvoker: AgentInvoker = async () => {
      peak = Math.max(peak, ++inFlight)
      await new Promise((resolve) => setTimeout(resolve, 5))
      inFlight--
      return { agentOutput: 'ok' }
    }
    const runner = new OnDemandEvaluationDatasetRunner({
      awsCaller: new FakeCaller({}),
      clock: new FakeClock(),
      random,
    })

    await runner.run(
      { evaluatorIds: ['e'], maxConcurrentScenarios: 2 },
      { scenarios: ['a', 'b', 'c', 'd'].map((id) => scenario(id, 'hi')) },
      slowInvoker,
      { collect: async () => [] }
    )

    expect(peak).toBe(2)
  })

  it('uses the system clock and random UUID session ids by default', async () => {
    const runner = new OnDemandEvaluationDatasetRunner({ awsCaller: new FakeCaller({}) })
    const spanCollector: SpanCollector = { collect: async () => [] }

    const { scenarioResults } = await runner.run(
      { evaluatorIds: ['e'], evaluationDelaySeconds: 0 },
      { scenarios: [scenario('a', 'hi')] },
      invoker,
      spanCollector
    )

    expect(scenarioResults[0]!.sessionId).toMatch(/^a-[0-9a-f-]{36}$/)
  })
})

describe('mapConcurrently', () => {
  it('keeps at most limit calls in flight and returns results in input order', async () => {
    let inFlight = 0
    let peak = 0
    const results = await mapConcurrently([30, 10, 20, 0, 5], 2, async (ms, i) => {
      peak = Math.max(peak, ++inFlight)
      await new Promise((resolve) => setTimeout(resolve, ms))
      inFlight--
      return i
    })

    expect(results).toStrictEqual([0, 1, 2, 3, 4])
    expect(peak).toBe(2)
  })

  it('starts nothing after a call rejects, and raises once the calls in flight settle', async () => {
    const started: number[] = []
    let settled = 0
    const mapped = mapConcurrently([0, 1, 2, 3, 4, 5], 2, async (_, i) => {
      started.push(i)
      if (i === 0) throw new Error('first')
      await new Promise((resolve) => setTimeout(resolve, 10))
      settled++
      if (i === 1) throw new Error('second')
    })

    await expect(mapped).rejects.toThrow('first')
    expect(started).toStrictEqual([0, 1])
    expect(settled).toBe(1)
  })

  it('handles no items', async () => {
    await expect(mapConcurrently([], 3, async () => 1)).resolves.toStrictEqual([])
  })
})
