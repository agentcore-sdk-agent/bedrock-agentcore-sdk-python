# Public API

What each SDK exports. Names are re-cased per language; parameters can be keyword arguments, an options object or a builder, whichever is idiomatic. `?` marks optional parameters. Every class also takes the dependencies in [types.md](types.md#3-dependencies) as optional parameters (V-66).

## 1. Classes and functions

| Export | Members |
|---|---|
| `EvaluationClient(region?, integrationSource?)` | `run(...)` (workflows 1); `getEvaluatorLevel(evaluatorId) → Level` (V-12); the operations in `passthrough.EvaluationClient`; the waiters in `waiters` whose `client` is `EvaluationClient` |
| `DatasetClient(region?, integrationSource?)` | the operations in `passthrough.DatasetClient`; its waiters |
| `RecommendationClient(region?, integrationSource?)` | the operations in `passthrough.RecommendationClient`; its waiter |
| `convertStrandsToAdot(spans)` | core 1 |
| `isToolSpan(span)`, `toolSpanIds(spans, traceId?)`, `traceIds(spans)` | core 2 |
| `AgentSpanCollector` | the `SpanCollector` interface |
| `CloudWatchAgentSpanCollector(logGroupName, region?, maxWaitSeconds?, pollIntervalSeconds?)` | workflows 2 |
| code-evaluator wrapper | turns `(EvaluatorInput, context) → EvaluatorOutput` into a Lambda handler (core 4); a decorator in Python |
| `DatasetProvider` | interface with `getDataset() → Dataset` |
| `FileDatasetProvider(path)` | V-40 |
| `DatasetManagementServiceProvider(datasetId, versionId?, client?)` | V-43 |
| `PredefinedScenarioExecutor(invoker)` | `runScenario(scenario) → ScenarioRun` (workflows 5) |
| `SimulatedScenarioExecutor(invoker, simulation?)`, `SimulationConfig` | Python only (workflows 8) |
| `OnDemandEvaluationDatasetRunner(region?)` | `run(config, dataset, invoker, spanCollector) → RunResult` (workflows 6) |
| `BatchEvaluationRunner(region?)` | `runDatasetEvaluation(config, dataset, invoker) → BatchEvaluationResult`; `fetchEvaluationEvents(result)` (workflows 7) |
| types | everything in types.md 1 |

## 2. Service clients

### V-65: Region, endpoints and user agent

**Status:** accepted
**Rule:**
- **Region:** the `region` parameter, else the first of the environment variables in `clients.regionEnv` that is set, else `constants.defaultRegion`.
- **Services:** data-plane operations use `clients.dataPlaneService`, control-plane operations `clients.controlPlaneService` (the `dataPlane` and `controlPlane` lists in `passthrough`).
- **Endpoints:** when the variable in `clients.endpointOverrideEnv` for a plane is set, that plane's calls go to its value instead of the default endpoint.
- **User agent:** every call appends `clients.userAgent.format` to the AWS SDK's user agent, or `integrationSourceFormat` when `integrationSource` is given, after cleaning it as `integrationSourceChars` says.
**Tests:** none (these configure the AWS SDK, below the AwsCaller interface the tests fake)

### V-23: Pass-through operations

**Status:** accepted
**Rule:** Each client exposes exactly the operations in its `passthrough` entry, as methods named after the operation. A call passes its parameters to the service and returns the response, both unchanged. Each SDK's build checks the lists against the service models in `serviceModels`.
**Tests:** C19, C21, C22

### V-29: Operations outside the allow-list

**Status:** accepted
**Rule:** In SDKs where a caller can name an operation at run time (Python's attribute lookup), naming one that isn't in the client's `passthrough` entry is `InvalidArgument`, with no call. Statically typed SDKs simply have no such method.
**Tests:** C20, C23

### V-31: Python keyword arguments

**Status:** accepted
**Rule:** Python only: waiters and pass-through methods take snake_case keyword arguments and convert their names to the service's camelCase. A name that can't be converted (such as `evaluator__name`) is `InvalidArgument`. Other SDKs take the service's member names in their own idiom, so these tests run only for Python or give Python's arguments in a `pyArgs` field.
**Tests:** C21, W12, W13
