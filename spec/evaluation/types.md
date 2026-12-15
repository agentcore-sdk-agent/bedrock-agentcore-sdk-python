# Types, errors and dependencies

Conventions (names, optional values, JSON text, time) are in [README.md](README.md#conventions).

## 1. Types

Each SDK defines these as its own types (classes, interfaces, structs). Field types: `string`, `int`, `number`, `bool`, `u64` (README, Integers), `json` (any JSON value), `T[]`, `map<K, V>` (insertion-ordered; in TypeScript a plain object, whose integer-like keys JavaScript reorders, so map-order rules such as V-14 assume non-numeric keys), `time` (a UTC instant; `Date` in TypeScript). `A | B` is a choice; where a union is written to JSON or read from tests, its alternatives are told apart by a `type` field.

### Spans

| Type | Fields |
|---|---|
| `Span` (input to the converter, V-01; the `adot` tests use exactly this shape) | `name: string`, `context?: {traceId: string, spanId: string, traceFlags: int}`, `parent?: {spanId: string}`, `kind: string`, `status: {code: string, description?: string}`, `startTimeUnixNano?: u64`, `endTimeUnixNano?: u64`, `attributes: map<string, json>`, `events: SpanEvent[]`, `scope?: {name: string, version?: string}`, `resource?: {attributes: map<string, json>}`. `null` and missing mean the same (README, Optional values) |
| `SpanEvent` | `name: string`, `attributes: map<string, json>`, `timeUnixNano?: u64` (not used by the converter) |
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
| `SimulatedScenario` (every SDK parses it; only Python runs it, V-68) | `scenarioId`, `scenarioDescription: string` (default `""`), `actorProfile: ActorProfile`, `input?: string \| map<string, json>`, `maxTurns: int` (default `datasets.defaultMaxTurns`, at least 1), `assertions?`, `metadata?` |
| `ActorProfile` | `traits: map<string, json>`, `context: string`, `goal: string` |
| `SimulationConfig` (Python only) | `modelId?: string` (default `scenarios.defaultModelId`), `systemPromptTemplate?: string`, `input_type?`, `output_type?` (Pydantic models, V-49, V-50) |
| `ScenarioRun` | `scenarioId`, `sessionId`, `status: "COMPLETED" \| "FAILED"`, `error?: string`, `startTime: time`, `endTime: time` |

`Scenario` is discriminated by a required `type: "predefined" | "simulated"` field: in SDK types (including `parseDataset` results), in JSON and in tests. Dataset files don't carry it (V-41 infers it).

### Runners

| Type | Fields |
|---|---|
| `EvaluationRunConfig` | `evaluatorIds: string[]`, `maxConcurrentScenarios: int` (default `onDemandRunner.defaults`), `evaluationDelaySeconds: number` (default `onDemandRunner.defaults`), `simulation?: SimulationConfig` (Python only) |
| `ScenarioResult` | `scenarioId`, `sessionId`, `status: "COMPLETED" \| "FAILED"`, `error?: string`, `evaluatorResults: {evaluatorId, results: EvaluationResult[]}[]` |
| `RunResult` | `scenarioResults: ScenarioResult[]`, in dataset order |
| `BatchEvaluationRunConfig` | `batchEvaluationName`, `evaluatorIds: string[]`, `dataSource: CloudWatchDataSource \| OnlineEvaluationDataSource`, `maxConcurrentScenarios`, `pollingTimeoutSeconds`, `pollingIntervalSeconds` (defaults `batchRunner.defaults`), `description?`, `kmsKeyArn?`, `tags?: map<string, string>`, `simulation?` (Python only) |
| `CloudWatchDataSource` (`type: "cloudWatch"`) | `serviceNames: string[]`, `logGroupNames: string[]`, `ingestionDelaySeconds: number` (default `batchRunner.defaults`) |
| `OnlineEvaluationDataSource` (`type: "onlineEvaluation"`) | `onlineEvaluationConfigArn: string`, `useInvocationTimeRange: bool` (default true) |
| `BatchEvaluationResult` | `batchEvaluationId: string`, `batchEvaluationArn: string`, `batchEvaluationName: string`, `status: string`, `createdAt: time`, `updatedAt?: time`, `description?: string`, `errorDetails?: string[]`, `kmsKeyArn?: string`, `evaluationResults?: json`, `insightResults?: json[]`, `outputDataConfig?: {logGroupName, logStreamName}`, `agentInvocationFailures: AgentInvocationFailure[]` (V-60) |
| `AgentInvocationFailure` | `scenarioId`, `errorMessage` |

## 2. Errors

Every failure is one of the kinds in `data.json` at `errors`. The kind is what callers can rely on and what tests check.

### V-64: Error kinds

**Status:** accepted
**Rule:** Each SDK has a way to tell the kinds apart (an error type per kind, or one type with a kind field). Kinds carry these fields: `ServiceError` → `code` (the service's error code: the error's `name` in AWS SDK v3, `Error.Code` in boto3) and the original error as its cause; `Failed` → `status` and `reason` (V-16); `Timeout` → `message`. `ServiceError` is used for every error the service returned (AWS SDK v3: a `ServiceException`; boto3: `ClientError`) that the spec doesn't map to another kind. Client-side failures (missing credentials, network errors, request validation) aren't `ServiceError`; they propagate unchanged.

Rules that catch errors ("contributes no spans", "records an SDKError result", "is NotFound") catch only `ServiceError` unless they say otherwise. Any other error (a bug, a type error, an unexpected fake call) propagates.

An error that comes from the caller's own code (the agent invoker, a code evaluator function) is caught only where a rule says so (V-47, V-53), and then its message is kept as the text: the error's message, or its string form if it isn't an error object. It isn't wrapped as another kind.

In TypeScript: one exported `EvaluationError extends Error` with `kind: ErrorKind` (the `errors` keys, `ServiceError` without the code suffix), `code?`, `status?`, `reason?`, and `cause`.
**Tests:** none (each test names the kind it expects; this rule says what the kinds carry)

## 3. Dependencies

Workflows reach the outside world only through these interfaces. Each SDK exports them, gives each public class a production implementation by default, and lets callers pass their own (V-66).

| Interface | Operations | Production implementation |
|---|---|---|
| `Clock` | `now() → time`; `monotonic() → number` (seconds); `sleep(seconds)` | system clock |
| `AwsCaller` | `call(service, operation, params) → map`, raising `ServiceError`. `service` is a key of `clients.services` (`dataPlane`, `controlPlane`, `logs`); `operation` is the service-model name (`StartBatchEvaluation`); `params` and the result use service member names with the AWS SDK's native values (timestamps as `time`, u64 as `u64`). The result leaves out response metadata (`$metadata` in AWS SDK v3, `ResponseMetadata` in boto3) | the language's AWS SDK, one client per service; in TypeScript the `${operation}Command` of the packages in `clients.awsSdkPackages.ts` |
| `HttpGetter` | `get(url) → bytes`, raising on a non-2xx status or transport failure | a plain HTTPS GET without AWS signing |
| `AgentInvoker` | `invoke({payload, sessionId}) → {agentOutput: json}` | supplied by the caller; must be safe to call concurrently |
| `SpanCollector` | `collect(sessionId, startTime: time, endTime: time) → SpanDocument[]` | `CloudWatchAgentSpanCollector` (workflows 2) |
| `SpanCollectorFactory` | `create(logGroupName, maxWaitSeconds, pollIntervalSeconds) → SpanCollector` | builds a `CloudWatchAgentSpanCollector` with the same `AwsCaller` and `Clock`; used by `EvaluationClient.run` |
| `Random` | `choice(list) → item`; `uuid() → string` | the language's default generator |

Python also has `ActorModel` for simulation (workflows 8).

Every operation that waits or does I/O (`sleep`, `call`, `get`, `invoke`, `collect`) is asynchronous in TypeScript and returns a `Promise`; `now`, `monotonic`, `choice`, `uuid` and `create` are synchronous. In TypeScript an `AgentInvoker` is a function `(input) => Promise<{agentOutput}>`, and the other interfaces are objects with these methods.

### V-66: Injected dependencies

**Status:** accepted
**Rule:** `EvaluationClient`, `DatasetClient`, `RecommendationClient`, `CloudWatchAgentSpanCollector`, `DatasetManagementServiceProvider`, the scenario executors, both runners and (Python) the simulated actor accept the dependencies above (including `SpanCollectorFactory` for `EvaluationClient`) as optional constructor parameters (`fetchEvaluationEvents` uses those of the `BatchEvaluationRunner` passed to it). Leaving them out gives the production implementation. Fakes passed this way are all the shared tests need; no test patches module internals.
**Why:** Without this, every SDK's test runner has to patch private code, and the patch points differ per language.
**Tests:** none (it's how runners are written, not behaviour a test can observe)
