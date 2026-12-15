# Public API

What each SDK exports. Names are re-cased per language; parameters can be keyword arguments, an options object or a builder, whichever is idiomatic. `?` marks optional parameters. Every class also takes the dependencies in [types.md](types.md#3-dependencies) as optional parameters (V-66).

## 1. Classes and functions

| Export | Members |
|---|---|
| `EvaluationClient(region?, integrationSource?)` | `run(...)` (workflows 1); `getEvaluatorLevel(evaluatorId) → Level` (V-12); the operations in `passthrough.EvaluationClient`; the waiters in `waiters` whose `client` is `EvaluationClient` |
| `DatasetClient(region?, integrationSource?)` | the operations in `passthrough.DatasetClient`; its waiters |
| `RecommendationClient(region?, integrationSource?)` | the operations in `passthrough.RecommendationClient`; its waiter |
| `convertStrandsToAdot(spans)`, the OpenTelemetry adapter (`fromReadableSpan` in TypeScript) | core 1, V-01 |
| `planEvaluation(...)`, `isToolSpan(span)`, `toolSpanIds(spans, traceId?)`, `traceIds(spans)` | core 2 |
| `AgentSpanCollector` | the `SpanCollector` interface (types.md 3; the same thing under its public name) |
| `CloudWatchAgentSpanCollector(logGroupName, region?, maxWaitSeconds?, pollIntervalSeconds?)` | workflows 2 |
| code-evaluator wrapper | turns `(EvaluatorInput, context) → EvaluatorOutput` into a Lambda handler (core 4); `@custom_code_based_evaluator()` in Python, `codeEvaluatorHandler(fn)` in TypeScript |
| `DatasetProvider` | interface with `getDataset() → Dataset` |
| `parseDataset(text, jsonLines)`, `FileDatasetProvider(path)` | V-40 to V-42 |
| `DatasetManagementServiceProvider(datasetId, versionId?, client?)` | V-43; `client` is a `DatasetClient` |
| `PredefinedScenarioExecutor(invoker)` | `runScenario(scenario) → ScenarioRun` (workflows 5). In TypeScript and Rust it accepts any `Scenario` and rejects a simulated one (V-68) |
| `SimulatedScenarioExecutor(invoker, simulation?)`, `SimulationConfig` | Python only (workflows 8) |
| `OnDemandEvaluationDatasetRunner(region?)` | `run(config, dataset, invoker, spanCollector) → RunResult` (workflows 6) |
| `BatchEvaluationRunner(region?)` | `runDatasetEvaluation(config, dataset, invoker) → BatchEvaluationResult`; `fetchEvaluationEvents(result)` (workflows 7) |
| types and errors | everything in types.md 1; the error type(s) of V-64; the dependency interfaces of types.md 3 |

## 2. Service clients

### V-65: Region, endpoints and user agent

**Status:** accepted
**Rule:**
- **Region:** the `region` parameter, else the SDK's usual region resolution (below), else `constants.defaultRegion`.
- **Services:** data-plane operations go to `clients.services.dataPlane`, control-plane operations to `clients.services.controlPlane` (the `dataPlane` and `controlPlane` lists in `passthrough`), and CloudWatch Logs operations to `clients.services.logs`.
- **Endpoints and credentials:** follow the SDK's existing conventions for its other AgentCore clients.
  - TypeScript: region `region ?? process.env.AWS_REGION ?? constants.defaultRegion` (as in `ts-sdk/src/tools/code-interpreter/client.ts`). Data-plane clients set `endpoint` only when `BEDROCK_AGENTCORE_DATA_PLANE_ENDPOINT` is set, validated by `ts-sdk/src/_utils/endpoints.ts`; the control-plane and logs clients use default endpoints (there is no override). Options `credentialsProvider` and `clientConfig`, passed to every AWS SDK client.
  - Python: `BEDROCK_AGENTCORE_DP_ENDPOINT` and `BEDROCK_AGENTCORE_CP_ENDPOINT`; boto3's region chain.
- **User agent:** calls made by `EvaluationClient`, `DatasetClient` and `RecommendationClient` add `clients.userAgent.format`, or `integrationSourceFormat` when `integrationSource` is given after cleaning it as `integrationSourceChars` says, as the AWS SDK's user-agent suffix (`user_agent_extra` in boto3; in AWS SDK v3, the `customUserAgent` pair `["bedrock-agentcore", sdkVersion]` plus `["integration_source", source]`, since v3 escapes free text).
**Tests:** none (these configure the AWS SDK, below the AwsCaller interface the tests fake)

### V-23: Pass-through operations

**Status:** accepted
**Rule:** Each client exposes exactly the operations in its `passthrough` entry, as methods named after the operation (`listDatasetGenerations` in TypeScript). A call passes its parameters to the service and returns the response, both unchanged apart from response metadata (types.md 3). Each SDK has a unit test that every listed operation exists in its AWS SDK (in TypeScript: the `${op}Command` export of the package in `clients.awsSdkPackages.ts`), and pins AWS SDK package versions that have them all.
**Tests:** C19, C21, C22, C30, C31, C32, C33, C34, C35, C36, C37, C38, C39, C40, C41, C42, C43, C44, C45, C46, C47, C48, C49, C50, C51, C52, C53, C54, C55, C56, C57, C58, C59, C60, C61, C62, C63, C64

### V-29: Operations outside the allow-list

**Status:** accepted
**Rule:** Python only (the one SDK where a caller can name an operation at run time, through attribute lookup): naming one that isn't in the client's `passthrough` entry is `InvalidArgument`, with no call. Statically typed SDKs simply have no such method.
**Tests:** C20, C23

### V-31: Python keyword arguments

**Status:** accepted
**Rule:** Python only: waiters and pass-through methods take snake_case keyword arguments and convert their names to the service's camelCase. A name that can't be converted (such as `evaluator__name`) is `InvalidArgument`. Other SDKs take the service's member names in their own idiom, so these tests run only for Python or give Python's arguments in a `pyArgs` field.
**Tests:** C21, W12, W13

## 3. TypeScript package

### V-71: Where Evaluation lives in ts-sdk

**Status:** accepted
**Rule:**
- Source in `ts-sdk/src/evaluation/`, exported from the package root as the `evaluation` namespace and as the subpath `./evaluation`. The code-evaluator wrapper and its types are also the subpath `./evaluation/code-evaluator`, which imports only `errors.ts` and `constants.ts` (no AWS SDK), so a Lambda bundle stays small. Code that checks errors uses `err.kind`, not `instanceof`.
- Dependencies: `@aws-sdk/client-bedrock-agentcore` at a version that has every data-plane operation in `passthrough` (3.1190.0 does; the locked 3.1065.0 lacks the `DatasetGeneration` commands), a matching `@aws-sdk/client-bedrock-agentcore-control`, `@aws-sdk/client-cloudwatch-logs`, and `lossless-json`.
- `fromReadableSpan` accepts a `ReadableSpan` from `@opentelemetry/sdk-trace-base` 1.x or 2.x, typed structurally so the package has no runtime OpenTelemetry dependency. The parent span id is `parentSpanContext?.spanId` (2.x), else `parentSpanId` (1.x); the scope is `instrumentationScope` (2.x), else `instrumentationLibrary` (1.x). `SpanKind` and `SpanStatusCode` numbers map to their names. A unit test passes a real finished span from each major version (2.x through an npm alias devDependency, such as `"@opentelemetry/sdk-trace-base-v2": "npm:@opentelemetry/sdk-trace-base@^2"`).
- Values from `data.json` are TypeScript constants in `src/evaluation/constants.ts`; a unit test loads `../spec/evaluation/data.json` and checks they are equal (skipped when the file isn't there, as in a standalone copy of ts-sdk).
- The package's usual gates apply: vitest unit tests under `src/**/__tests__` meeting the coverage threshold, lint, type check and TSDoc.
- The conformance runner is `conformance/runners/ts/evaluation.ts` (conformance/README.md, "TypeScript runner"). The work is done when `check.py` with `--lang ts` reports every test passing.
**Tests:** none (packaging; checked by the ts-sdk build and the conformance run)

### V-72: TypeScript signatures

**Status:** accepted
**Rule:** Constructors take one options object; the dependency options (types.md 3) are `awsCaller`, `clock`, `random`, `httpGetter` and `spanCollectorFactory`. Every client and runner also takes `region`, `credentialsProvider` and `clientConfig` (V-65). Methods that do I/O return a `Promise`.

| Export | TypeScript signature |
|---|---|
| `EvaluationClient` | `new EvaluationClient({region?, integrationSource?, credentialsProvider?, clientConfig?, awsCaller?, clock?, spanCollectorFactory?})`; `run({evaluatorIds, sessionId, agentId?, logGroupName?, traceId?, referenceInputs?, lookBackTime?}) → Promise<EvaluationResult[]>`; `getEvaluatorLevel(evaluatorId) → Promise<Level>` |
| `DatasetClient`, `RecommendationClient` | `new X({region?, integrationSource?, credentialsProvider?, clientConfig?, awsCaller?, clock?})` |
| pass-through operations | `client.<op in lowerCamelCase>(params) → Promise<object>` (`client.listDatasetGenerations({...})`) |
| waiters | `client.<waiter name>(params, waitConfig?: WaitConfig) → Promise<object \| undefined>` |
| `convertStrandsToAdot` | `convertStrandsToAdot(spans: Span[]) → SpanDocument[]` (synchronous) |
| `CloudWatchAgentSpanCollector` | `new CloudWatchAgentSpanCollector({logGroupName, region?, maxWaitSeconds?, pollIntervalSeconds?, credentialsProvider?, clientConfig?, awsCaller?, clock?})`; `collect(sessionId, startTime: Date, endTime: Date) → Promise<SpanDocument[]>` |
| `codeEvaluatorHandler` | `codeEvaluatorHandler(fn: (input: EvaluatorInput, context: unknown) => EvaluatorOutput \| Promise<EvaluatorOutput>) → (event: unknown, context: unknown) => Promise<object>` |
| `parseDataset`, `FileDatasetProvider` | `parseDataset(text, jsonLines: boolean) → Dataset`; `new FileDatasetProvider(path)`; `getDataset() → Promise<Dataset>` |
| `DatasetManagementServiceProvider` | `new DatasetManagementServiceProvider({datasetId, versionId?, client?: DatasetClient, httpGetter?})`; `getDataset() → Promise<Dataset>` |
| `PredefinedScenarioExecutor` | `new PredefinedScenarioExecutor(invoker: AgentInvoker, {clock?, random?}?)`; `runScenario(scenario: Scenario) → Promise<ScenarioRun>` |
| `OnDemandEvaluationDatasetRunner` | `new OnDemandEvaluationDatasetRunner({region?, credentialsProvider?, clientConfig?, awsCaller?, clock?, random?}?)`; `run(config: EvaluationRunConfig, dataset: Dataset, invoker, spanCollector: SpanCollector) → Promise<RunResult>` |
| `BatchEvaluationRunner` | `new BatchEvaluationRunner({region?, credentialsProvider?, clientConfig?, awsCaller?, clock?, random?}?)`; `runDatasetEvaluation(config: BatchEvaluationRunConfig, dataset, invoker) → Promise<BatchEvaluationResult>`; `fetchEvaluationEvents(result: BatchEvaluationResult) → Promise<object[]>` |
| `EvaluationError` | `new EvaluationError(kind: ErrorKind, message: string, {code?, status?, reason?, cause?}?)`; an `AwsCaller` (including a test fake) raises service errors as `new EvaluationError("ServiceError", message, {code, cause})` |

Config objects (`EvaluationRunConfig`, `BatchEvaluationRunConfig`, `WaitConfig`) are plain objects with the types.md fields; validation (V-22, V-61, V-69) happens in the method that receives them, not at construction.
**Why:** The conformance runner (conformance/runners/ts) is written before the implementation and injects fakes through these names.
**Tests:** none (the TypeScript conformance runner calls exactly these signatures)
