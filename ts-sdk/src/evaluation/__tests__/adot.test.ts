import { SpanKind, SpanStatusCode, context, trace } from '@opentelemetry/api'
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import * as otel2 from '@opentelemetry/sdk-trace-base-v2'
import { describe, expect, it } from 'vitest'

import { convertStrandsToAdot, fromReadableSpan } from '../adot.js'

import type { ReadableSpanLike } from '../adot.js'
import type { Span } from '../types.js'

const START = 1765000000123456789n
const END = 1765000002623456789n

function span(overrides: Partial<Span> = {}): Span {
  return {
    name: 'chat',
    context: { traceId: '5B8E', spanId: 'A1', traceFlags: 0 },
    kind: 'INTERNAL',
    status: { code: 'UNSET', description: 'ignored' },
    startTimeUnixNano: START,
    endTimeUnixNano: END,
    attributes: { 'gen_ai.operation.name': 'chat' },
    events: [],
    scope: { name: 'strands.telemetry.tracer', version: '1.0.0' },
    resource: { attributes: { 'service.name': 'agent' } },
    ...overrides,
  }
}

describe('convertStrandsToAdot', () => {
  it('writes a span document with padded lowercase ids and exact u64 values', () => {
    const [doc] = convertStrandsToAdot([span({ parent: { spanId: 'FF' } })])

    expect(doc).toStrictEqual({
      resource: { attributes: { 'service.name': 'agent' } },
      scope: { name: 'strands.telemetry.tracer', version: '1.0.0' },
      traceId: '00000000000000000000000000005b8e',
      spanId: '00000000000000a1',
      parentSpanId: '00000000000000ff',
      flags: 0,
      name: 'chat',
      kind: 'INTERNAL',
      startTimeUnixNano: START,
      endTimeUnixNano: END,
      durationNano: 2500000000,
      attributes: { 'gen_ai.operation.name': 'chat' },
      status: { code: 'UNSET' },
    })
  })

  it('defaults a missing parent, name, scope and resource', () => {
    const [doc] = convertStrandsToAdot([span({ name: undefined as unknown as string, scope: null, resource: null })])

    expect(doc).toMatchObject({
      parentSpanId: null,
      name: '',
      scope: { name: '', version: '' },
      resource: { attributes: {} },
    })
  })

  it('skips spans without a context or a timestamp and keeps the others in order', () => {
    const docs = convertStrandsToAdot([
      span({ name: 'a' }),
      span({ context: null }),
      span({ endTimeUnixNano: null }),
      span({ startTimeUnixNano: null }),
      span({ name: 'b' }),
    ])

    expect(docs.map((d) => d.name)).toStrictEqual(['a', 'b'])
  })

  it('adds a conversation record with tool results (V-05, V-06, V-08)', () => {
    const docs = convertStrandsToAdot([
      span({
        events: [
          { name: 'gen_ai.user.message', attributes: { content: 'hi' } },
          { name: 'gen_ai.assistant.message', attributes: { content: 'earlier' } },
          { name: 'gen_ai.user.message', attributes: { content: '' } },
          { name: 'gen_ai.choice', attributes: { message: 'one', finish_reason: 'tool_use', 'tool.result': 'r1' } },
          { name: 'gen_ai.choice', attributes: { message: 'two', finish_reason: '' } },
          { name: 'gen_ai.tool.message', attributes: { content: 'r2' } },
          { name: 'other', attributes: { content: 'x' } },
        ],
      }),
    ])

    expect(docs).toHaveLength(2)
    expect(docs[1]).toStrictEqual({
      resource: { attributes: { 'service.name': 'agent' } },
      scope: { name: 'strands.telemetry.tracer' },
      timeUnixNano: END,
      observedTimeUnixNano: END + 100000n,
      severityNumber: 9,
      severityText: '',
      body: {
        output: {
          messages: [
            { role: 'assistant', content: { message: 'one', finish_reason: 'tool_use', 'tool.result': 'r1' } },
            { role: 'assistant', content: { message: 'two' } },
            { role: 'assistant', content: 'r1' },
            { role: 'assistant', content: 'r2' },
          ],
        },
        input: {
          messages: [
            { role: 'user', content: { content: 'hi' } },
            { role: 'assistant', content: { content: 'earlier' } },
          ],
        },
      },
      attributes: { 'event.name': 'strands.telemetry.tracer' },
      flags: 1,
      traceId: '00000000000000000000000000005b8e',
      spanId: '00000000000000a1',
    })
  })

  it('needs a user message and a choice message for a conversation record', () => {
    const noUser = span({ events: [{ name: 'gen_ai.choice', attributes: { message: 'one' } }] })
    const noChoice = span({ events: [{ name: 'gen_ai.user.message', attributes: { content: 'hi' } }] })
    const toolOnly = span({
      events: [
        { name: 'gen_ai.user.message', attributes: { content: 'hi' } },
        { name: 'gen_ai.tool.message', attributes: { content: 'r' } },
      ],
    })

    expect(convertStrandsToAdot([noUser, noChoice, toolOnly])).toHaveLength(3)
  })

  it('adds a tool record for an execute_tool span (V-07)', () => {
    const tool = (events: Span['events']): Span =>
      span({ attributes: { 'gen_ai.operation.name': 'execute_tool' }, events })

    const docs = convertStrandsToAdot([
      tool([
        { name: 'gen_ai.tool.message', attributes: { id: 'old' } },
        { name: 'gen_ai.tool.message', attributes: { content: '{"city":"Paris"}' } },
        { name: 'gen_ai.choice', attributes: { message: 'sunny', id: 'c1' } },
      ]),
      tool([{ name: 'gen_ai.tool.message', attributes: { content: 'x' } }]),
    ])

    expect(docs).toHaveLength(3)
    expect(docs[1]!.body).toStrictEqual({
      output: { messages: [{ role: 'assistant', content: { message: 'sunny', id: 'c1' } }] },
      input: { messages: [{ role: 'tool', content: { content: '{"city":"Paris"}', role: 'tool', id: 'c1' } }] },
    })
  })

  it('defaults a tool input without content to "{}"', () => {
    const docs = convertStrandsToAdot([
      span({
        attributes: { 'gen_ai.operation.name': 'execute_tool' },
        events: [
          { name: 'gen_ai.tool.message', attributes: { id: 't1' } },
          { name: 'gen_ai.choice', attributes: { message: 'ok' } },
        ],
      }),
    ])

    expect(docs[1]!.body).toMatchObject({ input: { messages: [{ content: { content: '{}', id: 't1' } }] } })
  })
})

describe('fromReadableSpan', () => {
  it('converts an OpenTelemetry 1.x ReadableSpan', () => {
    const exporter = new InMemorySpanExporter()
    const provider = new BasicTracerProvider()
    provider.addSpanProcessor(new SimpleSpanProcessor(exporter))
    const tracer = provider.getTracer('strands.telemetry.tracer', '1.2.3')

    const child = tracer.startSpan('chat', { kind: SpanKind.CLIENT, startTime: [1765000000, 123456789] })
    child.setAttribute('gen_ai.usage.input_tokens', 3)
    child.addEvent('gen_ai.user.message', { content: 'hi' }, [1765000001, 5])
    child.setStatus({ code: SpanStatusCode.ERROR, message: 'boom' })
    child.end([1765000002, 623456789])

    const [readable] = exporter.getFinishedSpans()
    const converted = fromReadableSpan(readable!)

    expect(converted).toMatchObject({
      name: 'chat',
      context: { traceId: child.spanContext().traceId, spanId: child.spanContext().spanId, traceFlags: 1 },
      kind: 'CLIENT',
      status: { code: 'ERROR', description: 'boom' },
      startTimeUnixNano: START,
      endTimeUnixNano: END,
      attributes: { 'gen_ai.usage.input_tokens': 3 },
      events: [{ name: 'gen_ai.user.message', attributes: { content: 'hi' }, timeUnixNano: 1765000001000000005n }],
      scope: { name: 'strands.telemetry.tracer', version: '1.2.3' },
    })
    expect(converted.parent).toBeUndefined()
    expect(convertStrandsToAdot([converted])[0]).toMatchObject({ kind: 'CLIENT', status: { code: 'ERROR' } })
  })

  it('converts an OpenTelemetry 2.x ReadableSpan, with its parent and scope', () => {
    const exporter = new otel2.InMemorySpanExporter()
    const provider = new otel2.BasicTracerProvider({ spanProcessors: [new otel2.SimpleSpanProcessor(exporter)] })
    const tracer = provider.getTracer('strands.telemetry.tracer', '2.0.0')

    const parent = tracer.startSpan('invoke_agent')
    const child = tracer.startSpan(
      'execute_tool',
      { kind: SpanKind.INTERNAL, startTime: [1765000000, 123456789] },
      trace.setSpan(context.active(), parent)
    )
    child.setStatus({ code: SpanStatusCode.OK })
    child.end([1765000002, 623456789])

    const [readable] = exporter.getFinishedSpans()
    const converted = fromReadableSpan(readable!)

    expect(converted).toMatchObject({
      name: 'execute_tool',
      context: { traceId: parent.spanContext().traceId, spanId: child.spanContext().spanId },
      parent: { spanId: parent.spanContext().spanId },
      kind: 'INTERNAL',
      status: { code: 'OK' },
      startTimeUnixNano: START,
      endTimeUnixNano: END,
      scope: { name: 'strands.telemetry.tracer', version: '2.0.0' },
    })
  })

  it('maps the parent, small timestamps and an unended span', () => {
    const readable: ReadableSpanLike = {
      name: 'tool',
      kind: 0,
      spanContext: () => ({ traceId: 't', spanId: 's', traceFlags: 0 }),
      parentSpanId: 'p',
      startTime: [1, 2],
      endTime: [0, 0],
      ended: false,
      status: { code: 0 },
      attributes: { kept: 'yes', dropped: undefined },
      events: [{ name: 'e', time: [0, 1] }],
      resource: { attributes: {} },
      instrumentationLibrary: { name: 'lib' },
    }

    const converted = fromReadableSpan(readable)

    expect(converted).toStrictEqual({
      name: 'tool',
      context: { traceId: 't', spanId: 's', traceFlags: 0 },
      parent: { spanId: 'p' },
      kind: 'INTERNAL',
      status: { code: 'UNSET' },
      startTimeUnixNano: 1000000002,
      attributes: { kept: 'yes' },
      events: [{ name: 'e', attributes: {}, timeUnixNano: 1 }],
      scope: { name: 'lib' },
      resource: { attributes: {} },
    })
    expect(convertStrandsToAdot([converted])).toStrictEqual([])
  })
})
