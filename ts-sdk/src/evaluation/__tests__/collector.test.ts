import { afterEach, describe, expect, it, vi } from 'vitest'

import { CloudWatchAgentSpanCollector, cloudWatchSpanCollectorFactory } from '../collector.js'
import { FakeCaller, FakeClock, serviceError } from './fakes.js'

const LOG_GROUP = '/aws/bedrock-agentcore/runtimes/my-agent-DEFAULT'
const START = new Date('2026-01-01T00:00:00.900Z')
const END = new Date('2026-01-01T00:10:00.900Z')

const row = (message: string) => [
  { field: '@timestamp', value: '2026-01-01 00:00:01.000' },
  { field: '@message', value: message },
]
const complete = (...messages: string[]) => ({ status: 'Complete', results: messages.map(row) })

function collector(replies: ConstructorParameters<typeof FakeCaller>[0], options = {}) {
  const caller = new FakeCaller(replies)
  const clock = new FakeClock()
  const instance = new CloudWatchAgentSpanCollector({ logGroupName: LOG_GROUP, awsCaller: caller, clock, ...options })
  return { instance, caller, clock }
}

describe('CloudWatchAgentSpanCollector', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('queries aws/spans then the log group, and sorts the spans by end time (V-35, V-36)', async () => {
    const { instance, caller } = collector({
      StartQuery: [{ queryId: 'q1' }, { queryId: 'q2' }],
      GetQueryResults: [
        complete('{"spanId": "a", "endTimeUnixNano": 300}', '{"spanId": "b"}'),
        complete('{"spanId": "c", "endTimeUnixNano": 18446744073709551615}', '{"spanId": "d", "endTimeUnixNano": 100}'),
      ],
    })

    const spans = await instance.collect('sess-1', START, END)

    expect(spans.map((span) => span.spanId)).toStrictEqual(['b', 'd', 'a', 'c'])
    expect(spans[3]!.endTimeUnixNano).toBe(18446744073709551615n)
    expect(
      caller.calls.map(({ service, operation, params }) => [service, operation, params.logGroupName ?? params.queryId])
    ).toStrictEqual([
      ['logs', 'StartQuery', 'aws/spans'],
      ['logs', 'GetQueryResults', 'q1'],
      ['logs', 'StartQuery', LOG_GROUP],
      ['logs', 'GetQueryResults', 'q2'],
    ])
    expect(caller.calls[0]!.params).toMatchObject({ startTime: 1767225600, endTime: 1767226260 })
  })

  it('escapes backslashes and quotes in the session id (V-39)', async () => {
    const { instance, caller } = collector({
      StartQuery: [{ queryId: 'q' }],
      GetQueryResults: [complete('{"spanId": "a"}')],
    })

    await instance.collect('a"b\\c', START, END)

    expect(caller.calls[0]!.params.queryString).toContain('filter attributes.session.id = "a\\"b\\\\c"')
  })

  it('puts a session id with $ patterns into the query literally', async () => {
    const { instance, caller } = collector({
      StartQuery: [{ queryId: 'q' }],
      GetQueryResults: [complete('{"spanId": "a"}')],
    })

    await instance.collect("a$'b$&c$$", START, END)

    expect(caller.calls[0]!.params.queryString).toContain('\n| filter attributes.session.id = "a$\'b$&c$$"\n')
  })

  it('skips rows whose message is not a JSON object', async () => {
    const { instance } = collector({
      StartQuery: [{ queryId: 'q' }],
      GetQueryResults: [
        {
          status: 'Complete',
          results: [row('not json'), row('[1]'), row('null'), [{ field: '@timestamp' }], row('{"spanId": "a"}')],
        },
      ],
    })

    await expect(instance.collect('s', START, END)).resolves.toStrictEqual([{ spanId: 'a' }, { spanId: 'a' }])
  })

  it('logs a query that matched more records than it returns', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { instance } = collector({
      StartQuery: [{ queryId: 'q' }],
      GetQueryResults: [{ ...complete('{"spanId": "a"}'), statistics: { recordsMatched: 10001 } }],
    })

    await instance.collect('s', START, END)

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('records_matched=<10001>'))
  })

  it('backs off between polls, doubling up to the limit (V-37)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { instance, caller, clock } = collector(
      { StartQuery: [{ queryId: 'q' }], GetQueryResults: [{ status: 'Running' }] },
      { maxWaitSeconds: 1, pollIntervalSeconds: 5 }
    )

    await expect(instance.collect('s', START, END)).resolves.toStrictEqual([])

    expect(caller.operations().filter((op) => op === 'GetQueryResults')).toHaveLength(60)
    expect(clock.sleeps.slice(0, 6)).toStrictEqual([0.5, 1, 2, 4, 5, 5])
    expect(clock.sleeps).toHaveLength(60)
  })

  it.each(['Failed', 'Cancelled', 'Timeout'])('takes no spans from a query that ends %s', async (status) => {
    const { instance } = collector({
      StartQuery: [{ queryId: 'q1' }, { queryId: 'q2' }],
      GetQueryResults: [{ status }, complete('{"spanId": "b"}')],
    })

    await expect(instance.collect('s', START, END)).resolves.toStrictEqual([{ spanId: 'b' }])
  })

  it('logs a service error and carries on with the other log group', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { instance } = collector({
      StartQuery: [serviceError('AccessDeniedException'), { queryId: 'q2' }],
      GetQueryResults: [complete('{"spanId": "b"}')],
    })

    await expect(instance.collect('s', START, END)).resolves.toStrictEqual([{ spanId: 'b' }])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('log_group=<aws/spans>'))
  })

  it('lets errors other than ServiceError through', async () => {
    const { instance } = collector({ StartQuery: [new TypeError('bug')] })

    await expect(instance.collect('s', START, END)).rejects.toThrow('bug')
  })

  it('retries every poll interval until spans arrive (V-38)', async () => {
    const { instance, clock } = collector(
      {
        StartQuery: [{ queryId: 'q' }],
        GetQueryResults: [complete(), complete(), complete(), complete('{"spanId": "a"}')],
      },
      { maxWaitSeconds: 60, pollIntervalSeconds: 30 }
    )

    await expect(instance.collect('s', START, END)).resolves.toStrictEqual([{ spanId: 'a' }])
    expect(clock.sleeps).toStrictEqual([30])
  })

  it('gives up when the next poll would pass maxWaitSeconds', async () => {
    const { instance, clock } = collector(
      { StartQuery: [{ queryId: 'q' }], GetQueryResults: [complete()] },
      { maxWaitSeconds: 60, pollIntervalSeconds: 25 }
    )

    await expect(instance.collect('s', START, END)).resolves.toStrictEqual([])
    expect(clock.sleeps).toStrictEqual([25, 25])
  })

  it('defaults to a 300 second wait polled every 30 seconds', async () => {
    const { instance, clock } = collector({ StartQuery: [{ queryId: 'q' }], GetQueryResults: [complete()] })

    await instance.collect('s', START, END)

    expect(clock.sleeps).toStrictEqual(Array(10).fill(30))
  })
})

describe('cloudWatchSpanCollectorFactory', () => {
  it('builds a collector with the given caller, clock and settings', async () => {
    const caller = new FakeCaller({ StartQuery: [{ queryId: 'q' }], GetQueryResults: [complete()] })
    const clock = new FakeClock()

    const created = cloudWatchSpanCollectorFactory(caller, clock).create(LOG_GROUP, 4, 2)
    await created.collect('s', START, END)

    expect(caller.calls[2]!.params.logGroupName).toBe(LOG_GROUP)
    expect(clock.sleeps).toStrictEqual([2, 2])
  })
})
