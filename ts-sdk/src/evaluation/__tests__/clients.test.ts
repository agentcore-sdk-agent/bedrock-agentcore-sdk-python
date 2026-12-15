import { Readable } from 'node:stream'
import { HttpResponse } from '@smithy/protocol-http'
import type { HttpRequest } from '@smithy/protocol-http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ENDPOINT_OVERRIDE_ENV } from '../../_utils/endpoints.js'
import { SDK_VERSION } from '../../_utils/version.js'
import { DatasetClient, EvaluationClient, RecommendationClient } from '../clients.js'
import { PASSTHROUGH, WAITERS } from '../constants.js'
import { planEvaluation } from '../planning.js'
import { FakeCaller, FakeClock, serviceError } from './fakes.js'

import type { SpanCollectorFactory } from '../dependencies.js'
import type { SpanDocument } from '../types.js'

const SPANS: SpanDocument[] = [
  { traceId: 't1', spanId: 's1', attributes: { 'session.id': 'sess' } },
  { traceId: 't2', spanId: 's2', attributes: { 'gen_ai.operation.name': 'execute_tool' } },
]

const CLIENTS = { EvaluationClient, DatasetClient, RecommendationClient }

function evaluationClient(replies: ConstructorParameters<typeof FakeCaller>[0], spans = SPANS) {
  const caller = new FakeCaller({
    Evaluate: [{ evaluationResults: [{ value: 1 }] }],
    ...replies,
  })
  const seen: { create?: unknown[]; collect?: unknown[] } = {}
  const spanCollectorFactory: SpanCollectorFactory = {
    create: (...args) => {
      seen.create = args
      return {
        collect: async (...collectArgs) => {
          seen.collect = collectArgs
          return globalThis.structuredClone(spans)
        },
      }
    },
  }
  const client = new EvaluationClient({ awsCaller: caller, clock: new FakeClock(), spanCollectorFactory })
  return { client, caller, seen }
}

const levels = (level: unknown) => ({ GetEvaluator: [{ level }] })

describe('EvaluationClient', () => {
  describe('run', () => {
    it('collects from the agent log group over the look-back window and evaluates at each level (V-24)', async () => {
      const { client, caller, seen } = evaluationClient({
        GetEvaluator: [{ level: 'SESSION' }, { level: 'TRACE' }, { level: 'TOOL_CALL' }],
      })

      const results = await client.run({ evaluatorIds: ['a', 'b', 'c'], sessionId: 'sess', agentId: 'my-agent' })

      expect(seen.create).toStrictEqual(['/aws/bedrock-agentcore/runtimes/my-agent-DEFAULT', 60, 2])
      expect(seen.collect).toStrictEqual(['sess', new Date('2025-12-25T00:10:00Z'), new Date('2026-01-01T00:10:00Z')])
      expect(results).toStrictEqual([{ value: 1 }, { value: 1 }, { value: 1 }])
      expect(caller.calls.map(({ service, operation }) => `${service}.${operation}`)).toStrictEqual([
        'controlPlane.GetEvaluator',
        'dataPlane.Evaluate',
        'controlPlane.GetEvaluator',
        'dataPlane.Evaluate',
        'controlPlane.GetEvaluator',
        'dataPlane.Evaluate',
      ])
      expect(caller.calls[3]!.params.evaluationTarget).toStrictEqual({ traceIds: ['t1', 't2'] })
      expect(caller.calls[5]!.params.evaluationTarget).toStrictEqual({ spanIds: ['s2'] })
    })

    it('uses an explicit log group, look-back time, trace id and reference inputs', async () => {
      const { client, caller, seen } = evaluationClient(levels('TRACE'))

      await client.run({
        evaluatorIds: ['a'],
        sessionId: 'sess',
        agentId: 'ignored',
        logGroupName: '/custom',
        traceId: 't2',
        referenceInputs: { assertions: ['polite'] },
        lookBackTime: 60,
      })

      expect(seen.create![0]).toBe('/custom')
      expect(seen.collect![1]).toStrictEqual(new Date('2026-01-01T00:09:00Z'))
      expect(caller.calls[1]!.params).toMatchObject({
        evaluationTarget: { traceIds: ['t2'] },
        evaluationReferenceInputs: [expect.objectContaining({ assertions: [{ text: 'polite' }] })],
      })
    })

    it('puts an agent id with $ patterns into the log group literally', async () => {
      const { client, seen } = evaluationClient(levels('SESSION'))

      await client.run({ evaluatorIds: ['a'], sessionId: 'sess', agentId: "x$&$'" })

      expect(seen.create![0]).toBe("/aws/bedrock-agentcore/runtimes/x$&$'-DEFAULT")
    })

    it('raises InvalidArgument without agentId or logGroupName, before any call', async () => {
      const { client, caller, seen } = evaluationClient({})

      await expect(client.run({ evaluatorIds: ['a'], sessionId: 'sess' })).rejects.toMatchObject({
        kind: 'InvalidArgument',
      })
      expect(caller.calls).toStrictEqual([])
      expect(seen).toStrictEqual({})
    })

    it('treats empty agentId and logGroupName as not given (V-24)', async () => {
      const { client, caller, seen } = evaluationClient(levels('SESSION'))

      await client.run({ evaluatorIds: ['a'], sessionId: 'sess', agentId: 'x', logGroupName: '' })
      expect(seen.create?.[0]).toBe('/aws/bedrock-agentcore/runtimes/x-DEFAULT')
      await expect(client.run({ evaluatorIds: ['a'], sessionId: 'sess', agentId: '' })).rejects.toMatchObject({
        kind: 'InvalidArgument',
      })
      expect(caller.operations()).toStrictEqual(['GetEvaluator', 'Evaluate'])
    })

    it.each([0, -60, Number.NaN, Number.POSITIVE_INFINITY])(
      'raises InvalidArgument for lookBackTime %s, before any call (V-73)',
      async (lookBackTime) => {
        const { client, caller, seen } = evaluationClient({})

        await expect(
          client.run({ evaluatorIds: ['a'], sessionId: 'sess', agentId: 'x', lookBackTime })
        ).rejects.toMatchObject({ kind: 'InvalidArgument' })
        expect(caller.calls).toStrictEqual([])
        expect(seen).toStrictEqual({})
      }
    )

    it('returns nothing without spans, with no lookups (V-25)', async () => {
      const { client, caller } = evaluationClient({}, [])

      await expect(client.run({ evaluatorIds: ['a'], sessionId: 'sess', agentId: 'x' })).resolves.toStrictEqual([])
      expect(caller.calls).toStrictEqual([])
    })

    it('reads a response without evaluationResults as none (V-28)', async () => {
      const { client } = evaluationClient({ ...levels('SESSION'), Evaluate: [{}] })

      await expect(client.run({ evaluatorIds: ['a'], sessionId: 'sess', agentId: 'x' })).resolves.toStrictEqual([])
    })

    it('stops at the first failed Evaluate (V-15)', async () => {
      const { client, caller } = evaluationClient({
        ...levels('SESSION'),
        Evaluate: [serviceError('ValidationException')],
      })

      await expect(client.run({ evaluatorIds: ['a', 'b'], sessionId: 'sess', agentId: 'x' })).rejects.toMatchObject({
        kind: 'ServiceError',
        code: 'ValidationException',
      })
      expect(caller.operations()).toStrictEqual(['GetEvaluator', 'Evaluate'])
    })

    it('stops at an unknown level after the earlier evaluators ran (V-13)', async () => {
      const { client, caller } = evaluationClient({ GetEvaluator: [{ level: 'SESSION' }, { level: 'AGENT' }] })

      await expect(client.run({ evaluatorIds: ['a', 'b'], sessionId: 'sess', agentId: 'x' })).rejects.toMatchObject({
        kind: 'InvalidLevel',
      })
      expect(caller.operations()).toStrictEqual(['GetEvaluator', 'Evaluate', 'GetEvaluator'])
    })
  })

  describe('getEvaluatorLevel (V-12, V-11)', () => {
    it('looks a level up once and reuses it across run calls', async () => {
      const { client, caller } = evaluationClient(levels('SESSION'))

      await expect(client.getEvaluatorLevel('a')).resolves.toBe('SESSION')
      await client.run({ evaluatorIds: ['a'], sessionId: 'sess', agentId: 'x' })

      expect(caller.operations()).toStrictEqual(['GetEvaluator', 'Evaluate'])
    })

    it('raises a failed lookup and tries again next time', async () => {
      const { client, caller } = evaluationClient({
        GetEvaluator: [serviceError('ThrottlingException'), { level: 'TRACE' }],
      })

      await expect(client.getEvaluatorLevel('a')).rejects.toMatchObject({ code: 'ThrottlingException' })
      await expect(client.getEvaluatorLevel('a')).resolves.toBe('TRACE')
      expect(caller.calls).toHaveLength(2)
    })

    it.each([
      ['updateEvaluator', 'UpdateEvaluator'],
      ['deleteEvaluator', 'DeleteEvaluator'],
    ] as const)('forgets the level after a successful %s', async (method, operation) => {
      const { client, caller } = evaluationClient({
        GetEvaluator: [{ level: 'SESSION' }, { level: 'TRACE' }],
        [operation]: [serviceError('ConflictException'), {}],
      })

      await client.getEvaluatorLevel('a')
      await expect(client[method]({ evaluatorId: 'a' })).rejects.toMatchObject({ code: 'ConflictException' })
      await expect(client.getEvaluatorLevel('a')).resolves.toBe('SESSION')
      await client[method]({ evaluatorId: 'a' })
      await expect(client.getEvaluatorLevel('a')).resolves.toBe('TRACE')
      expect(caller.operations()).toStrictEqual(['GetEvaluator', operation, operation, 'GetEvaluator'])
    })

    it('forgets the level when a waiter updates the evaluator', async () => {
      const { client, caller } = evaluationClient({
        GetEvaluator: [{ level: 'SESSION' }, { status: 'ACTIVE', level: 'TRACE' }],
        UpdateEvaluator: [{ evaluatorId: 'a' }],
      })

      await client.getEvaluatorLevel('a')
      await client.updateEvaluatorAndWait({ evaluatorId: 'a' })
      await expect(client.getEvaluatorLevel('a')).resolves.toBe('TRACE')
      expect(caller.operations()).toStrictEqual(['GetEvaluator', 'UpdateEvaluator', 'GetEvaluator', 'GetEvaluator'])
    })

    it('does not remember a level looked up while the evaluator was being updated', async () => {
      let release!: () => void
      const held = new Promise<void>((resolve) => (release = resolve))
      const caller = new FakeCaller({ GetEvaluator: [{ level: 'SESSION' }, { level: 'TRACE' }], UpdateEvaluator: [{}] })
      const slowCaller: typeof caller = Object.assign(Object.create(caller), {
        call: async (...args: Parameters<FakeCaller['call']>) => {
          const reply = await caller.call(...args)
          if (args[1] === 'GetEvaluator' && caller.calls.length === 1) await held
          return reply
        },
      })
      const client = new EvaluationClient({ awsCaller: slowCaller, clock: new FakeClock() })

      const lookup = client.getEvaluatorLevel('a')
      await client.updateEvaluator({ evaluatorId: 'a' })
      release()

      await expect(lookup).resolves.toBe('SESSION')
      await expect(client.getEvaluatorLevel('a')).resolves.toBe('TRACE')
    })

    it('does not remember an unknown level', async () => {
      const { client, caller } = evaluationClient({ GetEvaluator: [{ level: 'AGENT' }, {}, { level: 'SESSION' }] })

      await expect(client.getEvaluatorLevel('a')).rejects.toMatchObject({ kind: 'InvalidLevel' })
      await expect(client.getEvaluatorLevel('a')).rejects.toMatchObject({ kind: 'InvalidLevel' })
      await expect(client.getEvaluatorLevel('a')).resolves.toBe('SESSION')
      expect(caller.calls).toHaveLength(3)
    })
  })

  it('collects spans with the default CloudWatch collector on its own caller and clock', async () => {
    const caller = new FakeCaller({
      StartQuery: [{ queryId: 'q' }],
      GetQueryResults: [{ status: 'Complete', results: [[{ field: '@message', value: '{"traceId": "t1"}' }]] }],
      GetEvaluator: [{ level: 'SESSION' }],
      Evaluate: [{ evaluationResults: [] }],
    })
    const client = new EvaluationClient({ awsCaller: caller, clock: new FakeClock() })

    await client.run({ evaluatorIds: ['a'], sessionId: 'sess', agentId: 'x' })

    expect(caller.calls[0]).toMatchObject({
      service: 'logs',
      operation: 'StartQuery',
      params: { logGroupName: 'aws/spans' },
    })
    expect(caller.calls.at(-1)!.params.evaluationInput).toStrictEqual({
      sessionSpans: [{ traceId: 't1' }, { traceId: 't1' }],
    })
  })
})

describe('pass-through operations (V-23)', () => {
  it('accept the planner output and no params for list operations', async () => {
    const caller = new FakeCaller({ Evaluate: [{ evaluationResults: [] }], ListEvaluators: [{ evaluators: [] }] })
    const client = new EvaluationClient({ awsCaller: caller })
    const [request] = planEvaluation(
      [{ evaluatorId: 'a', level: 'SESSION' }],
      [{ endTimeUnixNano: 2n ** 64n - 1n }],
      's'
    )

    await client.evaluate(request!)
    await client.listEvaluators()

    expect(caller.calls.map(({ operation, params }) => [operation, params])).toStrictEqual([
      ['Evaluate', request],
      ['ListEvaluators', {}],
    ])
  })

  it.each(Object.entries(PASSTHROUGH))('%s has exactly its operations and waiters', (name, services) => {
    const methods = Object.getOwnPropertyNames(CLIENTS[name as keyof typeof CLIENTS].prototype).filter(
      (method) => !['constructor', 'run', 'getEvaluatorLevel', '_call'].includes(method)
    )

    const expected = [
      ...Object.values<readonly string[]>(services)
        .flat()
        .map((op) => op[0]!.toLowerCase() + op.slice(1)),
      ...WAITERS.filter((waiter) => waiter.client === name).map((waiter) => waiter.name),
    ]
    expect(methods.sort()).toStrictEqual(expected.sort())
  })

  it.each(
    Object.entries(PASSTHROUGH).flatMap(([name, services]) =>
      Object.entries<readonly string[]>(services).flatMap(([service, ops]) => ops.map((op) => [name, service, op]))
    )
  )('%s sends %s %s with the params unchanged and returns the response', async (name, service, op) => {
    const caller = new FakeCaller({ [op!]: [{ answer: 42n }] })
    const client = new CLIENTS[name as keyof typeof CLIENTS]({ awsCaller: caller }) as unknown as Record<
      string,
      (params: object) => Promise<unknown>
    >

    await expect(client[op![0]!.toLowerCase() + op!.slice(1)]!({ nested: { id: 1 } })).resolves.toStrictEqual({
      answer: 42n,
    })
    expect(caller.calls).toStrictEqual([{ service, operation: op, params: { nested: { id: 1 } } }])
  })

  it.each(WAITERS.map((waiter) => [waiter.client, waiter.name, waiter.start]))(
    '%s.%s starts with %s',
    async (name, method, start) => {
      const caller = new FakeCaller({})
      const client = new CLIENTS[name]({ awsCaller: caller, clock: new FakeClock() }) as unknown as Record<
        string,
        (params: object, waitConfig?: object) => Promise<unknown>
      >

      await expect(client[method]!({ a: 1 })).rejects.toThrow(`unexpected call ${start}`)
      expect(caller.calls[0]!.params).toStrictEqual({ a: 1 })
    }
  )
})

describe('default caller', () => {
  const requests: HttpRequest[] = []
  const clientConfig = {
    maxAttempts: 1,
    requestHandler: {
      handle: async (request: HttpRequest) => {
        requests.push(request)
        const body = Readable.from([Buffer.from('{}')])
        return {
          response: new HttpResponse({ statusCode: 200, headers: { 'content-type': 'application/json' }, body }),
        }
      },
    } as never,
  }
  const options = {
    region: 'us-east-1',
    credentialsProvider: async () => ({ accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' }),
  }

  beforeEach(() => {
    requests.length = 0
    vi.stubEnv(ENDPOINT_OVERRIDE_ENV, '')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('adds the SDK version and integration source to the user agent (V-65)', async () => {
    const client = new RecommendationClient({ ...options, integrationSource: 'Demo', clientConfig })

    await client.getRecommendation({ recommendationId: 'r-1' })

    expect(requests[0]!.hostname).toBe('bedrock-agentcore.us-east-1.amazonaws.com')
    expect(requests[0]!.headers['x-amz-user-agent']).toContain(
      `bedrock-agentcore/${SDK_VERSION} integration_source/demo`
    )
  })

  it("keeps the SDK user agent alongside the caller's own", async () => {
    const client = new DatasetClient({ ...options, clientConfig: { ...clientConfig, customUserAgent: 'my-app/1.0' } })

    await client.listDatasets()

    expect(requests[0]!.hostname).toBe('bedrock-agentcore-control.us-east-1.amazonaws.com')
    expect(requests[0]!.headers['x-amz-user-agent']).toContain(`bedrock-agentcore/${SDK_VERSION} my-app/1.0`)
  })

  it("keeps the SDK user agent alongside the caller's own pairs", async () => {
    const client = new DatasetClient({ ...options, clientConfig: { ...clientConfig, customUserAgent: [['foo', '1']] } })

    await client.listDatasets()

    expect(requests[0]!.headers['x-amz-user-agent']).toContain(`bedrock-agentcore/${SDK_VERSION} foo/1`)
  })
})
