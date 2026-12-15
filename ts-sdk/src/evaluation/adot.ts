/**
 * Trace conversion from Strands OpenTelemetry spans to ADOT documents (spec/evaluation/core.md 1).
 */

import { ADOT } from './constants.js'

import type { Json, Span, SpanDocument, U64 } from './types.js'

/**
 * The parts of an `@opentelemetry/sdk-trace-base` 1.x or 2.x `ReadableSpan` that {@link fromReadableSpan} reads.
 */
export interface ReadableSpanLike {
  /**
   * Span name.
   */
  name: string

  /**
   * `SpanKind` number.
   */
  kind: number

  /**
   * Returns the span's trace id, span id and trace flags.
   */
  spanContext(): { traceId: string; spanId: string; traceFlags: number }

  /**
   * The parent's span context, if any (2.x).
   */
  parentSpanContext?: { spanId: string } | undefined

  /**
   * Parent span id, if any (1.x).
   */
  parentSpanId?: string | undefined

  /**
   * Start time as `[seconds, nanos]`.
   */
  startTime: [number, number]

  /**
   * End time as `[seconds, nanos]`.
   */
  endTime: [number, number]

  /**
   * Whether the span has ended.
   */
  ended: boolean

  /**
   * Status, with a `SpanStatusCode` number.
   */
  status: { code: number; message?: string | undefined }

  /**
   * Span attributes.
   */
  attributes: Record<string, unknown>

  /**
   * Span events.
   */
  events: { name: string; attributes?: Record<string, unknown> | undefined; time: [number, number] }[]

  /**
   * The resource that produced the span.
   */
  resource: { attributes: Record<string, unknown> }

  /**
   * The instrumentation scope (2.x).
   */
  instrumentationScope?: { name: string; version?: string | undefined }

  /**
   * The instrumentation scope (1.x).
   */
  instrumentationLibrary?: { name: string; version?: string | undefined }
}

const SPAN_KINDS = ['INTERNAL', 'SERVER', 'CLIENT', 'PRODUCER', 'CONSUMER']
const STATUS_CODES = ['UNSET', 'OK', 'ERROR']

/**
 * Converts a finished OpenTelemetry JS span (an `@opentelemetry/sdk-trace-base` 1.x or 2.x `ReadableSpan`) to a
 * {@link Span}.
 * A span that hasn't ended gets no end time, so {@link convertStrandsToAdot} skips it.
 *
 * @param span - The finished span
 * @returns The span in the converter's input shape
 */
export function fromReadableSpan(span: ReadableSpanLike): Span {
  const context = span.spanContext()
  const parentSpanId = span.parentSpanContext?.spanId ?? span.parentSpanId
  const scope = span.instrumentationScope ?? span.instrumentationLibrary ?? { name: '' }
  return {
    name: span.name,
    context: { traceId: context.traceId, spanId: context.spanId, traceFlags: context.traceFlags },
    ...(parentSpanId ? { parent: { spanId: parentSpanId } } : {}),
    kind: SPAN_KINDS[span.kind] ?? String(span.kind),
    status: {
      code: STATUS_CODES[span.status.code] ?? String(span.status.code),
      ...(span.status.message !== undefined ? { description: span.status.message } : {}),
    },
    startTimeUnixNano: hrTimeToNanos(span.startTime),
    ...(span.ended ? { endTimeUnixNano: hrTimeToNanos(span.endTime) } : {}),
    attributes: jsonAttributes(span.attributes),
    events: span.events.map((event) => ({
      name: event.name,
      attributes: jsonAttributes(event.attributes ?? {}),
      timeUnixNano: hrTimeToNanos(event.time),
    })),
    scope: { name: scope.name, ...(scope.version !== undefined ? { version: scope.version } : {}) },
    resource: { attributes: jsonAttributes(span.resource.attributes) },
  }
}

/**
 * Converts spans from a Strands agent into the ADOT span documents and log records that `Evaluate` reads. Spans
 * without a context or a timestamp are skipped.
 *
 * @param spans - Spans in input order
 * @returns Each span's span document, then its conversation record and tool record when it has them
 */
export function convertStrandsToAdot(spans: Span[]): SpanDocument[] {
  const documents: SpanDocument[] = []
  for (const span of spans) {
    const { context, startTimeUnixNano, endTimeUnixNano } = span
    if (!context || startTimeUnixNano == null || endTimeUnixNano == null) continue

    const traceId = formatId(context.traceId, 32)
    const spanId = formatId(context.spanId, 16)
    const resource = { attributes: span.resource?.attributes ?? {} }
    const scopeName = span.scope?.name ?? ''
    const end = BigInt(endTimeUnixNano)

    documents.push({
      resource,
      scope: { name: scopeName, version: span.scope?.version ?? '' },
      traceId,
      spanId,
      parentSpanId: span.parent?.spanId ? formatId(span.parent.spanId, 16) : null,
      flags: context.traceFlags,
      name: span.name ?? '',
      kind: span.kind,
      startTimeUnixNano,
      endTimeUnixNano,
      durationNano: u64(end - BigInt(startTimeUnixNano)),
      attributes: span.attributes ?? {},
      status: { code: span.status.code },
    })

    const logRecord = (body: Json): SpanDocument => ({
      resource,
      scope: { name: scopeName },
      timeUnixNano: endTimeUnixNano,
      observedTimeUnixNano: u64(end + BigInt(ADOT.observedTimeOffsetNs)),
      severityNumber: ADOT.logSeverityNumber,
      severityText: '',
      body,
      attributes: { 'event.name': scopeName },
      flags: ADOT.logFlags,
      traceId,
      spanId,
    })

    const conversation = conversationBody(span)
    if (conversation) documents.push(logRecord(conversation))
    const tool = toolBody(span)
    if (tool) documents.push(logRecord(tool))
  }
  return documents
}

function conversationBody(span: Span): Json | undefined {
  const inputs: Json[] = []
  const outputs: Json[] = []
  const choiceContents: { [key: string]: Json }[] = []
  const toolResults: string[] = []
  let hasUser = false
  for (const event of span.events ?? []) {
    const attrs = event.attributes ?? {}
    if (event.name === ADOT.events.user && isNonEmpty(attrs.content)) {
      inputs.push({ role: 'user', content: { content: attrs.content } })
      hasUser = true
    } else if (event.name === ADOT.events.assistant && isNonEmpty(attrs.content)) {
      inputs.push({ role: 'assistant', content: { content: attrs.content } })
    } else if (event.name === ADOT.events.choice) {
      if (isNonEmpty(attrs.message)) {
        const content: { [key: string]: Json } = { message: attrs.message }
        if (isNonEmpty(attrs.finish_reason)) content.finish_reason = attrs.finish_reason
        outputs.push({ role: 'assistant', content })
        choiceContents.push(content)
      }
      if (isNonEmpty(attrs['tool.result'])) toolResults.push(attrs['tool.result'])
    } else if (event.name === ADOT.events.tool && isNonEmpty(attrs.content)) {
      toolResults.push(attrs.content)
    }
  }
  const first = choiceContents[0]
  if (!hasUser || !first) return undefined

  // V-06: the first tool result goes on the first output message and is also appended with the others.
  if (toolResults[0] !== undefined) first['tool.result'] = toolResults[0]
  for (const result of toolResults) outputs.push({ role: 'assistant', content: result })
  return { output: { messages: outputs }, input: { messages: inputs } }
}

function toolBody(span: Span): Json | undefined {
  if (span.attributes?.['gen_ai.operation.name'] !== ADOT.toolOperation) return undefined
  let input: Json = ''
  let output: Json = ''
  let id: Json = ''
  for (const event of span.events ?? []) {
    const attrs = event.attributes ?? {}
    if (event.name === ADOT.events.tool) {
      input = attrs.content ?? '{}'
      id = attrs.id ?? ''
    } else if (event.name === ADOT.events.choice) {
      output = attrs.message ?? ''
      if (id === '') id = attrs.id ?? ''
    }
  }
  if (!isNonEmpty(input) || !isNonEmpty(output)) return undefined
  return {
    output: { messages: [{ role: 'assistant', content: { message: output, id } }] },
    input: { messages: [{ role: 'tool', content: { content: input, role: 'tool', id } }] },
  }
}

function isNonEmpty(value: Json | undefined): value is string {
  return typeof value === 'string' && value.length > 0
}

function formatId(id: string, length: number): string {
  return id.toLowerCase().padStart(length, '0')
}

function u64(value: bigint): U64 {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value
}

function hrTimeToNanos([seconds, nanos]: [number, number]): U64 {
  return u64(BigInt(seconds) * 1_000_000_000n + BigInt(nanos))
}

function jsonAttributes(attributes: Record<string, unknown>): Record<string, Json> {
  return Object.fromEntries(Object.entries(attributes).filter(([, value]) => value !== undefined)) as Record<
    string,
    Json
  >
}
