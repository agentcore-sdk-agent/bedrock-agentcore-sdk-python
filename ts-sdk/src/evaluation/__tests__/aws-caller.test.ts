import { Readable } from 'node:stream'
import { HttpResponse } from '@smithy/protocol-http'
import type { HttpRequest } from '@smithy/protocol-http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ENDPOINT_OVERRIDE_ENV } from '../../_utils/endpoints.js'
import { SDK_VERSION } from '../../_utils/version.js'
import { AwsSdkCaller, SERVICE_PACKAGES, evaluationUserAgent } from '../aws-caller.js'
import { CLIENTS, PASSTHROUGH } from '../constants.js'
import type { AwsSdkCallerOptions } from '../aws-caller.js'
import type { AwsService } from '../dependencies.js'
import type { EvaluationError } from '../errors.js'

const U64 = 1767225600123456789n
const CREDENTIALS = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' }

interface Reply {
  status?: number
  headers?: Record<string, string>
  body?: unknown
}

type Handle = (request: HttpRequest) => Promise<{ response: HttpResponse }>

/** A requestHandler that records each request and answers with `reply`. */
function capturing(reply: Reply = {}): { requests: HttpRequest[]; handler: { handle: Handle } } {
  const requests: HttpRequest[] = []
  const handle: Handle = async (request) => {
    requests.push(request)
    return {
      response: new HttpResponse({
        statusCode: reply.status ?? 200,
        headers: { 'content-type': 'application/json', ...reply.headers },
        body: Readable.from([Buffer.from(JSON.stringify(reply.body ?? {}))]),
      }),
    }
  }
  return { requests, handler: { handle } }
}

function newCaller(handler: unknown, options: AwsSdkCallerOptions = {}): AwsSdkCaller {
  return new AwsSdkCaller({
    region: 'us-east-1',
    credentialsProvider: async () => CREDENTIALS,
    ...options,
    clientConfig: { requestHandler: handler as never, maxAttempts: 1, ...options.clientConfig },
  })
}

beforeEach(() => {
  vi.stubEnv(ENDPOINT_OVERRIDE_ENV, '')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('AWS SDK packages', () => {
  it('have a Command for every pass-through operation (V-23)', () => {
    const missing: string[] = []
    for (const services of Object.values(PASSTHROUGH)) {
      for (const [service, operations] of Object.entries(services) as [AwsService, string[]][]) {
        for (const op of operations) {
          if (typeof SERVICE_PACKAGES[service][`${op}Command`] !== 'function') missing.push(`${service}.${op}`)
        }
      }
    }
    expect(missing).toEqual([])
  })

  it('are the packages data.json names', () => {
    expect(Object.keys(SERVICE_PACKAGES)).toEqual(Object.keys(CLIENTS.awsSdkPackages.ts))
  })

  it('keep a 19-digit u64 exact in the Evaluate request body (README Integers)', async () => {
    const { requests, handler } = capturing({ body: { evaluationResults: [] } })

    await newCaller(handler).call('dataPlane', 'Evaluate', {
      evaluatorId: 'e-1',
      evaluationInput: { sessionSpans: [{ startTimeUnixNano: U64 }] },
    })

    expect(new globalThis.TextDecoder().decode(requests[0]!.body as Uint8Array)).toContain(
      '"startTimeUnixNano":1767225600123456789'
    )
  })
})

describe('AwsSdkCaller', () => {
  describe('call', () => {
    it('sends the operation and returns the response without $metadata', async () => {
      const { requests, handler } = capturing({ body: { evaluatorId: 'e-1', level: 'TRACE' } })

      const result = await newCaller(handler).call('controlPlane', 'GetEvaluator', { evaluatorId: 'e-1' })

      expect(result).toEqual({ evaluatorId: 'e-1', level: 'TRACE' })
      expect(requests[0]!.hostname).toBe('bedrock-agentcore-control.us-east-1.amazonaws.com')
      expect(requests[0]!.path).toBe('/evaluators/e-1')
    })

    it('sends data-plane and logs operations to their services', async () => {
      const { requests, handler } = capturing()
      const caller = newCaller(handler)

      await caller.call('dataPlane', 'GetBatchEvaluation', { batchEvaluationId: 'b-1' })
      await caller.call('logs', 'GetQueryResults', { queryId: 'q-1' })

      expect(requests.map((r) => r.hostname)).toEqual([
        'bedrock-agentcore.us-east-1.amazonaws.com',
        'logs.us-east-1.amazonaws.com',
      ])
    })

    it('signs with the given credentials', async () => {
      const { requests, handler } = capturing()

      await newCaller(handler).call('logs', 'GetQueryResults', { queryId: 'q-1' })

      expect(requests[0]!.headers.authorization).toContain('Credential=AKIDEXAMPLE/')
    })

    it('raises a service error as ServiceError with its code and cause', async () => {
      const { handler } = capturing({
        status: 404,
        headers: { 'x-amzn-errortype': 'ResourceNotFoundException' },
        body: { message: 'no such evaluator' },
      })

      const error = (await newCaller(handler)
        .call('controlPlane', 'GetEvaluator', { evaluatorId: 'e-1' })
        .catch((e: unknown) => e)) as EvaluationError

      expect(error).toMatchObject({ kind: 'ServiceError', code: 'ResourceNotFoundException' })
      expect(error.message).toBe('no such evaluator')
      expect((error.cause as Error).name).toBe('ResourceNotFoundException')
    })

    it.each([
      ['logs', 'GetLogEvents', { logGroupName: 'g', logStreamName: 's' }, 400, 'ResourceNotFoundException'],
      ['dataPlane', 'GetBatchEvaluation', { batchEvaluationId: 'b-1' }, 503, 'SomeNewException'],
    ] as const)('raises %s %s errors as ServiceError', async (service, operation, params, status, code) => {
      const { handler } = capturing({ status, headers: { 'x-amzn-errortype': code }, body: { message: 'failed' } })

      await expect(newCaller(handler).call(service, operation, { ...params })).rejects.toMatchObject({
        kind: 'ServiceError',
        code,
      })
    })

    it('lets client-side errors through unchanged', async () => {
      const failure = new Error('socket hang up')
      const handler = { handle: async (): Promise<never> => Promise.reject(failure) }

      await expect(newCaller(handler).call('logs', 'GetQueryResults', { queryId: 'q-1' })).rejects.toBe(failure)
    })

    it('rejects an operation the service package does not have', async () => {
      const { requests, handler } = capturing()

      await expect(newCaller(handler).call('logs', 'Evaluate', {})).rejects.toMatchObject({
        kind: 'InvalidArgument',
      })
      expect(requests).toEqual([])
    })
  })

  describe('region', () => {
    it('is the option, else AWS_REGION, else the default region', () => {
      vi.stubEnv('AWS_REGION', 'eu-west-1')
      expect(new AwsSdkCaller({ region: 'ap-south-1' }).region).toBe('ap-south-1')
      expect(new AwsSdkCaller().region).toBe('eu-west-1')
      vi.stubEnv('AWS_REGION', undefined)
      expect(new AwsSdkCaller().region).toBe('us-west-2')
    })
  })

  describe('endpoints', () => {
    it('sends only data-plane calls to BEDROCK_AGENTCORE_DATA_PLANE_ENDPOINT', async () => {
      vi.stubEnv('BEDROCK_AGENTCORE_DATA_PLANE_ENDPOINT', 'https://beta.bedrock-agentcore.us-east-1.amazonaws.com')
      const { requests, handler } = capturing()
      const caller = newCaller(handler)

      await caller.call('dataPlane', 'GetBatchEvaluation', { batchEvaluationId: 'b-1' })
      await caller.call('controlPlane', 'GetEvaluator', { evaluatorId: 'e-1' })

      expect(requests.map((r) => r.hostname)).toEqual([
        'beta.bedrock-agentcore.us-east-1.amazonaws.com',
        'bedrock-agentcore-control.us-east-1.amazonaws.com',
      ])
    })

    it('rejects a data-plane override that is not an HTTPS AWS URL', () => {
      vi.stubEnv('BEDROCK_AGENTCORE_DATA_PLANE_ENDPOINT', 'http://example.com')
      expect(() => new AwsSdkCaller()).toThrow('Endpoint must use https')
    })
  })
})

describe('evaluationUserAgent', () => {
  it('is the SDK version pair', () => {
    expect(evaluationUserAgent()).toEqual([['bedrock-agentcore', SDK_VERSION]])
  })

  it('adds the cleaned integration source', () => {
    expect(evaluationUserAgent('My Tool/1.0_x-y')).toEqual([
      ['bedrock-agentcore', SDK_VERSION],
      ['integration_source', 'mytool10_x-y'],
    ])
  })

  it('adds nothing when no allowed characters are left', () => {
    expect(evaluationUserAgent(' /.! ')).toEqual([['bedrock-agentcore', SDK_VERSION]])
  })

  it('reaches the request as the user-agent suffix', async () => {
    const { requests, handler } = capturing()

    await newCaller(handler, { clientConfig: { customUserAgent: evaluationUserAgent('demo') } }).call(
      'controlPlane',
      'GetEvaluator',
      { evaluatorId: 'e-1' }
    )

    expect(requests[0]!.headers['x-amz-user-agent']).toContain(
      `bedrock-agentcore/${SDK_VERSION} integration_source/demo`
    )
  })
})
