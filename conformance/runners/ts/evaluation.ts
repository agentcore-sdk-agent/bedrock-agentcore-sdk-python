/**
 * Runs the shared Evaluation tests against ts-sdk, through its public API (spec/evaluation/api.md, V-72).
 *
 *   cd conformance/runners/ts && npm install          # once; ts-sdk needs its own npm install too
 *   npx tsx evaluation.ts > /tmp/evaluation-results-ts.json
 *   python3 ../../evaluation/check.py "TypeScript SDK" /tmp/evaluation-results-ts.json --lang ts
 *
 * `--self-check` skips the SDK and writes each test's expected values as its result, which checks this runner's JSON
 * round trip (u64 values, floats); check.py should then report every test passing.
 *
 * Rules (conformance/README.md, "Writing a runner"): every value in a result comes from the SDK or from what the fakes
 * recorded; errors are mapped by `err.kind`; fakes are passed through the dependency options, nothing is patched.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  FakeClock, FakeHttp, FakeServices, INSTANCES, Invoker, SESSION_RE, errorOut, fromIso, neutral, parseJson, realRandom,
  serviceLookup, tokenizeSessions, writeJson, type Obj,
} from './fakes.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..', '..', '..')
const VECTORS = join(ROOT, 'conformance', 'evaluation')
const SDK_PATH = process.env.EVALUATION_SDK ?? join(ROOT, 'ts-sdk', 'src', 'evaluation', 'index.ts')
const DATA = parseJson(readFileSync(join(ROOT, 'spec', 'evaluation', 'data.json'), 'utf8'))
const REGION = 'us-west-2'

const load = (suite: string): Obj[] => parseJson(readFileSync(join(VECTORS, `${suite}.vectors.json`), 'utf8')).vectors
const lowerCamel = (op: string): string => op[0].toLowerCase() + op.slice(1)

let sdk: any
const serviceOf = serviceLookup(DATA)
const fakeServices = (v: Obj): FakeServices => new FakeServices(v, sdk.EvaluationError, serviceOf)

function newClient(name: string | undefined, awsCaller: FakeServices, clock: FakeClock, extra: Obj = {}): any {
  const Cls = sdk[name ?? 'EvaluationClient']
  return new Cls({ region: REGION, awsCaller, clock, ...extra })
}

// ------------------------------------------------------------------ suites
async function runAdot(v: Obj): Promise<any> {
  return neutral(await sdk.convertStrandsToAdot(v.input))
}

async function runClient(v: Obj): Promise<Obj> {
  const fake = fakeServices(v)
  const clock = new FakeClock()
  let out: Obj
  if (v.method === 'passthrough') {
    try {
      out = { result: await newClient(v.client, fake, clock)[lowerCamel(v.op)](v.args) }
    } catch (e) {
      out = errorOut(e)
    }
    return { ...out, calls: fake.calls }
  }
  if (v.method === 'steps') {
    const client = newClient(v.client, fake, clock)
    try {
      let result: unknown
      for (const step of v.steps) {
        result = step.method === 'getEvaluatorLevel' ? await client.getEvaluatorLevel(step.evaluatorId) : await client[lowerCamel(step.op)](step.args)
      }
      out = { result }
    } catch (e) {
      out = errorOut(e)
    }
    return { ...out, calls: fake.calls }
  }
  const seen: Obj = {}
  const spanCollectorFactory = {
    create(logGroupName: string, maxWaitSeconds: number, pollIntervalSeconds: number) {
      Object.assign(seen, { logGroupName, maxWaitSeconds, pollIntervalSeconds })
      return {
        async collect(sessionId: string, startTime: Date, endTime: Date) {
          Object.assign(seen, { sessionId, windowSeconds: Math.trunc((endTime.getTime() - startTime.getTime()) / 1000) })
          return structuredClone(v.collectedSpans)
        },
      }
    },
  }
  try {
    out = { result: await newClient(undefined, fake, clock, { spanCollectorFactory }).run(v.args) }
  } catch (e) {
    out = errorOut(e)
  }
  return { ...out, calls: fake.calls, ...(Object.keys(seen).length ? { collector: seen } : {}) }
}

async function runWait(v: Obj): Promise<Obj> {
  const fake = fakeServices(v)
  const clock = new FakeClock()
  let out: Obj
  try {
    const result = await newClient(v.client, fake, clock)[v.method](v.args, v.waitConfig)
    out = { result: result === undefined ? null : result }
  } catch (e) {
    out = errorOut(e)
  }
  return { ...out, calls: fake.calls, sleeps: clock.sleeps }
}

async function runCodeEvaluator(v: Obj): Promise<Obj> {
  const seen: Obj = {}
  const handler = sdk.codeEvaluatorHandler(async (input: unknown) => {
    seen.input = structuredClone(input)
    return 'raw' in v.returns ? v.returns.raw : structuredClone(v.returns.output)
  })
  try {
    const response = await handler(structuredClone(v.event), {})
    return { input: seen.input, response }
  } catch (e) {
    return errorOut(e)
  }
}

async function runRunner(v: Obj): Promise<Obj> {
  const fake = fakeServices(v)
  const clock = new FakeClock()
  const invoker = new Invoker(v)
  const spanCollector = {
    async collect(sessionId: string) {
      const scen = SESSION_RE.exec(sessionId)?.[1]
      if (scen === undefined || !(scen in v.spansByScenario)) throw new Error(`no fake spans for session ${sessionId}`)
      return structuredClone(v.spansByScenario[scen])
    },
  }
  const config = { evaluatorIds: v.evaluatorIds, evaluationDelaySeconds: v.evaluationDelaySeconds, maxConcurrentScenarios: v.maxConcurrentScenarios }
  const runner = new sdk.OnDemandEvaluationDatasetRunner({ region: REGION, awsCaller: fake, clock, random: realRandom })
  let out: Obj
  try {
    const res = await runner.run(config, structuredClone(v.dataset), invoker.fn, spanCollector)
    out = { result: res.scenarioResults }
  } catch (e) {
    out = errorOut(e)
  }
  return {
    invocations: invoker.byScenario,
    evaluateCalls: fake.calls.filter((c) => c.op === 'Evaluate'),
    calls: fake.calls,
    sleeps: clock.sleeps,
    ...out,
  }
}

async function runCollector(v: Obj): Promise<Obj> {
  const fake = fakeServices(v)
  const clock = new FakeClock()
  const a = v.args
  const col = new sdk.CloudWatchAgentSpanCollector({
    logGroupName: a.logGroupName, region: REGION, maxWaitSeconds: a.maxWaitSeconds, pollIntervalSeconds: a.pollIntervalSeconds, awsCaller: fake, clock,
  })
  let out: Obj
  try {
    out = { result: await col.collect(a.sessionId, fromIso(a.startTime), fromIso(a.endTime)) }
  } catch (e) {
    out = errorOut(e)
  }
  return { calls: fake.calls, sleeps: clock.sleeps, ...out }
}

async function runDataset(v: Obj): Promise<Obj> {
  const out: Obj = {}
  try {
    let ds: any
    if (v.method === 'file') {
      const dir = mkdtempSync(join(tmpdir(), 'eval-dataset-'))
      try {
        const path = join(dir, `dataset.${v.format}`)
        writeFileSync(path, v.content, 'utf8')
        ds = await new sdk.FileDatasetProvider(path).getDataset()
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    } else {
      const fake = fakeServices(v)
      const http = new FakeHttp(v.downloads)
      out.calls = fake.calls
      out.downloads = http.downloads
      const client = newClient('DatasetClient', fake, new FakeClock())
      ds = await new sdk.DatasetManagementServiceProvider({ datasetId: v.args.datasetId, versionId: v.args.versionId, client, httpGetter: http }).getDataset()
    }
    out.result = ds
  } catch (e) {
    Object.assign(out, errorOut(e))
  }
  return out
}

async function runScenario(v: Obj): Promise<Obj> {
  // Only predefined runs and V-68's simulated rejection apply to TypeScript; the rest have langs ["python"].
  const clock = new FakeClock()
  const invoker = new Invoker(v)
  let out: Obj
  try {
    const ex = new sdk.PredefinedScenarioExecutor(invoker.fn, { clock, random: realRandom })
    out = { result: await ex.runScenario(structuredClone(v.scenario)) }
  } catch (e) {
    out = errorOut(e)
  }
  return { invocations: invoker.calls, ...out }
}

async function runBatch(v: Obj): Promise<Obj> {
  const fake = fakeServices(v)
  const clock = new FakeClock()
  const invoker = new Invoker(v)
  const runner = new sdk.BatchEvaluationRunner({ region: REGION, awsCaller: fake, clock, random: realRandom })
  let out: Obj
  try {
    if (v.method === 'fetchEvents') {
      const result = {
        batchEvaluationId: 'be-1', batchEvaluationArn: 'arn', batchEvaluationName: 'nightly', status: 'COMPLETED',
        createdAt: fromIso('2026-01-01T00:00:00Z'), agentInvocationFailures: [],
        ...(v.outputDataConfig ? { outputDataConfig: v.outputDataConfig } : {}),
      }
      out = { result: await runner.fetchEvaluationEvents(result) }
    } else {
      out = { result: await runner.runDatasetEvaluation(structuredClone(v.config), structuredClone(v.dataset), invoker.fn) }
    }
  } catch (e) {
    out = errorOut(e)
  }
  return { invocations: invoker.byScenario, calls: fake.calls, sleeps: clock.sleeps, ...out }
}

const SUITES: [string, (v: Obj) => Promise<any>][] = [
  ['adot', runAdot], ['client', runClient], ['wait', runWait], ['code_evaluator', runCodeEvaluator], ['runner', runRunner],
  ['collector', runCollector], ['dataset', runDataset], ['scenario', runScenario], ['batch', runBatch],
]

async function runOne(fn: (v: Obj) => Promise<any>, v: Obj): Promise<any> {
  INSTANCES.length = 0
  let actual: any
  try {
    actual = tokenizeSessions(neutral(await fn(v)))
  } catch (e) {
    // A crash outside the SDK call (a missing export while the SDK is incomplete) fails this test only.
    actual = { crash: errorOut(e).error }
  }
  const unexpected = INSTANCES.flatMap((f) => f.unexpected)
  if (unexpected.length) actual = Array.isArray(actual) || !actual || typeof actual !== 'object' ? { actual, unexpected } : { ...actual, unexpected }
  return actual
}

/** The expected values, minus "$absent" keys: what a perfect SDK would produce. */
function expected(v: Obj): any {
  const e = v.expect
  if (!e || typeof e !== 'object' || Array.isArray(e)) return e
  return Object.fromEntries(Object.entries(e).filter(([, x]) => x !== '$absent'))
}

async function main(): Promise<void> {
  const selfCheck = process.argv.includes('--self-check')
  if (!selfCheck) sdk = await import(SDK_PATH)
  const out: Obj = {}
  for (const [suite, fn] of SUITES) {
    out[suite] = []
    for (const v of load(suite)) {
      if (!(v.langs ?? ['ts']).includes('ts')) continue
      out[suite].push({ id: v.id, actual: selfCheck ? expected(v) : await runOne(fn, v) })
    }
  }
  process.stdout.write(writeJson(out))
}

await main()
