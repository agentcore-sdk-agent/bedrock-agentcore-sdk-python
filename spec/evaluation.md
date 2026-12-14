# Evaluation spec

How every AgentCore SDK's Evaluation feature must behave. This file holds the rules. The values the rules refer to (limits, event names, queries, operation lists, waiter statuses, error kinds, defaults) are in [`evaluation.data.json`](evaluation.data.json); a value written as `collector.query` is a path into that file. The simulated actor's built-in prompt is [`evaluation.simulator-prompt.j2`](evaluation.simulator-prompt.j2). The shared tests that check all of this are in [`../conformance/evaluation/`](../conformance/evaluation/).

An SDK built from this spec and passing the shared tests needs no other reference for the parts in scope.

## Scope

| Area | In scope | Section |
|---|---|---|
| Trace conversion to ADOT | yes | 2 |
| `EvaluationClient`: `run`, pass-through calls, waiters | yes | 3, 5 |
| Span collection from CloudWatch Logs | yes | 4 |
| Code-based evaluators (Lambda contract) | yes | 6 |
| Datasets: files, the dataset service, `DatasetClient` | yes | 7, 5 |
| Scenario execution, including simulated users | yes | 8 |
| On-demand dataset runner | yes | 9 |
| Batch evaluation runner | yes | 10 |
| `RecommendationClient` | yes | 5 |
| Ragas, DeepEval and AutoEvals adapters, span mappers | **no**: Python-only, because those are Python libraries | |
| Strands Evals integration (`strands_agents_evals`) | **no**: only for SDKs whose language has Strands Evals | |

## How to read a decision

Each decision has a stable id (`V-xx`) that tests and code comments refer to. Ids are never reused or renumbered, so they aren't in order on this page and some numbers are unused.

- **Rule**: what every SDK must do.
- **Why**: given when the rule differs from what an SDK did before, or isn't obvious.
- **Source**: `characterisation` means the rule records existing Python behaviour unchanged.
- **Python today**: where the current Python SDK breaks the rule. The matching tests fail until it's fixed.
- **Open question**: behaviour that looks wrong but is kept until the service team confirms.
- **Tests**: the shared tests that check the rule. `conformance/check_spec.py` fails if this list doesn't match the tests.

## Changing the spec

1. Edit or add the decision here, and the data file if a value changes.
2. Regenerate the tests (`conformance/evaluation/tools/`), tagging new tests with the decision id.
3. Run `python3 conformance/check_spec.py evaluation --fix-tests` to update the **Tests:** lines, then each SDK's runner.

Never edit a test only to make it pass.

---

## 1. API surface

Every SDK exposes these classes and functions. Names are re-cased per language (`run_dataset_evaluation` in Python and Rust, `runDatasetEvaluation` in TypeScript); parameters can be keyword arguments, an options object or a builder, as is idiomatic. Optional parameters are marked `?`; defaults are in the data file.

**Clients.** Each takes `region?` (default: the environment's configured region, then `constants.defaultRegion`) and `integrationSource?` (added to the user agent).

| Class | Members |
|---|---|
| `EvaluationClient` | `run(evaluatorIds, sessionId, agentId?, logGroupName?, traceId?, referenceInputs?, lookBackTime?)` → list of `evaluationResults` items (section 3); `getEvaluatorLevel(evaluatorId)`; the operations in `passthrough.EvaluationClient`; the waiters in `waiters` whose `client` is `EvaluationClient` |
| `DatasetClient` | the operations in `passthrough.DatasetClient`; its waiters |
| `RecommendationClient` | the operations in `passthrough.RecommendationClient`; its waiter |
| `WaitConfig` | `maxWait`, `pollInterval` (section 5) |
| `ReferenceInputs` | `assertions?: string[]`, `expectedTrajectory?: string[]`, `expectedResponse?: string \| map of traceId → string` |

**Trace and span helpers.** `convertStrandsToAdot(spans)` (section 2); `isToolSpan(span)`, `toolSpanIds(spans, traceId?)`, `traceIds(spans)` (section 3); `AgentSpanCollector` (interface with `collect(sessionId, startTime, endTime)` → spans) and `CloudWatchAgentSpanCollector(logGroupName, region?, maxWaitSeconds?, pollIntervalSeconds?)` (section 4).

**Code evaluators.** A wrapper (a decorator in Python) that turns a function `(EvaluatorInput, context) → EvaluatorOutput` into a Lambda handler (section 6). `EvaluatorInput`: `evaluationLevel`, `sessionSpans`, `targetTraceId?`, `targetSpanId?`, `schemaVersion`, `evaluatorId?`, `evaluatorName?`, `referenceInputs` (each with `context`, `expectedResponse?`, `assertions`, `expectedTrajectory?`, plus any unknown keys). `EvaluatorOutput`: the fields in `codeEvaluator.outputFields`.

**Datasets** (section 7). `Dataset { scenarios }`; `PredefinedScenario { scenarioId, turns: Turn[], expectedTrajectory?, assertions?, metadata? }`; `Turn { input: string | object, expectedResponse? }`; `SimulatedScenario { scenarioId, scenarioDescription, actorProfile, input?, maxTurns, assertions?, metadata? }`; `ActorProfile { traits, context, goal }`; `DatasetProvider` (interface with `getDataset()`), `FileDatasetProvider(path)`, `DatasetManagementServiceProvider(datasetId, versionId?, client?)`.

**Running scenarios** (sections 8 to 10). The agent invoker is a function `(AgentInvokerInput { payload, sessionId }) → AgentInvokerOutput { agentOutput }`; it must be safe to call concurrently. `SimulationConfig { modelId?, systemPromptTemplate?, inputType?, outputType? }`. `OnDemandEvaluationDatasetRunner(region?).run(EvaluationRunConfig, dataset, invoker, spanCollector)` → `EvaluationResult { scenarioResults }`. `BatchEvaluationRunner(region?).runDatasetEvaluation(BatchEvaluationRunConfig, dataset, invoker)` → `BatchEvaluationResult`, and `fetchEvaluationEvents(result)`. Data sources: `CloudWatchDataSourceConfig { serviceNames, logGroupNames, ingestionDelaySeconds? }` and `OnlineEvaluationDataSourceConfig { onlineEvaluationConfigArn, useInvocationTimeRange? }`.

**Errors.** Each language raises its own error types, but every failure falls into one of the kinds in `errors`, and the shared tests check the kind. Error messages are language-defined except where a decision fixes them.

## 2. Trace conversion

### V-01: Neutral span input

**Rule:** The converter's input is a neutral span JSON: hex ids in any case, integer nanosecond timestamps, and span kind and status by enum *name* (`INTERNAL`, `ERROR`). Each language adapts its own OpenTelemetry span type to this form.
**Why:** The OpenTelemetry SDKs differ. JS uses `[seconds, nanos]` tuples and `Number`; Python uses integers and `Enum` objects.
**Tests:** A01, A16

### V-02: Exact 64-bit timestamps

**Rule:** Nanosecond timestamps stay exact unsigned 64-bit integers from input to output, including in JSON.
**Why:** Current timestamps (about 1.765 × 10¹⁸ ns) are larger than JavaScript's `Number.MAX_SAFE_INTEGER`. A naive TypeScript port would silently corrupt every timestamp.
**Tests:** A01, A22

### V-03: Id format

**Rule:** `traceId` and `spanId` are emitted lowercase and zero-padded to 32 and 16 hex characters. A root span has `parentSpanId: null`.
**Source:** characterisation
**Tests:** A11, A18

### V-04: Bad spans are skipped

**Rule:** A span without a context or without timestamps produces no documents and is logged. It doesn't stop the rest of the batch.
**Source:** characterisation
**Tests:** A19, A20

### V-05: Span documents and conversation records

**Rule:** Every span produces a span document with the fields in `adot.spanDocumentFields`; `durationNano` = end − start, `scope` has `name` and `version`, and `attributes` are the span's attributes. A span can then add a conversation log record, built from its events in arrival order:
- `gen_ai.user.message` with non-empty `content` → input message `{"role": "user", "content": {"content": <content>}}`.
- `gen_ai.assistant.message` with non-empty `content` → input message `{"role": "assistant", "content": {"content": <content>}}` (history replayed to the model).
- `gen_ai.choice` with non-empty `message` → output message `{"role": "assistant", "content": {"message": <message>, "finish_reason": <finish_reason>}}`; `finish_reason` is left out when empty.
- Empty contents are skipped.

The record is emitted only when there is at least one user input message and at least one output message. Its body is `{"output": {"messages": [...]}, "input": {"messages": [...]}}`. Content strings are copied as they are, never parsed as JSON.
**Source:** characterisation
**Tests:** A01, A02, A10, A12, A13

### V-06: Tool results on LLM spans

**Rule:** On a span's conversation record, tool results are the non-empty `tool.result` attributes of `gen_ai.choice` events plus the non-empty `content` of `gen_ai.tool.message` events, in arrival order. The *first* tool result is added to the *first* output message as `content["tool.result"]`, and then every tool result is appended as an output message `{"role": "assistant", "content": <result string>}`.
**Source:** characterisation
**Open question:** The first result appears twice. Needs confirmation from the service team.
**Tests:** A03, A04, A05

### V-07: Tool spans

**Rule:** A span whose `gen_ai.operation.name` is `adot.toolOperation` can also produce a tool log record. The input is the last `gen_ai.tool.message` event's `content` (`"{}"` if it has none) and its `id`; the output is the last `gen_ai.choice` event's `message`; the tool-call id comes from the tool message, or from the choice if the message has none. The record is emitted only when both input and output are non-empty. Body: `{"output": {"messages": [{"role": "assistant", "content": {"message": <output>, "id": <id>}}]}, "input": {"messages": [{"role": "tool", "content": {"content": <input>, "role": "tool", "id": <id>}}]}}`.
**Source:** characterisation
**Open question:** The `"{}"` default makes a missing input look the same as a call with empty arguments.
**Tests:** A06, A07, A08, A09

### V-08: Log record fixed values

**Rule:** Log records have the fields in `adot.logRecordFields`, with `timeUnixNano` = span end, `observedTimeUnixNano` = span end + `adot.observedTimeOffsetNs`, `severityNumber` = `adot.logSeverityNumber`, `severityText` = `""`, `flags` = `adot.logFlags`, `scope` = `{name}` only (no version), and `attributes` = `{"event.name": <scope name>}`. Documents for a span come out as span document, then conversation record, then tool record.
**Source:** characterisation
**Open question:** Setting `event.name` to the scope name looks unintended.
**Tests:** A01, A06

### V-32: Content passes through unchanged

**Rule:** Message text and attribute values pass through unchanged: no truncation (even at 64 KiB), no re-encoding of Unicode, and int, float, bool and list types preserved. Documents come out in input span order.
**Source:** characterisation
**Tests:** A14, A15, A21, A22

### V-33: Missing scope or resource

**Rule:** A span without an instrumentation scope gets `scope: {name: "", version: ""}`; a span without a resource gets `resource: {attributes: {}}`.
**Source:** characterisation
**Tests:** A17

## 3. `EvaluationClient.run` and request planning

`run` collects the session's spans (section 4), looks up each evaluator's level, builds `Evaluate` requests and returns every `evaluationResults` item from every response, in evaluator order. The dataset runner (section 9) uses the same planning.

### V-09: One planner

**Rule:** `EvaluationClient.run` and the dataset runner build their `Evaluate` requests with the same planner, so the same spans and reference inputs give the same requests.
**Why:** Python has two copies (`client.py` and `on_demand_runner.py`) with different trace filtering, reference mapping and error handling.
**Tests:** C11, R01

### V-24: Where spans come from

**Rule:** An explicit `logGroupName` is used as given. Otherwise the log group is `constants.logGroupTemplate` filled in with `agentId`. If neither is given, raise `InvalidArgument` before any call.
**Source:** characterisation
**Tests:** C01, C02, C03

### V-25: No spans, no calls

**Rule:** If no spans are collected, `run` returns an empty result and makes no service calls, not even the level lookup.
**Source:** characterisation
**Tests:** C04

### V-10: Targets and batching

**Rule:** Each `Evaluate` call has at most `constants.maxTargetIdsPerRequest` target ids. Trace ids are unique, in order of first appearance; spans without a `traceId` are skipped. Tool span ids are in span order; duplicates are kept and empty ids skipped. `SESSION` evaluators get one request with no `evaluationTarget`.
**Source:** characterisation
**Tests:** C05, C07

### V-26: Restricting to one trace

**Rule:** If `traceId` is given, `TRACE` evaluators target only that trace, and `TOOL_CALL` evaluators only that trace's tool spans.
**Source:** characterisation
**Tests:** C06, C08

### V-27: Tool spans and empty evaluations

**Rule:** A span is a tool span if its `attributes` contain any attribute pair in `constants.toolSpanMarkers` (OpenTelemetry GenAI, OpenInference and Traceloop conventions). A `TOOL_CALL` evaluator with no tool spans, or a `TRACE` evaluator with no trace ids, is skipped: no `Evaluate` call, and no entry in the results.
**Source:** characterisation
**Tests:** C07, C09, R05

### V-11: Level lookup failures are errors

**Rule:** If an evaluator's level can't be looked up, fail: `run` raises `ServiceError`, and the dataset runner marks the scenario `FAILED`. Never fall back to `SESSION`.
**Why:** A silent fallback means one throttled `GetEvaluator` call makes a `TRACE` or `TOOL_CALL` evaluator run at the wrong level for the client's lifetime, because the fallback is cached. The dataset runner already raises.
**Python today:** `EvaluationClient` falls back to `SESSION` and caches it.
**Tests:** C15, R04

### V-12: Level cache

**Rule:** Level lookups (`GetEvaluator`, field `level`) are cached per client or runner, so the same evaluator is looked up once. Failed lookups are never cached.
**Tests:** C10

### V-13: Unknown levels

**Rule:** A level not in `constants.levels` raises `InvalidLevel`.
**Tests:** C16

### V-14: Reference inputs

**Rule:** Reference inputs become `evaluationReferenceInputs` entries, each with `context: {spanContext: {sessionId, traceId?}}`:
- `assertions` → `assertions: [{text}]` and `expectedTrajectory` → `expectedTrajectory: {toolNames}`, together in one session-scoped entry.
- `expectedResponse` as a string → one entry `expectedResponse: {text}` for `traceId` if given, otherwise for the last trace.
- `expectedResponse` as a map of trace id → text → one entry per pair, in map order.
- In the dataset runner, turn *i*'s `expectedResponse` → trace *i*.

If there are no entries, leave the key out of the request.
**Tests:** C11, C12, C13, C14, R01

### V-15: Evaluate errors

**Rule:** If `Evaluate` fails, `run` raises. The dataset runner instead records `{errorCode: constants.runnerSdkErrorCode, errorMessage: <language-defined>}` for that evaluator and carries on with the others.
**Tests:** C17, R03

### V-28: Empty Evaluate responses

**Rule:** An `Evaluate` response without `evaluationResults` counts as no results, not an error.
**Source:** characterisation
**Tests:** C18

## 4. Span collection

### V-35: The CloudWatch query

**Rule:** `CloudWatchAgentSpanCollector.collect(sessionId, startTime, endTime)` runs the Logs Insights query `collector.query` (with the session id filled in) against `collector.spansLogGroup` first and then the configured log group. Each `StartQuery` uses `startTime` and `endTime + collector.endTimeBufferSeconds`, both as whole epoch seconds.
**Why:** Logs Insights treats the end time as exclusive and ingestion lags, so the buffer avoids missing spans.
**Source:** characterisation
**Tests:** K01

### V-36: Reading query results

**Rule:** Each result row's `@message` is parsed as JSON; rows that aren't valid JSON are skipped. Results from both log groups are combined and sorted by `endTimeUnixNano` ascending (a stable sort; a missing value counts as 0). More than `collector.maxQueryResults` matched records is logged as a warning.
**Source:** characterisation
**Tests:** K01, K02

### V-37: Waiting for a query

**Rule:** After `StartQuery`, call `GetQueryResults` until the status is `Complete`, sleeping between calls with backoff starting at `collector.queryPolling.initialBackoffSeconds`, doubling, capped at `maxBackoffSeconds`, for at most `maxAttempts` calls. A `Failed` status, running out of attempts or any service error means that log group contributes no spans; it is logged, not raised.
**Source:** characterisation
**Tests:** K03, K04, K05

### V-38: Waiting for spans to arrive

**Rule:** `collect` repeats the two queries until they return at least one span. Before each wait it checks whether `now + pollIntervalSeconds` would pass `start + maxWaitSeconds`; if so it returns the empty result instead of waiting. Defaults are `collector.defaults`; `EvaluationClient.run` uses `collector.runDefaults` and a window of the last `constants.runLookBackSeconds`.
**Source:** characterisation
**Tests:** C01, K06, K07

### V-39: Escaping the session id

**Rule:** The session id is escaped before it goes into the query: `\` becomes `\\` and `"` becomes `\"`.
**Why:** Inserted raw, a session id containing a quote breaks the query or changes its filter.
**Python today:** The session id is inserted unescaped.
**Tests:** K08

## 5. Service calls and waiters

### V-23: Pass-through allow-lists match the service

**Rule:** Each client exposes exactly the operations in its `passthrough` entry, and the lists are checked against the service model when the SDK is built or generated. Calls pass parameters and responses through unchanged.
**Why:** Python's `EvaluationClient` allow-list has the typo `list_dataset_generation`, so `list_dataset_generations` raises `AttributeError`. Its unit test asserts the same typo, so it passes.
**Python today:** `evaluation/client.py` has the typo.
**Tests:** C19, C21, C22

### V-29: Operations outside the allow-list

**Rule:** Calling an operation that isn't in the client's `passthrough` entry raises `InvalidArgument` and makes no call.
**Source:** characterisation
**Tests:** C20, C23

### V-16: Waiter loop

**Rule:** Each waiter in `waiters` calls its `start` operation with the caller's parameters, reads `id` from the response, then polls its `poll` operation with that id immediately and then every `pollInterval` seconds. After each poll:
- a status in `success` → return the poll response;
- a status in `failure` → raise `Failed` with the status (the reason is in `errorField`);
- elapsed time ≥ `maxWait` → raise `Timeout` with `waiterMessages.timeout`, listing the `success` statuses in data-file order joined by `waiterMessages.statusJoin`.

**Why:** Python formats a multi-status target as a set, so the order in the message changes from run to run.
**Python today:** `_utils/polling.py` prints a set.
**Tests:** W01, W02, W03, W04, W05, W06, W10, W14, W15, W20, W21

### V-17: Missing status

**Rule:** A poll response without a status keeps polling.
**Tests:** W07

### V-18: Delete waiters

**Rule:** A waiter with `deleted` finishes (returning nothing) when the poll fails with that error code. Any other error propagates as `ServiceError`; a status in its `failure` list raises `Failed`; running out of time raises `Timeout` with `waiterMessages.deleteTimeout`.
**Tests:** W08, W09, W17, W19

### V-44: Dataset version waiters

**Rule:** `deleteDatasetAndWait` with a `datasetVersion` deletes only that version: it waits for the dataset to be `ACTIVE` again (failing on `UPDATE_FAILED`) and returns the poll response, per the waiter's `whenParam` entry. `createDatasetVersionAndWait` waits for `ACTIVE`, then calls `GetDataset` with the dataset id and the new `datasetVersion` and returns that response.
**Source:** characterisation
**Tests:** W16, W17, W18

### V-22: Wait settings

**Rule:** `maxWait` and `pollInterval` must each be at least 1. Invalid settings raise `InvalidConfig` before any call. Defaults are in `constants.defaultWait`.
**Tests:** W11

### V-31: Python keyword arguments

**Rule:** Python only: waiters and pass-through calls take snake_case keyword arguments and convert them to the service's camelCase names. A name that can't be converted (such as `evaluator__name`) raises `InvalidArgument`. Other languages use their own idioms, so the tests for this run only for Python or call it out in a `pyArgs` field.
**Source:** characterisation
**Tests:** C21, W12, W13

## 6. Code evaluators

### V-19: Lambda event parsing

**Rule:** The event must have `evaluationLevel` and `evaluationInput.sessionSpans`, otherwise raise `InvalidEvent`. The target is the *first* `traceId` or `spanId` in `evaluationTarget`. `schemaVersion` defaults to `codeEvaluator.defaultSchemaVersion`. `evaluationReferenceInputs` entries keep `context`, `expectedResponse`, `assertions` (default `[]`) and `expectedTrajectory`, plus any unknown keys. (`codeEvaluator.referenceAliases` gives Python's snake_case attribute names for them.)
**Open question:** Only the first target is exposed, so events with several targets lose data.
**Tests:** E01, E02, E03, E04, E05, E06, E07

### V-21: Evaluator output

**Rule:** The evaluator returns an output object with the fields in `codeEvaluator.outputFields`. `label` is required unless `errorCode` is set. Returning anything else (such as a plain map) raises `InvalidOutput`.
**Tests:** E08, E09, E10

### V-20: Unset fields are left out

**Rule:** The Lambda response leaves out fields that aren't set. It never sends them as `null`.
**Why:** The output model says `errorCode` and `errorMessage` should be left out on success, but the Python decorator returns `model_dump()`, which sends them as `null`.
**Python today:** `custom_code_based_evaluators/decorator.py` sends `null`.
**Tests:** E11

## 7. Datasets

Dataset files and the dataset service use snake_case field names (`datasets.scenarioFields`), in every SDK: the files are shared, so their format is a wire format.

### V-40: Dataset files

**Rule:** `FileDatasetProvider(path)` reads JSON `{"scenarios": [...]}`, or JSON Lines with one scenario per line when the path ends in `datasets.jsonlExtension`. Blank lines are skipped.
**Source:** characterisation
**Tests:** D01, D02

### V-41: Scenario types

**Rule:** The scenario type comes from its fields, as in the service: `actor_profile` → simulated; `turns` → predefined; only `input` → a predefined scenario with one turn. A scenario with both `turns` and `actor_profile`, or with none of `turns`, `actor_profile` and `input`, raises `InvalidDataset`. Fields not in `datasets.scenarioFields` are ignored. A simulated scenario's `max_turns` defaults to `datasets.defaultMaxTurns` and `scenario_description` to `""`.
**Source:** characterisation
**Tests:** D01, D03, D04, D05

### V-42: Dataset validation

**Rule:** These raise `InvalidDataset`: no scenarios, duplicate `scenario_id`s, a scenario without `scenario_id`, a predefined scenario with no turns, and `max_turns` below 1.
**Python today:** A predefined scenario without `scenario_id` raises `KeyError` instead of a validation error.
**Tests:** D06, D07, D08, D09, D10

### V-43: Datasets from the dataset service

**Rule:** `DatasetManagementServiceProvider(datasetId, versionId?)` calls `GetDataset` with `datasetId`, plus `datasetVersion` if a version is given (otherwise the service returns the draft). It downloads the response's `downloadUrl` with a plain HTTP GET and parses it as JSON Lines (V-40, V-41). No `downloadUrl` raises `InvalidDataset` without downloading; a failed download raises `DownloadFailed`.
**Source:** characterisation
**Tests:** D11, D12, D13, D14

## 8. Scenario execution

### V-46: Session ids

**Rule:** Each scenario run gets one new session id, `scenarios.sessionIdTemplate`, used for every turn and passed to the invoker as `sessionId`.
**Source:** characterisation
**Tests:** S01

### V-47: Predefined scenarios

**Rule:** Invoke the agent once per turn, in order, with the turn's `input` as the payload unchanged. If an invocation fails, stop: later turns aren't sent, and the scenario ends `FAILED` with the error text. The result records `startTime` and `endTime` (read from the clock before the first and after the last turn).
**Source:** characterisation
**Tests:** S01, S02

### V-48: Simulated scenarios

**Rule:** Create an actor (V-50) with the scenario's `input` as its initial query (as text, V-49) and `maxTurns`. The first payload is the scenario's `input` (validated into `SimulationConfig.inputType` if one is set), or, without an input, the actor's opening message, which doesn't count as a turn. Then repeat: invoke the agent; pass its output (V-49) to the actor; stop if the actor stops or `maxTurns` turns have been sent; otherwise the actor's message is the next payload. Any error ends the scenario `FAILED` with the error text.
**Source:** characterisation
**Tests:** S03, S04, S05, S06

### V-49: Agent output as text

**Rule:** What the actor receives: a string as it is; anything else as JSON text (V-57). With `SimulationConfig.outputType`, the text is validated against that type and re-serialized; text that doesn't validate is passed on unchanged.
**Source:** characterisation
**Tests:** S07

### V-50: The simulated actor

**Rule:** The actor is an LLM agent (Strands, model `SimulationConfig.modelId` or the Strands default) whose replies are structured with the fields in `scenarios.actorResponseFields` (`message` typed as `inputType` when one is set). With an initial query, its history starts as a user message with a random entry from `scenarios.greetings` followed by an assistant message with the initial query (trimmed); without one, the history is empty and the opening message is the actor's reply to a random greeting. Each `act(agentOutput)` sends the trimmed output and counts a turn. The result stops with `goal_completed` when the actor sets `stop`, with `max_turns` when it reaches `maxTurns`, and with `goal_completed` when it returns no message without stopping. An opening message of `null` raises `InvalidOutput`.
**Source:** characterisation
**Tests:** S08, S09, S10, S11, S12

### V-51: The actor's prompt

**Rule:** The actor's system prompt is `evaluation.simulator-prompt.j2` (shipped unchanged; Jinja2 syntax, so TypeScript uses Nunjucks and Rust MiniJinja), or `SimulationConfig.systemPromptTemplate` if set, rendered without autoescaping in a sandbox. Both get the variables in `scenarios.promptVariables`: `actor_profile` is an object with `traits`, `context` and `goal` that prints as its compact JSON (V-57); `scenario_description`; and `output_schema`, the JSON Schema of `outputType` indented by 2 (schema details are language-defined), or empty.
**Why:** A template should give the same text in every SDK, and printing a Python dict gives Python syntax.
**Python today:** A custom template gets a dict with `actor_goal` instead of `goal`, which prints in Python syntax.
**Tests:** S13, S14, S15, S16, S17

## 9. On-demand dataset runner

`run(config, dataset, invoker, spanCollector)` runs each scenario (section 8), collects its spans with `spanCollector` for its session and time range, plans requests (section 3), calls `Evaluate`, and returns one `ScenarioResult { scenarioId, sessionId, status, error?, evaluatorResults: [{evaluatorId, results}] }` per scenario, in dataset order. Up to `config.maxConcurrentScenarios` scenarios run at once.

### V-30: Agent failures in the dataset runner

**Rule:** If invoking the agent fails on a turn, that scenario stops (later turns aren't sent), is marked `FAILED` with the error text, and isn't evaluated. Other scenarios carry on.
**Source:** characterisation
**Tests:** R02

### V-63: Waiting for spans

**Rule:** After every scenario has been invoked, wait `config.evaluationDelaySeconds` once (default `onDemandRunner.defaults`), then collect and evaluate. Skip the wait when it is 0 or every scenario failed.
**Source:** characterisation
**Tests:** R06, R07

## 10. Batch evaluation runner

`runDatasetEvaluation(config, dataset, invoker)` runs the scenarios locally and has the service evaluate the sessions in one batch evaluation.

### V-53: Flow

**Rule:** Run every scenario (section 8), up to `maxConcurrentScenarios` at a time. Scenarios that fail are reported in `agentInvocationFailures` as `{scenarioId, errorMessage}` and not submitted. If every scenario failed, raise `AllScenariosFailed` without calling the service. Otherwise run the data source's pre-run step (for CloudWatch, wait `ingestionDelaySeconds` once, default `batchRunner.defaults`), then call `StartBatchEvaluation` once and poll it (V-59).
**Source:** characterisation
**Tests:** B01, B03, B04, B05

### V-54: The StartBatchEvaluation request

**Rule:** Parameters: `batchEvaluationName`; `evaluators: [{evaluatorId}]` in config order; `dataSourceConfig` (V-55); `evaluationMetadata: {sessionMetadata: [{sessionId, testScenarioId, groundTruth?: {inline: <ground truth>}}]}` for each submitted scenario (V-56, V-58); and `description`, `kmsKeyArn` and `tags` only when set (and, for tags, non-empty).
**Source:** characterisation
**Tests:** B01, B06

### V-55: Data sources

**Rule:**
- CloudWatch → `{cloudWatchLogs: {serviceNames, logGroupNames, filterConfig: {timeRange: {startTime, endTime}, sessionIds}}}`, where the time range runs from the earliest submitted scenario's start to the latest one's end, and `sessionIds` is left out if empty.
- Online evaluation config → `{onlineEvaluationConfigSource: {onlineEvaluationConfigArn, sessionFilterConfig: {startTime, endTime}}}`, with `sessionFilterConfig` (the same time range) only when `useInvocationTimeRange` is true, the default.
**Source:** characterisation
**Tests:** B01, B07

### V-56: Ground truth

**Rule:** A scenario's inline ground truth has `assertions: [{text}]` when it has assertions and, for predefined scenarios, `expectedTrajectory: {toolNames}` when set (even if empty) and `turns: [{input: {prompt}, expectedResponse?: {text}}]`, where `prompt` is the turn's input if it is a string and its JSON text (V-57) otherwise. A scenario with none of these has no `groundTruth`.
**Source:** characterisation
**Tests:** B01, B02, B06

### V-57: JSON text written by the SDK

**Rule:** When the SDK turns a structured value into text (ground-truth prompts, actor messages, the actor profile), it writes compact JSON: no spaces after `,` and `:`, non-ASCII characters as they are (not `\u` escapes), keys in their original order.
**Why:** Compact JSON is what `JSON.stringify` and `serde_json::to_string` produce by default, so every SDK sends the same text.
**Python today:** Ground-truth prompts and actor messages use `json.dumps` defaults (spaces, ASCII escapes). The actor profile is already compact.
**Tests:** B02, S07

### V-58: Order of sessions and failures

**Rule:** `sessionMetadata`, `sessionIds` and `agentInvocationFailures` list scenarios in dataset order, whatever order the scenarios finish in.
**Why:** Results and requests should be the same from run to run.
**Python today:** Completion order.
**Tests:** B04, B08

### V-59: Polling the batch evaluation

**Rule:** Before each `GetBatchEvaluation` call, if more than `pollingTimeoutSeconds` have passed, raise `Timeout` with `batchRunner.timeoutMessage`. A status in `batchRunner.terminalStatuses` ends polling and returns the result (V-60), even for `FAILED` or `STOPPED`. A status in `runningStatuses` waits `pollingIntervalSeconds` and polls again. Any other status raises `UnknownStatus`. Service errors from `StartBatchEvaluation` or `GetBatchEvaluation` raise `ServiceError`.
**Source:** characterisation
**Open question:** This differs from `startBatchEvaluationAndWait` (V-16), which raises `Failed` on `FAILED` and `STOPPED`; here they are returned so `agentInvocationFailures` stays visible.
**Tests:** B09, B10, B11, B12, B13, B14

### V-60: The result

**Rule:** `BatchEvaluationResult` has `batchEvaluationId` and `batchEvaluationArn` from the start response; `batchEvaluationName`, `status`, `createdAt`, `updatedAt?`, `description?`, `errorDetails?`, `kmsKeyArn?`, `evaluationResults?` and `insightResults?` from the last poll; `outputDataConfig?` = `{logGroupName, logStreamName}` from the poll's `outputConfig.cloudWatchConfig`; and `agentInvocationFailures`. `evaluationResults` and `insightResults` keep the service's fields.
**Source:** characterisation
**Tests:** B15

### V-61: Batch configuration

**Rule:** These raise `InvalidConfig` before any agent or service call: `pollingTimeoutSeconds` not greater than `pollingIntervalSeconds`; `maxConcurrentScenarios` below 1; no evaluator ids; CloudWatch `serviceNames` or `logGroupNames` outside `batchRunner.cloudWatchSource`; a negative `ingestionDelaySeconds`; an empty `onlineEvaluationConfigArn`.
**Source:** characterisation
**Tests:** B16, B17, B18, B19, B20, B21

### V-62: Per-turn evaluation events

**Rule:** `fetchEvaluationEvents(result)` reads `result.outputDataConfig`'s log stream with `GetLogEvents`: first with `startFromHead: true`, then with `nextToken` set to the previous response's `nextForwardToken`, until that token equals the one just sent. Each event's `message` is parsed as JSON; non-JSON events are skipped. No `outputDataConfig` raises `InvalidArgument`; a log stream that doesn't exist raises `NotFound`.
**Source:** characterisation
**Tests:** B22, B23, B24
