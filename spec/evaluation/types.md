# Types, errors and dependencies

Conventions (names, optional values, JSON text, time) are in [README.md](README.md#conventions).

## 1. Types

Each SDK defines these as its own types (classes, interfaces, structs). Field types: `string`, `int`, `number`, `bool`, `json` (any JSON value), `T[]`, `map<K, V>`, `time` (a UTC instant). `A | B` is a choice between alternatives.

### Spans

| Type | Fields |
|---|---|
| `Span` (input to the converter) | `traceId: string`, `spanId: string`, `parentSpanId?: string`, `name: string`, `kind: string`, `startTimeUnixNano: u64`, `endTimeUnixNano: u64`, `status: {code: string, description?}`, `attributes: map<string, json>`, `events: SpanEvent[]`, `scope?: {name, version?}`, `resource?: {attributes: map<string, json>}` (V-01) |
| `SpanEvent` | `name: string`, `timeUnixNano: u64`, `attributes: map<string, json>` |
| `SpanDocument` | a JSON map: an ADOT span document or log record (core 1), or a span read back from CloudWatch. Planning only reads its `traceId`, `spanId` and `attributes` |

### Evaluation

| Type | Fields |
|---|---|
| `Level` | one of `constants.levels`: `SESSION`, `TRACE`, `TOOL_CALL` |
| `ReferenceInputs` | `assertions?: string[]`, `expectedTrajectory?: string[]`, `expectedResponse?: string \| map<string, string>` (trace id → text) |
| `EvaluationResult` | one item of the `Evaluate` response's `evaluationResults`, kept as the service returns it (a map) |
| `EvaluateRequest` | the `Evaluate` parameters: `evaluatorId`, `evaluationInput: {sessionSpans: SpanDocument[]}`, `evaluationTarget?: {traceIds: string[]} \| {spanIds: string[]}`, `evaluationReferenceInputs?` (core 2) |
| `WaitConfig` | `maxWait: number`, `pollInterval: number`, both seconds, defaults `constants.defaultWait` (V-22) |

### Code evaluators

| Type | Fields |
|---|---|
| `EvaluatorInput` | `evaluationLevel: Level`, `sessionSpans: json[]`, `targetTraceId?`, `targetSpanId?`, `schemaVersion: string`, `evaluatorId?`, `evaluatorName?`, `referenceInputs: ReferenceInput[]` |
| `ReferenceInput` | `context: json`, `expectedResponse?: json`, `assertions: json[]`, `expectedTrajectory?: json`, and any other keys from the event, kept |
| `EvaluatorOutput` | the fields in `codeEvaluator.outputFields`: `value?: number`, `label?: string`, `explanation?: string`, `errorCode?: string`, `errorMessage?: string` |

### Datasets and scenarios

| Type | Fields |
|---|---|
| `Dataset` | `scenarios: Scenario[]` |
| `Scenario` | `PredefinedScenario \| SimulatedScenario` |
| `PredefinedScenario` | `scenarioId: string`, `turns: Turn[]` (at least one), `expectedTrajectory?: string[]`, `assertions?: string[]`, `metadata?: map<string, json>` |
| `Turn` | `input: string \| map<string, json>`, `expectedResponse?: string` |
| `SimulatedScenario` | `scenarioId`, `scenarioDescription: string` (default `""`), `actorProfile: ActorProfile`, `input?: string \| map<string, json>`, `maxTurns: int` (default `datasets.defaultMaxTurns`, at least 1), `assertions?`, `metadata?` |
| `ActorProfile` | `traits: map<string, json>`, `context: string`, `goal: string` |
| `SimulationConfig` | `modelId?: string` (default `scenarios.defaultModelId`), `systemPromptTemplate?: string`, `inputSchema?: json`, `outputSchema?: json` (JSON Schemas, V-49, V-50) |
| `ScenarioRun` | `scenarioId`, `sessionId`, `status: "COMPLETED" \| "FAILED"`, `error?: string`, `startTime: time`, `endTime: time` |

### Runners

| Type | Fields |
|---|---|
| `EvaluationRunConfig` | `evaluatorIds: string[]`, `maxConcurrentScenarios: int` (default `onDemandRunner.defaults`), `evaluationDelaySeconds: number` (default `onDemandRunner.defaults`), `simulation?: SimulationConfig` |
| `ScenarioResult` | `scenarioId`, `sessionId`, `status: "COMPLETED" \| "FAILED"`, `error?: string`, `evaluatorResults: {evaluatorId, results: EvaluationResult[]}[]` |
| `RunResult` | `scenarioResults: ScenarioResult[]`, in dataset order |
| `BatchEvaluationRunConfig` | `batchEvaluationName`, `evaluatorIds: string[]`, `dataSource: CloudWatchDataSource \| OnlineEvaluationDataSource`, `maxConcurrentScenarios`, `pollingTimeoutSeconds`, `pollingIntervalSeconds` (defaults `batchRunner.defaults`), `description?`, `kmsKeyArn?`, `tags?: map<string, string>`, `simulation?` |
| `CloudWatchDataSource` | `serviceNames: string[]`, `logGroupNames: string[]`, `ingestionDelaySeconds: number` (default `batchRunner.defaults`) |
| `OnlineEvaluationDataSource` | `onlineEvaluationConfigArn: string`, `useInvocationTimeRange: bool` (default true) |
| `BatchEvaluationResult` | V-60 |
| `AgentInvocationFailure` | `scenarioId`, `errorMessage` |

## 2. Errors

Every failure is one of the kinds in `data.json` at `errors`. The kind is what callers can rely on and what tests check.

### V-64: Error kinds

**Status:** accepted
**Rule:** Each SDK has a way to tell the kinds apart (an error type per kind, or one type with a kind field). `ServiceError` carries the service's error code and is used for every error returned by a service call that the spec doesn't map to another kind. An error that comes from the caller's own code (the agent invoker, a code evaluator function) keeps its message in `ScenarioRun.error` or propagates unchanged; it isn't wrapped as a different kind.
**Tests:** none (each test names the kind it expects; this rule only says that kinds exist)

## 3. Dependencies

Workflows reach the outside world only through these interfaces. Each SDK exports them, gives each public class a production implementation by default, and lets callers pass their own (V-66).

| Interface | Operations | Production implementation |
|---|---|---|
| `Clock` | `now() → time`; `monotonic() → number` (seconds); `sleep(seconds)` | system clock |
| `AwsCaller` | `call(service, operation, params) → map`, raising `ServiceError` with the service's code | the language's AWS SDK, for the services in `clients` |
| `HttpGetter` | `get(url) → bytes`, raising on a non-2xx status or transport failure | a plain HTTPS GET without AWS signing |
| `AgentInvoker` | `invoke({payload, sessionId}) → {agentOutput: json}` | supplied by the caller; must be safe to call concurrently |
| `SpanCollector` | `collect(sessionId, startTime, endTime) → SpanDocument[]` | `CloudWatchAgentSpanCollector` (workflows 2) |
| `ActorModel` | `respond(systemPrompt, history: Message[], text) → ActorResponse` | V-50 |
| `Random` | `choice(list) → item`; `uuid() → string` | the language's default generator |

`Message` is `{role: "user" | "assistant", text: string}`. `ActorResponse` has the fields in `scenarios.actorResponseFields`: `reasoning: string`, `stop: bool`, `message?: json`.

### V-66: Injected dependencies

**Status:** proposed
**Rule:** `EvaluationClient`, `DatasetClient`, `RecommendationClient`, `CloudWatchAgentSpanCollector`, `DatasetManagementServiceProvider`, the scenario executors and both runners accept the dependencies above as optional constructor parameters. Leaving them out gives the production implementation. Fakes passed this way are all the shared tests need; no test patches module internals.
**Why:** Without this, every SDK's test runner has to patch private code, and the patch points differ per language.
**Tests:** none (it's how runners are written, not behaviour a test can observe)
