/**
 * Fakes for the shared Evaluation tests, as the SDK's own dependency interfaces (spec/evaluation/types.md 3).
 * Same behaviour as conformance/evaluation/tools/fakes.py; conformance/README.md ("Fakes") is the contract.
 */
import { isInteger, isSafeNumber, parse, stringify } from 'lossless-json'

export type Json = null | boolean | number | bigint | string | Json[] | { [k: string]: Json }
export type Obj = Record<string, any>

// ------------------------------------------------------------------ JSON (spec README, Integers)
/** Unsafe integers become bigint, every other number a number. */
export const parseNumber = (s: string): number | bigint => (isInteger(s) && !isSafeNumber(s) ? BigInt(s) : Number(s))
export const parseJson = (text: string): any => parse(text, null, parseNumber)
/** bigint is written as plain digits. */
export const writeJson = (value: unknown): string => stringify(value) ?? 'null'

// ------------------------------------------------------------------ dates
const ISO_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/
export const iso = (d: Date): string => d.toISOString().replace(/\.\d{3}Z$/, 'Z')
export const fromIso = (s: string): Date => new Date(s)

/** Fake responses give timestamps as ISO strings; the AWS SDK returns Date. */
export function datesIn(x: any): any {
  if (typeof x === 'string') return ISO_RE.test(x) ? fromIso(x) : x
  if (Array.isArray(x)) return x.map(datesIn)
  if (x && typeof x === 'object' && !(x instanceof Date)) return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, datesIn(v)]))
  return x
}

/** The neutral output form: Date → ISO string, undefined members dropped. */
export function neutral(x: any): any {
  if (x instanceof Date) return iso(x)
  if (Array.isArray(x)) return x.map((i) => (i === undefined ? null : neutral(i)))
  if (x && typeof x === 'object') {
    const out: Obj = {}
    for (const [k, v] of Object.entries(x)) if (v !== undefined && typeof v !== 'function') out[k] = neutral(v)
    return out
  }
  return x
}

// ------------------------------------------------------------------ errors (types.md 2, V-64)
const KINDS = new Set([
  'InvalidArgument', 'InvalidLevel', 'InvalidConfig', 'Failed', 'Timeout', 'ServiceError', 'InvalidEvent', 'InvalidOutput',
  'InvalidDataset', 'DownloadFailed', 'AllScenariosFailed', 'UnknownStatus', 'NotFound', 'InvalidResponse', 'Unsupported',
])

/** Map an error to the neutral form by its kind, never by message text. */
export function errorOut(e: any): Obj {
  if (e instanceof Error && typeof (e as any).kind === 'string' && KINDS.has((e as any).kind)) {
    const err = e as any
    if (err.kind === 'ServiceError') return { error: `ServiceError:${err.code}` }
    const out: Obj = { error: err.kind }
    if (err.kind === 'Timeout') out.message = err.message
    if (err.kind === 'Failed') {
      out.status = err.status
      if (err.reason !== undefined) out.reason = err.reason
    }
    return out
  }
  return { error: `Unexpected:${e instanceof Error ? (e.stack ?? e.message) : String(e)}` }
}

// ------------------------------------------------------------------ AwsCaller
export type Service = 'dataPlane' | 'controlPlane' | 'logs'
export const INSTANCES: FakeServices[] = []

/** One fake for every service. `calls` records {op, params} in order; `unexpected` records operations it wasn't given
 * (and calls sent to the wrong service), which check.py always fails. */
export class FakeServices {
  calls: { op: string; params: any }[] = []
  unexpected: string[] = []
  private seq: Record<string, number> = {}
  private evaluateN = 0

  constructor(
    private v: Obj,
    private EvaluationError: any,
    private serviceOf: (op: string) => Service,
  ) {
    INSTANCES.push(this)
  }

  private serviceError(code: string, op: string): Error {
    return new this.EvaluationError('ServiceError', `fake ${code} from ${op}`, { code, cause: { name: code } })
  }

  async call(service: Service, op: string, params: any): Promise<any> {
    this.calls.push({ op, params: structuredClone(params ?? {}) })
    if (service !== this.serviceOf(op)) this.unexpected.push(`${op} sent to ${service}, expected ${this.serviceOf(op)}`)
    const v = this.v
    const responses: Obj = v.responses ?? {}
    if (op === 'GetEvaluator' && v.levels && params?.evaluatorId in v.levels) {
      const lvl = v.levels[params.evaluatorId]
      if (lvl && typeof lvl === 'object') throw this.serviceError(lvl.error, op)
      return { evaluatorId: params.evaluatorId, level: lvl }
    }
    if (op === 'Evaluate' && !('Evaluate' in responses)) {
      const n = this.evaluateN++
      const errs: Obj = v.evaluateErrors ?? {}
      const code = errs[String(n)] ?? errs[params.evaluatorId]
      if (code) throw this.serviceError(code, op)
      if (v.evaluateMode === 'empty') return {}
      const t = params.evaluationTarget ?? {}
      return { evaluationResults: [{ evaluatorId: params.evaluatorId, targets: t.traceIds ?? t.spanIds ?? 'SESSION' }] }
    }
    const seq = responses[op]
    if (seq === undefined) {
      this.unexpected.push(op)
      throw new Error(`unexpected call ${op}`)
    }
    const i = this.seq[op] ?? 0
    this.seq[op] = i + 1
    const item = seq[Math.min(i, seq.length - 1)]
    if (item && typeof item === 'object' && 'error' in item) throw this.serviceError(item.error, op)
    return datesIn(structuredClone(item))
  }
}

/** Which service an operation belongs to: the passthrough lists in data.json, else CloudWatch Logs. */
export function serviceLookup(data: Obj): (op: string) => Service {
  const map: Record<string, Service> = {}
  for (const client of Object.values<Obj>(data.passthrough))
    for (const svc of ['dataPlane', 'controlPlane'] as const) for (const op of client[svc] ?? []) map[op] = svc
  return (op) => map[op] ?? 'logs'
}

// ------------------------------------------------------------------ Clock
/** monotonic() starts at 1,000,000 and advances only by sleep; the k-th now() is 2026-01-01T00:00:00Z + k s. */
export class FakeClock {
  sleeps: number[] = []
  private mono = 1_000_000
  private wall = 0
  now(): Date {
    return new Date(Date.UTC(2026, 0, 1) + 1000 * this.wall++)
  }
  monotonic(): number {
    return this.mono
  }
  async sleep(s: number): Promise<void> {
    this.sleeps.push(s)
    this.mono += s
  }
}

// ------------------------------------------------------------------ Random (real)
export const realRandom = {
  choice<T>(list: T[]): T {
    return list[Math.floor(Math.random() * list.length)]
  },
  uuid(): string {
    return crypto.randomUUID()
  },
}

// ------------------------------------------------------------------ AgentInvoker
export const SESSION_RE = /^(.+)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export class Invoker {
  calls: { payload: any; sessionId: string }[] = []
  byScenario: Record<string, any[]> = {}
  private n = 0
  constructor(private v: Obj) {}

  /** The AgentInvoker function to pass to the SDK. */
  fn = async ({ payload, sessionId }: { payload: any; sessionId: string }): Promise<{ agentOutput: any }> => {
    const scen = SESSION_RE.exec(sessionId)?.[1] ?? sessionId
    this.calls.push({ payload: structuredClone(payload), sessionId })
    ;(this.byScenario[scen] ??= []).push(structuredClone(payload))
    const i = this.n++
    const delay = this.v.invokeDelays?.[scen] ?? 0
    if (delay) await new Promise((r) => setTimeout(r, delay * 1000)) // real time, so completion order differs (B08)
    if (payload === 'FAIL') throw new Error('agent failed on FAIL')
    const replies = this.v.agentReplies
    return { agentOutput: replies !== undefined ? replies[i] : 'ok' }
  }
}

// ------------------------------------------------------------------ HttpGetter
export class FakeHttp {
  downloads: string[] = []
  constructor(private bodies: Obj) {}
  async get(url: string): Promise<Uint8Array> {
    this.downloads.push(url)
    const body = this.bodies[url]
    if (body === undefined) throw new Error(`no fake download for ${url}`)
    if (typeof body === 'object') throw new Error(`HTTP ${body.status}`)
    return new TextEncoder().encode(body)
  }
}

// ------------------------------------------------------------------ session tokens
/** Generated session ids become "{session:<scenario>}", later distinct ids for the same scenario "#2", "#3", ...,
 * numbered by first appearance in the output. */
export function tokenizeSessions(out: any): any {
  const tokens = new Map<string, string>()
  const count: Record<string, number> = {}
  const scan = (x: any): void => {
    if (typeof x === 'string') {
      const m = SESSION_RE.exec(x)
      if (m && !tokens.has(x)) {
        const n = (count[m[1]] = (count[m[1]] ?? 0) + 1)
        tokens.set(x, `{session:${n === 1 ? m[1] : `${m[1]}#${n}`}}`)
      }
    } else if (Array.isArray(x)) x.forEach(scan)
    else if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) (scan(k), scan(v))
  }
  const replace = (x: any): any => {
    if (typeof x === 'string') return tokens.get(x) ?? x
    if (Array.isArray(x)) return x.map(replace)
    if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, v]) => [tokens.get(k) ?? k, replace(v)]))
    return x
  }
  scan(out)
  return replace(out)
}
